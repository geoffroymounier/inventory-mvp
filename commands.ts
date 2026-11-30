import { z } from 'zod';

const identifier = z.string().regex(/\S/, 'Expected a non-empty ID');
const action = z.object({ id: identifier, actor: identifier, step: identifier.optional() });
const withdrawal = action.extend({
  lot: identifier,
  source: identifier,
  quantity: z.number().int().positive(),
});

export const commandSchema = z.discriminatedUnion('kind', [
  withdrawal.extend({ kind: z.literal('transfer'), destination: identifier }).describe('Transfer material between distinct containers; quantity uses the material stock unit.'),
  withdrawal.extend({ kind: z.literal('consume') }).describe('Record material used up from a container.'),
  action.extend({ kind: z.literal('move'), container: identifier, destination: identifier }).describe('Relocate the whole container, carrying its contents with it.'),
]).refine(command => command.kind !== 'transfer' || command.source !== command.destination, {
  message: 'Choose distinct source and destination containers',
});

export type Action = z.infer<typeof action>;
export type Command = z.infer<typeof commandSchema>;

export function describeCommands() {
  return {
    stock: { usage: 'stock DB MATERIAL', description: 'On-hand and usable amounts by position. Usable accounts for QC and lot expiry. Reservations belong to the planner.' },
    location: { usage: 'location DB CONTAINER', description: 'Current containment path, root first.' },
    execute: {
      usage: 'execute DB (read one JSON object from stdin)',
      inputSchema: z.toJSONSchema(commandSchema, { io: 'input' }),
      examples: [
        { kind: 'move', id: 'E3', actor: 'Sam', container: 'T2', destination: 'I2' },
        { kind: 'transfer', id: 'E2', actor: 'Sam', lot: 'L42', source: 'T1', destination: 'T2', quantity: 30 },
        { kind: 'consume', id: 'E4', actor: 'Sam', lot: 'L42', source: 'T2', quantity: 5, step: 'S3' },
      ] satisfies Command[],
    },
  };
}
