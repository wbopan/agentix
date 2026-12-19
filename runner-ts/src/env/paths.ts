// Where the runner keeps things. Everything is relative to the real home folder, which an agent's shell may hide
// behind an Antigravity account shim ($HOME=~/.agy-accounts/<n>): the runner, its state and its config are always in
// the user's own home.

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, normalize, sep } from "node:path";
import { realpathLoose } from "./fsx";

export function realHome(env: NodeJS.ProcessEnv = process.env): string {
  let pwDir: string | undefined;
  try { pwDir = userInfo().homedir; } catch { pwDir = undefined; }
  const envHome = env.HOME;
  if (envHome) {
    const normEnv = normalize(envHome).replace(/\/+$/, "") || "/";
    if (pwDir) {
      const normPw = normalize(pwDir).replace(/\/+$/, "") || "/";
      if (normEnv === normPw || normEnv.startsWith(normPw + sep + ".agy-accounts")) return normPw;
    }
    return normEnv;
  }
  return pwDir || homedir();
}

export const HOME = realHome();
export const STATE = join(HOME, ".local", "share", "agentix");
export const CONFIG = join(HOME, ".config", "agentix");
export const PORT = Number(process.env.RUNNER_PORT) || 41120;
export const DEFAULT_WORKSPACE = join(HOME, "workspace");
export const ARTIFACTS = join(HOME, "artifacts");
export const UPLOADS = join(STATE, "uploads");
/** Antigravity's CLI data (conversations, brain, logs). */
export const AGY_CLI = join(HOME, ".gemini", "antigravity-cli");

/** `~` and `~/x` against the real home; anything else as given. */
export function expandHome(p: string | null | undefined): string {
  if (!p || p === "~") return HOME;
  if (p.startsWith("~/")) return join(HOME, p.slice(2));
  return p;
}

/** `/home/ada/x` as `~/x`. */
export function tildePath(p: string): string {
  if (p === HOME) return "~";
  return p.startsWith(HOME + sep) ? "~" + p.slice(HOME.length) : p;
}

/** Directory for engine host Unix sockets: `state` when it leaves room under the AF_UNIX path cap (104 bytes on macOS,
 * 108 on Linux), else a short directory under the temp folder keyed by `state`. Same rule as the Python runner, so
 * both find the same sockets. */
export function socketRoot(state = STATE): string {
  const real = realpathLoose(state);
  if (Buffer.byteLength(real) <= 60) return real;
  const tag = createHash("sha256").update(real).digest("hex").slice(0, 12);
  const root = join(tmpdir(), `agx-${tag}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

export const isMac = process.platform === "darwin";
