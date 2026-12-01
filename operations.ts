import type { Prisma } from '@prisma/client';
import { InventoryError, type Database, locationPath, readLocations, utcTimestamp } from './database.ts';
import { action, consumption, move, transfer } from './schemas.ts';
import type { Action, Consumption, Move, Transfer } from './schemas.ts';

type Transaction = Prisma.TransactionClient;

// Write side: each method records one physical action as an event plus its stock entries.
export class InventoryOperations {
  private db: Database['client'];
  constructor(database: Database) { this.db = database.client; }

  async transfer(input: Transfer) {
    const request = transfer.parse(input);
    const { lotId, sourceContainerId, destinationContainerId, quantity } = request;
    return this.db.$transaction(async tx => {
      await this.checkNewEventId(tx, request.id);
      await this.checkLot(tx, lotId);
      await this.checkContainers(tx, [sourceContainerId, destinationContainerId]);
      await this.checkStep(tx, request.step);
      await this.checkSourceBalance(tx, request);
      await this.createEvent(tx, request, 'transfer');
      await tx.stockEntry.createMany({ data: [
        { eventId: request.id, line: 1, lotId, containerId: sourceContainerId, delta: -quantity },
        { eventId: request.id, line: 2, lotId, containerId: destinationContainerId, delta: quantity },
      ] });
      return { eventId: request.id };
    });
  }

  async consume(input: Consumption) {
    const request = consumption.parse(input);
    const { lotId, sourceContainerId, quantity } = request;
    return this.db.$transaction(async tx => {
      await this.checkNewEventId(tx, request.id);
      await this.checkLot(tx, lotId);
      await this.checkContainers(tx, [sourceContainerId]);
      await this.checkStep(tx, request.step);
      await this.checkSourceBalance(tx, request);
      await this.createEvent(tx, request, 'consume');
      await tx.stockEntry.create({
        data: { eventId: request.id, line: 1, lotId, containerId: sourceContainerId, delta: -quantity },
      });
      return { eventId: request.id };
    });
  }

  async move(input: Move) {
    const request = move.parse(input);
    const { containerId, destinationContainerId } = request;
    return this.db.$transaction(async tx => {
      await this.checkNewEventId(tx, request.id);
      const parents = await readLocations(tx);
      if (!parents.has(containerId)) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId });
      if (!parents.has(destinationContainerId)) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId: destinationContainerId });
      if (parents.get(containerId) === destinationContainerId) {
        throw new InventoryError('ALREADY_AT_DESTINATION', 'Container is already at that destination', { containerId, destinationId: destinationContainerId });
      }
      await this.createEvent(tx, request, 'move', { containerId, destinationId: destinationContainerId });
      locationPath(await readLocations(tx), containerId);
      return { eventId: request.id };
    });
  }

  private async checkNewEventId(tx: Transaction, id: string) {
    const existing = await tx.inventoryEvent.findUnique({ where: { id }, select: { id: true } });
    if (existing) throw new InventoryError('DUPLICATE_EVENT_ID', 'Event ID already recorded', { eventId: id });
  }

  private async createEvent(
    tx: Transaction,
    { id, actor, step }: Action,
    kind: 'transfer' | 'consume' | 'move',
    placement?: { containerId: string; destinationId: string },
  ) {
    const latest = await tx.inventoryEvent.aggregate({ _max: { order: true } });
    return tx.inventoryEvent.create({ data: {
      id, kind, actor, stepId: step, occurredAt: utcTimestamp(),
      order: (latest._max.order ?? 0n) + 1n,
      ...placement,
    } });
  }

  private async checkLot(tx: Transaction, lotId: string) {
    const lot = await tx.lot.findUnique({ where: { id: lotId }, select: { id: true } });
    if (!lot) throw new InventoryError('UNKNOWN_LOT', 'Unknown lot', { lotId });
  }

  private async checkContainers(tx: Transaction, containerIds: string[]) {
    const known = await tx.container.findMany({ where: { id: { in: containerIds } }, select: { id: true } });
    const missing = containerIds.filter(id => !known.some(row => row.id === id));
    if (missing.length > 0) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId: missing[0] });
  }

  private async checkStep(tx: Transaction, step?: string) {
    if (step === undefined) return;
    const run = await tx.stepRun.findUnique({ where: { id: step }, select: { id: true } });
    if (!run) throw new InventoryError('UNKNOWN_STEP', 'Unknown step run', { stepId: step });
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
}
