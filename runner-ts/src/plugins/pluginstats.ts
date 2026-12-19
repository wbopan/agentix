// Plugins page: what each installed agy plugin holds, whether it actually works, and how its tools are used
// (runner/pluginstats.py).
//
// - Inventory: ~/.gemini/config/plugins/<name>/ (plugin.json, mcp_config.json, skills/<skill>/SKILL.md,
//   skills/<skill>/scripts/<cli>) plus the plugin's entry in ~/.gemini/config/hooks.json.
// - Check: a real call of one side-effect-free tool over MCP (initialize, tools/list, tools/call) whose result is
//   inspected, every 30 minutes (paid tools less often). A server that answers but returns an error, nothing, or
//   stale data fails the check. A deployment registers its plugins' checks as `overlay.canaries`.
// - Calls: every MCP tool call agents made, read from the conversation files (agy: step 132, call_mcp_tool; Claude
//   Code: mcp__<server>__<tool> tool_use and its tool_result in the transcripts under ~/.claude/projects; Codex: the
//   McpToolCall items in ~/.codex/sessions), with its latency, outcome and an estimate of the tokens it returned.
//   Only these numbers are kept, never the arguments or the returned text.
//
// Everything lives in STATE/plugins.db, in the schema the Python runner uses, so either runner reads what the other
// wrote. Files are read on from where the last read stopped (byte offset or step index), one file at a time with the
// event loop free in between.

import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { readJson } from "../env/fsx";
import { logger, now, sleep } from "../env/log";
import { AGY_CLI, HOME, STATE } from "../env/paths";
import { overlay } from "../overlay";

const log = logger("pluginstats");

export const CHECK_EVERY = 30 * 60;
export const SCAN_EVERY = 60;
export const SCAN_DAYS = 30;
export const KEEP_DAYS = 90;
export const CHECK_TEXT_MAX = 300;
const UA = "agentix-runner/1";
const FILE_TEXT_MAX = 4 * 1024 * 1024;

// ---- checks a deployment registers -------------------------------------------------------------------------------

/** f(result text) -> what is wrong, or null. */
export type CanaryCheck = (text: string) => string | null;
/** [tool, or null for tools/list only; its arguments; extra check of the result or null; seconds between checks]. */
export type Canary = [string | null, Record<string, unknown>, CanaryCheck | null, number];
export type Canaries = Record<string, Canary>;

/** The newest YYYY-MM-DD date in the result is at most `days` days old. */
export function newestDateWithin(days: number): CanaryCheck {
  return (text) => {
    const dates = text.match(/\b20\d\d-\d\d-\d\d\b/g);
    if (!dates) return "no dates in the result";
    const newest = dates.reduce((a, b) => (b > a ? b : a));
    const [y, m, d] = newest.split("-").map(Number) as [number, number, number];
    const t = new Date();
    const age = Math.round((Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) - Date.UTC(y, m - 1, d)) / 86_400_000);
    return age <= days ? null : `newest day is ${newest}`;
  };
}

/** The result holds `word`, in any case. */
export function contains(word: string): CanaryCheck {
  return (text) => (text.toLowerCase().includes(word.toLowerCase()) ? null : `result has no '${word}'`);
}

/** The result matches `pattern` somewhere; else `problem`. */
export function matches(pattern: RegExp | string, problem: string): CanaryCheck {
  const re = typeof pattern === "string" ? new RegExp(pattern) : new RegExp(pattern.source, pattern.flags.replace("g", ""));
  return (text) => (re.test(text) ? null : problem);
}

const ERROR_TEXT = /^\s*(error|exception|traceback|failed|internal server error)\b/i;

/** Rough token count: a CJK character is about one token, other text about four characters. */
export function tokensOf(text: string): number {
  let cjk = 0, chars = 0;
  for (const ch of text) {
    chars++;
    const c = ch.codePointAt(0)!;
    if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xff00 && c <= 0xffef)) cjk++;
  }
  return cjk + Math.floor((chars - cjk + 3) / 4);
}

// ---- shared readers (also used by usage/agentuse.ts) -------------------------------------------------------------

/** Lenient access to a protobuf message (runner.py `Msg`): missing or malformed parts read as empty. Each message is
 * decoded once; a field's first value and the message inside it are kept for the next lookup. Varints are numbers,
 * exact up to 2^53. */
export class Msg {
  readonly fields: [number, number | Uint8Array][];
  private first: Map<number, number | Uint8Array> | null = null;
  private kids: Map<number, Msg> | null = null;

  constructor(data: unknown) {
    let fields: [number, number | Uint8Array][] = [];
    if (data instanceof Uint8Array) {
      try { fields = decodeProto(data); } catch { fields = []; }
    }
    this.fields = fields;
  }

  all(n: number): (number | Uint8Array)[] { return this.fields.filter(([f]) => f === n).map(([, v]) => v); }

  raw(n: number): number | Uint8Array | undefined {
    if (!this.first) {
      this.first = new Map();
      for (let i = this.fields.length - 1; i >= 0; i--) this.first.set(this.fields[i]![0], this.fields[i]![1]);
    }
    return this.first.get(n);
  }

  msg(...path: number[]): Msg {
    let m: Msg = this;
    for (const n of path) {
      if (!m.kids) m.kids = new Map();
      let sub = m.kids.get(n);
      if (!sub) m.kids.set(n, (sub = new Msg(m.raw(n))));
      m = sub;
    }
    return m;
  }

  msgs(n: number): Msg[] { return this.all(n).map((v) => new Msg(v)); }

  str(...path: number[]): string {
    const v = this.msg(...path.slice(0, -1)).raw(path.at(-1)!);
    return v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("utf8") : "";
  }

  int(...path: number[]): number {
    const v = this.msg(...path.slice(0, -1)).raw(path.at(-1)!);
    return typeof v === "number" ? v : 0;
  }
}

