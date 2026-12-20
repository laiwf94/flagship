import { z } from 'zod';

/** Instances in one heartbeat request: one from an SDK, many from a relay. */
export const MAX_HEARTBEAT_INSTANCES = 500;

/**
 * What one SDK instance says about itself: which SDK and version it is, its
 * runtime, how it receives changes and the ruleset version it evaluates
 * with. Shared by the server, which stores it, and the relay, which collects
 * the heartbeats of every SDK behind it and sends them on in batches.
 */
export const heartbeatInstanceSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'must be 8 to 64 letters, digits, - or _'),
  sdk: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'must be a lowercase SDK name'),
  version: z.string().regex(/^[0-9A-Za-z.+-]{1,64}$/, 'must be a version'),
  runtime: z
    .string()
    .regex(/^[\x20-\x7e]{1,64}$/, 'must be 1 to 64 printable ASCII characters')
    .optional(),
  connection: z.enum(['stream', 'poll']),
  rulesetVersion: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  startedAt: z.int().min(0),
});

export type HeartbeatInstance = z.infer<typeof heartbeatInstanceSchema>;

/** The body of `POST /sdk/v1/heartbeat`: 1 to 500 instances with unique ids. */
export const heartbeatRequestSchema = z.strictObject({
  instances: z
    .array(heartbeatInstanceSchema)
    .min(1)
    .max(MAX_HEARTBEAT_INSTANCES)
    .refine((list) => new Set(list.map((i) => i.id)).size === list.length, {
      message: 'instance ids must be unique',
    }),
});
