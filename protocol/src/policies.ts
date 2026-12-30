import { z } from "zod";

const integer = (min: number, max: number) => z.int().min(min).max(max);
const compact = integer(100_000, 2_000_000);
const model = z.string().max(160).regex(/^[\w][\w.:/+\-]*(?:@(?:low|medium|high|xhigh|max|ultra|persistent))?$/);

/** A complete replacement of the overrides. Missing keys inherit deployment defaults. */
export const PoliciesConfig = z.strictObject({
  recycleEnabled: z.boolean(),
  recycleIdleMinutes: integer(1, 43200),
  recycleTokens: integer(1000, 2_000_000),
  compactTokens: compact,
  agyCompactEnabled: z.boolean(),
  agyReviewPermissions: z.boolean(),
  agyCompactTokens: compact,
  claudeCompactTokens: compact,
  codexCompactTokens: compact,
  claudeDefaultModel: model.refine(id => !/^default(?:@|$)/.test(id)
    && !/@(?:max|ultra|persistent)$/.test(id) && !/(?:haiku|^claude-opus-5)@/i.test(id), "Invalid Claude model or effort"),
  codexDefaultModel: model,
  claudeMode: z.enum(["default", "acceptEdits", "auto", "plan", "bypassPermissions"]),
  codexMode: z.enum(["read-only", "workspace-write", "agent", "agent-full-access"]),
  claudeThinkingDisplay: z.enum(["summarized", "omitted"]),
  claudeGateways: z.record(z.string().regex(/^claude-[a-zA-Z0-9._-]{1,90}$/),
    z.strictObject({
      model: z.string().max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9.:_+/-]*$/).optional(),
      context: integer(100_000, 2_000_000).optional(),
    })).refine(v => Object.keys(v).length <= 64),
  gatewayPlugins: z.array(z.string().regex(/^[a-z0-9._-]{1,64}$/)).max(100),
  codexFilterMcpConflicts: z.boolean(),
  claudeDialogMinutes: integer(1, 1440),
  codexProjectDocBytes: integer(1024, 1_048_576),
  codexRefreshHours: integer(1, 24),
  codexCooldownSeconds: integer(30, 3600),
  autoResumeMax: integer(0, 10),
  progressNudge: z.enum(["off", "active", "standard", "relaxed"]),
  maxBubbles: integer(1, 6),
  replyGateMax: integer(0, 5),
  holdingQuietMinutes: integer(1, 60),
  holdingMaxMinutes: integer(1, 1440),
  subscriptionWakeLimit: integer(1, 100),
  autoAttach: z.boolean(),
  overviewExpiryHours: integer(1, 720),
  notificationDelaySeconds: integer(0, 299),
  notifyChildren: z.boolean(),
  timeSensitiveQuestions: z.boolean(),
  asrHotwords: z.array(z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u)).max(100),
  asrDynamic: z.boolean(),
  memoryWatcherEnabled: z.boolean(),
  memoryBatchSize: integer(1, 100),
  memoryQuietMinutes: integer(1, 1440),
  worktreeDays: integer(1, 365),
  dependencyHours: integer(1, 8760),
  diskHighPercent: integer(50, 100),
  uploadDays: integer(1, 365),
  pluginCheckMinutes: integer(5, 1440),
}).partial().refine(p => (p.holdingQuietMinutes ?? 1) <= (p.holdingMaxMinutes ?? 10),
  "holdingQuietMinutes must not exceed holdingMaxMinutes");

export type PoliciesConfig = z.infer<typeof PoliciesConfig>;

// Retain explicit per-engine and cleanup overrides even when they happen to match
// one machine's defaults. They override inherited or deployment-specific values.
export const policyDefaults = {
  recycleEnabled: true, recycleIdleMinutes: 60, recycleTokens: 180_000,
  compactTokens: 500_000, agyCompactEnabled: true, agyReviewPermissions: false,
  claudeMode: "bypassPermissions", codexMode: "agent-full-access", claudeDialogMinutes: 30,
  claudeThinkingDisplay: "summarized", codexFilterMcpConflicts: false,
  codexRefreshHours: 6, codexCooldownSeconds: 120,
  progressNudge: "standard", autoResumeMax: 2, maxBubbles: 4, replyGateMax: 2, holdingQuietMinutes: 1,
  holdingMaxMinutes: 10, subscriptionWakeLimit: 8, autoAttach: true,
  overviewExpiryHours: 24, notificationDelaySeconds: 90, notifyChildren: true,
  timeSensitiveQuestions: true, asrHotwords: [] as string[], asrDynamic: true,
  memoryWatcherEnabled: true, memoryBatchSize: 10, memoryQuietMinutes: 12,
  dependencyHours: 12, diskHighPercent: 75, uploadDays: 7, pluginCheckMinutes: 30,
} satisfies PoliciesConfig;

export type EffectivePolicies = PoliciesConfig & { [K in keyof typeof policyDefaults]-?: NonNullable<PoliciesConfig[K]> };
