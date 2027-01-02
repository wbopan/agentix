// The launcher, catalog and ACP hosts must agree even before a model cache exists.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { realpathLoose } from "../env/fsx";
import { HOME, STATE } from "../env/paths";

// Only our account guards recurse into the runner. Version managers also use directories named shims.
const guards = realpathLoose(join(STATE, "shims")) + "/";

export function cliBinary(name: "claude" | "agy" | "codex", home = HOME): string {
  const dirs = [join(home, ".local", "bin"), ...(process.env.PATH || "").split(delimiter).filter(isAbsolute)];
  if (name === "codex") dirs.unshift(join(STATE, "codex-acp", "node_modules", ".bin"));
  for (const dir of dirs) {
    const path = resolve(dir, name);
    try {
      accessSync(path, constants.X_OK);
      const real = realpathSync(path);
      if (!statSync(path).isFile() || real.startsWith(guards)) continue;
      return name === "codex" ? real : path;
    } catch { /* Try the next installation. */ }
  }
  return "";
}
