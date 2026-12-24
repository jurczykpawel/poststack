import { z } from "zod";

const step = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), content: z.string().min(1).max(2000) }).strict(),
  // Capped at 2 weeks: an unbounded delay parks next_step_at effectively forever.
  z.object({ type: z.literal("delay"), delay_minutes: z.number().int().min(1).max(20160) }).strict(),
]);
const steps = z.array(step).min(1).max(50);
const name = z.string().min(1).max(100);
const description = z.string().max(500);

export const sequenceCreateBody = z.object({ name, description: description.optional(), steps }).strict();

export const sequencePatchBody = z.object({
  name: name.optional(),
  description: description.nullable().optional(),
  status: z.enum(["draft", "active", "archived"]).optional(),
  steps: steps.optional(),
}).strict();

export const sequenceEnrollBody = z.object({ contact_id: z.string().uuid(), channel_id: z.string().uuid() }).strict();

export const sequenceFieldHints = {
  delayMinutes: 'Use delay_minutes, in a separate step of type "delay".',
  text: "Use content.",
};
