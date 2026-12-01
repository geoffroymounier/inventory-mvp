import { z } from 'zod';

// One definition of the command rules, shared by the JSON interface and the service.
export const identifier = z.string().regex(/\S/, 'Expected a non-empty ID');
export const quantity = z.number().int().positive();
export const action = z.object({ id: identifier, actor: identifier, step: identifier.optional() });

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

export type Action = z.infer<typeof action>;
export type Consumption = z.infer<typeof consumption>;
export type Transfer = z.infer<typeof transfer>;
export type Move = z.infer<typeof move>;
