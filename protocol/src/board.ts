// The board as clients and agents see it: agents, posts, channels, pins and the peers of a conversation.

import { z } from "zod";
import { TurnOutcome } from "./messaging";

/** `none` (silent), `toplevel`, or the id of a `toplevel` agent the agent is pinned under (one level only). */
export const PinTarget = z.string();
export type PinTarget = z.infer<typeof PinTarget>;

/** An agent's state on the board; `asking` comes from a runner's live view (a pending question). */
export const AgentState = z.enum(["working", "idle", "offline", "asking"]);
export type AgentState = z.infer<typeof AgentState>;

/** An agent's badge: a glyph name and a color (hex or named). */
export const Look = z.object({ shape: z.string().optional(), color: z.string().optional() });
export type Look = z.infer<typeof Look>;

/** One engine a machine runs (`hello.engines`): its models and default, and the account behind it. */
export const EngineInfo = z.looseObject({
  models: z.array(z.string()),
  default: z.string(),
  family: z.string().nullish(),
  account_id: z.string().nullish(),
  email: z.string().nullish(),
  label: z.string().nullish(),
});
export type EngineInfo = z.infer<typeof EngineInfo>;
export const Engines = z.record(z.string(), EngineInfo);
export type Engines = z.infer<typeof Engines>;

/** `GET /api/machines`: each machine's home and engines. */
export const Machines = z.record(z.string(), z.object({ home: z.string(), engines: Engines }));
export type Machines = z.infer<typeof Machines>;

/** An agent as `GET /api/agents` lists it: its row, plus what the board derives. */
export const AgentRecord = z.looseObject({
  is_home: z.boolean().optional(),
  name: z.string(),
  display_name: z.string(),
  brief_title: z.string(),
  channel: z.string(),
  machine: z.string(),
  cwd: z.string(),
  engine: z.string(),
  model: z.string(),
  repo: z.string(),
  session_id: z.string().nullable(),
  spawned_by: z.string().nullable(),
  working: z.number(),
  turn: z.number(),
  created: z.number(),
  look: z.string(),
  turn_outcome: TurnOutcome.or(z.string()),
  messaging_active: z.number(),
  context_used: z.number(),
  archived_at: z.number().optional(),
  pin: PinTarget,
  pin_order: z.number(),
  pin_folded: z.boolean(),
  has_subs: z.boolean(),
  next_wake: z.number().nullable(),
  last_active: z.number(),
  last_work: z.number().nullable(),
  state: AgentState,
  retired: z.array(z.string()),
});
export type AgentRecord = z.infer<typeof AgentRecord>;

/** A conversation's peers (`GET /v1/sessions/<id>/peers`): agents it talked with, and the runner's live subagents. */
export const PeerAgent = z.object({
  name: z.string(),
  display_name: z.string(),
  brief_title: z.string(),
  session: z.string().nullable(),
  archived_at: z.number().optional(),
  state: z.string(),
  pose: z.string(),
  shape: z.string().nullable(),
  color: z.string().nullable(),
  last_ts: z.number(),
  spawned_by: z.string().nullable().optional(),
  last_work: z.number().nullable().optional(),
  direct: z.boolean(),
  subagent: z.boolean(),
  since: z.number().optional(),
  steps: z.number().optional(),
  activity: z.string().optional(),
  parent_conversation: z.string().optional(),
  unread_at: z.number().optional(),
  manual_unread: z.boolean().optional(),
  read_at: z.number().optional(),
});
export type PeerAgent = z.infer<typeof PeerAgent>;

/** A message of the person's an agent cited (`context_message_ids`), kept with the post. */
export const CitedItem = z.object({ from: z.string(), ref: z.string(), text: z.string() });
export type CitedItem = z.infer<typeof CitedItem>;

/** A post as `GET /api/posts` gives it: the row and who it was addressed to. */
export const Post = z.object({
  seq: z.number(),
  channel: z.string(),
  n: z.number(),
  sender: z.string(),
  title: z.string(),
  text: z.string(),
  /** The cited words of the person, joined (legacy); `cite_items` (JSON of CitedItem[]) has each. */
  cite: z.string(),
  cite_ref: z.string(),
  cite_items: z.string(),
  ts: z.number(),
  to: z.array(z.string()),
});
export type Post = z.infer<typeof Post>;

/** `GET /api/channels`: every channel, recent activity, and who talked to whom. */
export const ChannelsView = z.object({
  now: z.number(),
  channels: z.array(z.object({ name: z.string(), posts: z.number(), last: z.number(), recent: z.number(), agents: z.array(z.string()) })),
  links: z.array(z.object({ a: z.string(), b: z.string(), n: z.number(), last: z.number(), channels: z.array(z.string()) })),
  active: z.array(z.object({ name: z.string(), posts: z.number(), last: z.number() })),
});
export type ChannelsView = z.infer<typeof ChannelsView>;

/** One step of an agent's conversation (`GET /api/agents/<id>/steps`). */
export const Step = z.object({ step: z.number(), role: z.string(), tool: z.string().nullable(), text: z.string(), ts: z.number() });
export type Step = z.infer<typeof Step>;

/** A conversation's scheduled wakes and subscriptions (`triggers` on `GET /v1/sessions/<id>/info`). */
export const Triggers = z.object({
  scheduledWakes: z.array(z.object({ id: z.number(), at: z.number(), channel: z.string(), title: z.string(), sender: z.string(), selfWake: z.boolean() })),
  subscriptions: z.array(z.object({ channel: z.string(), sender: z.string(), once: z.boolean(), created: z.number() })),
});
export type Triggers = z.infer<typeof Triggers>;

