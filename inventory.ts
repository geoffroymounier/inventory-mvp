import { type Database } from './database.ts';
import { InventoryOperations } from './operations.ts';
import { InventoryReports } from './reports.ts';
import type { Consumption, Move, Transfer } from './schemas.ts';
export { openDatabase, initializeExample, InventoryError } from './database.ts';

// Facade composing the write and read sides; the public interface is unchanged.
export class InventoryService {
  private operations: InventoryOperations;
  private reports: InventoryReports;
  constructor(database: Database) {
    this.operations = new InventoryOperations(database);
    this.reports = new InventoryReports(database);
  }

  transfer(input: Transfer) { return this.operations.transfer(input); }
  consume(input: Consumption) { return this.operations.consume(input); }
  move(input: Move) { return this.operations.move(input); }

  location(container: string) { return this.reports.location(container); }
  stock(materialId: string) { return this.reports.stock(materialId); }
  stockReport(materialId: string) { return this.reports.stockReport(materialId); }
}
