// Local filesystem browsing, chunked text reading, archive inspection, thumbnails, ETag, and artifact path helpers.
// Port of runner/runner.py local_file, archive_info, _make_thumbnail, _extract_brain_rel, save_voice_recording.

import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync, type BigIntStats, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, basename, dirname } from "node:path";
import { inflateRawSync } from "node:zlib";
import { expandHome, isMac, UPLOADS } from "../env/paths";
import { ValidationError } from "../store/errors";
import { untar, untarGzip } from "../sync/moving";
import { cleanFilename, validSid } from "../transcript/text";

const EXTRA_MIME: Record<string, string> = {
  ".heic": "image/heic", ".heif": "image/heif", ".webp": "image/webp", ".avif": "image/avif",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain", ".csv": "text/csv",
  ".tsv": "text/tab-separated-values", ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".js": "text/javascript", ".mjs": "text/javascript", ".ts": "text/typescript", ".tsx": "text/typescript",
  ".json": "application/json", ".jsonl": "application/x-ndjson", ".ndjson": "application/x-ndjson",
  ".yaml": "text/yaml", ".yml": "text/yaml", ".toml": "application/toml", ".xml": "application/xml",
  ".py": "text/x-python", ".sh": "text/x-shellscript", ".swift": "text/x-swift", ".rs": "text/x-rust",
  ".go": "text/x-go", ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip",
  ".tar": "application/x-tar", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
  ".flac": "audio/flac", ".aac": "audio/aac", ".mp4": "video/mp4", ".m4v": "video/x-m4v", ".webm": "video/webm",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".epub": "application/epub+zip",
};

