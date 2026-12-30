// The runner's WebSocket to the hub (`/exec/<machine>`): JSON messages both ways, one per frame. The board's turns go
// down as `send`, the runner reports conversations' progress back; HTTP requests from the app are tunneled through
// the same socket (`http` → `http_head`, `http_body`…, `http_end`). Every message may carry `agent` (a board turn) or
// `session_id` (a conversation the runner follows); objects stay loose so an older or newer runner keeps working.

import { z } from "zod";
import { utf8Bytes } from "./messaging";
import { Engines } from "./board";

const sid = z.string();
const opt = <T extends z.ZodType>(s: T) => s.optional();
/** Who a progress message is about: a board turn's agent, or a conversation's id. */
const about = { agent: z.string().nullish(), session_id: sid.nullish() };

/** Why a turn ended: the engine's stop reason, `error`, or `cancelled`. */
export const StopReason = z.string();

// Runner → hub ----------------------------------------------------------------------------------------------------

const capability = z.union([z.number(), z.boolean()]);

export const Hello = z.looseObject({
  type: z.literal("hello"),
  home: z.string().nullish(),
  engines: Engines.nullish(),
  /** Agents with a board turn in flight on this runner. */
  busy: z.array(z.string()).nullish(),
  /** Conversations running a turn of their own (the person typed in them). */
  own: z.array(z.string()).nullish(),
  /** Conversations holding background tasks, subagents or a question (no recycle while held); absent on old runners. */
  held: z.array(z.string()).nullish(),
  always_on: z.boolean().nullish(),
  default: z.boolean().nullish(),
  on_demand: z.boolean().nullish(),
  /** Capability versions: explicit messaging, recycle, pre-recorded message ids (read with `Number()`). */
  progress: capability.nullish(),
  messaging: capability.nullish(),
  recycle: capability.nullish(),
  message_id: capability.nullish(),
});
export type Hello = z.infer<typeof Hello>;

export const EnginesChanged = z.looseObject({ type: z.literal("engines"), engines: Engines });
export const TitleChanged = z.looseObject({ type: z.literal("title"), ...about, title: z.string().nullable() });
/** Only after a names frame requests missing titles. Older hubs receive individual title updates. */
export const TITLE_BATCH_SIZE = 128;
export const Titles = z.object({
  type: z.literal("titles"),
  entries: z.array(z.tuple([sid, z.string().max(80)])).max(TITLE_BATCH_SIZE),
});
export const ModelChanged = z.looseObject({ type: z.literal("model"), ...about, model: z.string().nullable() });
export const SessionHeld = z.looseObject({ type: z.literal("session_held"), ...about, held: z.boolean() });
export const SessionContext = z.looseObject({ type: z.literal("session_context"), ...about, context_used: z.number() });
/** A conversation started a turn of its own; `adopted` marks a turn picked up after a restart (no Reply Gate). */
export const OwnTurn = z.looseObject({ type: z.literal("own_turn"), ...about, adopted: opt(z.boolean()) });
export const OwnEnd = z.looseObject({
  type: z.literal("own_end"), ...about, stop: opt(StopReason.nullable()), error: opt(z.string().nullable()), context_used: opt(z.number().nullable()),
});
/** A board turn's conversation has its id (`recycled_from`: it replaced that one). */
export const SessionStarted = z.looseObject({ type: z.literal("session"), ...about, session_id: sid, recycled_from: opt(z.string().nullable()) });
/** Optional retained preview. Engines do not always report a process exit code. */
export const ToolIO = z.object({
  input: opt(z.string().refine(s => utf8Bytes(s) <= 768)),
  exit_code: opt(z.number().int()),
  output: opt(z.string().refine(s => utf8Bytes(s) <= 2048)),
});
export type ToolIO = z.infer<typeof ToolIO>;

