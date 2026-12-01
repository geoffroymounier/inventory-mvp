import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { InventoryError, type Database, locationPath, readLocations, utcTimestamp } from './database.ts';
export { openDatabase, initializeExample, InventoryError } from './database.ts';

const identifier = z.string().regex(/\S/, 'Expected a non-empty ID');
const action = z.object({ id: identifier, actor: identifier, step: identifier.optional() });
const consumption = action.extend({
  lotId: identifier,
  sourceContainerId: identifier,
  quantity: z.number().int().positive(),
});
const transfer = consumption.extend({ destinationContainerId: identifier }).refine(
  input => input.sourceContainerId !== input.destinationContainerId,
  { message: 'Choose distinct source and destination containers' },
);
const move = action.extend({ containerId: identifier, destinationContainerId: identifier });

type Action = z.infer<typeof action>;
type Consumption = z.infer<typeof consumption>;
type Transaction = Prisma.TransactionClient;

export class InventoryError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export class InventoryService {
  private db: Database['client'];
  constructor(database: Database) { this.db = database.client; }

  async transfer(input: z.infer<typeof transfer>) {
    const request = transfer.parse(input);
    const { lotId, sourceContainerId, destinationContainerId, quantity } = request;
    return this.recordAction(request, 'transfer', [lotId, sourceContainerId, destinationContainerId, quantity], async tx => {
      await this.checkSourceBalance(tx, request);
      await tx.stockEntry.createMany({ data: [
        { eventId: request.id, line: 1, lotId, containerId: sourceContainerId, delta: -quantity },
        { eventId: request.id, line: 2, lotId, containerId: destinationContainerId, delta: quantity },
      ] });
    });
  }

  async consume(input: Consumption) {
    const request = consumption.parse(input);
    const { lotId, sourceContainerId, quantity } = request;
    return this.recordAction(request, 'consume', [lotId, sourceContainerId, quantity], async tx => {
      await this.checkSourceBalance(tx, request);
      await tx.stockEntry.create({
        data: { eventId: request.id, line: 1, lotId, containerId: sourceContainerId, delta: -quantity },
      });
    });
  }

  async move(input: z.infer<typeof move>) {
    const request = move.parse(input);
    const { containerId, destinationContainerId } = request;
    return this.recordAction(request, 'move', [containerId, destinationContainerId], async tx => {
      locationPath(await readLocations(tx), containerId);
    }, { containerId, destinationId: destinationContainerId });
  }

  private async checkSourceBalance(tx: Transaction, { lotId, sourceContainerId, quantity }: Consumption) {
    const balance = await tx.stockBalance.findUnique({
      where: { lotId_containerId: { lotId, containerId: sourceContainerId } },
    });
    if (balance && !balance.quantity.lessThan(quantity)) return;

    const item = await tx.lot.findUnique({ where: { id: lotId }, select: { material: { select: { unit: true } } } });
    throw new InventoryError('INSUFFICIENT_STOCK', 'Insufficient stock', {
      lotId, containerId: sourceContainerId, requested: quantity, onHand: balance?.quantity.toNumber() ?? 0,
      unit: item?.material.unit ?? null,
    });
  }

  private recordAction(
    { id, actor, step }: Action,
    kind: 'transfer' | 'consume' | 'move',
    payloadFields: (string | number)[],
    apply: (tx: Transaction) => Promise<void>,
    placement?: { containerId: string; destinationId: string },
  ) {
    // Keep the persisted payload format compatible with existing databases.
    const payload = JSON.stringify([kind, actor, step ?? null, ...payloadFields]);
    return this.db.$transaction(async tx => {
      const prior = await tx.operationRequest.findUnique({ where: { id } });
      if (prior) {
        if (prior.payload !== payload) throw new InventoryError('OPERATION_CONFLICT', 'Operation ID already used for a different request', { eventId: id });
        return { eventId: id, replayed: true };
      }

      const latest = await tx.inventoryEvent.aggregate({ _max: { order: true } });
      await tx.inventoryEvent.create({ data: {
        id, kind, actor, stepId: step, occurredAt: utcTimestamp(),
        order: (latest._max.order ?? 0n) + 1n,
        ...placement,
      } });
      await apply(tx);
      await tx.operationRequest.create({ data: { id, payload } });
      return { eventId: id, replayed: false };
    });
  }

  async location(container: string) {
    return locationPath(await readLocations(this.db), container);
  }

  async stock(materialId: string) {
    const report = await this.stockReport(materialId);
    return report.positions.map(row => ({
      lot_id: row.lotId, container_id: row.containerId, quantity: row.onHand,
      stock_unit: report.unit, usable: row.usable, location: row.locationPath.join(' / '),
    }));
  }

  stockReport(materialId: string) {
    return this.db.$transaction(async tx => {
      const material = await tx.material.findUnique({ where: { id: materialId }, select: { unit: true } });
      if (!material) throw new InventoryError('UNKNOWN_MATERIAL', 'Unknown material', { materialId });
      const now = utcTimestamp();
      const lots = await tx.lot.findMany({ where: { materialId }, select: {
        id: true, material: true,
        decisions: {
          where: { event: { occurredAt: { lte: now } } },
          orderBy: [{ event: { occurredAt: 'desc' } }, { event: { order: 'desc' } }],
          take: 1,
        },
      } });
      const expired = new Set((await tx.lot.findMany({
        where: { materialId, expiresAt: { lte: now } }, select: { id: true },
      })).map(lot => lot.id));
      const byId = new Map(lots.map(lot => [lot.id, lot]));
      const balances = await tx.stockBalance.findMany({
        where: { lotId: { in: [...byId.keys()] }, quantity: { gt: 0 } },
        orderBy: [{ lotId: 'asc' }, { containerId: 'asc' }],
      });
      const parents = await readLocations(tx);
      const positions = balances.map(balance => {
        const lot = byId.get(balance.lotId)!;
        const outcome = lot.decisions[0]?.outcome ?? (lot.material.requiresQc ? 'pending' : 'passed');
        const usable = outcome === 'passed' && !expired.has(lot.id);
        const quantity = balance.quantity.toNumber();
        return {
          lotId: lot.id, containerId: balance.containerId, onHand: quantity,
          usable: usable ? quantity : 0, locationPath: locationPath(parents, balance.containerId),
        };
      });
      return { materialId, unit: material.unit, positions,
        onHand: positions.reduce((sum, row) => sum + row.onHand, 0),
        usable: positions.reduce((sum, row) => sum + row.usable, 0),
      };
    });
  }
}
