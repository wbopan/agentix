// Small file helpers: every state file is written whole through a temp file and a rename, so a crash never leaves
// half a file behind.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function readText(path: string, fallback = ""): string {
  try { return readFileSync(path, "utf8"); } catch { return fallback; }
}

export function readJson<T = unknown>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return fallback; }
}

/** A plain object read from JSON, or `{}`. */
export function readObject(path: string): Record<string, any> {
  const v = readJson<unknown>(path, {});
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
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

/** JSON as Python's `json.dump(..., ensure_ascii=False)` wrote it: compact separators with a space after `,` and `:`
 * do not matter to readers, so plain JSON.stringify is used, indented when asked. */
export function writeJsonAtomic(path: string, value: unknown, indent?: number): void {
  writeAtomic(path, JSON.stringify(value, null, indent) + (indent ? "\n" : ""));
}
