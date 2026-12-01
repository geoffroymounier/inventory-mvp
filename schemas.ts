import { z } from 'zod';

// One definition of the command rules, shared by the JSON interface and the service.
export const identifier = z.string().regex(/\S/, 'Expected a non-empty ID');
export const quantity = z.number().int().positive();
export const action = z.object({ id: identifier, actor: identifier });

export const consumption = action.extend({
  lotId: identifier,
  sourceContainerId: identifier,
  quantity,
});
export const transfer = consumption.extend({ destinationContainerId: identifier }).refine(
  input => input.sourceContainerId !== input.destinationContainerId,
  { message: 'Choose distinct source and destination containers' },
);
export const move = action.extend({ containerId: identifier, destinationContainerId: identifier }).refine(
  input => input.containerId !== input.destinationContainerId,
  { message: 'Choose distinct source and destination containers' },
);
export const declaration = z.object({
  containerId: identifier,
  runId: identifier.optional(),
  experimentId: identifier.optional(),
}).refine(
  input => (input.runId !== undefined) !== (input.experimentId !== undefined),
  { message: 'Pass exactly one of runId or experimentId' },
);
export const runFinish = z.object({ runId: identifier });
export const name = z.string().regex(/\S/, 'Expected a non-empty name');
export const experimentCreate = z.object({ experimentId: identifier, name });
export const runStart = z.object({ runId: identifier, experimentId: identifier, name, dependsOn: z.array(identifier).optional() });
export const targetStatus = z.enum(['running', 'finished', 'aborted']);
export const statusChange = z.object({ experimentId: identifier, status: targetStatus });

export type Action = z.infer<typeof action>;
export type Consumption = z.infer<typeof consumption>;
export type Transfer = z.infer<typeof transfer>;
export type Move = z.infer<typeof move>;
export type Declaration = z.infer<typeof declaration>;
export type RunFinish = z.infer<typeof runFinish>;
export type ExperimentCreate = z.infer<typeof experimentCreate>;
export type RunStart = z.infer<typeof runStart>;
export type StatusChange = z.infer<typeof statusChange>;
