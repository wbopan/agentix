// Antigravity (`agy acp`): one engine process per (account, folder). An extra account runs in a HOME shim of its own
// (~/.agy-accounts/<n>), because agy reads its Google login from $HOME and offers no other way to move it: every
// entry of the shim is a symlink to the real home except the login and the per-process scratch, so conversations,
// plugins, skills and rules stay shared and a conversation can move between accounts in place.

import { cliBinary } from "./discovery";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { boardMcpUrl, marketplace } from "../env/identity";
import { sleep } from "../env/log";
import { AGY_CLI, HOME, socketRoot } from "../env/paths";
import { EngineProcess, EngineSpec } from "../acp/engine";
import { hostCommand } from "../sandbox/prefix";
import { Account, accountOrDefault, accountsFor, findAccount, loadDotenv, scrubEngineEnv } from "./accounts";
import { baseEnv } from "./common";

export const AGY_DEFAULT = "antigravity";
export const agyBin = () => cliBinary("agy") || join(HOME, ".local", "bin", "agy");

/** (mtime, size) of the agy binary on disk: a host started from an older one is restarted once idle. */
export function agyBinary(): [number, number] | null {
  try { const st = statSync(agyBin()); return [st.mtimeMs / 1000, st.size]; } catch { return null; }
}
/** The two runners compute the mtime from different clocks of the same stat; equal within a millisecond. */
export const sameBinary = (a: [number, number] | null, b: [number, number] | null) =>
  !!a && !!b && a[1] === b[1] && Math.abs(a[0] - b[0]) < 1e-3;

export const agyAccounts = (): Account[] => accountsFor("antigravity");
/** The account an engine id names, the default one when unknown. */
export const agyAccount = (id?: string | null): Account => accountOrDefault("antigravity", id)!;
export const agyFind = (id?: string | null) => findAccount("antigravity", id);
export const agyHome = (id?: string | null) => agyAccount(id).auth.home || HOME;
export const agyLogDir = (id?: string | null) => join(agyHome(id), ".gemini", "antigravity-cli", "log");

const PRIVATE_DIRS = [
  ".gemini/antigravity-cli/log", ".gemini/antigravity-cli/cache", ".gemini/antigravity-cli/crashes",
  ".gemini/antigravity-cli/daemon", ".gemini/antigravity-cli/updater", ".gemini/antigravity-cli/presence",
  ".gemini/antigravity-cli/persistent_terminals", ".config/antigravity", ".config/op",
];
const PRIVATE_FILES = [
  ".gemini/antigravity-cli/antigravity-oauth-token", ".gemini/antigravity-cli/jetski_state.pbtxt",
  ".gemini/antigravity-cli/jetbox_summaries_proto.pb", ".gemini/antigravity-cli/last_check.timestamp",
  ".gemini/antigravity-cli/cli.log",
];
// SQLite puts -wal and -shm next to the file it opened: with the database a symlink to the shared one, linking these
// too would break the moment SQLite recreates one in the shim.
const SKIP = new Set([".gemini/antigravity-cli/conversation_summaries.db-wal", ".gemini/antigravity-cli/conversation_summaries.db-shm", ".agy-accounts"]);

const lexists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

/** Builds an extra account's shim, or adds what the real home has gained since. Never touches the real home and never
 * replaces anything already in the shim (the login stays the account's own). */
export function ensureShim(acc: Account, real = HOME): string | null {
  const shim = acc.auth.home;
  if (!shim) return null;
  const priv = new Set([...PRIVATE_DIRS, ...PRIVATE_FILES]);
  const realDirs = new Set<string>([""]);
  for (const rel of priv) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) realDirs.add(parts.slice(0, i).join("/"));
  }
  for (const rel of [...realDirs].sort()) {
    mkdirSync(rel ? join(shim, rel) : shim, { recursive: true });
    let names: string[];
    try { names = readdirSync(rel ? join(real, rel) : real).sort(); } catch { continue; }
    for (const name of names) {
      const child = rel ? `${rel}/${name}` : name;
      if (realDirs.has(child) || priv.has(child) || SKIP.has(child)) continue;
      const link = join(shim, child);
      if (lexists(link)) continue;
      try { symlinkSync(join(real, child), link); } catch { /* raced */ }
    }
  }
  for (const rel of PRIVATE_DIRS) {
    const target = join(shim, rel);
    try { if (lstatSync(target).isSymbolicLink()) unlinkSync(target); } catch { /* absent */ }
    try { mkdirSync(target, { recursive: true }); } catch { /* exists */ }
    if (rel === ".config/op") { try { chmodSync(target, 0o700); } catch { /* best effort */ } }
  }
  return shim;
}

