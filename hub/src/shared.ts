// The settings every machine shares (Antigravity's and Claude Code's rules, settings, skills, plugins): the one copy.
// Each runner keeps its machine's files equal to it (runner/shared.py); a file is kept as that runner sent it.

import type { Row, Sql } from "./board";

const SCHEMA = `CREATE TABLE IF NOT EXISTS shared (path TEXT PRIMARY KEY, hash TEXT NOT NULL, body TEXT NOT NULL, exec INTEGER NOT NULL, ts INTEGER NOT NULL);`;

export type SharedFile = api.SharedFile;
import type { api } from "@agentix/protocol";

export class Shared {
  constructor(private sql: Sql) {
    sql.exec(SCHEMA);
  }

  /** path -> hash of every file. */
  manifest(): Record<string, string> {
    return Object.fromEntries(this.sql.exec("SELECT path, hash FROM shared").toArray().map((f: Row) => [f.path, f.hash]));
  }

  get(paths: string[]): Record<string, SharedFile> {
    const files: Record<string, SharedFile> = {};
    for (const path of paths) {
      const f = this.sql.exec("SELECT hash, body, exec FROM shared WHERE path = ?", path).toArray()[0];
      if (f) files[path] = { hash: f.hash, body: f.body, exec: Boolean(f.exec) };
    }
    return files;
  }

  put(files: Record<string, SharedFile>, gone: string[]): void {
    for (const [path, f] of Object.entries(files)) {
      this.sql.exec("INSERT OR REPLACE INTO shared (path, hash, body, exec, ts) VALUES (?, ?, ?, ?, ?)", path, f.hash, f.body, f.exec ? 1 : 0, Date.now());
    }
    for (const path of gone) this.sql.exec("DELETE FROM shared WHERE path = ?", path);
  }
}
