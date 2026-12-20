// Packing and unpacking Claude Code, Antigravity and Codex conversations for R2 state persistence.
//
// Claude Code keeps a conversation in ~/.claude/projects/<folder>/<id>.jsonl, plus a folder of the same name for its
// subagents and large tool results. The archive is a gzipped tar: meta.json, transcript.jsonl and extra/<path>.
// Antigravity keeps a conversation in ~/.gemini/antigravity-cli: conversations/<id>.db (SQLite), brain/<id>/ and
// annotations/<id>.pbtxt. Codex keeps one rollout JSONL under <codex home>/sessions/YYYY/MM/DD/.
//
// Node has no tar module: a minimal ustar reader and writer lives here. It reads what Python's tarfile writes (ustar,
// pax and GNU long-name headers) and writes ustar, with a pax header for a name or size ustar cannot hold, which
// Python's tarfile reads.

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative } from "node:path";
import * as sqlite from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";

// Tar -----------------------------------------------------------------------------------------------------------------

export interface TarEntry {
  name: string;
  data: Uint8Array;
  /** Permission bits; 0o644 when left out. */
  mode?: number;
  /** Seconds since the epoch; 0 when left out (as for Python's TarInfo). */
  mtime?: number;
}

export interface TarMember {
  name: string;
  /** The ustar type flag: "0" for a regular file, "5" for a folder, ... */
  type: string;
  mode: number;
  mtime: number;
  data: Buffer;
  isFile: boolean;
}

const BLOCK = 512;
const RECORD = 20 * BLOCK;

function octal(value: number, width: number): string {
  // `width` bytes: width - 1 octal digits and a NUL, as Python's tarfile writes them.
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name: Buffer, size: number, mode: number, mtime: number, type: string, prefix: Buffer = Buffer.alloc(0)): Buffer {
  const h = Buffer.alloc(BLOCK);
  name.copy(h, 0, 0, 100);
  h.write(octal(mode & 0o7777, 8), 100, "ascii");
  h.write(octal(0, 8), 108, "ascii");
  h.write(octal(0, 8), 116, "ascii");
  h.write(octal(size, 12), 124, "ascii");
  h.write(octal(Math.max(0, Math.floor(mtime)), 12), 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(type, 156, "ascii");
  h.write("ustar\x0000", 257, "binary");
  prefix.copy(h, 345, 0, 155);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}

function pad(data: Buffer): Buffer[] {
  const rest = data.length % BLOCK;
  return rest ? [data, Buffer.alloc(BLOCK - rest)] : [data];
}

/** One pax record: "<length> <key>=<value>\n", the length counting itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body);
  let len = bodyLen + String(bodyLen).length;
  if (String(len).length + bodyLen !== len) len = String(len + 1).length + bodyLen;
  return `${len}${body}`;
}

/** Splits a long name into ustar's prefix (<= 155 bytes) and name (<= 100 bytes) at a slash, or null. */
function splitName(name: Buffer): [Buffer, Buffer] | null {
  for (let i = Math.min(name.length - 1, 155); i > 0; i--) {
    if (name[i] !== 0x2f) continue;
    const prefix = name.subarray(0, i), rest = name.subarray(i + 1);
    if (rest.length && rest.length <= 100) return [prefix, rest];
  }
  return null;
}

/** A tar archive of `entries` (regular files), ended by two zero blocks and padded to a 10 KiB record. */
export function tar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data);
    const name = Buffer.from(e.name, "utf8");
    const mode = e.mode ?? 0o644, mtime = e.mtime ?? 0;
    const pax: string[] = [];
    let nameField: Buffer = name, prefix: Buffer = Buffer.alloc(0);
    if (name.length > 100) {
      const split = splitName(name);
      if (split) [prefix, nameField] = split;
      else {
        pax.push(paxRecord("path", e.name));
        nameField = name.subarray(0, 100);
      }
    }
    const tooBig = data.length >= 8 ** 11;
    if (tooBig) pax.push(paxRecord("size", String(data.length)));
    if (pax.length) {
      const body = Buffer.from(pax.join(""), "utf8");
      parts.push(header(Buffer.from("././@PaxHeader"), body.length, 0o644, mtime, "x"), ...pad(body));
    }
    parts.push(header(nameField, tooBig ? 0 : data.length, mode, mtime, "0", prefix), ...pad(data));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  let size = parts.reduce((n, p) => n + p.length, 0);
  if (size % RECORD) parts.push(Buffer.alloc(RECORD - (size % RECORD)));
  return Buffer.concat(parts);
}

