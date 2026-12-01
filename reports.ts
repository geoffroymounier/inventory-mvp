import { InventoryError, type Database, locationPath, readAncestry, utcTimestamp } from './database.ts';

// Inventory read side: current location and stock, with usability from QC and lot expiry.
// Questions about the experiment aggregate (its runs and declarations) belong to
// experiments.ts; this class knows materials, lots and containers only.
export class InventoryReports {
  private db: Database['client'];
  constructor(database: Database) { this.db = database.client; }

  // Show where a container sits, from the outermost location down to it.
  async location(container: string) {
    const parents = await readAncestry(this.db, [container], utcTimestamp());
    if (!parents.has(container)) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId: container });
    return locationPath(parents, container);
  }

  // Answer "how much of this material is usable, and where is it?" per position.
  async stock(materialId: string) {
    const report = await this.stockReport(materialId);
    return report.positions.map(row => ({
      lotId: row.lotId, containerId: row.containerId, onHand: row.onHand,
      usable: row.usable, unit: report.unit, locationPath: row.locationPath,
    }));
  }

  // Compute the full stock picture for a material, with totals and usability per position.
  async stockReport(materialId: string) {
    return this.db.$transaction(async tx => {
      const material = await tx.material.findUnique({
        where: { id: materialId }, select: { unit: true, requiresQc: true },
      });
      if (!material) throw new InventoryError('UNKNOWN_MATERIAL', 'Unknown material', { materialId });
      const now = utcTimestamp();
      const lots = await tx.lot.findMany({ where: { materialId }, select: { id: true, expiresAt: true } });
      const byId = new Map(lots.map(lot => [lot.id, lot]));
      // One window query for the latest effective QC outcome of every lot of this material.
      const decisions = await tx.$queryRaw<{ lotId: string; outcome: string }[]>`
        SELECT lotId, outcome FROM (
          SELECT q.lot_id AS "lotId", q.outcome AS "outcome",
            row_number() OVER (PARTITION BY q.lot_id ORDER BY e.occurred_at DESC, e.event_order DESC) AS rn
          FROM qc_decision q JOIN inventory_event e ON e.id = q.event_id
          WHERE e.occurred_at <= ${now}
            AND q.lot_id IN (SELECT id FROM lot WHERE material_id = ${materialId})
        ) WHERE rn = 1
      `;
      const outcomes = new Map(decisions.map(row => [row.lotId, row.outcome]));
      const balances = await tx.stockBalance.findMany({
        where: { lotId: { in: [...byId.keys()] }, quantity: { gt: 0 } },
        orderBy: [{ lotId: 'asc' }, { containerId: 'asc' }],
      });
      const parents = await readAncestry(tx, [...new Set(balances.map(balance => balance.containerId))], now);
      const positions = balances.map(balance => {
        const lot = byId.get(balance.lotId)!;
        const outcome = outcomes.get(lot.id) ?? (material.requiresQc ? 'pending' : 'passed');
        const usable = outcome === 'passed' && (lot.expiresAt === null || lot.expiresAt > now);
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