export function guessMime(path: string): string {
  return EXTRA_MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export const LOCAL_FILE_MAX = 2 * 1024 * 1024;
export const LOCAL_FILE_LIMIT_CAP = 4 * 1024 * 1024;
export const LOCAL_DIR_MAX_ENTRIES = 500;
export const ARCHIVE_MAX_ENTRIES = 500;
export const THUMB_MIN_BYTES = 64 * 1024;
const THUMB_CACHE_MAX = 64;
const BRAIN_RASTER_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export class FileNotFoundError extends Error {}

export function isoUtc(ts: number): string {
  try {
    const d = new Date(ts * 1000);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace(/\.\d{3}Z$/, "Z");
  } catch { return ""; }
}

export function artifactKind(name: string): "markdown" | "html" | "image" | "file" {
  const ext = extname(String(name || "")).toLowerCase();
  if (ext === ".md") return "markdown";
  if (ext === ".html") return "html";
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"].includes(ext)) return "image";
  return "file";
}

export function parseArtifactMetadata(raw: unknown): Record<string, unknown> | null {
  let obj: unknown = raw;
  if (typeof obj === "string") {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const d = obj as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if ("UserFacing" in d || "userFacing" in d) out.userFacing = Boolean("UserFacing" in d ? d.UserFacing : d.userFacing);
  if ("RequestFeedback" in d || "requestFeedback" in d) out.requestFeedback = Boolean("RequestFeedback" in d ? d.RequestFeedback : d.requestFeedback);
  const summary = "Summary" in d ? d.Summary : d.summary;
  if (typeof summary === "string") out.summary = summary.trim();
  const updated = "UpdatedAt" in d ? d.UpdatedAt : d.updatedAt;
  if (typeof updated === "string" && updated.trim()) out.updatedAt = updated.trim();
  return out;
}

export function extractBrainRel(pathStr: unknown, sid?: string | null): string | null {
  if (typeof pathStr !== "string" || !pathStr.trim()) return null;
  const norm = pathStr.trim().replace(/\\/g, "/");
  if (norm.includes("\0")) return null;
  let rel: string | null = null;
  if (sid && validSid(sid)) {
    const marker = `/brain/${sid}/`;
    const idx = norm.indexOf(marker);
    if (idx >= 0) rel = norm.slice(idx + marker.length);
  }
  if (rel === null) {
    const m = /\/brain\/([^/]+)\/(.+)$/.exec(norm);
    if (m && (!sid || m[1] === sid)) rel = m[2];
  }
  if (!rel) return null;
  const segs = rel.split("/").filter(Boolean);
  if (!segs.length || segs.some((s) => s === "." || s === "..")) return null;
  if ([".system_generated", ".user_uploaded", "scratch"].includes(segs[0])) return null;
  return segs.join("/");
}

const thumbCache = new Map<string, Buffer>();
const thumbJobs = new Map<string, { controller: AbortController; users: number; result: Promise<Buffer | null> }>();
const thumbQueue: Array<() => void> = [];
let available = 2;

const runTool = promisify(execFile);
// Pillow is optional. Use isolated mode, raster decoders only and the first frame.
const PILLOW_THUMB = `
import sys, warnings
from PIL import Image, ImageOps
warnings.simplefilter("error", Image.DecompressionBombWarning)
with Image.open(sys.argv[1], formats=["PNG", "JPEG", "GIF", "WEBP"]) as im:
    im.thumbnail((480, 480))
    im = ImageOps.exif_transpose(im).convert("RGBA")
    bg = Image.new("RGB", im.size, "white")
    bg.paste(im, mask=im.getchannel("A"))
    bg.save(sys.stdout.buffer, "JPEG", quality=78)
`;

async function resize(realPath: string, signal: AbortSignal): Promise<Buffer> {
  if (!isMac) {
    const { stdout } = await runTool("/usr/bin/python3", ["-I", "-c", PILLOW_THUMB, realPath], {
      encoding: "buffer", timeout: 8000, signal,
    });
    return stdout;
  }
  const tmpPath = join(tmpdir(), `runner-thumb-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`);
  try {
    await runTool("/usr/bin/sips", ["-Z", "480", "-s", "format", "jpeg", "-s", "formatOptions", "78", realPath, "--out", tmpPath], {
      timeout: 8000, signal,
    });
    return readFileSync(tmpPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

// Only the last departing reader cancels a shared conversion. Wait for a
// converter slot before reading the image, including on a cold gallery load.
async function convertThumbnail(path: string, size: bigint, key: string, signal: AbortSignal): Promise<Buffer | null> {
  if (available) available--;
  else await new Promise<void>(resolve => thumbQueue.push(resolve));
  try {
    if (signal.aborted) return null;
    const data = await resize(path, signal);
    if (signal.aborted || !data.length || data.length >= size) return null;
    thumbCache.set(key, data);
    if (thumbCache.size > THUMB_CACHE_MAX) thumbCache.delete(thumbCache.keys().next().value!);
    return data;
  } catch {
    return null; // Optional tool missing or invalid image. Serve the original.
  } finally {
    const next = thumbQueue.shift();
    if (next) next();
    else available++;
  }
}

export async function makeThumbnail(realPath: string, st: BigIntStats, signal?: AbortSignal): Promise<Buffer | null> {
  if (!BRAIN_RASTER_EXT.has(extname(realPath).toLowerCase()) || st.size <= THUMB_MIN_BYTES) return null;
  signal?.throwIfAborted();
  const key = `${realPath}\0${st.mtimeNs}\0${st.size}`;
  const hit = thumbCache.get(key);
  if (hit) {
    thumbCache.delete(key);
    thumbCache.set(key, hit);
    return hit;
  }
  let job = thumbJobs.get(key);
  if (!job) {
    const controller = new AbortController();
    job = { controller, users: 0, result: convertThumbnail(realPath, st.size, key, controller.signal) };
    thumbJobs.set(key, job);
  }
  job.users++;
  const release = () => {
    if (--job.users === 0) {
      thumbJobs.delete(key);
      job.controller.abort();
    }
  };
  signal?.addEventListener("abort", release, { once: true });
  try {
    return await job.result;
  } finally {
    signal?.removeEventListener("abort", release);
    if (!signal?.aborted) release();
  }
}

export function isArchivePath(p: string): boolean {
  const low = p.toLowerCase();
  return [".zip", ".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz"].some((ext) => low.endsWith(ext));
}

export function legacyDurableToArtifacts(p: string): string | null {
  const m = /^(\/+(?:home|Users)\/[^/]+)\/durable(?:\/(.*))?$/.exec(p);
  if (!m) return null;
  return m[2] ? `${m[1]}/artifacts/${m[2]}` : `${m[1]}/artifacts`;
}

export function normalizeLocalPath(raw: string): string {
  let p = (raw || "").trim();
  if (p.toLowerCase().startsWith("file://")) {
    try { p = decodeURIComponent(new URL(p).pathname); } catch { p = p.slice(7); }
  }
  if (!p) throw new Error("path is required");
  const expanded = expandHome(p);
  if (existsSync(expanded)) return realpathSync(expanded);
  const alt = legacyDurableToArtifacts(expanded);
  if (alt && existsSync(alt)) return realpathSync(alt);
  return expanded;
}

function dirListing(p: string): Record<string, unknown> {
  const rawItems: Array<{ name: string; full: string; isDir: boolean; st: Stats | null }> = [];
  let names: string[];
  try { names = readdirSync(p); } catch (e) { throw new Error(String(e)); }
  for (const name of names) {
    if (name === ".DS_Store") continue;
    const full = join(p, name);
    let st: Stats | null = null;
    let isDir = false;
    try { st = statSync(full); isDir = st.isDirectory(); } catch { st = null; isDir = false; }
    rawItems.push({ name, full, isDir, st });
  }
  rawItems.sort((a, b) => (a.isDir === b.isDir ? a.name.toLowerCase().localeCompare(b.name.toLowerCase()) : a.isDir ? -1 : 1));
  const truncated = rawItems.length > LOCAL_DIR_MAX_ENTRIES;
  const shown = truncated ? rawItems.slice(0, LOCAL_DIR_MAX_ENTRIES) : rawItems;
  const entries = shown.map((x) => ({
    name: x.name,
    path: x.full,
    is_dir: x.isDir,
    size: x.isDir || !x.st ? 0 : x.st.size,
    modified: x.st ? isoUtc(x.st.mtimeMs / 1000) : "",
    mime: x.isDir ? "inode/directory" : guessMime(x.name),
  }));
  const stDir = statSync(p);
  return {
    path: p,
    name: basename(p) || "/",
    size: 0,
    modified: isoUtc(stDir.mtimeMs / 1000),
    mime: "inode/directory",
    is_dir: true,
    binary: false,
    truncated: false,
    text: "",
    entries,
    entries_truncated: truncated,
  };
}

function countNewlinesBefore(p: string, byteOffset: number): number | null {
  if (byteOffset <= 0) return 1;
  if (byteOffset > 64 * 1024 * 1024) return null;
  let count = 1;
  let remaining = byteOffset;
  const fd = openSync(p, "r");
  const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, remaining));
  try {
    let pos = 0;
    while (remaining > 0) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, remaining), pos);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) if (buf[i] === 0x0a) count++;
      pos += n;
      remaining -= n;
    }
  } finally {
    closeSync(fd);
  }
  return count;
}

