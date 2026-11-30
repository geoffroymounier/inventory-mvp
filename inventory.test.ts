import test from 'node:test';
import assert from 'node:assert/strict';
import { InventoryService, initializeExample, openDatabase } from './inventory.ts';

test('retry, rollback, location, stock and experiment trace', async () => {
  const db = openDatabase(':memory:');
  try {
    initializeExample(db);
    const service = new InventoryService(db);
    const op = { id: 'T', actor: 'Sam', step: 'S3' };
    await service.transfer(op, 'L42','T1','T2',30);
    await service.transfer(op, 'L42','T1','T2',30);
    await assert.rejects(() => service.transfer(op,'L42','T1','T2',5), /different request/);
    await assert.rejects(() => service.consume({...op,id:'bad'}, 'L42','T2',31), /Insufficient/);
    await assert.rejects(() => service.transfer({...op,id:'missing'},'L42','T1','unknown',10), /foreign key/i);
    await assert.rejects(() => service.move({...op,id:'cycle'},'BENCH','T2'), /cycle/);
    await service.move({...op,id:'M'},'T2','I2');
    await service.consume({...op,id:'C'},'L42','T2',5);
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
    const transfer = { kind: 'transfer', id: 'T', actor: 'Sam', lot: 'L42', source: 'T1', destination: 'T2', quantity: 10 } as const;
    for (const change of [{ actor: ' ' }, { quantity: 0 }, { quantity: 1.5 }, { destination: 'T1' }]) {
      await assert.rejects(() => service.execute({ ...transfer, ...change }), { name: 'ZodError' });
    }
    assert.equal(await db.client.inventoryEvent.count(), original);
  } finally { await db.close(); }
});
