import type { Prisma } from '@prisma/client';
import { InventoryError, type Database, utcTimestamp } from './database.ts';
import { declaration, experimentCreate, runFinish, runStart, statusChange } from './schemas.ts';
import type { Declaration, ExperimentCreate, RunFinish, RunStart, StatusChange } from './schemas.ts';

type Transaction = Prisma.TransactionClient;

// Experiment bookkeeping: experiments and their runs are created here, statuses gate the
// lifecycle, vessels are declared for runs or experiments, actions infer their
// experiment from those declarations, and finishing releases the vessels. The aggregate
// answers its own queries: getSteps reports an experiment's runs, vessels and events.
export class Experiments {
  private db: Database['client'];
  constructor(database: Database) { this.db = database.client; }

  // Register a new experiment in the planned state.
  async createExperiment(input: ExperimentCreate) {
    const request = experimentCreate.parse(input);
    const { experimentId, name } = request;
    return this.db.$transaction(async tx => {
      const existing = await tx.experiment.findUnique({ where: { id: experimentId }, select: { id: true } });
      if (existing) throw new InventoryError('DUPLICATE_EXPERIMENT_ID', 'Experiment ID already recorded', { experimentId });
      await tx.experiment.create({ data: { id: experimentId, name } });
      return { experimentId, name, status: 'planned' as const };
    });
  }

  // Open a new step run on a running experiment, once its required runs are finished.
  async startRun(input: RunStart) {
    const request = runStart.parse(input);
    const { runId, experimentId, name, dependsOn } = request;
    return this.db.$transaction(async tx => {
      const experiment = await tx.experiment.findUnique({ where: { id: experimentId }, select: { status: true } });
      if (!experiment) throw new InventoryError('UNKNOWN_EXPERIMENT', 'Unknown experiment', { experimentId });
      if (experiment.status !== 'running') throw new InventoryError('EXPERIMENT_NOT_RUNNING', 'Experiment is not running', { experimentId });
      const existing = await tx.stepRun.findUnique({ where: { id: runId }, select: { id: true } });
      if (existing) throw new InventoryError('DUPLICATE_RUN_ID', 'Step run ID already recorded', { runId });
      const requiredIds = [...new Set(dependsOn ?? [])];
      if (requiredIds.length > 0) {
        const required = await tx.stepRun.findMany({
          where: { id: { in: requiredIds }, experimentId },
          select: { id: true, finishedAt: true },
        });
        const known = new Set(required.map(row => row.id));
        const missing = requiredIds.find(id => !known.has(id));
        if (missing !== undefined) throw new InventoryError('UNKNOWN_STEP', 'Unknown step run dependency', { stepId: missing, runId });
        const unfinished = required.filter(row => row.finishedAt === null).map(row => row.id).sort();
        if (unfinished.length > 0) throw new InventoryError('DEPENDENCY_NOT_FINISHED', 'Step run requires runs that are not finished', { runId, dependsOn: unfinished });
      }
      const startedAt = utcTimestamp();
      await tx.stepRun.create({ data: { id: runId, experimentId, name, startedAt } });
      if (requiredIds.length > 0) {
        // Cycles cannot form here: edges are added only for a brand-new run, which nothing depends on yet.
        await tx.stepRunDependency.createMany({ data: requiredIds.map(requiredId => ({ runId, requiredId })) });
      }
      return { runId, experimentId, name, startedAt };
    });
  }

  // Move an experiment to its next lifecycle state, closing active runs when it ends.
  async changeStatus(input: StatusChange) {
    const request = statusChange.parse(input);
    const { experimentId, status } = request;
    return this.db.$transaction(async tx => {
      const experiment = await tx.experiment.findUnique({ where: { id: experimentId } });
      if (!experiment) throw new InventoryError('UNKNOWN_EXPERIMENT', 'Unknown experiment', { experimentId });
      const allowed: Record<string, readonly string[]> = {
        planned: ['running', 'aborted'],
        running: ['finished', 'aborted'],
        finished: ['running'],
        aborted: [],
      };
      if (!allowed[experiment.status].includes(status)) {
        throw new InventoryError('STATUS_CONFLICT', `Cannot change experiment from ${experiment.status} to ${status}`, {
          experimentId, from: experiment.status, to: status,
        });
      }
      // Finishing or aborting closes every active run, releasing the declared vessels.
      if (status === 'finished' || status === 'aborted') {
        await tx.stepRun.updateMany({ where: { experimentId, finishedAt: null }, data: { finishedAt: utcTimestamp() } });
      }
      await tx.experiment.update({ where: { id: experimentId }, data: { status } });
      return { experimentId, status };
    });
  }