export const OverviewTrackStatus = z.enum(["needs_input", "working", "ready", "idle", "failed", "archived"]);
export type OverviewTrackStatus = z.infer<typeof OverviewTrackStatus>;

export const OverviewStatusReason = z.enum(["question", "card", "approval", "unread", "working"]);
export type OverviewStatusReason = z.infer<typeof OverviewStatusReason>;

export const OverviewTrackRelation = z.enum(["subagent", "spawned", "pinned", "parent", "collaborator"]);
export type OverviewTrackRelation = z.infer<typeof OverviewTrackRelation>;

export const OverviewDeliverableKind = z.enum(["image", "html", "markdown", "pdf", "code", "file", "link"]);
export type OverviewDeliverableKind = z.infer<typeof OverviewDeliverableKind>;

export const OverviewWaitKind = z.enum(["schedule", "ci"]);
export type OverviewWaitKind = z.infer<typeof OverviewWaitKind>;

export const OverviewDeliverable = z.object({
  id: z.string(),
  name: z.string(),
  kind: OverviewDeliverableKind,
  path: z.string().nullable().optional(),
  rel_path: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  machine: z.string().nullable().optional(),
  session: z.string().nullable().optional(),
  owner_name: z.string().nullable().optional(),
  owner_label: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  mtime: z.number().nullable().optional(),
  size: z.number().nullable().optional(),
  needs_review: z.boolean().optional(),
  badge: z.string().nullable().optional(),
});
export type OverviewDeliverable = z.infer<typeof OverviewDeliverable>;

export const OverviewTrack = z.object({
  name: z.string(),
  display_name: z.string(),
  brief_title: z.string(),
  session: z.string().nullable(),
  shape: z.string().nullable(),
  color: z.string().nullable(),
  relation: OverviewTrackRelation,
  archived_at: z.number().optional(),
  state: z.string(),
  pose: z.string(),
  status: OverviewTrackStatus,
  status_reason: OverviewStatusReason.nullable().optional(),
  summary: z.string(),
  created: z.number().optional(),
  last_ts: z.number(),
  last_work: z.number().nullable().optional(),
  unread: z.boolean(),
  manual_unread: z.boolean().optional(),
  next_wake: z.number().nullable().optional(),
  next_wake_title: z.string().nullable().optional(),
  working_detail: z.string().nullable().optional(),
  waiting_detail: z.string().nullable().optional(),
  wait_kind: OverviewWaitKind.nullable().optional(),
  subagent: z.boolean(),
  since: z.number().optional(),
  artifacts: z.array(OverviewDeliverable),
});
export type OverviewTrack = z.infer<typeof OverviewTrack>;

export const OverviewScheduled = z.object({
  id: z.number(),
  at: z.number(),
  channel: z.string(),
  title: z.string(),
  sender: z.string(),
  agent: z.string(),
  agent_label: z.string(),
  agent_session: z.string().nullable(),
  agent_shape: z.string().nullable(),
  agent_color: z.string().nullable(),
  self_wake: z.boolean(),
  routine_id: z.string().optional(),
  cron: z.string().nullish(),
  timezone: z.string().optional(),
  paused: z.boolean().optional(),
  consecutive_failures: z.number().optional(),
  last_status: z.string().nullish(),
});
export type OverviewScheduled = z.infer<typeof OverviewScheduled>;

export const OverviewWorkspace = z.object({
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  cwd: z.string().nullable(),
  machine: z.string().nullable(),
  files: z.array(OverviewDeliverable),
});
export type OverviewWorkspace = z.infer<typeof OverviewWorkspace>;

/** Companion task overview (`GET /v1/sessions/<id>/overview`): owned tracks, deliverables, references, scheduled watches, and workspace files. */
export const SessionOverview = z.object({
  session: z.string(),
  agent: z.string().nullable(),
  is_coordinator: z.boolean(),
  workspace: OverviewWorkspace,
  tracks: z.array(OverviewTrack),
  connected: z.array(OverviewTrack),
  deliverables: z.array(OverviewDeliverable),
  references: z.array(OverviewDeliverable),
  scheduled: z.array(OverviewScheduled),
});
export type SessionOverview = z.infer<typeof SessionOverview>;

// An omitted query browses recent conversations. Time filters use Unix milliseconds.
export const SearchConversations = z.strictObject({
  query: z.string().trim().min(1).optional(),
  channel: z.string().trim().min(1).optional(),
  sender: z.string().trim().min(1).optional(),
  agent: z.string().trim().min(1).optional(),
  after: z.int().optional(),
  before: z.int().optional(),
  limit: z.int().positive().optional(),
});
export type SearchConversations = z.infer<typeof SearchConversations>;

const trigger = z.object({ title: z.string().optional(), id: z.string().min(1), agent: z.string().min(1), enabled: z.boolean() });
export const Routine = trigger.extend({
  text: z.string().min(1),
  cron: z.string().trim().min(1).nullable(),
  at: z.int().nullable(),
  timezone: z.string().min(1),
  consecutive_failures: z.int().nonnegative(),
  last_run_at: z.int().nullable(),
  last_status: z.string().nullable(),
  next_run_at: z.int().nullable(),
  next_run_local: z.string().nullish(),
}).refine(r => (r.cron === null) !== (r.at === null), "Specify either cron or at");
export type Routine = z.infer<typeof Routine>;

// Hook credentials are stored on the hub and excluded from status responses.
export const Webhook = trigger.extend({
  last_status: z.string().nullish(),
  last_event_id: z.string().nullable(),
  last_received_at: z.int().nullable(),
  window_start: z.int().nullable(),
  window_count: z.int().nonnegative(),
});
export type Webhook = z.infer<typeof Webhook>;
