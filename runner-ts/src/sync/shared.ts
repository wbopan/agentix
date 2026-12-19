// The settings every machine shares: Antigravity's and Claude Code's rules, instructions, settings, hooks, MCP
// configuration, skills and plugins. There is one copy, at the hub; each runner keeps its machine's files equal to it.
//
// A file changed on this machine (by the app, by hand, by a plugin install) is sent to the hub, which tells the other
// machines to fetch it. When both sides changed since the last look, the hub's copy wins. What a fetch replaces or
// removes is first copied to ~/.local/share/agentix/shared-backup. A path inside a file that names this machine's home
// folder is stored as {{HOME}}, so the same file works on a Mac and on Linux.
//
// This module also holds the runner's one HTTP client for the hub (`hubRequest`, `hubCall`).

import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants, existsSync, readFileSync } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { readObject, writeJsonAtomic } from "../env/fsx";
import { hubAddress } from "../env/identity";
import { logger, sleep } from "../env/log";
import { CONFIG, HOME, STATE } from "../env/paths";

const log = logger("shared");

// The hub's HTTP client ----------------------------------------------------------------------------------------------

/** `urllib.parse.quote(s, safe)`: everything but letters, digits, `_.-~` and `safe` percent-encoded as UTF-8. */
export function quote(s: string, safe = "/"): string {
  let out = "";
  for (const ch of s) {
    if (/^[A-Za-z0-9_.\-~]$/.test(ch) || safe.includes(ch)) out += ch;
    else for (const b of Buffer.from(ch, "utf8")) out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** A hub answer outside 2xx. */
export class HubHttpError extends Error {
  constructor(readonly status: number, readonly body: Buffer, url: string) {
    super(`HTTP ${status} from ${url.replace(/\?.*$/, "")}`);
  }
}

export interface HubOptions {
  /** The hub's http(s) address; `hubAddress()` when left out. */
  hub?: string;
  /** The folder with `runner.key` and `machine`; ~/.config/agentix when left out. */
  config?: string;
  /** Optional explicit runner key (overrides `runner.key` file). */
  key?: string;
  /** Optional explicit machine name (overrides `machine` file). */
  machine?: string;
}

export interface HubRequestOptions extends HubOptions {
  method?: string;
  body?: Uint8Array | string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** This machine's runner key and name, read on every call like the Python runner did; missing files throw. */
export function credentials(config = CONFIG): { key: string; machine: string } {
  return {
    key: readFileSync(join(config, "runner.key"), "utf8").trim(),
    machine: readFileSync(join(config, "machine"), "utf8").trim(),
  };
}

/** One HTTP request to the hub at `path` (starting with `/`), with the runner key. Throws `HubHttpError` outside 2xx. */
export async function hubRequest(path: string, opts: HubRequestOptions = {}): Promise<{ status: number; body: Buffer; headers: Headers }> {
  const key = opts.key ?? credentials(opts.config).key;
  const url = (opts.hub ?? hubAddress()) + path;
  const res = await fetch(url, {
    method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
    body: opts.body,
    headers: { Authorization: "Bearer " + key, "User-Agent": "agentix-runner", ...(opts.headers ?? {}) },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 300_000),
  });
  const body = Buffer.from(await res.arrayBuffer());
  if (res.status < 200 || res.status >= 300) throw new HubHttpError(res.status, body, url);
  return { status: res.status, body, headers: res.headers };
}

export interface HubCallOptions extends HubOptions {
  method?: string;
  timeoutMs?: number;
  retries?: number;
}

/** One call to the hub's /sync/<path> about this machine, JSON in and out. Every module that talks to the hub's sync
 * API goes through here. A failed attempt is tried again `retries` times, 3 s, 6 s, ... apart. */
export async function hubCall<T = unknown>(path: string, body?: unknown, opts: HubCallOptions = {}): Promise<T> {
  const machine = opts.machine ?? credentials(opts.config).machine;
  const cleanPath = path.replace(/^\/+/, "");
  const full = `/sync/${cleanPath}${cleanPath.includes("?") ? "&" : "?"}machine=${quote(machine)}`;
  const data = body === undefined || body === null ? undefined : JSON.stringify(body);
  const retries = opts.retries ?? 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await hubRequest(full, {
        hub: opts.hub, config: opts.config, key: opts.key, machine, method: opts.method, body: data,
        headers: { "Content-Type": "application/json" }, timeoutMs: opts.timeoutMs ?? 60_000,
      });
      return JSON.parse(res.body.toString("utf8")) as T;
    } catch (e) {
      if (attempt >= retries) throw e;
      log("retrying after", e instanceof Error ? e.message : String(e));
      await sleep(3000 * (attempt + 1));
    }
  }
}

