import { InventoryError, type Database, locationPath, readLocations, utcTimestamp } from './database.ts';

// Read side: current location and stock, with usability from QC and lot expiry.
export class InventoryReports {
  private db: Database['client'];
  constructor(database: Database) { this.db = database.client; }

  async location(container: string) {
    const parents = await readLocations(this.db);
    if (!parents.has(container)) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId: container });
    return locationPath(parents, container);
  }

  async stock(materialId: string) {
    const report = await this.stockReport(materialId);
    return report.positions.map(row => ({
      lotId: row.lotId, containerId: row.containerId, onHand: row.onHand,
      usable: row.usable, unit: report.unit, locationPath: row.locationPath,
    }));
  }

  async stockReport(materialId: string) {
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
