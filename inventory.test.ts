import test from 'node:test';
import assert from 'node:assert/strict';
import { InventoryService, initializeExample, openDatabase } from './inventory.ts';

test('retry, rollback, location, stock and experiment trace', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    const op = { id: 'T', actor: 'Sam', step: 'S3' };
    const source = { lotId: 'L42', sourceContainerId: 'T1', quantity: 30 };
    const transfer = { ...op, ...source, destinationContainerId: 'T2' };
    await service.transfer(transfer);
    assert.deepEqual(await service.transfer(transfer), { eventId: 'T', replayed: true });
    await assert.rejects(() => service.transfer({ ...transfer, quantity: 5 }), /different request/);
    await assert.rejects(() => service.consume({ ...op, ...source, id: 'bad', sourceContainerId: 'T2', quantity: 31 }), /Insufficient/);
    await assert.rejects(() => service.transfer({ ...transfer, id: 'missing', destinationContainerId: 'unknown' }), /foreign key/i);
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
