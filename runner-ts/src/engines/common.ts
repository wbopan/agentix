// What every engine host is started with.

import { existsSync } from "node:fs";
import { HOME } from "../env/paths";
import { scrubEngineEnv } from "./accounts";

/** The runner's environment for engine hosts: scrubbed of any parent engine session's variables, with a PATH that
 * finds the engines and the tools agents use. */
export function baseEnv(): NodeJS.ProcessEnv {
  return { ...scrubEngineEnv(process.env), PATH: `/opt/homebrew/bin:${HOME}/.local/bin:${HOME}/.gemini/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` };
}

/** node for the ACP adapters that are Node programs. */
export function nodeBinary(): string {
  for (const p of ["/opt/homebrew/bin/node", "/usr/bin/node", "/usr/local/bin/node"]) {
    if (existsSync(p)) return p;
  }
  return process.execPath;
}

/** `model@effort` ids, shared by Claude Code and Codex. */
export const modelId = (model: string, effort?: string | null) => (effort ? `${model}@${effort}` : model);
export function splitModel(id: unknown): [string, string | null] {
  const s = String(id ?? "");
  const at = s.indexOf("@");
  if (at < 0) return [s.trim(), null];
  return [s.slice(0, at).trim(), s.slice(at + 1).trim() || null];
}
