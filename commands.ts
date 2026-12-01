import { z } from 'zod';
import { action, identifier, name, quantity, targetStatus } from './schemas.ts';

const withdrawal = action.extend({
  lot: identifier,
  source: identifier,
  quantity,
});

export const commandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('experiment'), id: identifier, name }).describe('Create an experiment; it starts as planned.'),
  z.object({ kind: z.literal('run'), id: identifier, experiment: identifier, name, dependsOn: z.array(identifier).optional() }).describe('Start a step run in a running experiment; it cannot start until every run in dependsOn is finished.'),
  z.object({ kind: z.literal('status'), experiment: identifier, status: targetStatus }).describe('Change experiment status. Finishing or aborting closes every active run and releases its vessels; a finished experiment can be reopened as running.'),
  withdrawal.extend({ kind: z.literal('transfer'), destination: identifier }).describe('Transfer a quantity of one lot between two declared vessels of the same experiment. The destination vessel determines the run.'),
  withdrawal.extend({ kind: z.literal('consume') }).describe('Record material used up from a container.'),
  action.extend({ kind: z.literal('move'), container: identifier, destination: identifier }).describe('Move a declared container under a new parent. Its contents travel with it and all quantities stay the same.'),
  z.object({ kind: z.literal('declare'), container: identifier, run: identifier.optional(), experiment: identifier.optional() }).describe('Declare a vessel for a step run, or for an experiment (its earliest active run); actions touching it infer that experiment.'),
  z.object({ kind: z.literal('finish'), run: identifier }).describe('Finish a step run, releasing its declared vessels for other experiments.'),
]).refine(command => command.kind !== 'transfer' || command.source !== command.destination, {
  message: 'Choose distinct source and destination containers',
}).refine(command => command.kind !== 'declare' || ((command.run !== undefined) !== (command.experiment !== undefined)), {
  message: 'Declare takes exactly one of run or experiment',
});

type Command = z.infer<typeof commandSchema>;

export function describeCommands() {
  return {
    demo: { usage: 'demo', description: 'Run the example in a disposable database.' },
    init: { usage: 'init DB', description: 'Initialize a new example database with X8 running and T1 and T2 declared for S3.' },
    stock: { usage: 'stock DB MATERIAL', description: 'On-hand and usable amounts by position. Usable accounts for QC and lot expiry. Reservations belong to the planner.' },
    location: { usage: 'location DB CONTAINER', description: 'Current containment path, root first.' },
    runs: { usage: 'runs DB EXPERIMENT', description: 'Status, step runs, declared vessels and linked events of an experiment; orderedSteps lists the runs in dependency order.' },
    execute: {
      usage: 'execute DB (read one JSON object from stdin)',
      inputSchema: z.toJSONSchema(commandSchema, { io: 'input' }),
      eventIds: 'One ID per physical action. After an uncertain outcome, reconcile the original ID before submitting again.',
      exampleSetup: 'Examples run in order against a newly initialized example database.',
      examples: [
        { kind: 'finish', run: 'S3' },
        { kind: 'experiment', id: 'X9', name: 'Follow-up assay' },
        { kind: 'status', experiment: 'X9', status: 'running' },
        { kind: 'run', id: 'S9', experiment: 'X9', name: 'Assay' },
        { kind: 'declare', container: 'T1', run: 'S9' },
        { kind: 'declare', container: 'T2', experiment: 'X9' },
        { kind: 'transfer', id: 'E2', actor: 'Sam', lot: 'L42', source: 'T1', destination: 'T2', quantity: 30 },
        { kind: 'move', id: 'E3', actor: 'Sam', container: 'T2', destination: 'I2' },
        { kind: 'consume', id: 'E4', actor: 'Sam', lot: 'L42', source: 'T2', quantity: 5 },
        { kind: 'status', experiment: 'X9', status: 'finished' },
      ] satisfies Command[],
    },
  };
}