function varint(data: Uint8Array, i: number): [number, number] {
  let v = 0, mul = 1;
  for (;;) {
    if (i >= data.length) throw new RangeError("truncated");
    const c = data[i++]!;
    v += (c & 0x7f) * mul;
    if (c < 0x80) return [v, i];
    mul *= 128;
  }
}

/** One protobuf message as [(field, value)]; a value is a number (varint) or bytes (length-delimited, fixed). */
export function decodeProto(data: Uint8Array): [number, number | Uint8Array][] {
  const out: [number, number | Uint8Array][] = [];
  let i = 0;
  const n = data.length;
  while (i < n) {
    let key: number;
    [key, i] = varint(data, i);
    const wire = key % 8;
    let v: number | Uint8Array;
    if (wire === 2) {
      let size: number;
      [size, i] = varint(data, i);
      if (i + size > n) throw new RangeError("truncated");
      v = data.subarray(i, i + size);
      i += size;
    } else if (wire === 0) {
      [v, i] = varint(data, i);
    } else if (wire === 1) {
      v = data.subarray(i, i + 8);
      i += 8;
    } else if (wire === 5) {
      v = data.subarray(i, i + 4);
      i += 4;
    } else {
      throw new RangeError(`wire type ${wire}`);
    }
    out.push([Math.floor(key / 8), v]);
  }
  return out;
}

/** Run fn on a conversation database, read only (runner.py `with_db`). A file that cannot be opened normally (an
 * unrecovered -wal on a read-only file) is opened immutable; a locked or busy file is not, since that would hide
 * recent writes. */
export function withReadOnlyDb<T>(path: string, fn: (db: DatabaseSync) => T): T {
  let first: unknown;
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      return fn(db);
    } finally {
      db.close();
    }
  } catch (e) {
    if (/locked|busy/i.test(String((e as Error)?.message ?? e))) throw e;
    first = e;
  }
  try {
    const db = new DatabaseSync(`file:${path}?mode=ro&immutable=1`, { readOnly: true });
    try { return fn(db); } finally { db.close(); }
  } catch {
    throw first;
  }
}

/** A file's mtime exactly as Python's os.path.getmtime gives it, so `scanned.mtime` written by either runner
 * compares equal. null when the file is gone. */
export function fileMtime(path: string): number | null {
  try {
    const ns = statSync(path, { bigint: true }).mtimeNs;
    return Number(ns / 1_000_000_000n) + Number(ns % 1_000_000_000n) * 1e-9;
  } catch {
    return null;
  }
}

/** Seconds since the epoch of an ISO 8601 time as Python's datetime.fromisoformat reads it (no zone: local time),
 * or null. "Z" is UTC. */
export function isoSeconds(stamp: unknown): number | null {
  if (stamp === null || stamp === undefined) return null;
  const s = String(stamp).replace("Z", "+00:00");
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:.(\d\d)(?::(\d\d)(?::(\d\d)(?:\.(\d{3}|\d{6}))?)?)?(?:([+-])(\d\d):(\d\d)(?::(\d\d))?)?)?$/.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6]].map((x) => Number(x ?? 0)) as number[];
  if (mo! < 1 || mo! > 12 || d! < 1 || d! > 31 || h! > 23 || mi! > 59 || se! > 59) return null;
  const check = new Date(Date.UTC(y!, mo! - 1, d!));
  if (check.getUTCDate() !== d) return null;
  const frac = m[7] ? Number(m[7]) / 10 ** m[7].length : 0;
  let ms: number;
  if (m[8]) {
    const off = (Number(m[9]) * 3600 + Number(m[10]) * 60 + Number(m[11] ?? 0)) * (m[8] === "-" ? -1 : 1);
    ms = Date.UTC(y!, mo! - 1, d!, h!, mi!, se!) - off * 1000;
  } else {
    ms = new Date(y!, mo! - 1, d!, h!, mi!, se!).getTime();
  }
  return ms / 1000 + frac;
}

/** Read the whole lines of a file from byte offset `start`: onLine(line, offset of the line) for each line that ends
 * in a newline (a line still being written is left for later). Returns the offset after the last whole line. The
 * event loop gets a turn between chunks. Throws when the file cannot be read. */
export async function readLines(path: string, start: number, onLine: (line: Buffer, at: number) => void,
  chunk = 1 << 20): Promise<number> {
  const fd = openSync(path, "r");
  let offset = start, pos = start;
  let carry = Buffer.alloc(0);
  try {
    const buf = Buffer.allocUnsafe(chunk);
    for (;;) {
      const got = readSync(fd, buf, 0, chunk, pos);
      if (got <= 0) break;
      pos += got;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
      let s = 0;
      for (let nl = data.indexOf(10, s); nl >= 0; nl = data.indexOf(10, s)) {
        onLine(data.subarray(s, nl + 1), offset);
        offset += nl + 1 - s;
        s = nl + 1;
      }
      carry = Buffer.from(data.subarray(s));
      await yieldLoop();
    }
  } finally {
    closeSync(fd);
  }
  return offset;
}

/** The first `max` characters of a text file, or null. */
export function readHead(path: string, max = FILE_TEXT_MAX): string | null {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const buf = Buffer.allocUnsafe(max * 4);
    let got = 0;
    for (let n; got < buf.length && (n = readSync(fd, buf, got, buf.length - got, got)) > 0;) got += n;
    const text = buf.subarray(0, got).toString("utf8");
    if (text.length <= max) return text;
    return [...text.slice(0, max * 2)].slice(0, max).join("");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Entries of a folder as a shell `*` lists them: sorted, without hidden ones. */
export function listNames(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => !n.startsWith(".")).sort(); } catch { return []; }
}

