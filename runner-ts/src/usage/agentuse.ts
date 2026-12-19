// Runtime > Usage: per-conversation metered API-equivalent cost over a rolling window.
// Port of runner/agentuse.py using node:sqlite.

import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Msg } from "../engines/agy-proto";
import { withDb } from "../engines/sqlite";
import { shuttingDown } from "../env/lifecycle";
import { log } from "../env/log";
import { HOME } from "../env/paths";
import { unitCost, type UnitCost } from "./cost";

export const CLAUDE_PROJECTS = join(HOME, ".claude", "projects");
export const CODEX_SESSIONS = join(HOME, ".codex", "sessions");
export const SCAN_EVERY_MS = 60_000;
export const SCAN_DAYS = 8;
export const KEEP_DAYS = 14;
export const CODEX_DEFAULT = "gpt-6-3-astra";
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (conv TEXT, idx INTEGER, ts REAL, engine TEXT, cost REAL, PRIMARY KEY(conv, idx));
CREATE INDEX IF NOT EXISTS calls_ts ON calls(ts);
CREATE TABLE IF NOT EXISTS scanned (path TEXT PRIMARY KEY, mtime REAL, next_idx INTEGER, model TEXT);
`;

function whenSec(stamp: unknown): number | null {
  if (!stamp) return null;
  const ms = Date.parse(String(stamp));
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function stableKey(text: string): bigint {
  // Match Python agentuse.py: int(hashlib.md5(text.encode()).hexdigest()[:15], 16)
  return BigInt("0x" + createHash("md5").update(text).digest("hex").slice(0, 15));
}

export function dayStart(days: number): number {
  if (days <= 1) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime() / 1000;
  }
  return Date.now() / 1000 - days * 86400;
}

function packedVarints(raw: unknown): number[] {
  if (typeof raw === "number") return [raw];
  if (!(raw instanceof Uint8Array)) return [];
  const out: number[] = [];
  let n = 0;
  let shift = 0;
  for (const b of raw) {
    n |= (b & 0x7f) << shift;
    if (b & 0x80) {
      shift += 7;
      continue;
    }
    out.push(n);
    n = 0;
    shift = 0;
  }
  return out;
}

function walkJsonl(dir: string): string[] {
  const out: string[] = [];
  if (!dir || !existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
    }
  }
  return out;
}

function listClaudeJsonl(root: string): string[] {
  const out: string[] = [];
  if (!root || !existsSync(root)) return out;
  let projDirs;
  try { projDirs = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const proj of projDirs) {
    if (!proj.isDirectory()) continue;
    const pdir = join(root, proj.name);
    let entries;
    try { entries = readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = join(pdir, e.name);
      if (e.isFile() && e.name.endsWith(".jsonl")) {
        out.push(full);
      } else if (e.isDirectory()) {
        const subDir = join(full, "subagents");
        let subs;
        try { subs = readdirSync(subDir, { withFileTypes: true }); } catch { continue; }
        for (const s of subs) {
          if (s.isFile() && s.name.endsWith(".jsonl")) out.push(join(subDir, s.name));
        }
      }
    }
  }
  return out;
}

function readNewLines(path: string, start: number): { ok: boolean; lines: Buffer[]; offset: number } {
  const lines: Buffer[] = [];
  let offset = start;
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return { ok: false, lines, offset }; }
  try {
    const st = statSync(path);
    const readFrom = st.size < start ? 0 : start;
    if (st.size === readFrom) return { ok: true, lines, offset: readFrom };
    const buf = Buffer.alloc(st.size - readFrom);
    const n = readSync(fd, buf, 0, buf.length, readFrom);
    const slice = buf.subarray(0, n);
    let pos = 0;
    while (pos < slice.length) {
      const nl = slice.indexOf(0x0a, pos);
      if (nl < 0) break;
      lines.push(slice.subarray(pos, nl + 1));
      pos = nl + 1;
    }
    offset = readFrom + pos;
    return { ok: true, lines, offset };
  } catch {
    return { ok: false, lines: [], offset: start };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Match Python `json.dumps(obj, sort_keys=True)` spacing (", " and ": ") for identical MD5 keys across runners. */
export function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map((v) => canonicalJson(v)).join(", ") + "]";
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}: ${canonicalJson(rec[k])}`).join(", ") + "}";
}