  // Tie a vessel to an active step run so actions on it know their experiment.
  async declare(input: Declaration) {
    const request = declaration.parse(input);
    const { containerId } = request;
    return this.db.$transaction(async tx => {
      const container = await tx.container.findUnique({ where: { id: containerId }, select: { id: true } });
      if (!container) throw new InventoryError('UNKNOWN_CONTAINER', 'Unknown container', { containerId });
      const run = await this.resolveTargetRun(tx, request);
      if (run.finishedAt !== null) throw new InventoryError('RUN_FINISHED', 'Step run is already finished', { runId: run.id });

      // A vessel may serve any number of runs of one experiment, but never two experiments at once.
      const holder = await tx.stepRunContainer.findFirst({
        where: { containerId, run: { finishedAt: null, experimentId: { not: run.experimentId } } },
        select: { run: { select: { experimentId: true } } },
      });
      if (holder) throw new InventoryError('CONTAINER_IN_USE', 'Container is declared for another experiment', { containerId, experimentId: holder.run.experimentId });

      await tx.stepRunContainer.upsert({
        where: { runId_containerId: { runId: run.id, containerId } },
        create: { runId: run.id, containerId },
        update: {},
      });
      return { containerId, runId: run.id, experimentId: run.experimentId };
    });
  }

  // Resolve which run a declaration claims: the named run, or the experiment's earliest active run.
  private async resolveTargetRun(tx: Transaction, request: Declaration) {
    if ('runId' in request) {
      const run = await tx.stepRun.findUnique({ where: { id: request.runId } });
      if (!run) throw new InventoryError('UNKNOWN_STEP', 'Unknown step run', { stepId: request.runId });
      return run;
    }
    const experiment = await tx.experiment.findUnique({ where: { id: request.experimentId }, select: { status: true } });
    if (!experiment) throw new InventoryError('UNKNOWN_EXPERIMENT', 'Unknown experiment', { experimentId: request.experimentId });
    if (experiment.status !== 'running') throw new InventoryError('EXPERIMENT_NOT_RUNNING', 'Experiment is not running', { experimentId: request.experimentId });
    const active = await tx.stepRun.findMany({
      where: { experimentId: request.experimentId, finishedAt: null },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      take: 1,
    });
    if (active.length === 0) throw new InventoryError('NO_ACTIVE_RUN', 'Experiment has no active step run', { experimentId: request.experimentId });
    return active[0];
  }

  // Close a step run, releasing its vessels for other experiments.
  async finish(input: RunFinish) {
    const request = runFinish.parse(input);
    const { runId } = request;
    return this.db.$transaction(async tx => {
      const run = await tx.stepRun.findUnique({ where: { id: runId } });
      if (!run) throw new InventoryError('UNKNOWN_STEP', 'Unknown step run', { stepId: runId });
      let finishedAt = run.finishedAt;
      if (finishedAt === null) {
        finishedAt = (await tx.stepRun.update({
          where: { id: runId }, data: { finishedAt: utcTimestamp() }, select: { finishedAt: true },
        })).finishedAt;
      }
      return { runId, finishedAt };
    });
  }

  // List an experiment's step runs with their vessels, events and dependency order.
  async getSteps(experimentId: string) {
    return this.db.$transaction(async tx => {
      const experiment = await tx.experiment.findUnique({ where: { id: experimentId } });
      if (!experiment) throw new InventoryError('UNKNOWN_EXPERIMENT', 'Unknown experiment', { experimentId });
      const runs = await tx.stepRun.findMany({
        where: { experimentId },
        orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
        include: {
          containers: { select: { containerId: true } },
          events: { select: { id: true } },
          dependencies: { select: { requiredId: true } },
        },
      });
      const steps = runs.map(run => ({
        id: run.id, name: run.name, startedAt: run.startedAt, finishedAt: run.finishedAt,
        dependsOn: run.dependencies.map(row => row.requiredId).sort(),
        containers: run.containers.map(row => row.containerId).sort(),
        events: run.events.map(row => row.id).sort(),
      }));
      // Topological order: a run follows every run it depends on, with start time then ID
      // breaking ties among the ready runs. The graph is acyclic, so a ready run always exists.
      const emitted = new Set<string>();
      const orderedSteps: string[] = [];
      const pending = new Map(steps.map(step => [step.id, step]));
      while (pending.size > 0) {
        const ready = [...pending.values()]
          .filter(step => step.dependsOn.every(id => emitted.has(id)))
          .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))[0];
        if (ready === undefined) break;
        pending.delete(ready.id);
        emitted.add(ready.id);
        orderedSteps.push(ready.id);
      }
      return {
        experimentId, name: experiment.name, status: experiment.status,
        runs: steps, orderedSteps,
      };
    });
  }
}