/** One step of a conversation: what the person, the assistant or a tool said. `key` replaces an earlier step. */
export const StepMessage = z.looseObject({
  type: z.literal("step"), ...about,
  role: z.string(),
  tool_io: opt(ToolIO),
  tool: opt(z.string().nullable()),
  text: opt(z.string().nullable()),
  key: opt(z.string().nullable()),
  message_id: opt(z.string().nullable()),
  turn_start: opt(z.boolean()),
});
export const TurnEnd = z.looseObject({
  type: z.literal("turn_end"), ...about,
  turn: z.number(),
  stop: opt(StopReason.nullable()),
  error: opt(z.string().nullable()),
  /** The input never reached the engine: the board sends it again. */
  undelivered: opt(z.boolean()),
  context_used: opt(z.number().nullable()),
});
export const HttpHead = z.looseObject({ type: z.literal("http_head"), id: z.number(), status: z.number(), headers: opt(z.record(z.string(), z.string())), z: opt(z.number()) });
export const HttpBody = z.looseObject({ type: z.literal("http_body"), id: z.number(), data: z.string(), z: opt(z.number()) });
export const HttpEnd = z.looseObject({ type: z.literal("http_end"), id: z.number(), error: opt(z.string().nullable()) });
export const WhoseAnswer = z.looseObject({
  type: z.literal("whose_answer"), id: z.number(),
  session_id: z.string().nullish(), cwd: z.string().nullish(), engine: z.string().nullish(), model: z.string().nullish(), agent: z.string().nullish(),
});
export type WhoseAnswer = z.infer<typeof WhoseAnswer>;
export const HandedOff = z.looseObject({ type: z.literal("handed_off") });

export const RunnerMessage = z.discriminatedUnion("type", [
  Hello, EnginesChanged, TitleChanged, Titles, ModelChanged, SessionHeld, SessionContext, OwnTurn, OwnEnd,
  SessionStarted, StepMessage, TurnEnd, HttpHead, HttpBody, HttpEnd, WhoseAnswer, HandedOff,
]);
export type RunnerMessage = z.infer<typeof RunnerMessage>;
export type EnginesChanged = z.infer<typeof EnginesChanged>;
export type TitleChanged = z.infer<typeof TitleChanged>;
export type ModelChanged = z.infer<typeof ModelChanged>;
export type SessionHeld = z.infer<typeof SessionHeld>;
export type SessionContext = z.infer<typeof SessionContext>;
export type OwnTurn = z.infer<typeof OwnTurn>;
export type OwnEnd = z.infer<typeof OwnEnd>;
export type SessionStarted = z.infer<typeof SessionStarted>;
export type StepMessage = z.infer<typeof StepMessage>;
export type TurnEnd = z.infer<typeof TurnEnd>;
export type HttpHead = z.infer<typeof HttpHead>;
export type HttpBody = z.infer<typeof HttpBody>;
export type HttpEnd = z.infer<typeof HttpEnd>;
export type HandedOff = z.infer<typeof HandedOff>;
/** What the board takes from a runner (everything but the tunnel's own messages). */
export type BoardMessage = Exclude<RunnerMessage, { type: "http_head" | "http_body" | "http_end" | "whose_answer" | "handed_off" }>;
export type TunnelMessage = Extract<RunnerMessage, { type: "http_head" | "http_body" | "http_end" }>;

// Only static route labels can enter diagnostics. Even path segments may be filenames or credentials.
const routeLabels = new Set((
  "archive artifacts asr board brain calls cancel check commands complete control direct dismiss dream error events " +
  "file files fs icon info instructions items media memory messages meta model names notifications organize overview " +
  "plugins prefs presence processes read recordings reports requests sessions settings state status summary telemetry " +
  "timeline turn uploads usage agents whose write"
).split(" "));

