// Codex rollout file discovery, subagent discovery (state_5.sqlite + JSONL fallback), rollout reader,
// /info metrics, and /wham/usage normalization (port of runner/codex_engine.py).

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CODEX_DEFAULT_MODEL, CODEX_SHARED, codexAccounts, codexModelWindow } from "./codex";
import { splitModel } from "./common";
import { withDb, withDbInfo } from "./sqlite";

export const CODEX_PRICES: Record<string, readonly [number, number, number, number, number]> = {
  "gpt-6-3-astra": [2.5, 2.5, 2.5, 0.25, 15.0],
  "gpt-6-2-sol": [2.0, 2.0, 2.0, 0.20, 10.0],
  "gpt-6-2-astra": [2.0, 2.0, 2.0, 0.20, 10.0],
  "gpt-6-1-sol": [1.5, 1.5, 1.5, 0.15, 7.5],
  "gpt-6-1-terra": [1.0, 1.0, 1.0, 0.10, 5.0],
  "gpt-6-luna": [0.15, 0.15, 0.15, 0.015, 0.60],
};

export const CODEX_PRICE_NAMES: Record<string, string> = {
  "gpt-6-3-astra": "GPT-6.3 Astra",
  "gpt-6-2-sol": "GPT-6.2 Sol",
  "gpt-6-2-astra": "GPT-6.2 Astra",
  "gpt-6-1-sol": "GPT-6.1 Sol",
  "gpt-6-1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
};

export const CODEX_PLANS: Record<string, string> = {
  plus: "ChatGPT Plus",
  pro: "ChatGPT Pro",
  prolite: "ChatGPT Pro Lite",
  team: "ChatGPT Team",
  business: "ChatGPT Business",
  enterprise: "ChatGPT Enterprise",
  free: "ChatGPT Free",
};

function isFile(p: string): boolean {
  try { return existsSync(p) && statSync(p).isFile(); } catch { return false; }
}

function isDir(p: string): boolean {
  try { return existsSync(p) && statSync(p).isDirectory(); } catch { return false; }
}

function walkMatchingRollouts(baseDir: string, sid: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (st.isFile() && name.includes(sid) && (name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"))) {
          hits.push(full);
        }
      } catch { /* ignore */ }
    }
  };
  if (isDir(baseDir)) walk(baseDir);
  return hits.sort();
}

export function findCodexRollout(sid: string, codexHome?: string | null): string | null {
  const roots: string[] = [];
  if (codexHome) roots.push(codexHome);
  if (!roots.includes(CODEX_SHARED)) roots.push(CODEX_SHARED);

  for (const root of roots) {
    const db = join(root, "state_5.sqlite");
    if (!isFile(db)) continue;
    try {
      const row = withDb(db, (con) => con.prepare("SELECT rollout_path FROM threads WHERE id = ? LIMIT 1").get(sid) as { rollout_path?: string } | undefined);
      if (row?.rollout_path) {
        const rp = String(row.rollout_path);
        if (isFile(rp)) return rp;
        if (isFile(`${rp}.zst`)) return `${rp}.zst`;
      }
    } catch { /* fallback */ }
  }

  for (const root of roots) {
    for (const sub of ["sessions", "archived_sessions"]) {
      const hits = walkMatchingRollouts(join(root, sub), sid);
      if (hits.length) return hits[hits.length - 1];
    }
  }
  return null;
}

export interface CodexSubagentInfo {
  id: string;
  agent_path: string;
  name: string;
  rollout_path: string;
  created_at: number;
  updated_at: number;
  status?: string;
}

const subagentsDbCache = new Map<string, { stamp: string; byParent: Map<string, CodexSubagentInfo[]> }>();

function stateDbStamp(dbPath: string): string {
  const parts: string[] = [];
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = statSync(p);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push("-");
    }
  }
  return parts.join("|");
}