export class AgentUse {
  private db: DatabaseSync | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastPrune = 0;

  constructor(
    readonly path: string,
    readonly convDirs: string[],
    readonly costFn: UnitCost = unitCost,
    readonly claudeDir: string = CLAUDE_PROJECTS,
    readonly codexDir: string = CODEX_SESSIONS,
  ) {}

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path, { timeout: 10_000 } as ConstructorParameters<typeof DatabaseSync>[1]);
    db.exec(SCHEMA);
    this.db = db;
    return db;
  }

  private changed(paths: string[]): Array<[string, number, number, string | null]> {
    const cutoff = Date.now() / 1000 - SCAN_DAYS * 86400;
    const db = this.open();
    const seen = new Map<string, [number, number, string | null]>();
    for (const r of db.prepare("SELECT path, mtime, next_idx, model FROM scanned").all() as Array<{ path: unknown; mtime: unknown; next_idx: unknown; model: unknown }>) {
      seen.set(String(r.path), [Number(r.mtime), Number(r.next_idx), r.model ? String(r.model) : null]);
    }
    const out: Array<[string, number, number, string | null]> = [];
    for (const p of paths) {
      let mtime: number;
      try { mtime = Number(statSync(p, { bigint: true }).mtimeNs) / 1e9; } catch { continue; }
      const old = seen.get(p);
      if (mtime < cutoff || (old && Math.abs(old[0] - mtime) < 1e-6)) continue;
      out.push([p, mtime, old ? old[1] : 0, old ? old[2] : null]);
    }
    return out;
  }

  private store(
    path: string,
    mtime: number,
    nextIdx: number,
    rows: Array<[string, number | bigint, number, string, number]>,
    model: string | null = null,
  ): void {
    const db = this.open();
    db.exec("BEGIN");
    try {
      const ins = db.prepare("INSERT OR REPLACE INTO calls VALUES (?,?,?,?,?)");
      for (const r of rows) ins.run(r[0], r[1], r[2], r[3], r[4]);
      db.prepare("INSERT OR REPLACE INTO scanned VALUES (?,?,?,?)").run(path, mtime, nextIdx, model);
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw e;
    }
  }

  scanClaude(): void {
    if (!this.claudeDir || !existsSync(this.claudeDir)) return;
    const paths = listClaudeJsonl(this.claudeDir);
    for (const [p, mtime, start] of this.changed(paths)) {
      const parts = p.split(sep);
      const conv = parts[parts.length - 2] === "subagents"
        ? parts[parts.length - 3]
        : basename(p, extname(p));
      const { ok, lines, offset } = readNewLines(p, start);
      if (!ok) continue;
      const calls = new Map<string, [Record<string, unknown>, string | null, number]>();
      for (const raw of lines) {
        if (!raw.includes('"usage"') || !raw.includes('"assistant"')) continue;
        let m: { message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> }; timestamp?: unknown };
        try { m = JSON.parse(raw.toString("utf8")) as typeof m; } catch { continue; }
        const msg = m && typeof m === "object" ? m.message : null;
        const u = msg && typeof msg === "object" ? msg.usage : null;
        if (!u || typeof u !== "object" || !msg?.id || msg.model === "<synthetic>") continue;
        calls.set(String(msg.id), [u, msg.model ? String(msg.model) : null, whenSec(m.timestamp) ?? mtime]);
      }
      const rows: Array<[string, number | bigint, number, string, number]> = [];
      for (const [mid, [u, model, ts]] of calls) {
        const wrote = u.cache_creation && typeof u.cache_creation === "object" ? (u.cache_creation as Record<string, unknown>) : null;
        const w1h = Number(wrote?.ephemeral_1h_input_tokens || 0);
        const w5m = wrote
          ? Number(wrote.ephemeral_5m_input_tokens || 0)
          : Number(u.cache_creation_input_tokens || 0);
        const c = this.costFn(model, "claude-opus-5-5", {
          input: Number(u.input_tokens || 0),
          cacheWrite: w5m,
          cacheWrite1h: w1h,
          cacheRead: Number(u.cache_read_input_tokens || 0),
          output: Number(u.output_tokens || 0),
          fast: u.speed === "fast",
        });
        rows.push([conv, stableKey(mid), ts, "claude", c]);
      }
      this.store(p, mtime, offset, rows);
    }
  }

  scanCodex(): void {
    if (!this.codexDir || !existsSync(this.codexDir)) return;
    const paths = walkJsonl(this.codexDir);
    for (const [p, mtime, start, initModel] of this.changed(paths)) {
      const stem = basename(p, extname(p));
      const found = UUID_RE.exec(stem);
      const conv = found ? found[1] : stem;
      let model = initModel || CODEX_DEFAULT;
      const { ok, lines, offset } = readNewLines(p, start);
      if (!ok) continue;
      const rows: Array<[string, number | bigint, number, string, number]> = [];
      for (const raw of lines) {
        if (!raw.includes('"turn_context"') && !raw.includes('"token_count"')) continue;
        let m: { type?: unknown; payload?: { model?: unknown; type?: unknown; info?: { last_token_usage?: Record<string, unknown>; total_token_usage?: Record<string, unknown> } }; timestamp?: unknown };
        try { m = JSON.parse(raw.toString("utf8")) as typeof m; } catch { continue; }
        const payload = m && typeof m === "object" && m.payload && typeof m.payload === "object" ? m.payload : {};
        if (m.type === "turn_context") {
          if (payload.model) model = String(payload.model);
          continue;
        }
        if (payload.type !== "token_count") continue;
        const info = payload.info && typeof payload.info === "object" ? payload.info : {};
        const last = info.last_token_usage;
        const total = info.total_token_usage;
        if (!last || typeof last !== "object" || !total || typeof total !== "object") continue;
        const cached = Number(last.cached_input_tokens || 0);
        const c = this.costFn(model, CODEX_DEFAULT, {
          input: Math.max(0, Number(last.input_tokens || 0) - cached),
          cacheRead: cached,
          output: Number(last.output_tokens || 0),
        });
        rows.push([conv, stableKey(canonicalJson(total)), whenSec(m.timestamp) ?? mtime, "codex", c]);
      }
      this.store(p, mtime, offset, rows, model);
    }
  }

  scanAgy(): void {
    const paths: string[] = [];
    for (const d of this.convDirs) {
      const dir = join(d, "conversations");
      let names: string[];
      try { names = readdirSync(dir); } catch { continue; }
      for (const n of names) if (n.endsWith(".db")) paths.push(join(dir, n));
    }
    for (const [p, mtime, start] of this.changed(paths)) {
      const conv = basename(p, extname(p));
      let parsed: Array<[number, Msg, Msg, number | null]> = [];
      const steps = new Map<number, number>();
      try {
        const res = withDb(p, (con) => {
          const gens = con.prepare("SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx").all(start) as Array<{ idx: number; data: Uint8Array }>;
          const want = new Set<number>();
          const list: Array<[number, Msg, Msg, number | null]> = [];
          for (const g of gens) {
            const m = new Msg(g.data);
            const u = m.msg(1, 17, 2);
            const step = packedVarints(m.raw(2))[0] ?? null;
            if (step != null) want.add(step);
            list.push([Number(g.idx), m, u, step]);
          }
          const stMap = new Map<number, number>();
          if (want.size) {
            const marks = [...want].join(",");
            for (const row of con.prepare(`SELECT idx, metadata FROM steps WHERE idx IN (${marks})`).all() as Array<{ idx: number; metadata: Uint8Array }>) {
              stMap.set(Number(row.idx), new Msg(row.metadata).msg(1).int(1));
            }
          }
          return { list, stMap };
        });
        parsed = res.list;
        for (const [k, v] of res.stMap) steps.set(k, v);
      } catch {
        continue;
      }
      const rows: Array<[string, number, number, string, number]> = [];
      let nextIdx = start;
      for (const [idx, m, u, step] of parsed) {
        const inp = u.int(2);
        const out = u.int(3);
        const cacheRead = u.int(5);
        if (!(inp || out || cacheRead)) continue;
        const reply = u.int(10);
        const thinking = u.int(9);
        const c = this.costFn(m.str(1, 21) || m.str(1, 19), "gemini-4-neon", {
          input: inp,
          cacheRead,
          output: Math.max(out, reply + thinking),
        });
        rows.push([conv, idx, (step != null ? steps.get(step) : undefined) || mtime, "antigravity", c]);
        nextIdx = idx + 1;
      }
      this.store(p, mtime, nextIdx, rows);
    }
  }

  scan(): void {
    for (const [name, fn] of [
      ["scanClaude", () => this.scanClaude()],
      ["scanCodex", () => this.scanCodex()],
      ["scanAgy", () => this.scanAgy()],
    ] as const) {
      try { fn(); } catch (e) { log("agentuse:", name, e); }
    }
  }

  start(): void {
    const tick = () => {
      if (shuttingDown()) return;
      this.scan();
      const t = Date.now() / 1000;
      if (t - this.lastPrune > 86400) {
        try {
          this.open().prepare("DELETE FROM calls WHERE ts < ?").run(t - KEEP_DAYS * 86400);
          this.lastPrune = t;
        } catch (e) {
          log("agentuse: prune", e);
        }
      }
      this.timer = setTimeout(tick, SCAN_EVERY_MS);
      this.timer.unref?.();
    };
    this.timer = setTimeout(tick, 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    try { this.db?.close(); } catch { /* ignore */ }
    this.db = null;
  }

  totals(days: number): Record<string, [string, number]> {
    const out: Record<string, [string, number]> = {};
    try {
      const db = this.open();
      for (const r of db
        .prepare("SELECT conv, engine, SUM(cost) AS cost FROM calls WHERE ts >= ? GROUP BY conv, engine ORDER BY cost")
        .all(dayStart(days)) as Array<{ conv: string; engine: string; cost: number }>) {
        out[String(r.conv)] = [String(r.engine), Number(r.cost || 0)];
      }
    } catch (e) {
      log("agentuse totals failed", e);
    }
    return out;
  }

  agents(
    days: number,
    plugins: Record<string, Record<string, number>>,
    titles: Record<string, string>,
  ): Array<{ id: string; name: string; engine: string; cost: number; plugins: Array<[string, number]>; calls: number }> {
    const rows = new Map<string, { id: string; name: string; engine: string; cost: number; used: Record<string, number> }>();
    for (const [conv, [engine, cost]] of Object.entries(this.totals(days))) {
      const key = conv in titles ? conv : `other:${engine}`;
      let r = rows.get(key);
      if (!r) {
        r = { id: key, name: titles[conv] || "Other conversations", engine, cost: 0, used: {} };
        rows.set(key, r);
      }
      r.cost += cost;
      for (const [name, n] of Object.entries(plugins[conv] || {})) {
        r.used[name] = (r.used[name] || 0) + n;
      }
    }
    const out = [...rows.values()].map((r) => {
      const used = Object.entries(r.used).sort((a, b) => b[1] - a[1]);
      return {
        id: r.id,
        name: r.name,
        engine: r.engine,
        cost: Math.round(r.cost * 100) / 100,
        plugins: used.slice(0, 4) as Array<[string, number]>,
        calls: used.reduce((acc, [, n]) => acc + n, 0),
      };
    });
    out.sort((a, b) => b.cost - a.cost);
    return out;
  }
}