function field(h: Buffer, start: number, len: number): Buffer {
  const f = h.subarray(start, start + len);
  const nul = f.indexOf(0);
  return nul >= 0 ? f.subarray(0, nul) : f;
}

function number(h: Buffer, start: number, len: number): number {
  const f = h.subarray(start, start + len);
  if (f[0] & 0x80) { // base-256 (GNU) for values octal cannot hold
    let n = 0;
    for (let i = 1; i < f.length; i++) n = n * 256 + f[i];
    return n;
  }
  const s = field(h, start, len).toString("ascii").replace(/[ \0]/g, "");
  return s ? parseInt(s, 8) : 0;
}

function paxRecords(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    if (space < 0) break;
    const len = parseInt(body.subarray(at, space).toString("ascii"), 10);
    if (!(len > 0)) break;
    const rec = body.subarray(space + 1, at + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    at += len;
  }
  return out;
}

/** The members of a tar archive: ustar, pax ('x', 'g') and GNU long names ('L', 'K'). */
export function untar(buf: Buffer): TarMember[] {
  const members: TarMember[] = [];
  let at = 0;
  let pending: Record<string, string> = {};
  let globals: Record<string, string> = {};
  let longName: string | null = null;
  while (at + BLOCK <= buf.length) {
    const h = buf.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (number(h, 148, 8) !== sum) throw new Error("not a tar archive: bad header checksum");
    const type = String.fromCharCode(h[156] || 0x30);
    let size = number(h, 124, 12);
    const ext = { ...globals, ...pending };
    if (ext.size !== undefined && !"xgLK".includes(type)) {
      const parsed = Number(ext.size);
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("invalid tar PAX size");
      size = parsed;
    }
    if (!Number.isSafeInteger(size) || size < 0 || at + BLOCK + size > buf.length) {
      throw new Error("truncated tar archive");
    }
    const data = buf.subarray(at + BLOCK, at + BLOCK + size);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "x") { pending = { ...pending, ...paxRecords(data) }; continue; }
    if (type === "g") { globals = { ...globals, ...paxRecords(data) }; continue; }
    if (type === "L") { longName = field(data, 0, data.length).toString("utf8"); continue; }
    if (type === "K") continue;
    let name: string;
    if (ext.path !== undefined) name = ext.path;
    else if (longName !== null) name = longName;
    else {
      const base = field(h, 0, 100).toString("utf8");
      const magic = h.subarray(257, 263).toString("binary");
      const prefix = magic.startsWith("ustar") ? field(h, 345, 155).toString("utf8") : "";
      name = prefix ? `${prefix}/${base}` : base;
    }
    if (type !== "5") name = name.replace(/\/+$/, "");
    const mtime = ext.mtime !== undefined ? Number(ext.mtime) : number(h, 136, 12);
    members.push({ name, type, mode: number(h, 100, 8), mtime, data: Buffer.from(data), isFile: "07\0".includes(type) || h[156] === 0 });
    pending = {};
    longName = null;
  }
  return members;
}

export const DEFAULT_GZIP_MAX_BYTES = 256 * 1024 * 1024;
export const tarGzip = (entries: TarEntry[]): Buffer => gzipSync(tar(entries), { level: 6 });
export const untarGzip = (blob: Uint8Array, maxOutputLength = DEFAULT_GZIP_MAX_BYTES): TarMember[] =>
  untar(gunzipSync(blob, { maxOutputLength }));

