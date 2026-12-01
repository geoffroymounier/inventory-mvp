import test from 'node:test';
import assert from 'node:assert/strict';
import { InventoryError, InventoryService, initializeExample, openDatabase } from './inventory.ts';

// Tests of the write side: recording physical actions, their validation and their
// attachment to the declared run of the primary vessel.

const assertInventoryError = (promise: Promise<unknown>, code: string, details: Record<string, unknown> = {}) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof InventoryError, `Expected InventoryError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.deepEqual(error.details, details);
    return true;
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

test('event ids are unique across action kinds', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    const op = { actor: 'Sam' };
    await service.transfer({ ...op, id: 'K', lotId: 'L42', sourceContainerId: 'T1', destinationContainerId: 'T2', quantity: 10 });
    await assertInventoryError(
      service.consume({ ...op, id: 'K', lotId: 'L42', sourceContainerId: 'T1', quantity: 5 }),
      'DUPLICATE_EVENT_ID', { eventId: 'K' },
    );
    await assertInventoryError(
      service.move({ ...op, id: 'K', containerId: 'T2', destinationContainerId: 'I2' }),
      'DUPLICATE_EVENT_ID', { eventId: 'K' },
    );
    assert.equal(await db.client.inventoryEvent.count(), 5);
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