// The hub said another machine changed something --------------------------------------------------------------------

let nudged = false;
let wake: (() => void) | null = null;

/** The hub said another machine changed a shared file: look now instead of at the next tick. */
export function nudge(): void {
  nudged = true;
  const w = wake;
  wake = null;
  w?.();
}

function nap(ms: number): Promise<void> {
  if (nudged) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => { wake = null; resolve(); }, ms);
    t.unref?.();
    wake = () => { clearTimeout(t); resolve(); };
  });
}

// What is shared -----------------------------------------------------------------------------------------------------

export const TOKEN = Buffer.from("{{HOME}}");
export const LIMIT = 1_000_000; // bytes of one file; the hub keeps a file in one row
/** Folders end with a slash. Everything is relative to the home folder. */
export const ROOTS = [
  "AGENTS.md",
  "PRINCIPLES.md",
  "MEMORY-RULES.md",
  ".gemini/AGENTS.md", ".gemini/antigravity-cli/settings.json", ".gemini/bin/",
  ".gemini/config/config.json", ".gemini/config/hooks.json", ".gemini/config/mcp_config.json", ".gemini/config/skills.json",
  ".gemini/config/rules/", ".gemini/config/skills/", ".gemini/config/agents/", ".gemini/config/plugins/",
  ".claude/CLAUDE.md", ".claude/rules/", ".claude/settings.json", ".claude/keybindings.json", ".claude/hooks/", ".claude/skills/", ".claude/agents/",
  ".claude/commands/",
  ".codex/rules/",
] as const;
/** In containers (AGENTIX_INSTANCE set) the bootstrap reconciles these from the `environment` config; other machines
 * keep syncing them here. */
export const CONTAINER_ENV_ROOTS = [
  ".gemini/config/plugins/",
  ".gemini/config/hooks.json",
  ".gemini/config/skills.json",
  ".gemini/config/config.json",
  ".gemini/bin/",
] as const;
/** Claude Code fetches `synced` from the account. */
export const SKIP = [".claude/skills/synced/", "/node_modules/", "/__pycache__/", "/.git/", "/.trash/", ".DS_Store"] as const;

const inContainer = () => Boolean(process.env.AGENTIX_INSTANCE);

/** True when `path` is owned by `environment`/bootstrap on this machine rather than by shared settings sync. */
export function isExcluded(path: string): boolean {
  if (!inContainer()) return false;
  return CONTAINER_ENV_ROOTS.some((root) => (root.endsWith("/") ? path.startsWith(root) : path === root));
}

export function activeRoots(): readonly string[] {
  if (!inContainer()) return ROOTS;
  return ROOTS.filter((root) => !(CONTAINER_ENV_ROOTS as readonly string[]).includes(root));
}

/** `os.stat().st_mtime` as Python computes it from the nanosecond stamp, so shared.json stays comparable both ways. */
export function pyMtime(mtimeNs: bigint): number {
  const sec = mtimeNs / 1_000_000_000n;
  const nsec = mtimeNs % 1_000_000_000n;
  return Number(sec) + Number(nsec) * 1e-9;
}

function replaceAll(data: Buffer, from: Buffer, to: Buffer): Buffer {
  if (!from.length) return data;
  const parts: Buffer[] = [];
  let at = 0;
  for (let i = data.indexOf(from); i >= 0; i = data.indexOf(from, at)) {
    parts.push(data.subarray(at, i), to);
    at = i + from.length;
  }
  if (!parts.length) return data;
  parts.push(data.subarray(at));
  return Buffer.concat(parts);
}

const isLink = async (p: string) => { try { return (await lstat(p)).isSymbolicLink(); } catch { return false; } };

type Entry = { hash: string; mtime: number; size: number };
type Remote = Record<string, { hash: string; body: string; exec: boolean }>;

