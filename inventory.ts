import { commandSchema, type Action, type Command } from './commands.ts';
import { type Database, locationPath, readLocations, utcTimestamp } from './database.ts';
export { openDatabase, initializeExample } from './database.ts';

// Preserve operation identifiers and retry payloads in existing SQLite databases.
function retryPayload(command: Command) {
  const fields = [command.kind, command.actor, command.step ?? null];
  switch (command.kind) {
    case 'move': return JSON.stringify([...fields, command.container, command.destination]);
    case 'consume': return JSON.stringify([...fields, command.lot, command.source, command.quantity]);
    case 'transfer': return JSON.stringify([...fields, command.lot, command.source, command.destination, command.quantity]);
  }
}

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

  async execute(input: unknown) {
    const command = commandSchema.parse(input);
    const payload = retryPayload(command);
    return this.db.$transaction(async tx => {
      const prior = await tx.operationRequest.findUnique({ where: { id: command.id } });
      if (prior) {
        if (prior.payload !== payload) throw new InventoryError('OPERATION_CONFLICT', 'Operation ID already used for a different request', { eventId: command.id });
        return { eventId: command.id, replayed: true };
      }

      const latest = await tx.inventoryEvent.aggregate({ _max: { order: true } });
      const event = await tx.inventoryEvent.create({
        data: {
          id: command.id, kind: command.kind, actor: command.actor, stepId: command.step,
          occurredAt: utcTimestamp(), order: (latest._max.order ?? 0n) + 1n,
          containerId: command.kind === 'move' ? command.container : null,
          destinationId: command.kind === 'move' ? command.destination : null,
        },
      });

      if (command.kind === 'move') {
        locationPath(await readLocations(tx), command.container);
      } else {
        const { lot, source, quantity } = command;
        const balance = await tx.stockBalance.findUnique({
          where: { lotId_containerId: { lotId: lot, containerId: source } },
        });
        if (!balance || balance.quantity.lessThan(quantity)) {
          const item = await tx.lot.findUnique({ where: { id: lot }, select: { material: { select: { unit: true } } } });
          throw new InventoryError('INSUFFICIENT_STOCK', 'Insufficient stock', {
            lotId: lot, containerId: source, requested: quantity, onHand: balance?.quantity.toNumber() ?? 0,
            unit: item?.material.unit ?? null,
          });
        }
        const entries = [{ eventId: event.id, line: 1, lotId: lot, containerId: source, delta: -quantity }];
        if (command.kind === 'transfer') {
          entries.push({ eventId: event.id, line: 2, lotId: lot, containerId: command.destination, delta: quantity });
        }
        await tx.stockEntry.createMany({ data: entries });
      }
      await tx.operationRequest.create({ data: { id: event.id, payload } });
      return { eventId: event.id, replayed: false };
    });
  }

  transfer(action: Action, lot: string, source: string, destination: string, quantity: number) {
    return this.execute({ ...action, kind: 'transfer', lot, source, destination, quantity });
  }

  consume(action: Action, lot: string, source: string, quantity: number) {
    return this.execute({ ...action, kind: 'consume', lot, source, quantity });
  }

  move(action: Action, container: string, destination: string) {
    return this.execute({ ...action, kind: 'move', container, destination });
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
