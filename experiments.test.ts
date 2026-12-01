import test from 'node:test';
import assert from 'node:assert/strict';
import { InventoryError, InventoryService, initializeExample, openDatabase } from './inventory.ts';

// Tests of the experiment aggregate: lifecycle statuses, run dependencies, vessel
// declarations and the getSteps trace.

const assertInventoryError = (promise: Promise<unknown>, code: string, details: Record<string, unknown> = {}) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof InventoryError, `Expected InventoryError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.deepEqual(error.details, details);
    return true;
  });

test('declarations take exactly one of runId or experimentId', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    await assert.rejects(() => service.declare({ containerId: 'T1', runId: 'S3', experimentId: 'X8' } as never), { name: 'ZodError' });
    await assert.rejects(() => service.declare({ containerId: 'T1' } as never), { name: 'ZodError' });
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
    assert.deepEqual(report.orderedSteps, ['S3']);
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
    // A run cannot require itself: it does not exist yet when the requirement is checked.
    await assertInventoryError(
      service.startRun({ runId: 'D4', experimentId: 'XD', name: 'Self', dependsOn: ['D4'] }),
      'UNKNOWN_STEP', { stepId: 'D4', runId: 'D4' },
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
    assert.deepEqual(report.orderedSteps, ['D1', 'D2', 'D3']);

    // orderedSteps follows dependencies even when the ID tie-break of the runs list disagrees.
    await service.finish({ runId: 'D3' });
    await service.startRun({ runId: 'A9', experimentId: 'XD', name: 'Late', dependsOn: ['D3'] });
    const order = await service.getSteps('XD');
    assert.deepEqual(order.orderedSteps, ['D1', 'D2', 'D3', 'A9']);
    assert.ok(order.runs.map(run => run.id).indexOf('A9') < order.runs.map(run => run.id).indexOf('D3'));
  } finally { await db.close(); }
});
