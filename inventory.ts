import { type Database } from './database.ts';
import { Experiments } from './experiments.ts';
import { InventoryOperations } from './operations.ts';
import { InventoryReports } from './reports.ts';
import type { Consumption, Declaration, ExperimentCreate, Move, RunFinish, RunStart, StatusChange, Transfer } from './schemas.ts';
export { openDatabase, initializeExample, InventoryError } from './database.ts';

// Facade composing the write, read and experiment sides; the public interface is unchanged.
export class InventoryService {
  private operations: InventoryOperations;
  private reports: InventoryReports;
  private experiments: Experiments;
  constructor(database: Database) {
    this.operations = new InventoryOperations(database);
    this.reports = new InventoryReports(database);
    this.experiments = new Experiments(database);
  }

  transfer(input: Transfer) { return this.operations.transfer(input); }
  consume(input: Consumption) { return this.operations.consume(input); }
  move(input: Move) { return this.operations.move(input); }

  createExperiment(input: ExperimentCreate) { return this.experiments.createExperiment(input); }
  startRun(input: RunStart) { return this.experiments.startRun(input); }
  changeStatus(input: StatusChange) { return this.experiments.changeStatus(input); }
  declare(input: Declaration) { return this.experiments.declare(input); }
  finish(input: RunFinish) { return this.experiments.finish(input); }
  experimentRuns(experimentId: string) { return this.experiments.getSteps(experimentId); }

  location(container: string) { return this.reports.location(container); }
  stock(materialId: string) { return this.reports.stock(materialId); }
  stockReport(materialId: string) { return this.reports.stockReport(materialId); }
}
