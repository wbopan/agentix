// Conversations as the app lists and opens them. The runner writes most of these fields; the hub adds the board's pin
// tree and stitches recycled predecessors into one transcript. Objects are loose: a newer runner may add fields.

import { z } from "zod";
import { PinTarget } from "./board";

/** One row of the sidebar (`GET /v1/sessions`). */
export const SessionSummary = z.looseObject({
  is_home: z.boolean().optional(),
  id: z.string(),
  title: z.string(),
  cwd: z.string(),
  source: z.string(),
  account: z.string().nullable().optional(),
  working: z.boolean(),
  pose: z.string(),
  waiting_on_you: z.boolean(),
  updated: z.number(),
  sort_at: z.number(),
  unread_at: z.number(),
  manual_unread: z.boolean().optional(),
  read_at: z.number(),
  preview: z.string(),
  model: z.string().nullable(),
  shape: z.string().nullable(),
  color: z.string().nullable(),
  pin: PinTarget,
  /** Notification eligibility when the real parent is unavailable in the sidebar. */
  pin_host_notifiable: z.boolean().optional(),
  pin_order: z.number(),
  pin_folded: z.boolean(),
  has_subs: z.boolean(),
  next_wake: z.number().nullable(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

/** The pin tree: top-level pins in order, each with its children. */
export const PinTree = z.object({
  toplevel: z.array(z.object({
    agent: z.string(),
    session: z.string(),
    pin_order: z.number(),
    pin_folded: z.boolean(),
    children: z.array(z.object({ agent: z.string(), session: z.string(), pin_order: z.number() })),
  })),
});
export type PinTree = z.infer<typeof PinTree>;

/** `GET /v1/sessions`: the list at stream number `seq` of log `boot` (resume `/v1/events` from there). */
export const SessionList = z.object({
  archived_sessions: z.array(z.string()).optional(),
  home_agent: z.string().optional(),
  boot: z.string(),
  seq: z.number(),
  sessions: z.array(SessionSummary),
  pins: PinTree,
  /** Agent id by conversation id. */
  agents: z.record(z.string(), z.string()),
  appPrefs: z.record(z.string(), z.unknown()),
});
export type SessionList = z.infer<typeof SessionList>;

/** Opt-in directory validation. On a match, both directory fields come from the requesting snapshot. */
export const ValidatedSessionList = SessionList.omit({ agents: true, archived_sessions: true }).extend({
  directory_version: z.string(),
  agents: SessionList.shape.agents.optional(),
  archived_sessions: SessionList.shape.archived_sessions,
}).refine(row => (row.agents === undefined) === (row.archived_sessions === undefined));

/** A transcript item. `id` of a stitched predecessor's item is `sh~<prevSid>~<origId>`; `ord` orders across generations. */
export const SessionItem = z.looseObject({
  id: z.string(),
  ord: z.number().optional(),
  kind: z.string(),
  ts: z.number().optional(),
  text: z.string().optional(),
  live: z.boolean().optional(),
});
export type SessionItem = z.infer<typeof SessionItem>;

/** The divider the hub puts between stitched generations of one agent's conversation. */
export const BoundaryEvent = z.object({
  id: z.string(),
  ord: z.number(),
  kind: z.literal("event"),
  event: z.enum(["recycled", "moved"]),
  ts: z.number(),
  text: z.string(),
  meta: z.record(z.string(), z.string()),
});
export type BoundaryEvent = z.infer<typeof BoundaryEvent>;

/** `GET /v1/sessions/<id>[?limit=&before=]`: a page of a conversation, newest last. */
export const SessionPage = z.looseObject({
  boot: z.string(),
  seq: z.number(),
  has_older: z.boolean().optional(),
  oldest_id: z.string().nullable().optional(),
  session: z.looseObject({
    id: z.string(),
    title: z.string().optional(),
    working: z.boolean().optional(),
    manual_unread: z.boolean().optional(),
    items: z.array(SessionItem),
  }),
});
export type SessionPage = z.infer<typeof SessionPage>;

/** `POST /v1/sessions/<id>/recycle` and a recycled `POST .../messages`: where the conversation went. */
export const RecycleResult = z.looseObject({
  ok: z.literal(true),
  recycled_to: z.string(),
  agent: z.string(),
  already_recycled: z.boolean().optional(),
  session: z.record(z.string(), z.unknown()).optional(),
  item: z.record(z.string(), z.unknown()).optional(),
});
export type RecycleResult = z.infer<typeof RecycleResult>;