/** Every file under `dir` (any depth, hidden entries skipped) whose name ends with `suffix`. */
export function findFiles(dir: string, suffix: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(suffix)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** Claude Code transcripts under a projects folder: <project>/<session>.jsonl and their subagents'
 * <project>/<session>/subagents/<agent>.jsonl. */
export function claudeTranscripts(dir: string): string[] {
  const out: string[] = [];
  for (const proj of listNames(dir)) {
    const root = join(dir, proj);
    for (const n of listNames(root)) if (n.endsWith(".jsonl")) out.push(join(root, n));
  }
  for (const proj of listNames(dir)) {
    const root = join(dir, proj);
    for (const s of listNames(root)) {
      for (const n of listNames(join(root, s, "subagents"))) if (n.endsWith(".jsonl")) out.push(join(root, s, "subagents", n));
    }
  }
  return out;
}

/** agy conversation files: <data dir>/conversations/*.db of each data dir. */
export function agyConversations(dirs: string[]): string[] {
  return dirs.flatMap((d) => listNames(join(d, "conversations")).filter((n) => n.endsWith(".db")).map((n) => join(d, "conversations", n)));
}

export const stem = (path: string) => basename(path, extname(path));
export const round2 = (x: number) => Math.round(x * 100) / 100;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

// ---- inventory ---------------------------------------------------------------------------------------------------

export interface PluginPlaces {
  /** ~/.gemini/config/plugins */
  pluginsDir: string;
  /** ~/.gemini/config/hooks.json */
  hooksFile: string;
}

export function pluginPlaces(home = HOME): PluginPlaces {
  return { pluginsDir: join(home, ".gemini", "config", "plugins"), hooksFile: join(home, ".gemini", "config", "hooks.json") };
}

function skillDescription(path: string): string {
  const head = readHead(path, 4000);
  if (head === null) return "";
  const m = /^description:\s*(.+)$/m.exec(head);
  return m ? m[1]!.trim().replace(/^"+|"+$/g, "") : "";
}

function mcpServers(pluginsDir: string, name: string): Record<string, any> {
  const doc = readJson<any>(join(pluginsDir, name, "mcp_config.json"), {});
  return isObj(doc) && isObj(doc.mcpServers) ? doc.mcpServers : {};
}

/** [server, url] of a plugin's HTTP MCP server, or [null, null]. */
export function mcpOf(name: string, pluginsDir = pluginPlaces().pluginsDir): [string | null, string | null] {
  for (const [server, conf] of Object.entries(mcpServers(pluginsDir, name))) {
    if (isObj(conf) && conf.url) return [server, String(conf.url)];
  }
  return [null, null];
}

/** Extra HTTP headers configured for a plugin's MCP server, or {}. */
export function mcpHeadersOf(name: string, pluginsDir = pluginPlaces().pluginsDir): Record<string, string> {
  for (const conf of Object.values(mcpServers(pluginsDir, name))) {
    if (isObj(conf) && conf.url) return isObj(conf.headers) ? { ...conf.headers } : {};
  }
  return {};
}

export interface PluginInfo {
  name: string;
  display: string;
  version: string;
  description: string;
  enabled: boolean;
  server: string | null;
  checkable: boolean;
  skills: { name: string; description: string }[];
  clis: string[];
  hooks: string[];
  icon: boolean;
  [more: string]: unknown;
}

/** Every installed plugin. */
export function inventory(enabled: Record<string, boolean> = {}, places = pluginPlaces()): PluginInfo[] {
  const hooksDoc = readJson<any>(places.hooksFile, {});
  const hooks: Record<string, any> = isObj(hooksDoc) ? hooksDoc : {};
  const out: PluginInfo[] = [];
  for (const name of listNames(places.pluginsDir)) {
    const root = join(places.pluginsDir, name);
    if (!existsSync(join(root, "plugin.json"))) continue;
    const metaDoc = readJson<any>(join(root, "plugin.json"), {});
    const meta: Record<string, any> = isObj(metaDoc) ? metaDoc : {};
    const skills: PluginInfo["skills"] = [];
    const clis: string[] = [];
    for (const skill of listNames(join(root, "skills"))) {
      const sdir = join(root, "skills", skill);
      if (!existsSync(join(sdir, "SKILL.md"))) continue;
      skills.push({ name: skill, description: skillDescription(join(sdir, "SKILL.md")) });
      for (const base of listNames(join(sdir, "scripts"))) {
        const s = join(sdir, "scripts", base);
        if (base.includes(".") || clis.includes(base)) continue;
        try {
          if (!statSync(s).isFile()) continue;
          accessSync(s, constants.X_OK);
        } catch { continue; }
        clis.push(base);
      }
    }
    let [server, url] = mcpOf(name, places.pluginsDir);
    if (!server) server = Object.keys(mcpServers(places.pluginsDir, name))[0] ?? null; // a local (stdio) server: listed, not checked
    out.push({
      name,
      display: meta.displayName || name,
      version: meta.version || "",
      description: meta.description || "",
      enabled: enabled[name] ?? true,
      server,
      checkable: !!url,
      skills,
      clis,
      hooks: Object.keys(isObj(hooks[name]) ? hooks[name] : {}).sort(),
      icon: isFile(join(root, "icon.png")),
    });
  }
  return out;
}

function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

export function iconPath(name: string, pluginsDir = pluginPlaces().pluginsDir): string | null {
  const p = join(pluginsDir, basename(name), "icon.png");
  return isFile(p) ? p : null;
}

// ---- MCP client --------------------------------------------------------------------------------------------------

export class McpError extends Error {}

/** A minimal streamable-HTTP MCP client: JSON or SSE answers, keeps Mcp-Session-Id. */
export class Mcp {
  session: string | null = null;
  seq = 0;

  constructor(readonly url: string, readonly timeoutMs = 45_000, readonly headers: Record<string, string> = {}) {}

  private async post(payload: Record<string, unknown>): Promise<Record<string, any> | null> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": UA,
      "MCP-Protocol-Version": "2025-06-18", ...this.headers,
    };
    if (this.session) headers["Mcp-Session-Id"] = this.session;
    let body: string, ctype: string;
    try {
      const r = await fetch(this.url, { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(this.timeoutMs) });
      if (r.status >= 400) {
        let text = (await r.text()).slice(0, 2000).trim();
        try {
          const doc = JSON.parse(text);
          if (isObj(doc)) text = doc.title || (isObj(doc.error) ? doc.error.message : doc.error ? undefined : undefined) || text;
        } catch { /* not JSON */ }
        throw new McpError(`HTTP ${r.status} ${String(text).slice(0, 200)}`);
      }
      this.session = r.headers.get("Mcp-Session-Id") || this.session;
      body = await r.text();
      ctype = r.headers.get("Content-Type") || "";
    } catch (e) {
      if (e instanceof McpError) throw e;
      const err = e as Error & { cause?: Error };
      if (err?.name === "TimeoutError") throw new McpError("timed out");
      throw new McpError(String(err?.cause?.message || err?.message || e));
    }
    if (!("id" in payload)) return null;
    let msgs: unknown[] = [];
    if (ctype.includes("text/event-stream")) {
      for (const block of body.split("\n\n")) {
        const data = block.split(/\r\n|\r|\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        if (data) {
          try { msgs.push(JSON.parse(data)); } catch { /* not a message */ }
        }
      }
    } else if (body.trim()) {
      let doc: unknown;
      try { doc = JSON.parse(body); } catch { throw new McpError(`unreadable answer: ${body.slice(0, 200)}`); }
      msgs = Array.isArray(doc) ? doc : [doc];
    }
    for (const m of msgs) {
      if (isObj(m) && m.id === payload.id) {
        if (m.error) throw new McpError(String((isObj(m.error) && m.error.message) || JSON.stringify(m.error)));
        return isObj(m.result) ? m.result : {};
      }
    }
    throw new McpError(`no answer to ${payload.method}`);
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> {
    this.seq += 1;
    return (await this.post({ jsonrpc: "2.0", id: this.seq, method, params }))!;
  }

  async notify(method: string): Promise<void> { await this.post({ jsonrpc: "2.0", method }); }

  async open(): Promise<void> {
    await this.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agentix-runner", version: "1" } });
    await this.notify("notifications/initialized");
  }
}

export function resultText(result: Record<string, any>): string {
  const content = Array.isArray(result.content) ? result.content : [];
  return content.filter((c: any) => isObj(c) && c.type === "text").map((c: any) => c.text || "").join("\n").trim();
}

export interface Probe {
  ts: number;
  tool: string;
  ok: boolean;
  error: string;
  text: string;
  tools: { name: string; description: string }[] | null;
  secs: number;
}

/** Call the plugin's canary tool (or only list its tools) and judge the result; null for a plugin without an HTTP
 * MCP server. */
export async function probe(name: string, canaries: Canaries = overlay.canaries ?? {},
  pluginsDir = pluginPlaces().pluginsDir, timeoutMs = 45_000): Promise<Probe | null> {
  const canary = Object.prototype.hasOwnProperty.call(canaries, name) ? canaries[name] : undefined;
  const [, url] = mcpOf(name, pluginsDir);
  if (!url) return null;
  const headers = mcpHeadersOf(name, pluginsDir);
  const t0 = now();
  const canaryTool = canary && canary[0] ? canary[0] : null;
  const out: Probe = { ts: t0, tool: canaryTool || "tools/list", ok: false, error: "", text: "", tools: null, secs: 0 };
  try {
    const c = new Mcp(url, timeoutMs, headers);
    await c.open();
    const listed = await c.call("tools/list");
    out.tools = (Array.isArray(listed.tools) ? listed.tools : []).filter(isObj)
      .map((t: any) => ({ name: t.name ?? null, description: String(t.description || "").trim() }));
    if (canaryTool) {
      const [tool, args, check] = canary!;
      if (!out.tools!.some((t) => t.name === tool)) throw new McpError(`${tool} is not offered`);
      const res = await c.call("tools/call", { name: tool, arguments: args });
      const text = resultText(res);
      out.text = text.slice(0, CHECK_TEXT_MAX);
      if (res.isError) throw new McpError(text.slice(0, 300) || "the tool returned an error");
      if (!text) throw new McpError("empty result");
      if (ERROR_TEXT.test(text)) throw new McpError(text.slice(0, 300));
      const problem = check ? check(text) : null;
      if (problem) throw new McpError(problem);
    } else if (!out.tools!.length) {
      throw new McpError("no tools");
    }
    out.ok = true;
  } catch (e) {
    // A broken server or check must not stop the checker.
    out.error = e instanceof McpError ? e.message.slice(0, 500) : `${(e as Error)?.name ?? "Error"}: ${(e as Error)?.message ?? e}`;
  }
  out.secs = round2(now() - t0);
  return out;
}

// ---- the store ---------------------------------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (conv TEXT, idx INTEGER, ts REAL, plugin TEXT, tool TEXT, secs REAL,
  ok INTEGER, tokens INTEGER, PRIMARY KEY (conv, idx));