export interface SharedOptions extends HubOptions {
  home?: string;
  /** The runner's state folder (shared.json, shared-backup). */
  state?: string;
}

export class Shared {
  readonly home: string;
  readonly stateDir: string;
  readonly path: string;
  /** path -> each file as it was when this machine and the hub last agreed. */
  state: Record<string, Entry>;
  private readonly hubOpts: HubOptions;

  constructor(opts: SharedOptions = {}) {
    this.home = opts.home ?? HOME;
    this.stateDir = opts.state ?? STATE;
    this.path = join(this.stateDir, "shared.json");
    this.hubOpts = {
      hub: opts.hub,
      key: opts.key,
      machine: opts.machine,
      config: opts.config ?? (opts.home ? join(opts.home, ".config", "agentix") : CONFIG),
    };
    this.state = readObject(this.path) as Record<string, Entry>;
  }

  private call<T = Record<string, unknown>>(body?: unknown): Promise<T> {
    return hubCall<T>("shared", body, this.hubOpts);
  }

  save(): void {
    writeJsonAtomic(this.path, this.state);
  }

  /** Every shared file on this machine: path relative to home -> [modified, size]. */
  async files(): Promise<Map<string, [number, number]>> {
    const found = new Map<string, [number, number]>();
    const add = async (path: string) => {
      if (isExcluded(path)) return;
      const full = join(this.home, path);
      if (SKIP.some((part) => ("/" + path).includes(part))) return;
      let st;
      try {
        if (await isLink(full)) return;
        st = await stat(full, { bigint: true });
      } catch { return; }
      if (!st.isFile()) return;
      if (st.size <= BigInt(LIMIT)) found.set(path, [pyMtime(st.mtimeNs), Number(st.size)]);
    };
    const walk = async (folder: string) => {
      let entries;
      try { entries = await readdir(folder, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = join(folder, e.name);
        if (e.isDirectory()) await walk(full);
        else if (e.isSymbolicLink()) {
          // os.walk lists a link to a folder with the folders (and does not enter it), anything else with the files.
          let isDir = false;
          try { isDir = (await stat(full)).isDirectory(); } catch { /* broken link */ }
          if (!isDir) await add(relative(this.home, full));
        } else await add(relative(this.home, full));
      }
    };
    for (const root of activeRoots()) {
      if (!root.endsWith("/")) await add(root);
      else await walk(join(this.home, root));
    }
    return found;
  }

  /** A file as the hub keeps it: bytes with this home folder written as {{HOME}}, and whether it is executable. */
  async read(path: string): Promise<[Buffer, boolean]> {
    const full = join(this.home, path);
    let data: Buffer = await readFile(full);
    if (isUtf8(data)) data = replaceAll(data, Buffer.from(this.home), TOKEN);
    let executable = true;
    try { await access(full, constants.X_OK); } catch { executable = false; }
    return [data, executable];
  }

  async backup(path: string): Promise<void> {
    const full = join(this.home, path);
    let st;
    try { st = await stat(full); } catch { return; }
    if (!st.isFile()) return;
    const kept = join(this.stateDir, "shared-backup", path);
    await mkdir(dirname(kept), { recursive: true });
    await copyFile(full, kept);
    await chmod(kept, st.mode & 0o7777);
    await utimes(kept, st.atime, st.mtime);
  }

  async write(path: string, data: Buffer, executable: boolean): Promise<void> {
    const full = join(this.home, path);
    await this.backup(path);
    if (isUtf8(data)) data = replaceAll(data, TOKEN, Buffer.from(this.home));
    await mkdir(dirname(full), { recursive: true });
    const tmp = full + ".agentix-tmp";
    await writeFile(tmp, data);
    await chmod(tmp, executable ? 0o755 : 0o644);
    await rename(tmp, full);
  }

  /** path -> hash of every shared file on this machine; a file untouched since the last look is not read again. */
  async here(): Promise<Map<string, string>> {
    const hashes = new Map<string, string>();
    for (const [path, [mtime, size]] of await this.files()) {
      const old = this.state[path];
      if (old && old.mtime === mtime && old.size === size) hashes.set(path, old.hash);
      else hashes.set(path, createHash("sha256").update((await this.read(path))[0]).digest("hex"));
    }
    return hashes;
  }

  async changed(): Promise<boolean> {
    const here = await this.here();
    const tracked = Object.keys(this.state).filter((p) => !isExcluded(p));
    if (tracked.length !== here.size || tracked.some((p) => !here.has(p))) return true;
    return [...here].some(([path, hash]) => hash !== this.state[path].hash);
  }

  private async agree(path: string, digest: string): Promise<void> {
    const st = await stat(join(this.home, path), { bigint: true });
    this.state[path] = { hash: digest, mtime: pyMtime(st.mtimeNs), size: Number(st.size) };
  }

  async sync(): Promise<void> {
    const rawRemote: Record<string, string> = (await this.call<{ files: Record<string, string> }>()).files;
    // The hub has nothing (the first machine, or its store was emptied): this machine's files go up.
    if (!rawRemote || !Object.keys(rawRemote).length) this.state = {};
    const remote = new Map(Object.entries(rawRemote ?? {}).filter(([p]) => !isExcluded(p)));
    for (const p of Object.keys(this.state)) if (isExcluded(p)) delete this.state[p];
    const here = await this.here();
    const put: string[] = [], gone: string[] = [], fetch: string[] = [], drop: string[] = [];
    for (const path of new Set([...here.keys(), ...remote.keys(), ...Object.keys(this.state)])) {
      const base = this.state[path]?.hash, mine = here.get(path), theirs = remote.get(path);
      if (mine === theirs) {
        if (mine) await this.agree(path, mine);
        else delete this.state[path];
      } else if (theirs !== base) {
        (theirs ? fetch : drop).push(path); // the hub's copy changed since the last look: it wins
      } else {
        (mine ? put : gone).push(path);
      }
    }
    for (let i = 0; i < fetch.length; i += 40) {
      const files: Remote = (await this.call<{ files: Remote }>({ get: fetch.slice(i, i + 40) })).files;
      for (const [path, file] of Object.entries(files)) {
        await this.write(path, Buffer.from(file.body, "base64"), file.exec);
        await this.agree(path, file.hash);
      }
    }
    for (const path of drop) {
      await this.backup(path);
      await rm(join(this.home, path), { force: true }).catch(() => undefined);
      delete this.state[path];
    }
    let batch: Remote = {}, size = 0;
    for (const path of [...put, null]) {
      if (path === null || size > 1_500_000) {
        if (Object.keys(batch).length || (path === null && gone.length)) {
          await this.call({ put: batch, gone: path === null ? gone : [] });
          for (const [sent, file] of Object.entries(batch)) await this.agree(sent, file.hash);
        }
        batch = {};
        size = 0;
      }
      if (path !== null) {
        const [data, executable] = await this.read(path);
        batch[path] = { hash: createHash("sha256").update(data).digest("hex"), body: data.toString("base64"), exec: executable };
        size += data.length;
      }
    }
    for (const path of gone) delete this.state[path];
    this.save();
    if (put.length || gone.length || fetch.length || drop.length) {
      log("sent", put.length, "removed there", gone.length, "fetched", fetch.length, "removed here", drop.length);
    }
  }

  /** Looks every 15 s, syncs when something changed here, when nudged, or every 10 minutes. Ends with `signal`. */
  async run(signal?: AbortSignal): Promise<void> {
    let looked = -Infinity;
    const mono = () => performance.now() / 1000;
    while (!signal?.aborted) {
      try {
        if (nudged || mono() - looked > 600 || (await this.changed())) {
          nudged = false;
          await this.sync();
          looked = mono();
        }
      } catch (e) {
        log("failed:", e instanceof Error ? e.message : String(e));
        looked = mono() - 540; // again in a minute
      }
      await nap(15_000);
    }
  }
}

/** Starts the sync loop when this machine has a runner key and a name. */
export function start(opts: SharedOptions & { signal?: AbortSignal } = {}): Shared | null {
  const config = opts.config ?? (opts.home ? join(opts.home, ".config", "agentix") : CONFIG);
  if (!existsSync(join(config, "runner.key")) || !existsSync(join(config, "machine"))) return null;
  const shared = new Shared(opts);
  void shared.run(opts.signal);
  return shared;
}
