// SQLite access on Node 22 (`node:sqlite`) and Antigravity generator-metadata / trajectory decoders.

import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Msg } from "./agy-proto";

export const DB_BUSY_TIMEOUT_MS = 2000;

/** Inspection can query an existing cache or an empty schema without creating files. */
export function openStatsDb(path: string, schema: string, readOnly: boolean): DatabaseSync {
  if (!readOnly) mkdirSync(dirname(path), { recursive: true });
  const existing = readOnly && existsSync(path);
  const db = new DatabaseSync(readOnly && !existing ? ":memory:" : path, { readOnly: existing });
  db.exec("PRAGMA busy_timeout = 10000");
  if (!existing) db.exec(schema);
  return db;
}

export function isDbBusy(err: unknown): boolean {
  const msg = String(err || "").toLowerCase();
  return msg.includes("locked") || msg.includes("busy");
}

/** Run fn(db) on a SQLite file read-only. Returns [result, usedImmutable].
 *  Lock/busy errors are never retried with immutable=1 (which would skip -wal and hide recent writes). */
export function withDbInfo<T>(path: string, fn: (db: DatabaseSync) => T, busyTimeoutMs = DB_BUSY_TIMEOUT_MS): [T, boolean] {
  const encoded = path.replace(/%/g, "%25").replace(/\?/g, "%3F").replace(/#/g, "%23");
  let firstErr: unknown;
  try {
    const db = new DatabaseSync(`file:${encoded}?mode=ro`, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
      return [fn(db), false];
    } finally {
      db.close();
    }
  } catch (e) {
    if (isDbBusy(e)) throw e;
    firstErr = e;
  }
  try {
    const db = new DatabaseSync(`file:${encoded}?mode=ro&immutable=1`, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
      return [fn(db), true];
    } finally {
      db.close();
    }
  } catch {
    throw firstErr;
  }
}

export function withDb<T>(path: string, fn: (db: DatabaseSync) => T): T {
  return withDbInfo(path, fn)[0];
}

const TOKEN_GROUP_TYPES: Record<number, string> = {
  0: "TOKEN_TYPE_UNSPECIFIED",
  1: "TOKEN_TYPE_SYSTEM_PROMPT",
  2: "TOKEN_TYPE_TOOLS",
  3: "TOKEN_TYPE_RULES",
  4: "TOKEN_TYPE_MCP_TOOLS",
  5: "TOKEN_TYPE_SKILLS",
  6: "TOKEN_TYPE_SUBAGENTS",
  7: "TOKEN_TYPE_CHAT_MESSAGES",
};

const STEP_TYPE_NAMES: Record<number, string> = {
  14: "CORTEX_STEP_TYPE_USER_INPUT",
  15: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
  17: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
  23: "CORTEX_STEP_TYPE_CHECKPOINT",
};

const STEP_SOURCE_MODEL = 2;

function pbDurationStr(m: Msg): string | null {
  const secs = m.int(1);
  const nanos = m.int(2);
  if (!secs && !nanos) return null;
  return `${(secs + nanos / 1e9).toFixed(9)}s`;
}

function pbTimestampStr(m: Msg): string | null {
  const secs = m.int(1);
  const nanos = m.int(2);
  if (!secs) return null;
  const d = new Date(secs * 1000);
  const base = d.toISOString().replace(/\.\d{3}Z$/, "");
  return nanos ? `${base}.${String(nanos).padStart(9, "0")}Z` : `${base}Z`;
}

function pbPackedInts(values: Array<number | Uint8Array>): number[] {
  const out: number[] = [];
  for (const raw of values) {
    if (typeof raw === "number") {
      out.push(raw);
    } else if (raw instanceof Uint8Array) {
      let n = 0;
      let shift = 0;
      for (const b of raw) {
        n |= (b & 0x7f) << shift;
        if (b & 0x80) { shift += 7; continue; }
        out.push(n);
        n = 0;
        shift = 0;
      }
    }
  }
  return out;
}

export interface GenMetadataRecord {
  stepIndices: number[];
  chatModel: {
    usage: Record<string, number>;
    modelDisplayName?: string;
    responseModel?: string;
    timeToFirstToken?: string;
    streamingDuration?: string;
    chatStartMetadata?: {
      contextWindowMetadata?: {
        estimatedTokensUsed: number;
        maxContextTokens: number;
        tokenBreakdown?: {
          groups: Array<{
            name: string;
            type: string;
            numTokens: number;
            children?: Array<{ name: string; numTokens: number }>;
          }>;
        };
      };
    };
  };
}

export function decodeGenMetadata(data: Uint8Array): GenMetadataRecord {
  const m = new Msg(data);
  const cm = m.msg(1);
  let u = cm.msg(17, 2);
  if (!u.fields.length) u = cm.msg(4);
  const usage: Record<string, number> = {};
  for (const [fno, key] of [
    [2, "inputTokens"],
    [3, "outputTokens"],
    [5, "cacheReadTokens"],
    [9, "thinkingOutputTokens"],
    [10, "responseOutputTokens"],
  ] as const) {
    const val = u.int(fno);
    if (val) usage[key] = val;
  }
  const chatModel: GenMetadataRecord["chatModel"] = { usage };
  const disp = cm.str(21);
  if (disp) chatModel.modelDisplayName = disp;
  const resp = cm.str(19);
  if (resp) chatModel.responseModel = resp;
  const ttft = pbDurationStr(cm.msg(11));
  if (ttft) chatModel.timeToFirstToken = ttft;
  const stream = pbDurationStr(cm.msg(12));
  if (stream) chatModel.streamingDuration = stream;
  const cw = cm.msg(9, 10);
  if (cw.fields.length) {
    const cwDict: NonNullable<NonNullable<GenMetadataRecord["chatModel"]["chatStartMetadata"]>["contextWindowMetadata"]> = {
      estimatedTokensUsed: cw.int(1),
      maxContextTokens: cw.int(4),
    };
    const tb = cw.msg(3);
    if (tb.fields.length) {
      const groups = tb.msgs(1).map((g) => {
        const gd: {
          name: string;
          type: string;
          numTokens: number;
          children?: Array<{ name: string; numTokens: number }>;
        } = {
          name: g.str(1),
          type: TOKEN_GROUP_TYPES[g.int(2)] ?? "",
          numTokens: g.int(4),
        };
        const kids = g.msgs(5);
        if (kids.length) gd.children = kids.map((ch) => ({ name: ch.str(1), numTokens: ch.int(3) }));
        return gd;
      });
      cwDict.tokenBreakdown = { groups };
    }
    chatModel.chatStartMetadata = { contextWindowMetadata: cwDict };
  }
  return { stepIndices: pbPackedInts(m.all(2)), chatModel };
}

export interface AgyTrajectoryStep {
  type?: string;
  status?: number;
  metadata?: {
    createdAt?: string;
    viewableAt?: string;
    finishedGeneratingAt?: string;
    completedAt?: string;
    startedAt?: string;
    executionId?: string;
    source?: string;
    toolCall?: { name: string };
    [k: string]: unknown;
  };
  plannerResponse?: { thinkingDuration?: string };
}

export function agyCallContextUsed(chatModel: Record<string, unknown> | null | undefined): number {
  if (!chatModel || typeof chatModel !== "object") return 0;
  const u = (chatModel.usage ?? {}) as Record<string, unknown>;
  const real =
    (Number(u.inputTokens) || 0) +
    (Number(u.cacheReadTokens) || 0) +
    (Number(u.cacheWriteTokens ?? u.cacheCreationTokens) || 0);
  if (real > 0) return real;
  const startMeta = chatModel.chatStartMetadata as { contextWindowMetadata?: { estimatedTokensUsed?: unknown } } | undefined;
  const win = startMeta?.contextWindowMetadata ?? {};
  return Number(win.estimatedTokensUsed) || 0;
}

export function agyGeneratorMetadata(dbPath: string | null | undefined, lastOnly = false): GenMetadataRecord[] {
  if (!dbPath || !existsSync(dbPath)) return [];
  const query = lastOnly ? "SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1" : "SELECT data FROM gen_metadata ORDER BY idx";
  try {
    const rows = withDb(dbPath, (db) => db.prepare(query).all() as Array<{ data?: Uint8Array }>);
    return rows.filter((r) => r.data instanceof Uint8Array).map((r) => decodeGenMetadata(r.data!));
  } catch {
    return [];
  }
}

export function agyTrajectorySteps(dbPath: string | null | undefined): AgyTrajectoryStep[] {
  if (!dbPath || !existsSync(dbPath)) return [];
  try {
    const rows = withDb(
      dbPath,
      (db) =>
        db
          .prepare(
            "SELECT idx, step_type, status, metadata, CASE WHEN step_type=15 THEN step_payload ELSE NULL END AS step_payload FROM steps ORDER BY idx",
          )
          .all() as Array<{ idx: number; step_type: number; status?: number | null; metadata?: Uint8Array; step_payload?: Uint8Array }>,
    );
    if (!rows.length) return [];
    const maxIdx = Math.max(0, rows[rows.length - 1].idx + 1);
    const out: AgyTrajectoryStep[] = Array.from({ length: maxIdx }, () => ({}));
    for (const r of rows) {
      if (r.idx < 0) continue;
      const md = new Msg(r.metadata ?? new Uint8Array(0));
      const mdDict: Record<string, unknown> = {};
      for (const [fno, key] of [
        [1, "createdAt"],
        [6, "viewableAt"],
        [7, "finishedGeneratingAt"],
        [8, "completedAt"],
        [32, "startedAt"],
      ] as const) {
        const ts = pbTimestampStr(md.msg(fno));
        if (ts) mdDict[key] = ts;
      }
      const execId = md.str(12);
      if (execId) mdDict.executionId = execId;
      if (md.int(3) === STEP_SOURCE_MODEL) mdDict.source = "CORTEX_STEP_SOURCE_MODEL";
      const toolName = md.str(4, 2);
      if (toolName) mdDict.toolCall = { name: toolName };
      const entry: AgyTrajectoryStep = { type: STEP_TYPE_NAMES[r.step_type] ?? "", status: r.status ?? undefined, metadata: mdDict };
      if (r.step_type === 15 && r.step_payload) {
        const think = pbDurationStr(new Msg(r.step_payload).msg(20, 11));
        if (think) entry.plannerResponse = { thinkingDuration: think };
      }
      out[r.idx] = entry;
    }
    return out;
  } catch {
    return [];
  }
}

export function agyContextUsage(dbPath: string | null | undefined): [number, number] {
  const calls = agyGeneratorMetadata(dbPath, true);
  if (!calls.length) return [0, 0];
  const lastModel = calls[calls.length - 1].chatModel;
  const win = lastModel.chatStartMetadata?.contextWindowMetadata;
  return [agyCallContextUsed(lastModel), Number(win?.maxContextTokens) || 0];
}
