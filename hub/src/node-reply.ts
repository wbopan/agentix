import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const compress = promisify(gzip);
const MIN_BYTES = 1024;
const QUALITY = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

function acceptsGzip(value = ""): boolean {
  let gzipQ: number | undefined;
  let wildcard = 0;
  let identity = 0;
  for (const entry of value.toLowerCase().split(",")) {
    const [coding, ...params] = entry.split(";").map(part => part.trim());
    const weight = params.length ? Number(QUALITY.exec(params.join(";"))?.[1] ?? 0) : 1;
    // Explicit refusal overrides a wildcard or a conflicting duplicate.
    if (coding === "gzip" || coding === "x-gzip") gzipQ = Math.min(gzipQ ?? 1, weight);
    if (coding === "*") wildcard = weight;
    if (coding === "identity") identity = weight;
  }
  const q = gzipQ ?? wildcard;
  return q > 0 && q >= identity;
}

function compressible(headers: Headers): boolean {
  if (headers.has("Content-Encoding") || headers.has("Content-Range")) return false;
  if (/(?:^|,)\s*no-transform\s*(?:,|$)/i.test(headers.get("Cache-Control") ?? "")) return false;
  const type = headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
  if (type.startsWith("text/")) return type !== "text/event-stream";
  return type === "image/svg+xml" || /^application\/(?:json|javascript|xml|x-ndjson|[^/;]+\+(?:json|xml))$/.test(type);
}

/** Only the Node host negotiates HTTP compression. Upgrades bypass this path entirely. */
export async function reply(res: ServerResponse, answer: Response): Promise<void> {
  const headers: Record<string, string> = {};
  // The Hub rewrites conversation pages, so a runner's original length can truncate even an identity response.
  answer.headers.forEach((value, key) => { if (key !== "content-length") headers[key] = value; });
  if (!headers.vary?.split(",").some(v => /^(?:\*|accept-encoding)$/i.test(v.trim()))) {
    headers.vary = headers.vary ? headers.vary + ", Accept-Encoding" : "Accept-Encoding";
  }
  const req = res.req;
  const gzipOK = req.method !== "HEAD" && req.headers.range === undefined && acceptsGzip(req.headers["accept-encoding"]);
  // A 304 can revalidate a compressed copy even when the origin omits Content-Type.
  if (gzipOK && answer.status === 304 && headers.etag?.startsWith('"')
      && req.headers["if-none-match"]?.includes("W/" + headers.etag)) headers.etag = "W/" + headers.etag;
  if (!answer.body) {
    res.writeHead(answer.status, headers);
    return void res.end();
  }

  const stream = Readable.fromWeb(answer.body as import("node:stream/web").ReadableStream<Uint8Array>);
  res.once("close", () => stream.destroy());
  if (res.destroyed) return void stream.destroy();
  if (gzipOK && ![204, 206, 304].includes(answer.status) && compressible(answer.headers)) {
    // Local JSON and assets usually arrive in one chunk. Avoid copying them before asynchronous zlib work.
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    if (res.destroyed) return;
    let encoded = body;
    if (body.length >= MIN_BYTES) {
      encoded = await compress(body);
      if (res.destroyed) return;
      headers["content-encoding"] = "gzip";
      if (headers.etag?.startsWith('"')) headers.etag = "W/" + headers.etag;
    }
    headers["content-length"] = String(encoded.length);
    res.writeHead(answer.status, headers);
    return void res.end(encoded);
  }
  res.writeHead(answer.status, headers);
  stream.on("error", () => res.end());
  stream.pipe(res);
}
