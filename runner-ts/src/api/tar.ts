// Read local tar previews, including PAX and GNU long-name headers.
import { gunzipSync } from "node:zlib";

export interface TarMember {
  name: string;
  /** The ustar type flag: "0" for a regular file, "5" for a folder, ... */
  type: string;
  mode: number;
  mtime: number;
  data: Buffer;
  isFile: boolean;
}

const BLOCK = 512;

function field(h: Buffer, start: number, len: number): Buffer {
  const f = h.subarray(start, start + len);
  const nul = f.indexOf(0);
  return nul >= 0 ? f.subarray(0, nul) : f;
}

function number(h: Buffer, start: number, len: number): number {
  const f = h.subarray(start, start + len);
  if (f[0] & 0x80) { // base-256 (GNU) for values octal cannot hold
    let n = 0;
    for (let i = 1; i < f.length; i++) n = n * 256 + f[i];
    return n;
  }
  const s = field(h, start, len).toString("ascii").replace(/[ \0]/g, "");
  return s ? parseInt(s, 8) : 0;
}

function paxRecords(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    if (space < 0) break;
    const len = parseInt(body.subarray(at, space).toString("ascii"), 10);
    if (!(len > 0)) break;
    const rec = body.subarray(space + 1, at + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    at += len;
  }
  return out;
}

/** The members of a tar archive: ustar, pax ('x', 'g') and GNU long names ('L', 'K'). */
export function untar(buf: Buffer): TarMember[] {
  const members: TarMember[] = [];
  let at = 0;
  let pending: Record<string, string> = {};
  let globals: Record<string, string> = {};
  let longName: string | null = null;
  while (at + BLOCK <= buf.length) {
    const h = buf.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (number(h, 148, 8) !== sum) throw new Error("not a tar archive: bad header checksum");
    const type = String.fromCharCode(h[156] || 0x30);
    let size = number(h, 124, 12);
    const ext = { ...globals, ...pending };
    if (ext.size !== undefined && !"xgLK".includes(type)) {
      const parsed = Number(ext.size);
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("invalid tar PAX size");
      size = parsed;
    }
    if (!Number.isSafeInteger(size) || size < 0 || at + BLOCK + size > buf.length) {
      throw new Error("truncated tar archive");
    }
    const data = buf.subarray(at + BLOCK, at + BLOCK + size);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "x") { pending = { ...pending, ...paxRecords(data) }; continue; }
    if (type === "g") { globals = { ...globals, ...paxRecords(data) }; continue; }
    if (type === "L") { longName = field(data, 0, data.length).toString("utf8"); continue; }
    if (type === "K") continue;
    let name: string;
    if (ext.path !== undefined) name = ext.path;
    else if (longName !== null) name = longName;
    else {
      const base = field(h, 0, 100).toString("utf8");
      const magic = h.subarray(257, 263).toString("binary");
      const prefix = magic.startsWith("ustar") ? field(h, 345, 155).toString("utf8") : "";
      name = prefix ? `${prefix}/${base}` : base;
    }
    if (type !== "5") name = name.replace(/\/+$/, "");
    const mtime = ext.mtime !== undefined ? Number(ext.mtime) : number(h, 136, 12);
    members.push({ name, type, mode: number(h, 100, 8), mtime, data: Buffer.from(data), isFile: "07\0".includes(type) || h[156] === 0 });
    pending = {};
    longName = null;
  }
  return members;
}

export const DEFAULT_GZIP_MAX_BYTES = 256 * 1024 * 1024;
export const untarGzip = (blob: Uint8Array, maxOutputLength = DEFAULT_GZIP_MAX_BYTES): TarMember[] =>
  untar(gunzipSync(blob, { maxOutputLength }));
