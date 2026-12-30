// A small redo log keeps completed transfers durable while the JSON snapshot
// is rebuilt once per round. The runner owns the index exclusively.
import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, readFileSync, truncateSync } from "node:fs";
import { appendFile, mkdir, open, rename, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import { writeJsonAtomic } from "../env/fsx";

export interface VersionEntry {
  version?: number;
  pending?: boolean;
  fingerprint?: string | null;
  sha256?: string;
  size?: number;
  mtime_ns?: number | string;
  mtime?: number;
}

export class VersionIndex {
  private readonly entries = new Map<string, VersionEntry>();
  private readonly journal: string;
  private tail = Promise.resolve();
  private dirty = false;
  private failure?: Error;

  constructor(private readonly path: string) {
    this.journal = path + ".jsonl";
  }

  get(key: string) { return this.entries.get(key); }
  keys() { return this.entries.keys(); }

  private apply(key: string, value: VersionEntry | null) {
    if (value === null) this.entries.delete(key);
    else this.entries.set(key, value);
  }

  // Startup only, before queued jobs or restart markers can change the index.
  load(excluded: (relative: string) => boolean): void {
    const saved = existsSync(this.path);
    const data = saved ? JSON.parse(readFileSync(this.path, "utf8")) : {};
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid R2 index");
    const log = existsSync(this.journal) ? readFileSync(this.journal, "utf8") : "";
    let pruned = false;
    const restore = (key: string, value: VersionEntry | null) => {
      if (key.startsWith("artifacts/") && excluded(key.slice("artifacts/".length))) pruned = true;
      else this.apply(key, value);
    };
    for (const key of Object.keys(data)) restore(key, data[key]);
    // Only a final unterminated append can be torn. Fail closed on other corruption.
    for (const line of log.split("\n").slice(0, -1)) {
      const [key, value] = JSON.parse(line);
      restore(key, value);
    }
    if (pruned) {
      const backup = this.path + "." + randomUUID() + ".bak";
      if (saved) copyFileSync(this.path, backup, constants.COPYFILE_EXCL);
      if (log) copyFileSync(this.journal, backup + ".jsonl", constants.COPYFILE_EXCL);
    }
    if (pruned || log) {
      writeJsonAtomic(this.path, Object.fromEntries(this.entries), undefined, 0o600);
      if (log) truncateSync(this.journal, 0);
    }
  }

  markPending(sids: string[]) {
    for (const sid of sids) {
      const key = "conv/" + sid;
      this.entries.set(key, { ...this.get(key), pending: true });
    }
    if (sids.length) writeJsonAtomic(this.path, Object.fromEntries(this.entries), undefined, 0o600);
  }

  private serialize(work: () => Promise<void>): Promise<void> {
    const next = this.tail.then(async () => {
      if (this.failure) throw this.failure;
      await work();
    });
    this.tail = next.catch(error => {
      // Never append behind a possibly torn record, or acknowledge a handoff.
      this.failure = error;
    });
    return next;
  }

  record(key: string, value: VersionEntry | null): Promise<void> {
    return this.serialize(async () => {
      if (value && JSON.stringify(this.get(key)) === JSON.stringify(value)) return;
      if (!this.dirty) await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.journal, JSON.stringify([key, value]) + "\n", { flush: true, mode: 0o600 });
      this.apply(key, value);
      this.dirty = true;
    });
  }

  checkpoint(): Promise<void> {
    return this.serialize(async () => {
      if (!this.dirty) return;
      const tmp = this.path + "." + randomUUID() + ".tmp";
      const file = await open(tmp, "wx", 0o600);
      try {
        let chunk = "{";
        let comma = "";
        // Map iteration avoids a blocking Object.keys pass. Yield to HTTP
        // between chunks, keeping both serialization and buffering bounded.
        for (const [key, value] of this.entries) {
          chunk += comma + JSON.stringify(key) + ":" + JSON.stringify(value);
          comma = ",";
          if (chunk.length >= 128 * 1024) {
            await file.writeFile(chunk);
            chunk = "";
          }
        }
        await file.writeFile(chunk + "}");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tmp, this.path);
      // Replaying the same assignments after a crash here is idempotent.
      await truncate(this.journal, 0);
      this.dirty = false;
    });
  }
}
