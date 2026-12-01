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
    const op = { id: 'T', actor: 'Sam', step: 'S3' };
    const source = { lotId: 'L42', sourceContainerId: 'T1', quantity: 30 };
    const transfer = { ...op, ...source, destinationContainerId: 'T2' };
    assert.deepEqual(await service.transfer(transfer), { eventId: 'T' });
    await assertInventoryError(service.transfer(transfer), 'DUPLICATE_EVENT_ID', { eventId: 'T' });
    await assertInventoryError(service.transfer({ ...transfer, quantity: 5 }), 'DUPLICATE_EVENT_ID', { eventId: 'T' });
    await assert.rejects(() => service.consume({ ...op, ...source, id: 'bad', sourceContainerId: 'T2', quantity: 31 }), /Insufficient/);
    await assertInventoryError(service.transfer({ ...transfer, id: 'missing', destinationContainerId: 'unknown' }), 'UNKNOWN_CONTAINER', { containerId: 'unknown' });
    await assert.rejects(() => service.move({ ...op, id: 'cycle', containerId: 'BENCH', destinationContainerId: 'T2' }), /cycle/);
    await service.move({ ...op, id: 'M', containerId: 'T2', destinationContainerId: 'I2' });
    await service.consume({ ...op, ...source, id: 'C', sourceContainerId: 'T2', quantity: 5 });
    assert.deepEqual(await service.location('T2'), ['I2','T2']);
    assert.deepEqual((await service.stock('X')).map(row => row.usable), [70,25]);
    const event = await db.client.inventoryEvent.findUniqueOrThrow({ where: { id: 'C' }, select: { step: { select: { experimentId: true } } } });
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
      service.consume({ ...op, id: 'u4', lotId: 'L42', sourceContainerId: 'T1', quantity: 1, step: 'missing-step' }),
      'UNKNOWN_STEP', { stepId: 'missing-step' },
    );
    await assertInventoryError(
      service.move({ ...op, id: 'u5', containerId: 'missing-tube', destinationContainerId: 'T1' }),
      'UNKNOWN_CONTAINER', { containerId: 'missing-tube' },
    );
    await assertInventoryError(
      service.move({ ...op, id: 'u6', containerId: 'T1', destinationContainerId: 'missing-box' }),
      'UNKNOWN_CONTAINER', { containerId: 'missing-box' },
    );
    await assert.rejects(() => service.move({ ...op, id: 'u7', containerId: 'T2', destinationContainerId: 'T2' }), { name: 'ZodError' });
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