function isMissingSchema(err: unknown): boolean {
  const msg = String(err || "").toLowerCase();
  return msg.includes("no such table") || msg.includes("no such column") || msg.includes("no such function");
}

function loadSubagentsByParent(dbPath: string): { byParent: Map<string, CodexSubagentInfo[]>; ok: boolean } {
  const stamp = stateDbStamp(dbPath);
  const cached = subagentsDbCache.get(dbPath);
  if (cached && cached.stamp === stamp) return { byParent: cached.byParent, ok: true };
  const byParent = new Map<string, CodexSubagentInfo[]>();
  const seenByParent = new Map<string, Set<string>>();
  const addRows = (rows: Array<Record<string, unknown>>) => {
    for (const r of rows) {
      const pid = String(r.pid || "");
      const tid = String(r.tid || "");
      if (!pid || !tid) continue;
      let seen = seenByParent.get(pid);
      if (!seen) { seen = new Set(); seenByParent.set(pid, seen); }
      if (seen.has(tid)) continue;
      seen.add(tid);
      const apath = String(r.agent_path || "");
      const nick = String(r.agent_nickname || "");
      const role = String(r.agent_role || "");
      const item: CodexSubagentInfo = {
        id: tid,
        agent_path: apath,
        name: apath.split("/").pop() || nick || role || "Subagent",
        rollout_path: String(r.rollout_path || ""),
        created_at: Number(r.created_at || 0),
        updated_at: Number(r.updated_at || 0),
      };
      if (r.edge_status) item.status = String(r.edge_status);
      let list = byParent.get(pid);
      if (!list) { list = []; byParent.set(pid, list); }
      list.push(item);
    }
  };
  try {
    const [, immutable] = withDbInfo(dbPath, (con) => {
      try {
        addRows(
          con
            .prepare(
              "SELECT e.parent_thread_id AS pid, e.child_thread_id AS tid, t.agent_path, t.agent_nickname, t.agent_role, " +
                "t.rollout_path, t.created_at, t.updated_at, e.status AS edge_status " +
                "FROM thread_spawn_edges e LEFT JOIN threads t ON t.id = e.child_thread_id " +
                "ORDER BY COALESCE(t.created_at, 0) ASC",
            )
            .all() as Array<Record<string, unknown>>,
        );
      } catch (e) {
        if (!isMissingSchema(e)) throw e;
      }
      try {
        addRows(
          con
            .prepare(
              "SELECT attached_thread_parent_id AS pid, id AS tid, agent_path, agent_nickname, agent_role, rollout_path, created_at, updated_at, '' AS edge_status " +
                "FROM threads WHERE attached_thread_parent_id IS NOT NULL AND attached_thread_parent_id != '' ORDER BY created_at ASC",
            )
            .all() as Array<Record<string, unknown>>,
        );
      } catch (e) {
        if (!isMissingSchema(e)) throw e;
      }
      try {
        addRows(
          con
            .prepare(
              "SELECT json_extract(source, '$.subagent.thread_spawn.parent_thread_id') AS pid, id AS tid, agent_path, agent_nickname, agent_role, rollout_path, created_at, updated_at, '' AS edge_status " +
                "FROM threads WHERE json_valid(source) " +
                "AND json_extract(source, '$.subagent.thread_spawn.parent_thread_id') IS NOT NULL " +
                "ORDER BY created_at ASC",
            )
            .all() as Array<Record<string, unknown>>,
        );
      } catch (e) {
        if (!isMissingSchema(e)) throw e;
      }
    });
    if (immutable && statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size) {
      return { byParent: cached?.byParent ?? byParent, ok: false };
    }
    subagentsDbCache.set(dbPath, { stamp, byParent });
    return { byParent, ok: true };
  } catch {
    return { byParent: cached?.byParent ?? new Map(), ok: false };
  }
}