/** The regular files of an archive by name (the last of a name wins, as with Python's tarfile). */
function files(blob: Uint8Array): Map<string, TarMember> {
  return new Map(untarGzip(blob).filter((m) => m.isFile).map((m) => [m.name, m]));
}

/** A file on disk as a tar entry. */
export function fileEntry(path: string, name: string): TarEntry {
  const st = statSync(path);
  return { name, data: readFileSync(path), mode: st.mode & 0o7777, mtime: Math.floor(st.mtimeMs / 1000) };
}

/** Every regular file (no symlinks) under `folder`, relative to it, as `prefix` + relative path. */
function treeEntries(folder: string | null | undefined, prefix: string): TarEntry[] {
  const out: TarEntry[] = [];
  if (!folder || !isDir(folder)) return out;
  const walk = (dir: string) => {
    let names;
    try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(fileEntry(full, prefix + relative(folder, full)));
    }
  };
  walk(folder);
  return out;
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
const jsonEntry = (name: string, value: unknown): TarEntry => ({ name, data: Buffer.from(JSON.stringify(value), "utf8") });

/** `name` minus `prefix`, normalized, or null when it leaves the folder. */
export function safeRel(name: string, prefix: string): string | null {
  const rel = posix.normalize(name.slice(prefix.length)).replace(/\/+$/, "") || ".";
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel;
}

// Claude Code -----------------------------------------------------------------------------------------------------------

export type Meta = Record<string, unknown>;

/** The archive of one conversation: its transcript file, its folder (if any) and `meta`. */
export function pack(transcript: string, folder: string | null | undefined, meta: Meta): Buffer {
  return tarGzip([jsonEntry("meta.json", meta), fileEntry(transcript, "transcript.jsonl"), ...treeEntries(folder, "extra/")]);
}

