// The argv that runs a command in the sandbox of the folder it starts in: the runner bundle's `sandbox exec`
// subcommand. The engine host puts it in front of `agy acp`.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The folder holding runner.mjs and agyhost.mjs (they ship together); tests running from source name it with
 * AGENTIX_RUNNER_DIST. */
export const distDir = () => process.env.AGENTIX_RUNNER_DIST || dirname(fileURLToPath(import.meta.url));
export const runnerBundle = () => join(distDir(), "runner.mjs");
/** argv that starts an engine host: `node agyhost.mjs`. */
export const hostCommand = () => [process.execPath, join(distDir(), "agyhost.mjs")];

export function sandboxPrefix(backend: string): string[] {
  if (backend === "direct") return [];
  return [process.execPath, runnerBundle(), "sandbox", "exec", "--backend", backend, "--"];
}