/** The environment of an agy process of this account: scrubbed, with its own HOME shim refreshed. */
export function agyEnv(id: string | null | undefined, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const acc = agyAccount(id);
  const out = scrubEngineEnv(base);
  if (!acc.auth.home) return out;
  ensureShim(acc);
  out.HOME = acc.auth.home;
  return out;
}

const socketStem = (folder: string, account?: string | null) => {
  const aid = agyAccount(account).slot;
  const key = aid === AGY_DEFAULT ? folder : `${aid}\0${folder}`;
  return createHash("sha1").update(key).digest("hex").slice(0, 16);
};
export const agySocketDir = () => join(socketRoot(), "acp");
/** The Unix socket of a folder's host. The default account keeps the plain folder hash, so hosts a previous runner
 * left running are still adopted. */
export const agySocket = (folder: string, account?: string | null) => join(agySocketDir(), socketStem(folder, account) + ".sock");
/** A unique socket for a host rotated in while the old one drains its turns. */
export function agySocketFresh(folder: string, account?: string | null): string {
  const stem = socketStem(folder, account);
  for (;;) {
    const cand = join(agySocketDir(), `${stem}-${createHash("sha1").update(String(Math.random())).digest("hex").slice(0, 6)}.sock`);
    if (!existsSync(cand)) return cand;
  }
}
/** The account whose primary or rotated socket for `cwd` is `path`. */
export function agySocketAccount(path: string, cwd: string): string | null {
  const name = path.split("/").pop() || "";
  if (!name.endsWith(".sock")) return null;
  for (const a of agyAccounts()) {
    const stem = socketStem(cwd, a.slot);
    if (name === stem + ".sock" || name.startsWith(stem + "-")) return a.slot;
  }
  return null;
}

// agy fetches the account's feature flags once when it starts. When that fails (the network dropped for a few
// seconds) the process runs for good without swarm, plan, compact and teamwork. Its log says so in the first seconds.
const OFFLINE = /Failed to poll ListExperiments: (?!.*not logged)|v1internal:loadCodeAssist": /;
const OFFLINE_RETRIES = 3;

export function agyStartedOffline(pid: number, logDir: string): boolean {
  let names: string[];
  try { names = readdirSync(logDir).filter((n) => n.startsWith("acp-server-") && n.endsWith(`-${pid}.log`)); } catch { return false; }
  for (const n of names) {
    try { if (readFileSync(join(logDir, n), "utf8").split("\n").some((l) => OFFLINE.test(l))) return true; } catch { /* next */ }
  }
  return false;
}

export interface SpecOptions {
  /** The sandbox wrapper for engine envs (sandbox/index.ts); identity without a sandbox. */
  sandboxEnv?: (kind: "agy" | "claude" | "codex", env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  socketPath?: string;
}

export function agySpec(folder: string, account: string | null | undefined, o: SpecOptions = {}): EngineSpec {
  const slot = agyAccount(account).slot;
  const socketPath = o.socketPath ?? agySocket(folder, slot);
  return {
    kind: "agy", cwd: folder, account: slot, socketPath,
    spawnHost: () => {
      const env = (o.sandboxEnv ?? ((_k, e) => e))("agy", agyEnv(slot, { ...baseEnv(), ...loadDotenv() }));
      env.PATH = `${dirname(agyBin())}:${env.PATH}`;
      const cwd = existsSync(folder) ? folder : HOME;
      return { argv: [...hostCommand(), folder, socketPath], env, cwd };
    },
    afterInitialize: async (engine: EngineProcess) => {
      await engine.call("authenticate", { methodId: "oauth-personal" }, { ready: false });
      await sleep(6000); // creating a conversation in the first seconds races agy's own startup
      const offline = !!engine.pid && agyStartedOffline(engine.pid, agyLogDir(slot));
      if (offline && engine.offlineStarts < OFFLINE_RETRIES) {
        engine.offlineStarts += 1;
        return "restart";
      }
      engine.startedOffline = offline;
      engine.offlineStarts = 0;
      return "ok";
    },
  };
}

export function agyMcpServers(): Record<string, unknown>[] {
  const pluginCfg = join(HOME, ".gemini", "config", "plugins", `${marketplace()}-agentix`, "mcp_config.json");
  if (!process.env.AGENTIX_MCP_URL && existsSync(pluginCfg)) return [];
  const url = boardMcpUrl([pluginCfg]);
  return url ? [{ type: "http", name: "agentix", url, headers: [] }] : [];
}

export const AGY_CLI_DIR = AGY_CLI;
