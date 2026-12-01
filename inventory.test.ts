import test from 'node:test';
import assert from 'node:assert/strict';
import { InventoryError, InventoryService, initializeExample, openDatabase } from './inventory.ts';

// Cross-cutting integration tests: duplicate ids and rollback across the whole ledger,
// initialization, and the shape of stock rows. Domain suites live in operations.test.ts
// and experiments.test.ts.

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