/** `json.dumps(s)` with Python's default ensure_ascii: everything outside printable ASCII as \uXXXX. */
function pyJsonString(s: string): string {
  return JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** Transcript lines say where they ran (`"cwd":"..."`): those under `old` now say `new`. Nothing else changes, so
 * paths the conversation talked about stay as they were said. A same-conversation restore goes through here when the
 * folder it ran in is gone and the conversation is restored to the home folder instead. */
export function recwd(data: Buffer, old: string | null | undefined, now: string): Buffer {
  if (!old || old === now) return data;
  const o = pyJsonString(old).slice(1, -1), n = pyJsonString(now).slice(1, -1);
  const escaped = o.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const re = new RegExp(`("cwd":[ \\t\\n\\r\\f\\v]*")${escaped}(?=["/])`, "g");
  return Buffer.from(data.toString("latin1").replace(re, (_m, head: string) => head + n), "latin1");
}

/** Writes a conversation's archive under `projectDir` (the folder's Claude Code project folder) as `sid`, its cwd
 * lines rewritten to `cwd`. Returns its meta. Nothing is written when the archive is not one. */
export function unpack(blob: Uint8Array, projectDir: string, sid: string, cwd: string): Meta {
  const members = files(blob);
  const metaM = members.get("meta.json"), transcriptM = members.get("transcript.jsonl");
  if (!metaM || !transcriptM) throw new Error("not a conversation archive");
  const meta = JSON.parse(metaM.data.toString("utf8"));
  if (meta?.session_id !== sid) throw new Error(`the archive is conversation ${meta?.session_id}, not ${sid}`);
  const old = meta.cwd;
  mkdirSync(projectDir, { recursive: true });
  const folder = join(projectDir, sid);
  for (const [name, m] of members) {
    if (!name.startsWith("extra/")) continue;
    const rel = safeRel(name, "extra/");
    if (!rel) continue;
    const path = join(folder, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name.endsWith(".jsonl") ? recwd(m.data, old, cwd) : m.data);
  }
  const path = join(projectDir, sid + ".jsonl");
  writeFileSync(path + ".moving", recwd(transcriptM.data, old, cwd));
  renameSync(path + ".moving", path);
  return meta;
}

/** The meta.json of an archive made here. */
export function readMeta(blob: Uint8Array): Meta {
  const m = files(blob).get("meta.json");
  if (!m) throw new Error("the archive has no meta.json");
  return JSON.parse(m.data.toString("utf8"));
}

/** Compare payload files before extraction. Only whole JSONL lines can be appended. */
export function keepPendingArchive(sid: string, local: Uint8Array, remote: Uint8Array): boolean {
  function payload(blob: Uint8Array) {
    const members = files(blob);
    const meta: Meta = JSON.parse(members.get("meta.json")?.data.toString("utf8") ?? "{}");
    members.delete("meta.json");
    const main = meta.engine === "claude-code" ? "transcript.jsonl" : meta.engine === "codex" ? "rollout.jsonl"
      : meta.engine === "antigravity" ? "agy.db" : null;
    if (meta.session_id !== sid || !main || !members.has(main)) throw new Error("invalid pending conversation archive");
    return { engine: meta.engine, members };
  }
  function contains(newer: Map<string, TarMember>, older: Map<string, TarMember>) {
    for (const [name, { data }] of older) {
      const current = newer.get(name)?.data;
      if (current?.equals(data)) continue;
      if (!current || !name.endsWith(".jsonl") || !current.subarray(0, data.length).equals(data)
          || (data.length && data.at(-1) !== 10) || current.at(-1) !== 10) return false;
    }
    return true;
  }
  const here = payload(local), there = payload(remote);
  if (here.engine === there.engine) {
    if (contains(here.members, there.members)) return true;
    if (contains(there.members, here.members)) return false;
  }
  throw new Error("pending conversation conflicts with remote archive: " + sid);
}

// Antigravity -----------------------------------------------------------------------------------------------------------

/** A consistent copy of a SQLite database that its engine may hold open (WAL included). */
async function copyDatabase(src: string, dst: string): Promise<void> {
  const db = new sqlite.DatabaseSync(src, { readOnly: true });
  try {
    if (typeof sqlite.backup === "function") await sqlite.backup(db, dst);
    else db.prepare("VACUUM INTO ?").run(dst);
  } finally {
    db.close();
  }
}

export async function packAgy(root: string, sid: string, meta: Meta): Promise<Buffer> {
  const tmp = mkdtempSync(join(tmpdir(), "agx-agy-"));
  try {
    const copy = join(tmp, "agy.db");
    await copyDatabase(join(root, "conversations", sid + ".db"), copy);
    const entries = [jsonEntry("meta.json", { ...meta, engine: "antigravity" }), fileEntry(copy, "agy.db")];
    const ann = join(root, "annotations", sid + ".pbtxt");
    if (isFile(ann)) entries.push(fileEntry(ann, "annotation.pbtxt"));
    entries.push(...treeEntries(join(root, "brain", sid), "brain/"));
    return tarGzip(entries);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function unpackAgy(blob: Uint8Array, root: string, sid: string): Meta {
  const members = files(blob);
  const metaM = members.get("meta.json");
  if (!metaM) throw new Error("not a conversation archive");
  const meta = JSON.parse(metaM.data.toString("utf8"));
  const dbM = members.get("agy.db");
  if (meta?.session_id !== sid || !dbM) throw new Error(`not an archive of Antigravity conversation ${sid}`);
  for (const [name, m] of members) {
    if (!name.startsWith("brain/")) continue;
    const rel = safeRel(name, "brain/");
    if (!rel) continue;
    const path = join(root, "brain", sid, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, m.data);
  }
  const ann = members.get("annotation.pbtxt");
  if (ann) {
    mkdirSync(join(root, "annotations"), { recursive: true });
    writeFileSync(join(root, "annotations", sid + ".pbtxt"), ann.data);
  }
  const db = join(root, "conversations", sid + ".db");
  mkdirSync(dirname(db), { recursive: true });
  writeFileSync(db + ".moving", dbM.data);
  for (const stale of [db + "-wal", db + "-shm"]) rmSync(stale, { force: true });
  renameSync(db + ".moving", db);
  return meta;
}

// Codex -------------------------------------------------------------------------------------------------------------------

/** One Codex conversation's rollout JSONL and meta.json. */
export function packCodex(rollout: Uint8Array, meta: Meta, rolloutRel?: string | null): Buffer {
  const full: Meta = { ...meta, engine: "codex" };
  if (rolloutRel) full.rollout_rel = rolloutRel;
  return tarGzip([jsonEntry("meta.json", full), { name: "rollout.jsonl", data: rollout }]);
}

const CODEX_CANONICAL_REL = /^\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-.+\.jsonl$/;

/** Codex's canonical `YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<sid>.jsonl`: with it `session/resume` finds the rollout
 * and backfills its state database; a flat `rollout-<sid>.jsonl` is refused as not canonical. */
export function canonicalCodexRolloutRel(sid: string, raw: Uint8Array | null, meta: Meta | null, relHint?: string | null): string {
  if (relHint) {
    let norm = posix.normalize(String(relHint).replace(/^\/+/, "")).replace(/\\/g, "/");
    if (norm.endsWith(".zst")) norm = norm.slice(0, -4);
    if (!norm.startsWith("..") && !isAbsolute(norm) && CODEX_CANONICAL_REL.test(norm)) return norm;
  }
  let when: Date | null = null;
  if (raw && raw.length) {
    try {
      const buf = Buffer.from(raw);
      const nl = buf.indexOf(0x0a);
      const obj = JSON.parse(buf.subarray(0, nl < 0 ? buf.length : nl).toString("utf8"));
      const ts = obj?.timestamp || obj?.payload?.timestamp;
      if (typeof ts === "string" && ts) {
        const d = new Date(ts);
        if (!Number.isNaN(d.getTime())) when = d;
      }
    } catch { when = null; }
  }
  if (!when && meta?.created) {
    const d = new Date(Number(meta.created) * 1000);
    if (!Number.isNaN(d.getTime())) when = d;
  }
  when ??= new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const [y, mo, d, h, mi, s] = [when.getUTCFullYear(), when.getUTCMonth() + 1, when.getUTCDate(), when.getUTCHours(), when.getUTCMinutes(), when.getUTCSeconds()];
  return `${p(y, 4)}/${p(mo)}/${p(d)}/rollout-${p(y, 4)}-${p(mo)}-${p(d)}T${p(h)}-${p(mi)}-${p(s)}-${sid}.jsonl`;
}

/** Unpacks a Codex conversation archive into `sessionsRoot` (cwd lines rewritten to `cwd`), always at a canonical
 * dated rollout name. Returns its meta and the rollout's path. */
export function unpackCodex(blob: Uint8Array, sessionsRoot: string, sid: string, cwd: string): { meta: Meta; path: string } {
  const members = files(blob);
  const metaM = members.get("meta.json"), rolloutM = members.get("rollout.jsonl");
  if (!metaM || !rolloutM) throw new Error("not a Codex conversation archive");
  const meta = JSON.parse(metaM.data.toString("utf8"));
  if (meta?.session_id !== sid) throw new Error(`the archive is conversation ${meta?.session_id}, not ${sid}`);
  const rel = canonicalCodexRolloutRel(sid, rolloutM.data, meta, meta.rollout_rel);
  const target = join(sessionsRoot, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target + ".moving", recwd(rolloutM.data, meta.cwd, cwd));
  renameSync(target + ".moving", target);
  return { meta, path: target };
}

// Kept for callers that need to know a path is a plain file before packing it.
export const isPlainFile = (p: string) => { try { return lstatSync(p).isFile(); } catch { return false; } };
