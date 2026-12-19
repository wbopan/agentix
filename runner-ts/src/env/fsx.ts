// Small file helpers: every state file is written whole through a temp file and a rename, so a crash never leaves
// half a file behind.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export function readText(path: string, fallback = ""): string {
  try { return readFileSync(path, "utf8"); } catch { return fallback; }
}

export function readJson<T = unknown>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return fallback; }
}

/** A plain object read from JSON, or `{}`. */
export function readObject(path: string): Record<string, unknown> {
  const v = readJson<unknown>(path, {});
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function writeAtomic(path: string, data: string | Uint8Array, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Resolve symlinks along the deepest existing ancestor of `p`, even if `p` itself does not exist yet. */
export function realpathLoose(p: string): string {
  const abs = resolve(p);
  const missing: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      missing.push(basename(cur));
      cur = parent;
    }
  }
}

/** JSON as Python's `json.dump(..., ensure_ascii=False)` wrote it: compact separators with a space after `,` and `:`
 * do not matter to readers, so plain JSON.stringify is used, indented when asked. */
export function writeJsonAtomic(path: string, value: unknown, indent?: number, mode?: number): void {
  writeAtomic(path, JSON.stringify(value, null, indent) + (indent ? "\n" : ""), mode);
}
