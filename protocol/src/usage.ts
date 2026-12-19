// Settings > Usage: each engine account's limits, merged across machines by the hub.

import { z } from "zod";

export const UsageLimit = z.looseObject({
  id: z.string(),
  title: z.string(),
  /** Percent left. */
  remaining: z.number(),
  /** When it resets (Unix seconds). */
  reset: z.number().nullable().optional(),
  key: z.boolean(),
  disabled: z.boolean().optional(),
});
export type UsageLimit = z.infer<typeof UsageLimit>;

export const UsageAccount = z.looseObject({
  name: z.string(),
  /** Canonical account id from the runner's registry (`agy:alice`, `claude:alice-work`). */
  account_id: z.string().nullable().optional(),
  /** The engine slot on the runner (`antigravity-2`, `claude-code`). */
  slot: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  plan: z.string().nullable().optional(),
  limits: z.array(UsageLimit),
  note: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  updated: z.number().optional(),
  /** A sleeping machine's last snapshot, kept up to 24 h. */
  stale: z.boolean().optional(),
});
export type UsageAccount = z.infer<typeof UsageAccount>;

/** `GET /v1/usage`. */
export const UsagePayload = z.object({ accounts: z.array(UsageAccount) });
export type UsagePayload = z.infer<typeof UsagePayload>;
