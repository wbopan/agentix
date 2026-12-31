// Serving a file from disk: ETag and If-None-Match, single byte ranges, and the headers that keep an HTML or SVG
// file from running as the app's own page.

import { BigIntStats, openSync, readSync, closeSync, readFileSync, statSync } from "node:fs";
import { ApiResponse } from "./http";

/** A file's stat with nanosecond times (ETags must match what the Python runner gave the same file). */
export const statNs = (path: string): BigIntStats => statSync(path, { bigint: true });

export function fileEtag(st: BigIntStats, thumb = false): string {
  return `"${st.mtimeNs.toString(16)}-${st.size.toString(16)}${thumb ? "-t" : ""}"`;
}

export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header || !etag) return false;
  let target = etag.trim();
  if (target.startsWith("W/")) target = target.slice(2).trim();
  for (const part of header.split(",")) {
    let token = part.trim();
    if (token === "*") return true;
    if (token.startsWith("W/")) token = token.slice(2).trim();
    if (token === target) return true;
  }
  return false;
}

const INLINE_SAFE = new Set([
  "application/pdf", "text/css", "text/javascript", "application/javascript", "application/json", "text/plain",
  "text/markdown", "text/csv", "text/tab-separated-values", "text/yaml", "application/toml", "application/x-ndjson",
]);

export interface ServeOptions { thumb?: boolean; signal?: AbortSignal; cache?: string | null; htmlScripts?: boolean; attachHtml?: boolean; attachSvg?: boolean }

export function securityHeaders(contentType: string, o: ServeOptions = {}): Record<string, string> {
  const h: Record<string, string> = { "X-Content-Type-Options": "nosniff" };
  const media = contentType.split(";", 1)[0].trim().toLowerCase();
  if (media === "text/html" || media === "application/xhtml+xml") {
    h["Content-Security-Policy"] = o.htmlScripts ? "sandbox allow-scripts allow-forms" : "sandbox";
    if (o.attachHtml ?? true) h["Content-Disposition"] = "attachment";
  } else if (media === "image/svg+xml" || media === "text/xml" || media === "application/xml") {
    h["Content-Security-Policy"] = "sandbox";
    if (o.attachSvg ?? true) h["Content-Disposition"] = "attachment";
  } else if (!(/^(image|video|audio|font)\//.test(media) || INLINE_SAFE.has(media))) {
    h["Content-Disposition"] = "attachment";
  }
  return h;
}

function readRange(path: string, start: number, length: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n);
  } finally { closeSync(fd); }
}

export type Thumbnailer = (path: string, st: BigIntStats, signal?: AbortSignal) => Promise<Buffer | null>;

export async function serveFile(path: string, st: BigIntStats, contentType: string, headers: Record<string, string | undefined>,
  o: ServeOptions = {}, thumbnail?: Thumbnailer): Promise<ApiResponse> {
  const cache = o.cache === undefined ? "private, max-age=3600" : o.cache;
  const etag = fileEtag(st, o.thumb);
  const common = (extra: Record<string, string>) => ({ ...(cache ? { "Cache-Control": cache } : {}), ETag: etag, ...extra });
  if (etagMatches(headers["if-none-match"], etag)) {
    // Preserve representation metadata for the Hub's encoding decision without reading the file.
    // Raster thumbnails may have a different type and size from the source.
    const metadata = o.thumb && contentType.startsWith("image/") && contentType !== "image/svg+xml"
      ? common({}) : common({ "Content-Type": contentType, "Content-Length": String(st.size) });
    return { status: 304, headers: metadata, body: Buffer.alloc(0) };
  }
  const total = Number(st.size);
  const range = o.thumb ? "" : (headers["range"] ?? "").trim();
  if (range.startsWith("bytes=")) {
    const spec = range.slice(6).split(",", 1)[0].trim();
    const [startS, endS = ""] = spec.split("-", 2);
    const isInt = (s: string) => /^\d+$/.test(s);
    if ((startS === "" && isInt(endS)) || (isInt(startS) && (endS === "" || isInt(endS)))) {
      let start: number, end: number;
      if (startS === "") { start = Math.max(0, total - Number(endS)); end = total - 1; }
      else { start = Number(startS); end = endS ? Number(endS) : total - 1; }
      if (total === 0 || start >= total || end < start) {
        return { status: 416, headers: { "Content-Range": `bytes */${total}` }, body: Buffer.alloc(0) };
      }
      end = Math.min(end, total - 1);
      const data = readRange(path, start, end - start + 1);
      return {
        status: 206,
        headers: { "Content-Type": contentType, ...securityHeaders(contentType, o), "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${start + data.length - 1}/${total}`, ...common({}) },
        body: data,
      };
    }
  }
  const preview = o.thumb && thumbnail ? await thumbnail(path, st, o.signal) : null;
  o.signal?.throwIfAborted();
  const data = preview ?? readFileSync(path);
  const type = preview ? "image/jpeg" : contentType;
  return {
    status: 200,
    headers: { "Content-Type": type, "Content-Length": String(data.length), ...securityHeaders(type, o), "Accept-Ranges": "bytes", ...common({}) },
    body: data,
  };
}
