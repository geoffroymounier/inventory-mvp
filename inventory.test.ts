import test from 'node:test';
import assert from 'node:assert/strict';
import { InventoryError, InventoryService, initializeExample, openDatabase } from './inventory.ts';

const assertInventoryError = (promise: Promise<unknown>, code: string, details: Record<string, unknown> = {}) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof InventoryError, `Expected InventoryError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.deepEqual(error.details, details);
    return true;
  });

test('duplicate ids, rollback, location, stock and experiment trace', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    const op = { id: 'T', actor: 'Sam' };
    const source = { lotId: 'L42', sourceContainerId: 'T1', quantity: 30 };
    const transfer = { ...op, ...source, destinationContainerId: 'T2' };
    assert.deepEqual(await service.transfer(transfer), { eventId: 'T' });
    await assertInventoryError(service.transfer(transfer), 'DUPLICATE_EVENT_ID', { eventId: 'T' });
    await assertInventoryError(service.transfer({ ...transfer, quantity: 5 }), 'DUPLICATE_EVENT_ID', { eventId: 'T' });
    await assert.rejects(() => service.consume({ ...op, ...source, id: 'bad', sourceContainerId: 'T2', quantity: 31 }), /Insufficient/);
    await assertInventoryError(service.transfer({ ...transfer, id: 'missing', destinationContainerId: 'unknown' }), 'UNKNOWN_CONTAINER', { containerId: 'unknown' });
    await service.declare({ containerId: 'BENCH', runId: 'S3' });
    await assert.rejects(() => service.move({ ...op, id: 'cycle', containerId: 'BENCH', destinationContainerId: 'T2' }), /cycle/);
    await service.move({ ...op, id: 'M', containerId: 'T2', destinationContainerId: 'I2' });
    await service.consume({ ...op, ...source, id: 'C', sourceContainerId: 'T2', quantity: 5 });
    assert.deepEqual(await service.location('T2'), ['I2','T2']);
    assert.deepEqual((await service.stock('X')).map(row => row.usable), [70,25]);
    const event = await db.client.inventoryEvent.findUniqueOrThrow({ where: { id: 'C' }, select: { stepId: true, step: { select: { experimentId: true } } } });
    assert.equal(event.stepId, 'S3');
    assert.equal(event.step?.experimentId, 'X8');
    assert.equal(await db.client.inventoryEvent.count({ where: { id: { in: ['bad','missing','cycle'] } } }), 0);
    await db.client.lot.update({ where: { id: 'L42' }, data: { expiresAt: '2000-01-01' } });
    assert.deepEqual((await service.stock('X')).map(row => row.usable), [0,0]);
  } finally { await db.close(); }
});

test('invalid command inputs leave the ledger untouched', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    const original = await db.client.inventoryEvent.count();
    const transfer = { id: 'T', actor: 'Sam', lotId: 'L42', sourceContainerId: 'T1', destinationContainerId: 'T2', quantity: 10 } as const;
    for (const change of [{ actor: ' ' }, { quantity: 0 }, { quantity: 1.5 }, { destinationContainerId: 'T1' }]) {
      await assert.rejects(() => service.transfer({ ...transfer, ...change }), { name: 'ZodError' });
    }
    assert.equal(await db.client.inventoryEvent.count(), original);
  } finally { await db.close(); }
});

test('unknown lot, container and step references fail with structured errors', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    const original = await db.client.inventoryEvent.count();
    const op = { actor: 'Sam' };
    await assertInventoryError(
      service.transfer({ ...op, id: 'u1', lotId: 'missing-lot', sourceContainerId: 'T1', destinationContainerId: 'T2', quantity: 1 }),
      'UNKNOWN_LOT', { lotId: 'missing-lot' },
    );
    await assertInventoryError(
      service.transfer({ ...op, id: 'u2', lotId: 'L42', sourceContainerId: 'T1', destinationContainerId: 'missing-box', quantity: 1 }),
      'UNKNOWN_CONTAINER', { containerId: 'missing-box' },
    );
    await assertInventoryError(
      service.consume({ ...op, id: 'u3', lotId: 'L42', sourceContainerId: 'missing-tube', quantity: 1 }),
      'UNKNOWN_CONTAINER', { containerId: 'missing-tube' },
    );
    await assertInventoryError(
      service.declare({ containerId: 'T1', runId: 'missing-step' }),
      'UNKNOWN_STEP', { stepId: 'missing-step' },
    );
    await assertInventoryError(
      service.declare({ containerId: 'missing-tube', runId: 'S3' }),
      'UNKNOWN_CONTAINER', { containerId: 'missing-tube' },
    );
    await assertInventoryError(
      service.consume({ ...op, id: 'u4', lotId: 'L42', sourceContainerId: 'BENCH', quantity: 1 }),
      'UNDECLARED_CONTAINER', { containerId: 'BENCH' },
    );
    await assertInventoryError(
      service.transfer({ ...op, id: 'u5', lotId: 'L42', sourceContainerId: 'I2', destinationContainerId: 'T2', quantity: 1 }),
      'UNDECLARED_CONTAINER', { containerId: 'I2' },
    );
    await assertInventoryError(
      service.move({ ...op, id: 'u6', containerId: 'missing-tube', destinationContainerId: 'T1' }),
      'UNKNOWN_CONTAINER', { containerId: 'missing-tube' },
    );
    await assertInventoryError(
      service.move({ ...op, id: 'u7', containerId: 'T1', destinationContainerId: 'missing-box' }),
      'UNKNOWN_CONTAINER', { containerId: 'missing-box' },
    );
    await assert.rejects(() => service.move({ ...op, id: 'u8', containerId: 'T2', destinationContainerId: 'T2' }), { name: 'ZodError' });
    await assertInventoryError(service.location('missing-tube'), 'UNKNOWN_CONTAINER', { containerId: 'missing-tube' });
    assert.equal(await db.client.inventoryEvent.count(), original);
  } finally { await db.close(); }
});

test('moves to the current parent are rejected without recording an event', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    const original = await db.client.inventoryEvent.count();
    await assertInventoryError(
      service.move({ id: 'r1', actor: 'Sam', containerId: 'T1', destinationContainerId: 'BENCH' }),
      'ALREADY_AT_DESTINATION', { containerId: 'T1', destinationId: 'BENCH' },
    );
    assert.equal(await db.client.inventoryEvent.count(), original);
    await service.move({ id: 'r2', actor: 'Sam', containerId: 'T2', destinationContainerId: 'I2' });
    await assertInventoryError(
      service.move({ id: 'r3', actor: 'Sam', containerId: 'T2', destinationContainerId: 'I2' }),
      'ALREADY_AT_DESTINATION', { containerId: 'T2', destinationId: 'I2' },
    );
    assert.deepEqual(await service.location('T2'), ['I2', 'T2']);
    assert.equal(await db.client.inventoryEvent.count(), original + 1);
  } finally { await db.close(); }
});

test('initializing an initialized database is rejected and leaves it intact', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    assert.throws(() => initializeExample(db), (error: unknown) => {
      assert.ok(error instanceof InventoryError);
      assert.equal(error.code, 'ALREADY_INITIALIZED');
      return true;
    });
    const report = await service.stockReport('X');
    assert.equal(report.onHand, 100);
    assert.equal(report.usable, 100);
  } finally { await db.close(); }
});

test('stock rows expose camelCase fields with the containment path', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    await service.transfer({ id: 'S', actor: 'Sam', lotId: 'L42', sourceContainerId: 'T1', destinationContainerId: 'T2', quantity: 30 });
    assert.deepEqual(await service.stock('X'), [
      { lotId: 'L42', containerId: 'T1', onHand: 70, usable: 70, unit: 'µL', locationPath: ['BENCH', 'T1'] },
      { lotId: 'L42', containerId: 'T2', onHand: 30, usable: 30, unit: 'µL', locationPath: ['BENCH', 'T2'] },
    ]);
  } finally { await db.close(); }
});

test('declarations scope containers to one experiment and free them on finish', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    const op = { actor: 'Sam' };
    assert.deepEqual(await service.createExperiment({ experimentId: 'X9', name: 'Competing' }), { experimentId: 'X9', name: 'Competing', status: 'planned' });
    await assertInventoryError(service.createExperiment({ experimentId: 'X9', name: 'Again' }), 'DUPLICATE_EXPERIMENT_ID', { experimentId: 'X9' });
    await assertInventoryError(service.startRun({ runId: 'SZ', experimentId: 'missing', name: 'Nowhere' }), 'UNKNOWN_EXPERIMENT', { experimentId: 'missing' });
    await assertInventoryError(service.startRun({ runId: 'SZ', experimentId: 'X9', name: 'Too early' }), 'EXPERIMENT_NOT_RUNNING', { experimentId: 'X9' });
    assert.deepEqual(await service.changeStatus({ experimentId: 'X9', status: 'running' }), { experimentId: 'X9', status: 'running' });
    assert.deepEqual(
      await service.startRun({ runId: 'S9', experimentId: 'X9', name: 'Competing step' }),
      { runId: 'S9', experimentId: 'X9', name: 'Competing step', startedAt: (await service.getSteps('X9')).runs[0].startedAt },
    );
    await assertInventoryError(service.startRun({ runId: 'S9', experimentId: 'X9', name: 'Again' }), 'DUPLICATE_RUN_ID', { runId: 'S9' });

    // The seed declared T1 and T2 for S3 of X8; another experiment cannot take them over.
    await assertInventoryError(service.declare({ containerId: 'T2', runId: 'S9' }), 'CONTAINER_IN_USE', { containerId: 'T2', experimentId: 'X8' });

    // Parallel runs of the same experiment may share a vessel, and re-declaring is idempotent.
    await service.startRun({ runId: 'S3b', experimentId: 'X8', name: 'Parallel' });
    assert.deepEqual(await service.declare({ containerId: 'T1', runId: 'S3b' }), { containerId: 'T1', runId: 'S3b', experimentId: 'X8' });
    assert.deepEqual(await service.declare({ containerId: 'T1', runId: 'S3b' }), { containerId: 'T1', runId: 'S3b', experimentId: 'X8' });

    // An action spanning two experiments is rejected.
    await db.client.container.create({ data: { id: 'T3', kind: 'tube', label: 'Tube 3' } });
    await service.declare({ containerId: 'T3', runId: 'S9' });
    await assertInventoryError(
      service.transfer({ ...op, id: 'x1', lotId: 'L42', sourceContainerId: 'T3', destinationContainerId: 'T1', quantity: 1 }),
      'CONTAINER_CONTEXT_CONFLICT', { containerIds: ['T1', 'T3'], experiments: ['X8', 'X9'] },
    );

    // Finishing the X8 runs releases T1 and T2 for the other experiment.
    await service.finish({ runId: 'S3' });
    await service.finish({ runId: 'S3b' });
    assert.deepEqual(await service.declare({ containerId: 'T2', runId: 'S9' }), { containerId: 'T2', runId: 'S9', experimentId: 'X9' });

    await assertInventoryError(service.declare({ containerId: 'T3', runId: 'S3' }), 'RUN_FINISHED', { runId: 'S3' });
    await assertInventoryError(service.finish({ runId: 'missing-step' }), 'UNKNOWN_STEP', { stepId: 'missing-step' });
    const finished = await service.finish({ runId: 'S9' });
    assert.deepEqual(await service.finish({ runId: 'S9' }), finished);
  } finally { await db.close(); }
});

test('actions attach to the declared run of their primary vessel', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    await service.startRun({ runId: 'S3b', experimentId: 'X8', name: 'Parallel' });
    await service.declare({ containerId: 'T1', runId: 'S3b' });

    await service.transfer({ id: 't1', actor: 'Sam', lotId: 'L42', sourceContainerId: 'T1', destinationContainerId: 'T2', quantity: 10 });
    await service.consume({ id: 'c1', actor: 'Sam', lotId: 'L42', sourceContainerId: 'T1', quantity: 5 });
    await service.move({ id: 'm1', actor: 'Sam', containerId: 'T2', destinationContainerId: 'I2' });

    const events = await db.client.inventoryEvent.findMany({ where: { id: { in: ['t1', 'c1', 'm1'] } }, select: { id: true, stepId: true } });
    const stepByEvent = new Map(events.map(event => [event.id, event.stepId]));
    // Transfer attaches to the destination vessel's run; T2 is declared for S3 only.
    assert.equal(stepByEvent.get('t1'), 'S3');
    // T1 is declared for S3 and S3b; the earliest-started active run wins, ties by ID.
    assert.equal(stepByEvent.get('c1'), 'S3');
    // A move attaches to the moved container's run.
    assert.equal(stepByEvent.get('m1'), 'S3');
  } finally { await db.close(); }
});

test('runs reports step runs with their vessels and events', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    await service.transfer({ id: 'E2', actor: 'Sam', lotId: 'L42', sourceContainerId: 'T1', destinationContainerId: 'T2', quantity: 30 });
    const report = await service.getSteps('X8');
    assert.equal(report.experimentId, 'X8');
    assert.equal(report.name, 'Measurement');
    assert.equal(report.status, 'running');
    assert.equal(report.runs.length, 1);
    assert.equal(report.runs[0].id, 'S3');
    assert.equal(report.runs[0].name, 'Measurement');
    assert.equal(report.runs[0].finishedAt, null);
    assert.deepEqual(report.runs[0].containers, ['T1', 'T2']);
    assert.deepEqual(report.runs[0].events, ['E2']);
    await assertInventoryError(service.getSteps('missing'), 'UNKNOWN_EXPERIMENT', { experimentId: 'missing' });
  } finally { await db.close(); }
});

test('experiment lifecycle: statuses gate the flow and release vessels', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    await db.client.container.create({ data: { id: 'T3', kind: 'tube', label: 'Tube 3' } });

    // Planned: runs cannot start, and planned cannot jump to finished.
    assert.deepEqual(await service.createExperiment({ experimentId: 'XL', name: 'Lifecycle' }), { experimentId: 'XL', name: 'Lifecycle', status: 'planned' });
    await assertInventoryError(service.startRun({ runId: 'SL', experimentId: 'XL', name: 'Work' }), 'EXPERIMENT_NOT_RUNNING', { experimentId: 'XL' });
    await assertInventoryError(service.changeStatus({ experimentId: 'XL', status: 'finished' }), 'STATUS_CONFLICT', { experimentId: 'XL', from: 'planned', to: 'finished' });
    await assertInventoryError(service.changeStatus({ experimentId: 'missing', status: 'running' }), 'UNKNOWN_EXPERIMENT', { experimentId: 'missing' });

    // Running: start a run, declare the vessel for the experiment, act on it.
    await service.changeStatus({ experimentId: 'XL', status: 'running' });
    await service.startRun({ runId: 'SL', experimentId: 'XL', name: 'Work' });
    assert.deepEqual(await service.declare({ containerId: 'T3', experimentId: 'XL' }), { containerId: 'T3', runId: 'SL', experimentId: 'XL' });
    await service.move({ id: 'L1', actor: 'Sam', containerId: 'T3', destinationContainerId: 'I2' });

    // A running experiment without active runs has nothing to declare into.
    await service.createExperiment({ experimentId: 'XN', name: 'No runs' });
    await service.changeStatus({ experimentId: 'XN', status: 'running' });
    await assertInventoryError(service.declare({ containerId: 'T3', experimentId: 'XN' }), 'NO_ACTIVE_RUN', { experimentId: 'XN' });
    await service.changeStatus({ experimentId: 'XN', status: 'finished' });
    await assertInventoryError(service.declare({ containerId: 'T3', experimentId: 'XN' }), 'EXPERIMENT_NOT_RUNNING', { experimentId: 'XN' });

    // Finished: every active run closes and the vessel is released.
    await service.changeStatus({ experimentId: 'XL', status: 'finished' });
    const closed = await service.getSteps('XL');
    assert.equal(closed.status, 'finished');
    assert.notEqual(closed.runs[0].finishedAt, null);
    await assertInventoryError(service.move({ id: 'L2', actor: 'Sam', containerId: 'T3', destinationContainerId: 'BENCH' }), 'UNDECLARED_CONTAINER', { containerId: 'T3' });

    // Reopened: a fresh run claims the vessel again.
    await service.changeStatus({ experimentId: 'XL', status: 'running' });
    await service.startRun({ runId: 'SL2', experimentId: 'XL', name: 'More work' });
    await service.declare({ containerId: 'T3', experimentId: 'XL' });
    await service.move({ id: 'L2', actor: 'Sam', containerId: 'T3', destinationContainerId: 'BENCH' });

    // Aborted is terminal.
    await service.changeStatus({ experimentId: 'XL', status: 'aborted' });
    await assertInventoryError(service.changeStatus({ experimentId: 'XL', status: 'running' }), 'STATUS_CONFLICT', { experimentId: 'XL', from: 'aborted', to: 'running' });
  } finally { await db.close(); }
});

test('run dependencies order the step runs of an experiment', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    await service.createExperiment({ experimentId: 'XD', name: 'Dependencies' });
    await service.changeStatus({ experimentId: 'XD', status: 'running' });
    await service.startRun({ runId: 'D1', experimentId: 'XD', name: 'First' });

    // A dependent run cannot start while its requirement is active.
    await assertInventoryError(
      service.startRun({ runId: 'D2', experimentId: 'XD', name: 'Second', dependsOn: ['D1'] }),
      'DEPENDENCY_NOT_FINISHED', { runId: 'D2', dependsOn: ['D1'] },
    );
    // Unknown runs and runs of another experiment are not valid requirements.
    await assertInventoryError(
      service.startRun({ runId: 'D2', experimentId: 'XD', name: 'Second', dependsOn: ['missing'] }),
      'UNKNOWN_STEP', { stepId: 'missing', runId: 'D2' },
    );
    await assertInventoryError(
      service.startRun({ runId: 'D2', experimentId: 'XD', name: 'Second', dependsOn: ['S3'] }),
      'UNKNOWN_STEP', { stepId: 'S3', runId: 'D2' },
    );
    assert.equal(await db.client.stepRunDependency.count(), 0);

    // Once the requirement is finished the dependent run starts, with duplicate entries collapsed.
    await service.finish({ runId: 'D1' });
    await service.startRun({ runId: 'D2', experimentId: 'XD', name: 'Second', dependsOn: ['D1', 'D1'] });
    assert.equal(await db.client.stepRunDependency.count(), 1);

    // A chain gates the same way, and getSteps reports each run's requirements.
    await assertInventoryError(
      service.startRun({ runId: 'D3', experimentId: 'XD', name: 'Third', dependsOn: ['D2'] }),
      'DEPENDENCY_NOT_FINISHED', { runId: 'D3', dependsOn: ['D2'] },
    );
    await service.finish({ runId: 'D2' });
    await service.startRun({ runId: 'D3', experimentId: 'XD', name: 'Third', dependsOn: ['D2'] });
    const report = await service.getSteps('XD');
    assert.deepEqual(report.runs.map(run => run.id), ['D1', 'D2', 'D3']);
    assert.deepEqual(report.runs[0].dependsOn, []);
    assert.deepEqual(report.runs[1].dependsOn, ['D1']);
    assert.deepEqual(report.runs[2].dependsOn, ['D2']);
  } finally { await db.close(); }
});
