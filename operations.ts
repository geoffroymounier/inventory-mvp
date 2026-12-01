import type { Prisma } from '@prisma/client';
import { InventoryError, type Database, locationPath, readAncestry, readParents, utcTimestamp } from './database.ts';
import { action, consumption, move, transfer } from './schemas.ts';
import type { Action, Consumption, Move, Transfer } from './schemas.ts';

type Transaction = Prisma.TransactionClient;

// Inventory write side: each method records one physical action as an event plus its stock
// entries. Actions are experiment-scoped: every vessel they touch must be declared for an
// active step run, and the event attaches to the primary vessel's declared run.
export class InventoryOperations {
  private db: Database['client'];
  constructor(database: Database) { this.db = database.client; }

  // Move a quantity of one lot from one container into another.
  async transfer(input: Transfer) {
    const request = transfer.parse(input);
    const { lotId, sourceContainerId, destinationContainerId, quantity } = request;
    return this.db.$transaction(async tx => {
      await this.checkNewEventId(tx, request.id);
      await this.checkLot(tx, lotId);
      await this.checkContainers(tx, [sourceContainerId, destinationContainerId]);
      const stepId = await this.resolveRun(tx, [sourceContainerId, destinationContainerId], destinationContainerId);
      await this.checkSourceBalance(tx, request);
      await this.createEvent(tx, request, 'transfer', stepId);
      await tx.stockEntry.createMany({ data: [
        { eventId: request.id, line: 1, lotId, containerId: sourceContainerId, delta: -quantity },
        { eventId: request.id, line: 2, lotId, containerId: destinationContainerId, delta: quantity },
      ] });
      return { eventId: request.id };
    });
  }

  // Record material used up from a container.
  async consume(input: Consumption) {
    const request = consumption.parse(input);
    const { lotId, sourceContainerId, quantity } = request;
    return this.db.$transaction(async tx => {
      await this.checkNewEventId(tx, request.id);
      await this.checkLot(tx, lotId);
      await this.checkContainers(tx, [sourceContainerId]);
      const stepId = await this.resolveRun(tx, [sourceContainerId], sourceContainerId);
      await this.checkSourceBalance(tx, request);
      await this.createEvent(tx, request, 'consume', stepId);
      await tx.stockEntry.create({
        data: { eventId: request.id, line: 1, lotId, containerId: sourceContainerId, delta: -quantity },
      });
      return { eventId: request.id };
    });
  }

  // Relocate a whole container, and everything inside it, under a new parent.
  async move(input: Move) {
    const request = move.parse(input);
    const { containerId, destinationContainerId } = request;
    const now = utcTimestamp();
    return this.db.$transaction(async tx => {
      await this.checkNewEventId(tx, request.id);
      const parents = await readParents(tx, [containerId, destinationContainerId], now);
      if (!parents.has(containerId)) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId });
      if (!parents.has(destinationContainerId)) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId: destinationContainerId });
      if (parents.get(containerId) === destinationContainerId) {
        throw new InventoryError('ALREADY_AT_DESTINATION', 'Container is already at that destination', { containerId, destinationId: destinationContainerId });
      }
      const stepId = await this.resolveRun(tx, [containerId], containerId);
      await this.createEvent(tx, request, 'move', stepId, { containerId, destinationId: destinationContainerId }, now);
      locationPath(await readAncestry(tx, [containerId], now), containerId);
      return { eventId: request.id };
    });
  }

  // The active declarations of the touched vessels scope the action to one experiment.
  // The event attaches to the primary vessel's earliest-started active run.
  private async resolveRun(tx: Transaction, containerIds: string[], primaryContainerId: string) {
    const declarations = await tx.stepRunContainer.findMany({
      where: { containerId: { in: containerIds }, run: { finishedAt: null } },
      include: { run: { select: { id: true, experimentId: true, startedAt: true } } },
    });
    const runsByContainer = new Map<string, { id: string; experimentId: string; startedAt: string }[]>();
    for (const row of declarations) {
      const list = runsByContainer.get(row.containerId) ?? [];
      list.push(row.run);
      runsByContainer.set(row.containerId, list);
    }
    for (const containerId of containerIds) {
      if (!runsByContainer.has(containerId)) {
        throw new InventoryError('UNDECLARED_CONTAINER', 'Container is not declared for an active step run', { containerId });
      }
    }
    const experiments = [...new Set(declarations.map(row => row.run.experimentId))].sort();
    if (experiments.length > 1) {
      throw new InventoryError('CONTAINER_CONTEXT_CONFLICT', 'Action spans containers declared for different experiments', {
        containerIds: [...containerIds].sort(), experiments,
      });
    }
    const primary = runsByContainer.get(primaryContainerId)!;
    return [...primary].sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))[0].id;
  }

  private async checkNewEventId(tx: Transaction, id: string) {
    const existing = await tx.inventoryEvent.findUnique({ where: { id }, select: { id: true } });
    if (existing) throw new InventoryError('DUPLICATE_EVENT_ID', 'Event ID already recorded', { eventId: id });
  }

  private async createEvent(
    tx: Transaction,
    { id, actor }: Action,
    kind: 'transfer' | 'consume' | 'move',
    stepId: string,
    placement?: { containerId: string; destinationId: string },
    occurredAt: string = utcTimestamp(),
  ) {
    const latest = await tx.inventoryEvent.aggregate({ _max: { order: true } });
    return tx.inventoryEvent.create({ data: {
      id, kind, actor, stepId, occurredAt,
      order: (latest._max.order ?? 0n) + 1n,
      ...placement,
    } });
  }

  private async checkLot(tx: Transaction, lotId: string) {
    const lot = await tx.lot.findUnique({ where: { id: lotId }, select: { id: true } });
    if (!lot) throw new InventoryError('UNKNOWN_LOT', 'Unknown lot', { lotId });
  }

  private async checkContainers(tx: Transaction, containerIds: string[]) {
    const known = new Set((await tx.container.findMany({ where: { id: { in: containerIds } }, select: { id: true } })).map(row => row.id));
    const missing = containerIds.filter(id => !known.has(id));
    if (missing.length > 0) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId: missing[0] });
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
