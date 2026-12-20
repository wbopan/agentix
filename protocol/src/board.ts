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