export function localFile(raw: string, offset = 0, limit?: number | null, tail = false): Record<string, unknown> {
  const p = normalizeLocalPath(raw);
  if (!existsSync(p)) throw new FileNotFoundError(p);
  const st = statSync(p);
  if (st.isDirectory()) return dirListing(p);
  if (!st.isFile()) throw new FileNotFoundError(p);

  const size = st.size;
  const lim = limit === undefined || limit === null ? LOCAL_FILE_MAX : Math.max(4096, Math.min(Math.trunc(limit), LOCAL_FILE_LIMIT_CAP));
  let off = Math.max(0, Math.trunc(offset || 0));
  if (tail) off = Math.max(0, size - lim);
  else if (off > size) off = size;

  const meta = {
    path: p,
    name: basename(p),
    size,
    modified: isoUtc(st.mtimeMs / 1000),
    mime: guessMime(p),
    is_dir: false,
    archive: isArchivePath(p),
  };

  const fd = openSync(p, "r");
  let data: Buffer;
  try {
    const head = Buffer.allocUnsafe(Math.min(8192, size));
    const headN = head.length ? readSync(fd, head, 0, head.length, 0) : 0;
    if (head.subarray(0, headN).includes(0)) {
      return { ...meta, binary: true, truncated: false, text: "", offset: 0, next_offset: 0, has_prev: false, has_more: false };
    }
    const want = Math.min(lim + 1, Math.max(0, size - off));
    const buf = Buffer.allocUnsafe(want);
    const n = want ? readSync(fd, buf, 0, want, off) : 0;
    data = buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }

  let hasMore = off + data.length < size || data.length > lim;
  if (data.length > lim) data = data.subarray(0, lim);

  let startOff = off;
  if (startOff > 0) {
    const nl = data.indexOf(0x0a);
    if (nl >= 0 && nl < data.length - 1) {
      data = data.subarray(nl + 1);
      startOff += nl + 1;
    }
  }
  if (hasMore) {
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl > 0) data = data.subarray(0, lastNl + 1);
  }

  const nextOff = Math.min(size, startOff + data.length);
  hasMore = nextOff < size;
  const hasPrev = startOff > 0;
  return {
    ...meta,
    binary: false,
    truncated: hasPrev || hasMore,
    text: data.toString("utf8"),
    offset: startOff,
    next_offset: nextOff,
    has_prev: hasPrev,
    has_more: hasMore,
    line_start: countNewlinesBefore(p, startOff),
  };
}

