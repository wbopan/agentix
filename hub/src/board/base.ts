// What every part of the board shares: its records' types, the runners' link, refusals, argument parsing and the
// board's numbers (pages, limits, recycle thresholds).

import type { CitedItem, PeerAgent } from "@agentix/protocol";
import type { EngineInfo } from "../text";

export type { CitedItem, EngineInfo, PeerAgent };

export type Row = Record<string, any>;
/** The board's SQLite interface, implemented in node-db.ts. */
export interface Sql { exec(query: string, ...bindings: unknown[]): { toArray(): Row[] } }
/** The local engine link. Historical agents may name an unavailable machine. */
export interface Link {
  transaction?<T>(run: () => T): T;
  githubEnabled?: boolean;
  syncSearch?(): void;
  connected(machine: string): boolean; send(machine: string, message: object): boolean;
  /** The local machine recorded by the Hub. */
  defaultMachine?(): string | undefined;
  /** Persistent board identity, independent of the current runner session. */
  homeAgent?(): string | undefined;
  /** Configured repository names from `environment.repos` (for `spawn(repo=...)`). */
  repos?(): string[];
  /** Asks to be woken (`due`) at this time, in ms, if nothing earlier is set. */
  alarm?(at: number): void;
  /** Notifies Hub when pin tree / ordering / folding changes so SSE clients receive `pins`. */
  onPinsChanged?(): void;
  onDecisionChanged?(id: string): void;
}

// Work is output, not a mention, user input, creation, or a system notice. The (agent, step)
// primary key lets SQLite walk backwards to the latest output without scanning all steps.
export const WORK = `(SELECT ts / 1000.0 FROM steps WHERE agent = agents.name
  AND role IN ('assistant', 'tool') ORDER BY step DESC LIMIT 1) AS last_work`;
export const LAST_STEP = `(SELECT ts FROM steps WHERE agent = agents.name ORDER BY step DESC LIMIT 1) AS last_step_at`;

export const PAGE = 30;
/** Auto-resume cap for turns interrupted by a machine/runner restart or engine crash (`agy restarted`). */
export const AUTO_RESUME_MAX = 2;
export const AUTO_RESUME_WINDOW = 30 * 60_000;
/** A turn the runner could not hand over (machine busy switching accounts, runner unreachable) is sent again after
 *  RETRY_BASE, doubling each time, at most RETRY_MAX times; then it waits for the next thing that wakes the agent. */
export const RETRY_BASE = 5_000;
export const RETRY_MAX = 6;
/** Grace window so a delayed `own_turn` arriving right after an app Stop still respects the stop. */
export const STOP_GRACE = 30_000;

/** Default cap for `agents` listing when `all` is not passed. */
export const AGENTS_DEFAULT_LIMIT = 60;
export const RECENT_ACTIVE_MS = 7 * 86400_000;
/** Channel-listing bounds for `read` (explicit `seqs` reads are never truncated). */
export const READ_POST_CHARS = 3_000;
export const READ_TOTAL_CHARS = 24_000;
export const SYSTEM = "agentix";
/** Cap non-user subscription wakes per (agent, channel, sender) within a short window to break ping-pong loops. */
export const SUB_LOOP_MAX = 8;
export const SUB_LOOP_WINDOW = 5 * 60_000;
/** Unified cold-session recycle thresholds across all engines and wake sources (background and direct user):
 *  once an idle session crosses 60 minutes and 180k tokens with no local background tasks running,
 *  retiring the old session and starting fresh with a compact structured handoff avoids cold-reading
 *  hundreds of thousands of stale tokens while keeping recycle frequency low. */
export const RECYCLE_IDLE_MS = 60 * 60_000;
export const RECYCLE_CTX_MIN = 180_000;
export const RETIRED_PER_AGENT_MAX = 50;
export const MAX_TURN_TOOLS = 40;
export const MAX_TURN_REPLIES = 6;
export const PIN_STEP = 1000;
/** Holding-updates wake caps (matching Claude Projects Coordinator: 10 min max, 1 min after user quiet). */
export const HOLDING_MAX_MS = 10 * 60_000;
export const HOLDING_QUIET_MS = 60_000;
export const END_TURN_META = { "claude/endTurn": true };

export interface ResolvedContext {
  items: CitedItem[];
  cite: string;
  citeRef: string;
}

export interface ReservedUserChat {
  closedAt?: number | null;
  idle?: { sessionId: string; turn: number; lastIdleAt: number };
  seq: number;
  channel: string;
  n: number;
  ref: string;
  agentName: string;
}

export interface ToolResult {
  text: string;
  isError: boolean;
  _meta?: Record<string, unknown>;
}
export type ToolReturn = string | { text: string; _meta?: Record<string, unknown> };

// Parallel calls can reach the hub out of order. Measure from the first successful close,
// even if a sibling call archives the agent (clearing Reply Gate) or closes it again.
// External MCP clients have no runner to report the next turn.
export function closedTurnError(me: Row, receivedAt: number): ToolResult | undefined {
  if (me.machine !== "external" && me.closed_at != null && receivedAt - me.closed_at >= 3000) {
    return { isError: true, text: "This turn is closed. Stop now. Wait for new input before calling any more tools." };
  }
}

export class Refusal extends Error {
  constructor(message: string, readonly status: 400 | 404 = 400) { super(message); }
}
export const refuse = (message: string): never => { throw new Refusal(message); };

/** A title or name: one line, at most 80 characters. */
export function oneLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

export function integer(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : refuse(`${name} must be a whole number`);
}

export function list(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value.map(String) : String(value).split(/[\s,]+/)).filter(Boolean);
}

export function integers(value: unknown, name: string): number[] | undefined {
  if (value === undefined || value === null) return undefined;
  return list(value).map((x) => integer(x, name) as number);
}

export interface TurnTarget {
  channel: string;
  sender: string;
}

export interface UserRecyclePlan {
  agent: string;
  oldSid: string;
  machine: string;
  cwd: string;
  model: string;
  postEngine: string | null;
  repo: string | null;
  displayName: string | null;
  summary: string;
  handoffText: string;
  wrappedText: string;
  turnSource: "person" | "board";
  by?: string;
}

export class ManualRecycleError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export const MANUAL_RECYCLE_CMD_RE = /^\/recycle(?:[\s\u00A0]+([\s\S]*))?$/i;

/** Parses an explicit `/recycle` or `/recycle <follow-up>` slash command sent in a conversation. */
export function parseManualRecycleCommand(text: string): { matched: true; followUp: string } | { matched: false } {
  const m = MANUAL_RECYCLE_CMD_RE.exec(text.trim());
  if (!m) return { matched: false };
  return { matched: true, followUp: (m[1] ?? "").trim() };
}
