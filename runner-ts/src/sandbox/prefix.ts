// The argv that runs a command in the sandbox of the folder it starts in: the runner bundle's `sandbox exec`
// subcommand. The engine host puts it in front of `agy acp`.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** dist/runner.mjs next to the running bundle (agyhost.mjs and runner.mjs ship together). */
export function runnerBundle(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "runner.mjs");
}

export function sandboxPrefix(backend: string): string[] {
  if (backend === "direct") return [];
  return [process.execPath, runnerBundle(), "sandbox", "exec", "--backend", backend, "--"];
}