export function codexSubagentsStamp(codexHome?: string | null): string {
  const roots: string[] = [];
  if (codexHome) roots.push(codexHome);
  if (!roots.includes(CODEX_SHARED)) roots.push(CODEX_SHARED);
  return roots.map((r) => stateDbStamp(join(r, "state_5.sqlite"))).join(";");
}

export function findCodexSubagentsStatus(parentSid: string, codexHome?: string | null): { items: CodexSubagentInfo[]; ok: boolean } {
  if (!parentSid) return { items: [], ok: true };
  const psid = String(parentSid);
  const roots: string[] = [];
  if (codexHome) roots.push(codexHome);
  if (!roots.includes(CODEX_SHARED)) roots.push(CODEX_SHARED);
  const out: CodexSubagentInfo[] = [];
  const seen = new Set<string>();
  let ok = true;

  for (const root of roots) {
    const db = join(root, "state_5.sqlite");
    if (!isFile(db)) continue;
    const res = loadSubagentsByParent(db);
    if (!res.ok) ok = false;
    const hits = res.byParent.get(psid);
    if (!hits) continue;
    for (const item of hits) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return { items: out, ok };
}

export function findCodexSubagents(parentSid: string, codexHome?: string | null): CodexSubagentInfo[] {
  return findCodexSubagentsStatus(parentSid, codexHome).items;
}

export interface CodexSubagentParent {
  parent_id: string;
  agent_path: string;
  name: string;
  rollout_path: string;
}

export function findCodexSubagentParent(sid: string, codexHome?: string | null): CodexSubagentParent | null {
  if (!sid) return null;
  const roots: string[] = [];
  if (codexHome) roots.push(codexHome);
  if (!roots.includes(CODEX_SHARED)) roots.push(CODEX_SHARED);
  for (const acc of codexAccounts()) {
    const d = acc.auth.dir;
    if (d && !roots.includes(d)) roots.push(d);
  }
  for (const root of roots) {
    const db = join(root, "state_5.sqlite");
    if (!isFile(db)) continue;
    try {
      const hit = withDb(db, (con): CodexSubagentParent | null => {
        try {
          const edge = con
            .prepare(
              "SELECT e.parent_thread_id, t.agent_path, t.agent_nickname, t.agent_role, t.rollout_path " +
                "FROM thread_spawn_edges e LEFT JOIN threads t ON t.id = e.child_thread_id " +
                "WHERE e.child_thread_id = ? LIMIT 1",
            )
            .get(sid) as Record<string, unknown> | undefined;
          if (edge?.parent_thread_id) {
            const apath = String(edge.agent_path || "");
            return {
              parent_id: String(edge.parent_thread_id),
              agent_path: apath,
              name: apath.split("/").pop() || String(edge.agent_nickname || "") || String(edge.agent_role || "") || "Subagent",
              rollout_path: String(edge.rollout_path || ""),
            };
          }
        } catch { /* ignore */ }
        try {
          const row = con
            .prepare(
              "SELECT attached_thread_parent_id, source, agent_path, agent_nickname, agent_role, rollout_path FROM threads WHERE id = ? LIMIT 1",
            )
            .get(sid) as Record<string, unknown> | undefined;
          if (row) {
            let parentId = row.attached_thread_parent_id ? String(row.attached_thread_parent_id) : "";
            if (!parentId && typeof row.source === "string") {
              try {
                const src = JSON.parse(row.source);
                parentId = String(src?.subagent?.thread_spawn?.parent_thread_id || "");
              } catch { /* ignore */ }
            }
            if (parentId) {
              const apath = String(row.agent_path || "");
              return {
                parent_id: parentId,
                agent_path: apath,
                name: apath.split("/").pop() || String(row.agent_nickname || "") || String(row.agent_role || "") || "Subagent",
                rollout_path: String(row.rollout_path || ""),
              };
            }
          }
        } catch { /* ignore */ }
        return null;
      });
      if (hit) return hit;
    } catch { /* ignore */ }
  }

  const rp = findCodexRollout(sid, codexHome);
  if (rp) {
    try {
      const firstLine = readRolloutBytes(rp).toString("utf8").split("\n", 1)[0];
      const obj = JSON.parse(firstLine);
      const pl = obj?.payload ?? {};
      const ts = pl?.source?.subagent?.thread_spawn ?? {};
      const parentId = String(pl.parent_thread_id || pl.forked_from_id || ts.parent_thread_id || "");
      if (parentId && parentId !== sid) {
        const apath = String(ts.agent_path || "");
        return {
          parent_id: parentId,
          agent_path: apath,
          name: apath.split("/").pop() || String(ts.agent_nickname || "") || "Subagent",
          rollout_path: rp,
        };
      }
    } catch { /* ignore */ }
  }
  return null;
}

export function readRolloutBytes(path: string | null | undefined): Buffer {
  if (!path || !isFile(path)) return Buffer.alloc(0);
  if (path.endsWith(".zst")) {
    try {
      return execFileSync("zstd", ["-dc", path], { maxBuffer: 256 * 1024 * 1024, timeout: 15_000 });
    } catch {
      return Buffer.alloc(0);
    }
  }
  try { return readFileSync(path); } catch { return Buffer.alloc(0); }
}

export function isoSeconds(text: unknown): number {
  if (!text) return 0;
  const s = String(text).slice(0, 19);
  const ms = Date.parse(s + (s.endsWith("Z") ? "" : "Z"));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

export interface CodexUsageLimit {
  id: string;
  title: string;
  remaining: number;
  reset: unknown;
  key: boolean;
}

interface CodexRateWindow { used_percent?: number | null; limit_window_seconds?: number; reset_at?: number | null }
export function parseCodexUsage(data: Record<string, unknown>): [string | null, CodexUsageLimit[]] {
  const planRaw = String(data.plan_type || "").trim().toLowerCase();
  const plan = CODEX_PLANS[planRaw] || (planRaw ? planRaw[0].toUpperCase() + planRaw.slice(1) : null);
  const rl = (data.rate_limit && typeof data.rate_limit === "object" ? data.rate_limit : {}) as Record<string, CodexRateWindow | undefined>;
  const limits: CodexUsageLimit[] = [];
  for (const slot of ["primary_window", "secondary_window"] as const) {
    const win = rl[slot];
    if (!win || typeof win !== "object" || win.used_percent === undefined || win.used_percent === null) continue;
    const secs = win.limit_window_seconds;
    let lid: string;
    let title: string;
    if (secs === 7 * 86400) {
      lid = "weekly_all";
      title = "Week";
    } else if (secs === 5 * 3600) {
      lid = "five_hour";
      title = "5 Hours";
    } else {
      lid = slot;
      title = slot === "primary_window" ? "Primary limit" : "Secondary limit";
      if (typeof secs === "number" && Number.isInteger(secs) && secs > 0) {
        for (const [size, unit] of [[86400, "Day"], [3600, "Hour"], [60, "Minute"], [1, "Second"]] as const) {
          if (secs % size === 0) {
            const n = secs / size;
            title = `${n} ${unit}${n !== 1 ? "s" : ""}`;
            break;
          }
        }
      }
    }
    limits.push({
      id: lid,
      title,
      remaining: Math.max(0.0, 1.0 - Number(win.used_percent) / 100.0),
      reset: win.reset_at ?? null,
      key: lid === "weekly_all",
    });
  }
  if (limits.length && !limits.some((l) => l.key)) limits[0].key = true;
  return [plan, limits];
}

export function codexInfo(
  path: string | null | undefined,
  model?: string | null,
): { info: Record<string, unknown> | null; calls: Array<Record<string, unknown>> } {
  const raw = readRolloutBytes(path);
  if (!raw.length) return { info: null, calls: [] };
  let curModel = splitModel(model || CODEX_DEFAULT_MODEL)[0];
  let window = codexModelWindow(curModel);
  let totalIn = 0, totalCached = 0, totalOut = 0, totalReasoning = 0;
  let lastUsed = 0, calls = 0, runs = 0;
  let turnStart = 0, activeSecs = 0, prevTs = 0;
  const callRecords: Array<Record<string, unknown>> = [];
  let prevTotJson = "";

  for (const line of raw.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: { timestamp?: unknown; type?: unknown; payload?: Record<string, unknown> };
    try { obj = JSON.parse(line) as typeof obj; } catch { continue; }
    const ts = isoSeconds(obj.timestamp);
    const typ = obj.type;
    const payload = obj.payload && typeof obj.payload === "object" ? obj.payload : {};
    if (typ === "turn_context") {
      if (payload.model) {
        curModel = String(payload.model);
        window = codexModelWindow(curModel);
      }
    } else if (typ === "event_msg") {
      const ev = payload.type;
      if (ev === "task_started") {
        runs++;
        if (ts) turnStart = ts;
      } else if (ev === "task_complete" || ev === "turn_aborted") {
        if (ts && turnStart && ts - turnStart >= 0 && ts - turnStart < 1800) activeSecs += ts - turnStart;
        turnStart = 0;
      } else if (ev === "token_count") {
        const info = (payload.info && typeof payload.info === "object" ? payload.info : {}) as Record<string, unknown>;
        if (info.model_context_window) window = Number(info.model_context_window);
        const lastU = info.last_token_usage && typeof info.last_token_usage === "object" ? (info.last_token_usage as Record<string, unknown>) : null;
        const totU = info.total_token_usage && typeof info.total_token_usage === "object" ? (info.total_token_usage as Record<string, unknown>) : null;
        const totJson = totU ? JSON.stringify(totU) : "";
        if (totJson && totJson === prevTotJson) continue;
        prevTotJson = totJson;
        if (lastU) {
          const inp = Number(lastU.input_tokens) || 0;
          const cached = Number(lastU.cached_input_tokens) || 0;
          const outp = Number(lastU.output_tokens) || 0;
          const reas = Number(lastU.reasoning_output_tokens) || 0;
          const newIn = Math.max(0, inp - cached);
          totalIn += newIn;
          totalCached += cached;
          totalOut += outp;
          totalReasoning += reas;
          lastUsed = inp + outp;
          calls++;
          callRecords.push({
            at: ts || null,
            model: curModel,
            input: newIn,
            cached,
            cache_read: cached,
            cache_write: 0,
            output: outp,
            thinking: reas,
            ts,
          });
        } else if (totU) {
          const inp = Number(totU.input_tokens) || 0;
          const cached = Number(totU.cached_input_tokens) || 0;
          const outp = Number(totU.output_tokens) || 0;
          const reas = Number(totU.reasoning_output_tokens) || 0;
          totalIn = Math.max(0, inp - cached);
          totalCached = cached;
          totalOut = outp;
          totalReasoning = reas;
          lastUsed = inp;
        }
      }
    }
    if (ts) prevTs = Math.max(prevTs, ts);
  }

  if (turnStart && prevTs && prevTs - turnStart >= 0 && prevTs - turnStart < 1800) activeSecs += prevTs - turnStart;
  if (runs === 0 && calls > 0) runs = 1;

  return {
    info: {
      calls,
      model_name: curModel,
      tokens: {
        input: totalIn,
        cached: totalCached,
        cache_write: 0,
        cache_read: totalCached,
        output: totalOut,
        thinking: totalReasoning,
      },
      context: { used: lastUsed, max: window, groups: [] },
      time: {
        total: Math.round(activeSecs * 10) / 10,
        runs,
        groups: activeSecs >= 0.05 ? [{ key: "working", name: "Working", seconds: Math.round(activeSecs * 10) / 10 }] : [],
      },
    },
    calls: callRecords,
  };
}
