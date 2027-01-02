// The launcher, catalog and ACP hosts must agree even before a model cache exists.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { HOME, STATE } from "../env/paths";

export function cliBinary(name: "claude" | "agy" | "codex", home = HOME): string {
  const dirs = [join(home, ".local", "bin"), ...(process.env.PATH || "").split(delimiter).filter(Boolean)];
  if (name === "codex") dirs.push(join(STATE, "codex-acp", "node_modules", ".bin"));
  for (const dir of dirs) {
    const path = resolve(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (!statSync(path).isFile() || realpathSync(path).startsWith(join(STATE, "shims") + "/")) continue;
      return path;
    } catch { /* Try the next installation. */ }
  }
  return "";
}