CREATE INDEX IF NOT EXISTS calls_plugin ON calls (plugin, ts);
CREATE TABLE IF NOT EXISTS scanned (path TEXT PRIMARY KEY, mtime REAL, next_idx INTEGER);
CREATE TABLE IF NOT EXISTS checks (plugin TEXT, ts REAL, ok INTEGER, secs REAL, tool TEXT, text TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS checks_plugin ON checks (plugin, ts);
CREATE TABLE IF NOT EXISTS toolsets (plugin TEXT PRIMARY KEY, ts REAL, tools TEXT);
`;

/** [conv, idx, ts, plugin, tool, secs, ok, tokens] */
type CallRow = [string, number, number, string, string, number | null, number, number];

function pct(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return round2(s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]!);
}

/** The plugin a Claude Code or Codex MCP server name belongs to: `plugin_<marketplace>-infra_infra` (installed
 * plugin), `claude_ai_infra` or `claude_ai_infra_2` (claude.ai connector), `infra` (a server of its own); byServer
 * maps a plugin's server name, lowercased, to the plugin. null when it is no plugin's. */
export function pluginOfServer(server: string, byServer: Map<string, string>): string | null {
  const m = /^plugin_(.+?)_[^_]+$/.exec(server);
  if (m) return m[1]!;
  const name = server.replace(/^claude_ai_/, "").replace(/_\d+$/, "").toLowerCase();
  return byServer.get(name) ?? null;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => isObj(b) && b.type === "text").map((b: any) => String(b.text || "")).join("\n");
  return "";
}

/** The local midnights of the last n days, oldest first, in seconds. */
export function dayStarts(n: number): number[] {
  const t = new Date();
  const out: number[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(t.getFullYear(), t.getMonth(), t.getDate() - i).getTime() / 1000);
  return out;
}

/** "a__b__c__d" split like Python's str.split("__", 2). */
function splitMax(s: string, by: string, max: number): string[] {
  const out: string[] = [];
  let rest = s;
  while (out.length < max) {
    const i = rest.indexOf(by);
    if (i < 0) break;
    out.push(rest.slice(0, i));
    rest = rest.slice(i + by.length);
  }
  out.push(rest);
  return out;
}

export interface CheckJson { ts: number; ok: boolean; secs: number; tool: string; text: string; error: string }

export interface PluginStatsOptions {
  /** The real home folder: where plugins, Claude Code and Codex transcripts and agy conversations are found. */
  home?: string;
  /** The runner's state folder; the database is <state>/plugins.db. */
  state?: string;
  /** agy data dirs whose conversations/*.db are scanned (default the CLI's under `home`). */
  convDirs?: string[];
  /** Claude Code's projects folder, or null to skip. */
  claudeDir?: string | null;
  /** Codex's sessions folder (YYYY/MM/DD/rollout-*.jsonl), or null to skip. */
  codexDir?: string | null;
  places?: PluginPlaces;
  /** () -> {plugin: enabled} */
  enabled?: () => Record<string, boolean>;
  /** The plugins' checks (default: the deployment overlay's, read at each use). */
  canaries?: () => Canaries;
  mcpTimeoutMs?: number;
}

export class PluginStats {
  readonly path: string;
  readonly convDirs: string[];
  readonly claudeDir: string | null;
  readonly codexDir: string | null;
  readonly places: PluginPlaces;
  private readonly enabled: () => Record<string, boolean>;
  private readonly canaries: () => Canaries;
  private readonly mcpTimeoutMs: number;
  private readonly checking = new Set<string>();
  private conn: DatabaseSync | null = null;
  private abort: AbortController | null = null;

  constructor(o: PluginStatsOptions = {}) {
    const home = o.home ?? HOME;
    this.path = join(o.state ?? STATE, "plugins.db");
    this.convDirs = o.convDirs ?? [home === HOME ? AGY_CLI : join(home, ".gemini", "antigravity-cli")];
    this.claudeDir = o.claudeDir === undefined ? join(home, ".claude", "projects") : o.claudeDir;
    this.codexDir = o.codexDir === undefined ? join(home, ".codex", "sessions") : o.codexDir;
    this.places = o.places ?? pluginPlaces(home);
    this.enabled = o.enabled ?? (() => ({}));
    this.canaries = o.canaries ?? (() => overlay.canaries ?? {});
    this.mcpTimeoutMs = o.mcpTimeoutMs ?? 45_000;
  }

  private db(): DatabaseSync {
    if (!this.conn) {
      mkdirSync(dirname(this.path), { recursive: true });
      const db = new DatabaseSync(this.path);
      db.exec("PRAGMA busy_timeout = 10000");
      db.exec(SCHEMA);
      this.conn = db;
    }
    return this.conn;
  }

  close(): void {
    this.stop();
    this.conn?.close();
    this.conn = null;
  }

  private all(sql: string, ...params: any[]): Record<string, any>[] {
    return this.db().prepare(sql).all(...params) as Record<string, any>[];
  }

  private tx(fn: () => void): void {
    const db = this.db();
    db.exec("BEGIN");
    try {
      fn();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  inventory(): PluginInfo[] { return inventory(this.enabled(), this.places); }

  // -- the call log --

  private agyCallRow(conv: string, idx: number, status: number, payload: unknown): CallRow | null {
    const m = new Msg(payload);
    const call = m.msg(5, 4);
    if (call.str(2) !== "call_mcp_tool") return null;
    let a: unknown;
    try { a = JSON.parse(call.str(3) || "{}"); } catch { return null; }
    if (!isObj(a)) return null;
    const server = String(a.ServerName || "");
    const plugin = server.includes("_") ? server.split("_")[0]! : server;
    const t0 = m.msg(5, 6), t1 = m.msg(5, 8);
    const start = t0.int(1) + t0.int(2) / 1e9;
    const end = t1.int(1) + t1.int(2) / 1e9;
    let text = m.msg(140, 2).str(1).replace(/^(Created At: .*\n)?(Completed At: .*\n)?/, "");
    const error = m.str(31, 2);
    let sizeText = text;
    const saved = /saved to: file:\/\/(\S+)/.exec(text);
    if (saved) {
      const got = readHead(saved[1]!);
      if (got !== null) text = sizeText = got;
    }
    const ok = status === 3 && !error && !ERROR_TEXT.test(text);
    return [conv, idx, start || end, plugin, String(a.ToolName || ""),
      start && end >= start ? round2(end - start) : null, ok ? 1 : 0, tokensOf(sizeText)];
  }

  /** Read new MCP tool calls from agy conversations changed in the last SCAN_DAYS days. A step still running is
   * read again next time. */
  async scanAgy(): Promise<void> {
    for (const [path, mtime, start] of this.changed(agyConversations(this.convDirs))) {
      await yieldLoop();
      let rows: { idx: number; status: number; step_payload: unknown }[];
      try {
        rows = withReadOnlyDb(path, (db) => db.prepare(
          "SELECT idx, status, step_payload FROM steps WHERE step_type = 132 AND idx >= ? ORDER BY idx").all(start) as any);
      } catch {
        continue;
      }
      const conv = stem(path);
      const out: CallRow[] = [];
      let nextIdx: number | null = null;
      for (const { idx, status, step_payload } of rows) {
        if (status !== 3 && status !== 6 && status !== 7) {
          nextIdx ??= idx;
          continue;
        }
        const r = this.agyCallRow(conv, idx, status, step_payload);
        if (r) out.push(r);
      }
      nextIdx ??= rows.length ? rows.at(-1)!.idx + 1 : start;
      this.store(path, mtime, nextIdx, out);
    }
  }

  /** Read new MCP tool calls from Claude Code transcripts changed in the last SCAN_DAYS days. A call is stored once
   * its result is in; `scanned.next_idx` is the byte offset to read on from, never past a call still open. */
  async scanClaude(): Promise<void> {
    if (!this.claudeDir || !isDir(this.claudeDir)) return;
    const byServer = this.servers();
    for (const [path, mtime, start] of this.changed(claudeTranscripts(this.claudeDir))) {
      await yieldLoop();
      const conv = stem(path);
      // tool_use id -> [idx, line offset, start, plugin, tool]
      const open = new Map<unknown, [number, number, number | null, string, string]>();
      const out: CallRow[] = [];
      let offset: number;
      try {
        offset = await readLines(path, start, (raw, at) => {
          if (!raw.includes('"tool_use')) return;
          let m: any;
          try { m = JSON.parse(raw.toString("utf8")); } catch { return; }
          const content = isObj(m) && isObj(m.message) ? m.message.content : null;
          if (!Array.isArray(content)) return;
          content.forEach((b: unknown, i: number) => {
            if (!isObj(b)) return;
            if (b.type === "tool_use" && String(b.name || "").startsWith("mcp__")) {
              const parts = splitMax(b.name, "__", 2);
              const plugin = parts.length === 3 ? pluginOfServer(parts[1]!, byServer) : null;
              if (plugin) open.set(b.id ?? null, [at * 16 + Math.min(i, 15), at, isoSeconds(m.timestamp), plugin, parts[2]!]);
            } else if (b.type === "tool_result" && open.has(b.tool_use_id ?? null)) {
              const [idx, , t0, plugin, tool] = open.get(b.tool_use_id ?? null)!;
              open.delete(b.tool_use_id ?? null);
              const t1 = isoSeconds(m.timestamp);
              const text = contentText(b.content);
              let sizeText = text;
              // Claude Code keeps a result too large for the context in a file and says so; the call itself worked.
              const big = /^Error: result \([\d,]+ characters\) exceeds maximum allowed tokens/.test(text);
              const saved = /saved to:? (\/\S+?)\.?(?:\s|$)/.exec(text);
              if (saved) sizeText = readHead(saved[1]!) ?? sizeText;
              const ok = !b.is_error && (big || !ERROR_TEXT.test(text));
              out.push([conv, idx, t0 || t1 || mtime, plugin, tool,
                t0 && t1 && t1 >= t0 ? round2(t1 - t0) : null, ok ? 1 : 0, tokensOf(sizeText)]);
            }
          });
        });
      } catch {
        continue;
      }
      // A call still waiting for its result is read again next time, from its own line.
      const nextIdx = Math.min(...[...open.values()].map((c) => c[1]), offset);
      this.store(path, mtime, nextIdx, out);
    }
  }

  /** Read new MCP tool calls from Codex transcripts changed in the last SCAN_DAYS days. Codex writes each call once,
   * finished, as one `item_completed` line holding an McpToolCall; `scanned.next_idx` is the byte offset to read on
   * from. */
  async scanCodex(): Promise<void> {
    if (!this.codexDir || !isDir(this.codexDir)) return;
    const byServer = this.servers();
    for (const [path, mtime, start] of this.changed(findFiles(this.codexDir, ".jsonl"))) {
      await yieldLoop();
      const conv = stem(path);
      const out: CallRow[] = [];
      let offset: number;
      try {
        offset = await readLines(path, start, (raw, at) => {
          if (!raw.includes('"McpToolCall"')) return;
          let m: any;
          try { m = JSON.parse(raw.toString("utf8")); } catch { return; }
          const p = isObj(m) ? m.payload : null;
          const item = isObj(p) && p.type === "item_completed" ? p.item : null;
          if (!isObj(item) || item.type !== "McpToolCall") return;
          const plugin = pluginOfServer(String(item.server || ""), byServer);
          if (!plugin) return;
          const result: Record<string, any> = isObj(item.result) ? item.result : {};
          const text = contentText(result.content);
          const ok = item.status === "completed" && !result.isError && !item.error && !ERROR_TEXT.test(text);
          const t0 = p.started_at_ms, t1 = p.completed_at_ms;
          const d = isObj(item.duration) ? item.duration : null;
          const secs = d ? round2((d.secs ?? 0) + (d.nanos ?? 0) / 1e9) : t0 && t1 && t1 >= t0 ? round2((t1 - t0) / 1000) : null;
          const ts = t0 || t1 ? (t0 || t1) / 1000 : isoSeconds(m.timestamp) || mtime;
          out.push([conv, at, ts, plugin, String(item.tool || ""), secs, ok ? 1 : 0, tokensOf(text)]);
        });
      } catch {
        continue;
      }
      this.store(path, mtime, offset, out);
    }
  }

  /** All three scans. */
  async scan(): Promise<void> {
    await this.scanAgy();
    await this.scanClaude();
    await this.scanCodex();
  }

  /** {a plugin's MCP server name, lowercased: the plugin}. */
  private servers(): Map<string, string> {
    const by = new Map<string, string>();
    for (const p of inventory({}, this.places)) {
      if (p.server && !by.has(p.server.toLowerCase())) by.set(p.server.toLowerCase(), p.name);
    }
    return by;
  }

  /** [path, mtime, offset to read on from] of each file changed since it was last read, within SCAN_DAYS. */
  private changed(paths: string[]): [string, number, number][] {
    const cutoff = now() - SCAN_DAYS * 86400;
    const seen = new Map<string, [number, number]>();
    for (const r of this.all("SELECT path, mtime, next_idx FROM scanned")) seen.set(r.path, [r.mtime, r.next_idx]);
    const out: [string, number, number][] = [];
    for (const path of paths) {
      const mtime = fileMtime(path);
      if (mtime === null) continue;
      const old = seen.get(path);
      if (mtime < cutoff || (old && old[0] === mtime)) continue;
      out.push([path, mtime, old ? Number(old[1]) || 0 : 0]);
    }
    return out;
  }

  private store(path: string, mtime: number, nextIdx: number, rows: CallRow[]): void {
    this.tx(() => {
      const ins = this.db().prepare(
        "INSERT OR REPLACE INTO calls (conv, idx, ts, plugin, tool, secs, ok, tokens) VALUES (?,?,?,?,?,?,?,?)");
      for (const r of rows) ins.run(...r);
      this.db().prepare("INSERT OR REPLACE INTO scanned (path, mtime, next_idx) VALUES (?,?,?)").run(path, mtime, nextIdx);
    });
  }

  // -- checks --

  /** Check a plugin now; null when it has no HTTP MCP server or a check of it is already running. */
  async check(name: string): Promise<CheckJson | null> {
    if (this.checking.has(name)) return null;
    this.checking.add(name);
    let r: Probe | null;
    try {
      r = await probe(name, this.canaries(), this.places.pluginsDir, this.mcpTimeoutMs);
    } finally {
      this.checking.delete(name);
    }
    if (!r) return null;
    this.tx(() => {
      this.db().prepare("INSERT INTO checks (plugin, ts, ok, secs, tool, text, error) VALUES (?,?,?,?,?,?,?)")
        .run(name, r.ts, r.ok ? 1 : 0, r.secs, r.tool, r.text, r.error);
      if (r.tools?.length) {
        this.db().prepare("INSERT OR REPLACE INTO toolsets (plugin, ts, tools) VALUES (?,?,?)").run(name, r.ts, JSON.stringify(r.tools));
      }
    });
    return this.lastCheck(name);
  }

  /** Enabled plugins with an HTTP MCP server whose last check is older than their interval. */
  due(): string[] {
    const t = now();
    const last = new Map<string, number>();
    for (const r of this.all("SELECT plugin, MAX(ts) AS ts FROM checks GROUP BY plugin")) last.set(r.plugin, r.ts);
    const canaries = this.canaries();
    return inventory(this.enabled(), this.places)
      .filter((p) => mcpOf(p.name, this.places.pluginsDir)[1] && p.enabled)
      .map((p) => p.name)
      .filter((n) => t - (last.get(n) ?? 0) >= (canaries[n]?.[3] ?? CHECK_EVERY));
  }

  lastCheck(name: string): CheckJson | null {
    const r = this.all("SELECT * FROM checks WHERE plugin = ? ORDER BY ts DESC LIMIT 1", name)[0];
    return r ? checkJson(r) : null;
  }

  /** Remove calls and checks older than KEEP_DAYS. */
  prune(): void {
    const cut = now() - KEEP_DAYS * 86400;
    this.tx(() => {
      this.db().prepare("DELETE FROM calls WHERE ts < ?").run(cut);
      this.db().prepare("DELETE FROM checks WHERE ts < ?").run(cut);
    });
  }

  /** The background loop: scan calls every minute, run due checks, prune old rows daily. */
  async run(signal: AbortSignal, firstDelayMs = 20_000): Promise<void> {
    await sleep(firstDelayMs, signal);
    let lastPrune = 0;
    while (!signal.aborted) {
      try {
        await this.scan();
        for (const name of this.due()) {
          if (signal.aborted) break;
          await this.check(name);
        }
        if (now() - lastPrune > 86400) {
          this.prune();
          lastPrune = now();
        }
      } catch (e) {
        log((e as Error)?.name ?? "Error", (e as Error)?.message ?? e);
      }
      await sleep(SCAN_EVERY * 1000, signal);
    }
  }

  start(): void {
    if (this.abort) return;
    this.abort = new AbortController();
    void this.run(this.abort.signal);
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
  }

  // -- what the app reads --

  /** Every installed plugin with its last check, the day's check strip, 7-day call counts and the calls of each of
   * the last 7 local days (`daily`, oldest first, today last); `only` limits it to one plugin. */
  overview(only?: string): PluginInfo[] {
    const t = now();
    const since = t - 7 * 86400, day = t - 86400;
    const days = dayStarts(7);
    const usage = new Map<string, Record<string, any>>();
    for (const r of this.all("SELECT plugin, COUNT(*) AS n, SUM(1 - ok) AS fails FROM calls WHERE ts >= ? GROUP BY plugin", since)) usage.set(r.plugin, r);
    const daily = new Map<string, number[]>();
    for (const r of this.all("SELECT plugin, ts FROM calls WHERE ts >= ?", days[0]!)) {
      let d = daily.get(r.plugin);
      if (!d) daily.set(r.plugin, (d = days.map(() => 0)));
      d[days.filter((s) => r.ts >= s).length - 1]! += 1;
    }
    const counts = new Map<string, number>();
    for (const r of this.all("SELECT plugin, tools FROM toolsets")) counts.set(r.plugin, (JSON.parse(r.tools || "[]") as unknown[]).length);
    const strips = new Map<string, boolean[]>();
    for (const r of this.all("SELECT plugin, ts, ok FROM checks WHERE ts >= ? ORDER BY ts", day)) {
      let s = strips.get(r.plugin);
      if (!s) strips.set(r.plugin, (s = []));
      s.push(!!r.ok);
    }
    const last = new Map<string, CheckJson>();
    for (const r of this.all("SELECT c.* FROM checks c JOIN (SELECT plugin, MAX(ts) ts FROM checks GROUP BY plugin) m "
      + "ON c.plugin = m.plugin AND c.ts = m.ts")) last.set(r.plugin, checkJson(r));
    const out: PluginInfo[] = [];
    for (const p of inventory(this.enabled(), this.places)) {
      if (only && p.name !== only) continue;
      const u = usage.get(p.name);
      Object.assign(p, {
        check: p.server ? (last.get(p.name) ?? null) : null, recent: strips.get(p.name) ?? [],
        calls: u ? u.n : 0, fails: u ? u.fails : 0, tools_count: counts.get(p.name) ?? 0,
        daily: daily.get(p.name) ?? days.map(() => 0),
      });
      out.push(p);
    }
    return out;
  }

  /** {conversation id: {plugin: calls}} since a time, for Runtime > Usage's agents. A Claude subagent's calls count
   * for the conversation that started it and a Codex rollout's for its thread id, as agentuse.ts keys them. */
  byConversation(since: number): Record<string, Record<string, number>> {
    const parent = new Map<string, string>();
    for (const r of this.all("SELECT path FROM scanned")) {
      const parts = String(r.path).split(sep);
      const name = stem(parts.at(-1)!);
      if (parts.length > 2 && parts.at(-2) === "subagents") parent.set(name, parts.at(-3)!);
      else if (name.startsWith("rollout-")) {
        const found = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(name);
        if (found) parent.set(name, found[1]!);
      }
    }
    const out: Record<string, Record<string, number>> = {};
    for (const r of this.all("SELECT conv, plugin, COUNT(*) AS n FROM calls WHERE ts >= ? GROUP BY conv, plugin", since)) {
      const d = (out[parent.get(r.conv) ?? r.conv] ??= {});
      d[r.plugin] = (d[r.plugin] ?? 0) + r.n;
    }
    return out;
  }

  /** One plugin's overview row; throws UnknownPlugin. */
  row(name: string): PluginInfo {
    const got = this.overview(name);
    if (!got.length) throw new UnknownPlugin(name);
    return got[0]!;
  }

  /** One plugin with per-tool stats over `days` days and the last day's checks; throws UnknownPlugin. */
  detail(name: string, days = 7): PluginInfo {
    const p = inventory(this.enabled(), this.places).find((x) => x.name === name);
    if (!p) throw new UnknownPlugin(name);
    const t = now();
    const since = t - days * 86400;
    const ts = this.all("SELECT tools FROM toolsets WHERE plugin = ?", name)[0];
    const listed: { name: string; description: string }[] = ts ? JSON.parse(ts.tools) : [];
    const rows = this.all("SELECT tool, ts, secs, ok, tokens FROM calls WHERE plugin = ? AND ts >= ?", name, since);
    const checks = this.all("SELECT * FROM checks WHERE plugin = ? AND ts >= ? ORDER BY ts", name, t - 86400);
    const lastCalls = new Map<string, number>();
    for (const r of this.all("SELECT tool, MAX(ts) AS ts FROM calls WHERE plugin = ? GROUP BY tool", name)) lastCalls.set(r.tool, r.ts);
    const by = new Map<string, Record<string, any>[]>();
    for (const r of rows) {
      let l = by.get(r.tool);
      if (!l) by.set(r.tool, (l = []));
      l.push(r);
    }
    const desc = new Map(listed.map((x) => [x.name, x.description]));
    const names = [...listed.map((x) => x.name), ...[...by.keys()].filter((k) => !desc.has(k)).sort()];
    const tools = names.map((tn) => {
      const rs = by.get(tn) ?? [];
      const secs = rs.filter((r) => r.secs !== null).map((r) => r.secs as number);
      const toks = rs.filter((r) => r.ok).map((r) => r.tokens as number);
      return {
        name: tn, description: (desc.get(tn) || "").split("\n")[0]!.slice(0, 300),
        calls: rs.length, fails: rs.filter((r) => !r.ok).length,
        p50: pct(secs, 0.5), p95: pct(secs, 0.95),
        tokens: toks.length ? Math.trunc(toks.reduce((a, b) => a + b, 0) / toks.length) : null,
        max_tokens: toks.length ? Math.max(...toks) : null,
        last: lastCalls.get(tn) ?? null, offered: desc.has(tn),
      };
    });
    tools.sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    Object.assign(p, {
      check: p.server ? this.lastCheck(name) : null, days, tools,
      checks: checks.map(checkJson), calls: rows.length, fails: rows.filter((r) => !r.ok).length,
    });
    return p;
  }
}

export class UnknownPlugin extends Error {
  constructor(readonly plugin: string) { super(`unknown plugin: ${plugin}`); }
}

function checkJson(r: Record<string, any>): CheckJson {
  return { ts: r.ts, ok: !!r.ok, secs: r.secs, tool: r.tool, text: r.text, error: r.error };
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}
