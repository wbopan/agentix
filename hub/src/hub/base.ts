// What the hub's parts share: JSON answers and bodies, the feed sockets' tag, a runner socket's state, the answering
// machine.

import { parseJsonOr, type WhoseAnswer, type z } from "@agentix/protocol";
import { refuse, type Row } from "../board";
import { say } from "../text";
import type { Hub } from "./hub";

export const json = (body: unknown, status = 200) => Response.json(body, { status });
/** The answer when no machine that could answer is connected. */
export const offline = () => json({ error: say("机器离线", "machine offline") }, 503);

/** A JSON object from an answer (or a request): `null` when the body is not JSON or not an object. */
export async function objectOf(body: Request | Response): Promise<Row | null> {
  const value: unknown = await body.json().catch(() => null);
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

/** A request's JSON body read with its protocol schema: one that does not fit is refused (400 with the reason). An
 *  empty body reads as `{}`. */
export async function bodyOf<S extends z.ZodType>(request: Request, schema: S): Promise<z.output<S>> {
  return parseJsonOr(schema, await request.text(), refuse);
}
/** The channels page asks to show the person's own posts with ?person=1. */
export const showsPerson = (url: URL) => url.searchParams.get("person") === "1";

/** A machine's answer to `whose`: the conversation a call came from, and the machine that has it. */
export type Whose = WhoseAnswer & { machine: string; session_id: string };

/** The tag of the sockets the Worker opens for the app's streams of changes (src/feed.ts). */
export const FEED = "feed";
/** WebSocket.READY_STATE_OPEN / WebSocket.OPEN (1 in both Cloudflare Workers and Node). */
export const WS_OPEN = 1;


/** Committed 2xx response cached for client-side idempotency (`client_msg_id`). */
export interface ClientSendResult {
  status: number;
  body: string;
  session: string;
  fingerprint: string;
  machine?: string;
}

/** In-flight entry for an active `client_msg_id` request. */
export interface ClientSendInFlight {
  fingerprint: string;
  promise: Promise<ClientSendResult | null>;
}

/** What a runner's socket carries across hibernation: whether the machine stays on, and the id of the runner request
 *  whose stream of changes this object follows (src/events.ts). */
export interface RunnerState {
  /** False after WebSocket upgrade until `hello` + `follow(ws)` finish; undefined on legacy pre-deploy sockets. */
  ready?: boolean;
  /** Heartbeat baseline until the first ping. */
  helloAt?: number;
  always_on?: boolean;
  events?: number;
  /** The machine new conversations start on (the cloud runtime's hello says so; its name is its own config). */
  default?: boolean;
  /** Started by swarmd when the default machine was gone (a Cloudflare Container): it gives way to the usual one. */
  on_demand?: boolean;
  /** When it was asked to give way (ms): it finishes its turns, saves its state and leaves; nothing new goes to it. */
  handoff?: number;
}


/** The answer with the machine that gave it in `X-Agentix-Machine`: the app opens a conversation's localhost and
 *  `file://` links on that machine. */
export function withMachine(response: Response, machine: string): Response {
  if (response.status === 101 || (response as Response & { webSocket?: unknown }).webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set("X-Agentix-Machine", machine);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** The keys an agent's artifacts are kept under: its board name and the conversation id (path-safe ones only). */
export function artifactKeysFor(h: Hub, sid: string): string[] {
  const agent = h.board.bySession(sid);
  const raw = [agent?.name, sid].filter((k): k is string => typeof k === "string" && /^[A-Za-z0-9._-]+$/.test(k));
  return [...new Set(raw)];
}

/** Extracts live per-session `[unread_at, read_at]` tuples and unread-capable machine names from `/v1/board` answers. */
export function collectLiveUnread(liveAnswers: [string, Row][]): {
  bySession: Map<string, [number, number]>;
  capableMachines: Set<string>;
} {
  const bySession = new Map<string, [number, number]>();
  const capableMachines = new Set<string>();
  for (const [machine, data] of liveAnswers) {
    if (data?.unread && typeof data.unread === "object") {
      capableMachines.add(machine);
      for (const [sid, pair] of Object.entries(data.unread as Record<string, unknown>)) {
        if (Array.isArray(pair) && pair.length >= 2) {
          bySession.set(String(sid), [Number(pair[0]) || 0, Number(pair[1]) || 0]);
        }
      }
    }
  }
  return { bySession, capableMachines };
}

/** Resolves `[unread_at, read_at]` for a session: prefers live runner `/v1/board`, falls back to Mirror when offline. */
export function resolveSessionUnread(
  sid: string,
  owner: string | null | undefined,
  live: { bySession: Map<string, [number, number]>; capableMachines: Set<string> },
  mirrorSummary: Row | null | undefined,
  local?: { hasTranscript(id: string): boolean } | null,
): [number, number] | null {
  // An online local machine can still have imported, read-only conversations.
  if (local && !local.hasTranscript(sid) && mirrorSummary) {
    return [Number(mirrorSummary.unread_at) || 0, Number(mirrorSummary.read_at) || 0];
  }
  const livePair = live.bySession.get(sid);
  if (livePair) return livePair;
  if (owner && live.capableMachines.has(owner)) return [0, 0];
  if (mirrorSummary) return [Number(mirrorSummary.unread_at) || 0, Number(mirrorSummary.read_at) || 0];
  return null;
}