export function tunnelLogPath(url: string): string {
  const path = url.split(/[?#]/, 1)[0].replace(/\/$/, "");
  const [root, version, ...parts] = path.split("/", 7);
  if (root !== "" || version !== "v1") return "/*";
  if (parts[0] === "fs") return "/v1/fs/*";
  if (parts[0] === "sessions" && (parts[2] === "artifacts" || parts[2] === "brain") && parts.length > 3) {
    const feedback = parts[2] === "artifacts" && path.endsWith("/feedback");
    return `/v1/sessions/*/${parts[2]}/*${feedback ? "/feedback" : ""}`;
  }
  return ["/v1", ...parts.map(part => routeLabels.has(part) ? part : "*")].join("/");
}

// Hub → runner ----------------------------------------------------------------------------------------------------

/** A board turn: run `text` in the agent's conversation (`session_id` null starts a new one). */
export const SendTurn = z.object({
  type: z.literal("send"),
  agent: z.string(),
  turn: z.number(),
  engine: z.string(),
  cwd: z.string(),
  model: z.string(),
  repo: opt(z.string()),
  session_id: sid.nullable(),
  text: z.string(),
  /** Only a direct request or a verified user handoff. */
  person_turn: opt(z.literal(true)),
  /** The `channel#n` the person's message was recorded as. */
  message_id: opt(z.string()),
  /** Recycle: the conversation this one replaces, and what to send there if a new one cannot start. */
  recycle_from: opt(z.string()),
  fallback_text: opt(z.string()),
  title: opt(z.string()),
  /** Who the input is from: `board` (posts, notices), `runner` (a resume), or null (the person). */
  by: z.enum(["board", "runner"]).nullable(),
});
export type SendTurn = z.infer<typeof SendTurn>;

/** The board's directory, for the runner's own UI and pushes. */
export const NamesEntry = z.object({
  session: z.string(),
  label: opt(z.string()),
  wake: opt(z.number()),
  wake_title: opt(z.string()),
  notify: z.boolean(),
  archive_reply: opt(z.string()),
  pinned: opt(z.literal(true)),
  working: opt(z.literal(true)),
  explicit_messaging: opt(z.literal(true)),
});
export const Names = z.object({
  type: z.literal("names"),
  agents: z.record(z.string(), NamesEntry),
  missing_titles: opt(z.array(sid)),
  explicit_messaging_default: z.boolean(),
  caps: z.object({ recycle: z.number() }),
});

export const HubMessage = z.discriminatedUnion("type", [
  SendTurn,
  Names,
  z.object({ type: z.literal("progress"), session: sid, event: z.enum(["person", "interim", "answered", "no_reply", "held", "resume"]) }),
  z.object({ type: z.literal("cancel"), agent: z.string(), session_id: sid.nullable() }),
  z.object({ type: z.literal("organize"), session: z.string(), title: opt(z.string()), shape: opt(z.string()), color: opt(z.string()) }),
  z.object({ type: z.literal("error"), session: z.string(), text: z.string() }),
  z.object({ type: z.literal("set_engine"), session_id: z.string(), engine: z.string(), model: z.string() }),
  z.object({ type: z.literal("config"), name: z.string(), version: z.number(), body: z.unknown().optional() }),
  z.object({ type: z.literal("shared") }),
  z.object({ type: z.literal("handoff") }),
  z.object({
    type: z.literal("http"), id: z.number(), method: z.string(), path: z.string(), content_type: z.string().nullable(),
    chunks: z.int().nonnegative(), z: opt(z.number()), range: opt(z.string()), if_none_match: opt(z.string()), binary: opt(z.literal(1)),
  }),
  z.object({ type: z.literal("http_data"), id: z.number(), data: z.string() }),
  z.object({ type: z.literal("http_ack") }),
  z.object({ type: z.literal("http_abort"), id: z.number() }),
  z.object({ type: z.literal("whose"), id: z.number(), conversation_id: opt(z.string()), tool_use_id: opt(z.string()), nonce: opt(z.string()) }),
]);
export type HubMessage = z.infer<typeof HubMessage>;

/** Opt-in binary http_body v1: version/flags byte, big-endian uint64 tunnel id,
 * then payload. The JSON head still selects compression. Each flagged frame
 * consumes one socket-wide credit until http_ack, even if its GET was canceled. */
export function encodeHttpBody(id: number, bytes: Uint8Array, ack: boolean): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(id) || id < 0) throw new RangeError("invalid tunnel id");
  if (!bytes.length) throw new RangeError("empty tunnel frame");
  const frame = new Uint8Array(9 + bytes.length);
  frame[0] = ack ? 0x11 : 0x10;
  new DataView(frame.buffer).setBigUint64(1, BigInt(id));
  frame.set(bytes, 9);
  return frame;
}

export function decodeHttpBody(frame: ArrayBuffer) {
  const view = new DataView(frame);
  if (frame.byteLength <= 9 || (view.getUint8(0) & 0xfe) !== 0x10) return null;
  const id = Number(view.getBigUint64(1));
  if (!Number.isSafeInteger(id)) return null;
  return { id, ack: view.getUint8(0) === 0x11, bytes: new Uint8Array(frame, 9) };
}
