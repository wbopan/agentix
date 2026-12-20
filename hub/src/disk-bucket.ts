// Store opaque object names as database keys. A replacement publishes bytes and metadata atomically,
// and even a decoded traversal or symlink name can never address a host file.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const fields = "key, uploaded, metadata, length(body) AS size";
function describe(row: Record<string, unknown>) {
  const metadata: { customMetadata?: Record<string, string>; httpMetadata?: R2HTTPMetadata } = JSON.parse(String(row.metadata));
  return { key: String(row.key), uploaded: new Date(Number(row.uploaded)), size: Number(row.size), ...metadata };
}

export class StaleArchive extends Error {
  constructor(readonly version: number) { super("older than what is kept"); }
}

/** The R2 operations used by the Hub. Range reads and listings leave unrelated bytes on disk. */
export class DiskBucket {
  private db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "objects.db"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS objects(key TEXT PRIMARY KEY, uploaded INTEGER, metadata TEXT, body BLOB NOT NULL)`);
  }

  close() { this.db.close(); }

  async put(key: string, data: ReadableStream | ArrayBuffer | Uint8Array | string,
            options: { customMetadata?: Record<string, string>; httpMetadata?: R2HTTPMetadata } = {}) {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(await new Response(data).arrayBuffer());
    const uploaded = Date.now();
    const metadata = JSON.stringify({ customMetadata: options.customMetadata, httpMetadata: options.httpMetadata });
    // The preflight HEAD in state.ts can be stale by the time a streamed upload finishes.
    // Compare archive versions in the write itself. Unversioned artifacts replace normally.
    const version = options.customMetadata?.version;
    const result = this.db.prepare(`INSERT INTO objects VALUES(?,?,?,coalesce(?,zeroblob(0)))
      ON CONFLICT(key) DO UPDATE SET uploaded=excluded.uploaded, metadata=excluded.metadata, body=excluded.body
      WHERE ? IS NULL OR CAST(coalesce(json_extract(objects.metadata, '$.customMetadata.version'), 0) AS REAL) < ?`)
      .run(key, uploaded, metadata, bytes, version ?? null, Number(version ?? 0));
    if (!result.changes) throw new StaleArchive(Number(this.lookup(key)?.customMetadata?.version));
    return describe({ key, uploaded, metadata, size: bytes.length });
  }

  async delete(key: string) {
    this.db.prepare("DELETE FROM objects WHERE key=?").run(key);
  }

  private lookup(key: string) {
    const row = this.db.prepare(`SELECT ${fields} FROM objects WHERE key=?`).get(key);
    return row ? describe(row) : null;
  }

  async head(key: string) { return this.lookup(key); }

  async get(key: string, options?: { range?: R2Range }) {
    const obj = this.lookup(key);
    if (!obj) return null;
    const range = options?.range;
    const offset = range && "suffix" in range ? Math.max(0, obj.size - range.suffix) : range?.offset ?? 0;
    const length = Math.min(obj.size - offset, range && "length" in range ? range.length ?? obj.size : obj.size);
    if (range && (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0)) {
      throw new RangeError("Invalid object range");
    }
    const row = this.db.prepare("SELECT substr(body,?,?) AS data FROM objects WHERE key=?").get(offset + 1, length, key)!;
    const response = new Response(row.data as Uint8Array | null ?? new Uint8Array());
    return { ...obj, range: range && { offset, length }, body: response.body!,
      text: () => response.text(), arrayBuffer: () => response.arrayBuffer() };
  }

  async list({ prefix = "", delimiter, cursor, limit = 1000 }: R2ListOptions = {}) {
    const objects: ReturnType<typeof describe>[] = [];
    const delimitedPrefixes = new Set<string>();
    let last = cursor;
    // The cursor is the last emitted key or common prefix. Skip its entire group on the next page.
    const rows = this.db.prepare(`SELECT ${fields} FROM objects WHERE key >= ? AND key > ? ORDER BY key`);
    for (const row of rows.iterate(prefix, cursor ?? "")) {
      const key = String(row.key);
      if (!key.startsWith(prefix)) break;
      const i = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      const group = delimiter && i >= 0 ? key.slice(0, i + delimiter.length) : undefined;
      if (group && (group === cursor || delimitedPrefixes.has(group))) continue;
      if (objects.length + delimitedPrefixes.size >= Math.max(1, limit)) {
        return { objects, delimitedPrefixes: [...delimitedPrefixes], truncated: true, cursor: last };
      }
      if (group) delimitedPrefixes.add(group);
      else objects.push(describe(row));
      last = group ?? key;
    }
    return { objects, delimitedPrefixes: [...delimitedPrefixes], truncated: false, cursor: undefined };
  }
}
