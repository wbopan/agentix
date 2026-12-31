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

/** The answer with the machine that gave it in `X-Agentix-Machine`: the app opens a conversation's localhost and
 *  `file://` links on that machine. */
export function withMachine(response: Response, machine: string): Response {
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

/** Resolves `[unread_at, read_at]` for a session: prefers live runner `/v1/board`, falls back to imported history when offline. */
export function resolveSessionUnread(
  sid: string,
  owner: string | null | undefined,
  live: { bySession: Map<string, [number, number]>; capableMachines: Set<string> },
  importedSummary: Row | null | undefined,
  local?: { hasTranscript(id: string): boolean } | null,
): [number, number] | null {
  // An online local machine can still have imported, read-only conversations.
  if (local && !local.hasTranscript(sid) && importedSummary) {
    return [Number(importedSummary.unread_at) || 0, Number(importedSummary.read_at) || 0];
  }
  const livePair = live.bySession.get(sid);
  if (livePair) return livePair;
  if (owner && live.capableMachines.has(owner)) return [0, 0];
  if (importedSummary) return [Number(importedSummary.unread_at) || 0, Number(importedSummary.read_at) || 0];
  return null;
}