function safeArchiveMember(name: string): string | null {
  const norm = (name || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm) return null;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === "..")) return null;
  // Reject members starting with '-' to prevent CLI option injection into external tools like GNU tar.
  if (parts[0].startsWith("-")) return null;
  return parts.join("/");
}

interface ZipEntry {
  name: string;
  isDir: boolean;
  size: number;
  compressedSize: number;
  method: number;
  localOffset: number;
}

function readZipDirectory(buf: Buffer): ZipEntry[] {
  // Locate End of Central Directory record (0x06054b50) within last 65 KiB.
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("invalid zip archive");
  const total = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < total && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    out.push({ name, isDir: name.endsWith("/"), size, compressedSize, method, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const ARCHIVE_INFLATE_MAX = 32 * 1024 * 1024;

function extractZipEntry(buf: Buffer, entry: ZipEntry): Buffer {
  const off = entry.localOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) throw new Error("corrupt zip entry");
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  if (dataStart + entry.compressedSize > buf.length) throw new Error("corrupt zip entry bounds");
  const raw = buf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) {
    if (raw.length > ARCHIVE_INFLATE_MAX) throw new Error("archive member exceeds maximum size");
    return raw;
  }
  if (entry.method === 8) return inflateRawSync(raw, { maxOutputLength: ARCHIVE_INFLATE_MAX });
  throw new Error(`unsupported zip compression method ${entry.method}`);
}

export function archiveInfo(raw: string, member?: string | null): Record<string, unknown> {
  const p = normalizeLocalPath(raw);
  if (!existsSync(p) || !statSync(p).isFile() || !isArchivePath(p)) throw new FileNotFoundError(p);
  const low = p.toLowerCase();
  const isZip = low.endsWith(".zip");
  const isPlainTar = low.endsWith(".tar");
  const isGzTar = low.endsWith(".tar.gz") || low.endsWith(".tgz");

  if (member) {
    const target = safeArchiveMember(member);
    if (!target) throw new ValidationError("invalid archive member");
    let data: Buffer;
    let size: number;
    if (isZip) {
      const buf = readFileSync(p);
      const entry = readZipDirectory(buf).find((e) => !e.isDir && safeArchiveMember(e.name) === target);
      if (!entry) throw new FileNotFoundError(target);
      data = extractZipEntry(buf, entry);
      size = entry.size;
    } else if (isPlainTar || isGzTar) {
      const buf = readFileSync(p);
      const members = isGzTar ? untarGzip(buf, ARCHIVE_INFLATE_MAX) : untar(buf);
      const hit = members.find((m) => m.type === "0" && safeArchiveMember(m.name) === target);
      if (!hit) throw new FileNotFoundError(target);
      data = hit.data;
      size = hit.data.length;
    } else {
      if (p.startsWith("-")) throw new Error("invalid archive path");
      data = execFileSync("tar", ["-xOf", p, "--", target], { maxBuffer: LOCAL_FILE_MAX + 65536 });
      size = data.length;
    }
    const truncated = data.length > LOCAL_FILE_MAX;
    const sliced = data.subarray(0, LOCAL_FILE_MAX);
    const binary = sliced.subarray(0, 8192).includes(0);
    let text = binary ? "" : sliced.toString("utf8");
    if (truncated && !binary) {
      const nl = text.lastIndexOf("\n");
      if (nl >= 0) text = text.slice(0, nl + 1);
    }
    return {
      path: `${p}!/${target}`,
      archive_path: p,
      member: target,
      name: basename(target),
      size,
      mime: guessMime(target),
      binary,
      truncated,
      text,
    };
  }

  const entries: Array<Record<string, unknown>> = [];
  if (isZip) {
    const buf = readFileSync(p);
    for (const e of readZipDirectory(buf)) {
      const clean = safeArchiveMember(e.name);
      if (!clean || clean.startsWith("__MACOSX/") || basename(clean) === ".DS_Store") continue;
      entries.push({
        name: basename(clean),
        path: clean,
        is_dir: e.isDir,
        size: e.size,
        compressed_size: e.compressedSize,
        mime: e.isDir ? "inode/directory" : guessMime(clean),
      });
    }
  } else if (isPlainTar || isGzTar) {
    const buf = readFileSync(p);
    const members = isGzTar ? untarGzip(buf, ARCHIVE_INFLATE_MAX) : untar(buf);
    for (const m of members) {
      const clean = safeArchiveMember(m.name);
      if (!clean || basename(clean) === ".DS_Store") continue;
      if (m.type !== "0" && m.type !== "5") continue;
      const isDir = m.type === "5";
      entries.push({
        name: basename(clean),
        path: clean,
        is_dir: isDir,
        size: isDir ? 0 : m.data.length,
        mime: isDir ? "inode/directory" : guessMime(clean),
      });
    }
  } else {
    if (p.startsWith("-")) throw new Error("invalid archive path");
    const out = execFileSync("tar", ["-tvf", p, "--"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    for (const line of out.split("\n")) {
      const m = /^([d-])\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+(.*)$/.exec(line.trim());
      if (!m) continue;
      const isDir = m[1] === "d";
      const clean = safeArchiveMember(m[3]);
      if (!clean || basename(clean) === ".DS_Store") continue;
      entries.push({
        name: basename(clean),
        path: clean,
        is_dir: isDir,
        size: isDir ? 0 : Number(m[2]),
        mime: isDir ? "inode/directory" : guessMime(clean),
      });
    }
  }
  entries.sort((a, b) => (a.is_dir === b.is_dir ? String(a.path).toLowerCase().localeCompare(String(b.path).toLowerCase()) : a.is_dir ? -1 : 1));
  const truncated = entries.length > ARCHIVE_MAX_ENTRIES;
  return {
    path: p,
    name: basename(p),
    size: statSync(p).size,
    archive: true,
    entries: truncated ? entries.slice(0, ARCHIVE_MAX_ENTRIES) : entries,
    entries_truncated: truncated,
  };
}

/** Save 16 kHz 16-bit mono PCM voice recording as uploads/voice/<name>.wav. */
export function saveVoiceRecording(name: string, pcm: Buffer, uploadsRoot = UPLOADS): string {
  const path = join(uploadsRoot, "voice", `${cleanFilename(name, "voice")}.wav`);
  mkdirSync(dirname(path), { recursive: true });
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24); // sample rate
  header.writeUInt32LE(32000, 28); // byte rate (16000 * 1 * 2)
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  writeFileSync(path, Buffer.concat([header, pcm]));
  return path;
}
