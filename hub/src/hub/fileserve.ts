// Files an agent linked and a conversation's artifacts: from the machine that has them, else from R2.

import type { Row } from "../board";
import type { Hub } from "./hub";
import { artifactDirPrefixes, artifactKeys, hardenFileHeaders, mimeOf } from "../fspage";
import { json, objectOf, withMachine } from "./base";
import * as relay from "./relay";
import * as sessions from "./sessions";

export function artifactKeysFor(h: Hub, sid: string): string[] {
  const agent = h.board.bySession(sid);
  const raw = [agent?.name, sid].filter((k): k is string => typeof k === "string" && /^[A-Za-z0-9._-]+$/.test(k));
  return [...new Set(raw)];
}

/** A file an agent linked (`/v1/file?path=`, `/v1/fs/<path>`, `/v1/archive?path=`) is on the machine the agent
 *  runs on. The app names it (`?machine=`, from the conversation's `X-Agentix-Machine` or a `machine:/path` link)
 *  when it knows; that machine is asked first, then the main one, then each other online one, and the first that
 *  has it answers (`X-Agentix-Machine`). When all runners are offline or answer 404/503/5xx, `~/artifacts/` (and
 *  legacy `~/durable/`) paths fall back directly to the STATE R2 bucket so artifacts stay readable offline. */
export async function file(h: Hub, main: WebSocket | undefined, request: Request, url: URL, copied: () => Response): Promise<Response> {
  const named = url.searchParams.get("machine");
  url.searchParams.delete("machine");
  const range = request.headers.get("Range");
  const first = named ? h.live(named) : undefined;
  const sockets = [...(first ? [first] : []), ...(main ? [main] : []), ...h.runners().filter((ws) => ws !== main)];
  const seen = new Set<string>();
  let response: Response | undefined;
  for (const socket of sockets) {
    const machine = h.ctx.getTags(socket)[0];
    if (seen.has(machine)) continue;
    seen.add(machine);
    if (response) await response.body?.cancel();
    response = await relay.carry(h, socket, "GET", url.pathname + url.search, null, new Uint8Array(), copied, range);
    if (response.status !== 404 && response.status !== 503 && response.status < 500) {
      const answer = withMachine(response, machine);
      if (url.pathname.startsWith("/v1/fs/") && answer.status >= 200 && answer.status < 300) {
        const headers = new Headers(answer.headers);
        hardenFileHeaders(headers, { htmlScripts: false, attachHtml: true, attachSvg: true });
        return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
      }
      return answer;
    }
  }
  if (h.env.STATE) {
    const fallback = await fileFromR2(h, url, range);
    if (fallback) {
      if (response) await response.body?.cancel();
      return fallback;
    }
  }
  return response ?? copied();
}

/** Offline R2 fallback for `/v1/fs/<~/artifacts/...>` and `/v1/file?path=<~/artifacts/...>` (plus legacy `~/durable/...`). */
export async function fileFromR2(h: Hub, url: URL, rangeHdr: string | null): Promise<Response | null> {
  const bucket = h.env.STATE;
  if (!bucket) return null;
  if (url.pathname.startsWith("/v1/fs/")) {
    let decoded: string;
    try { decoded = decodeURIComponent(url.pathname.slice("/v1/fs".length)); } catch { return null; }
    const keys = artifactKeys(decoded);
    if (!keys.length) return null;
    const rangeOpt = parseR2Range(h, rangeHdr);
    let obj: R2ObjectBody | null = null;
    for (const key of keys) {
      obj = await bucket.get(key, rangeOpt ? { range: rangeOpt } : undefined);
      if (obj) break;
    }
    if (!obj) return null;
    const type = obj.httpMetadata?.contentType || obj.customMetadata?.contentType || mimeOf(decoded);
    const headers = new Headers({
      "Content-Type": type,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Agentix-Source": "r2",
    });
    hardenFileHeaders(headers, { htmlScripts: false, attachHtml: true, attachSvg: true });
    if (rangeOpt && obj.range) {
      const r = obj.range as { offset?: number; length?: number; suffix?: number };
      const start = typeof r.offset === "number" ? r.offset : Math.max(0, obj.size - (r.suffix ?? 0));
      const len = typeof r.length === "number" ? r.length : (obj.size - start);
      headers.set("Content-Range", `bytes ${start}-${Math.max(start, start + len - 1)}/${obj.size}`);
      headers.set("Content-Length", String(len));
      return new Response(obj.body, { status: 206, headers });
    }
    headers.set("Content-Length", String(obj.size));
    return new Response(obj.body, { status: 200, headers });
  }
  if (url.pathname === "/v1/file") {
    let raw = (url.searchParams.get("path") ?? "").trim();
    if (raw.toLowerCase().startsWith("file://")) {
      try { raw = decodeURIComponent(new URL(raw).pathname); } catch { return null; }
    }
    if (!raw) return null;
    const keys = artifactKeys(raw);
    if (keys.length) {
      let obj: R2ObjectBody | null = null;
      for (const key of keys) {
        obj = await bucket.get(key);
        if (obj) break;
      }
      if (obj) {
        const maxBytes = 2 * 1024 * 1024;
        const off = Math.max(0, Number(url.searchParams.get("offset") || 0) || 0);
        const limParam = Number(url.searchParams.get("limit") || 0);
        const lim = limParam > 0 ? Math.max(4096, Math.min(limParam, 4 * 1024 * 1024)) : maxBytes;
        const tail = ["1", "true", "yes"].includes((url.searchParams.get("tail") ?? "").toLowerCase());
        const all = new Uint8Array(await obj.arrayBuffer());
        const size = all.byteLength;
        const modified = (obj.uploaded ? obj.uploaded.toISOString() : new Date().toISOString()).replace(/\.\d{3}Z$/, "Z");
        const mime = obj.httpMetadata?.contentType || obj.customMetadata?.contentType || mimeOf(raw);
        const name = raw.split("/").pop() ?? raw;
        let isBin = false;
        for (let i = 0; i < Math.min(8192, size); i++) {
          if (all[i] === 0) { isBin = true; break; }
        }
        if (isBin) {
          return json({
            path: raw, name, size, modified, mime, is_dir: false, binary: true,
            truncated: false, text: "", offset: 0, next_offset: 0, has_prev: false, has_more: false, source: "r2",
          });
        }
        let start = tail ? Math.max(0, size - lim) : Math.min(off, size);
        let end = Math.min(size, start + lim);
        let slice = all.subarray(start, end);
        if (start > 0) {
          const nl = slice.indexOf(10);
          if (nl >= 0 && nl < slice.length - 1) { slice = slice.subarray(nl + 1); start += nl + 1; }
        }
        if (start + slice.length < size) {
          const lastNl = slice.lastIndexOf(10);
          if (lastNl > 0) slice = slice.subarray(0, lastNl + 1);
        }
        const nextOffset = Math.min(size, start + slice.length);
        let lineStart = 1;
        for (let i = 0; i < start; i++) if (all[i] === 10) lineStart++;
        return json({
          path: raw, name, size, modified, mime, is_dir: false, binary: false,
          truncated: start > 0 || nextOffset < size,
          text: new TextDecoder().decode(slice),
          offset: start, next_offset: nextOffset, has_prev: start > 0, has_more: nextOffset < size,
          line_start: lineStart, source: "r2",
        });
      }
    }
    // Directory listing fallback from R2 artifacts/ (and legacy durable/) prefixes.
    const prefixes = artifactDirPrefixes(raw);
    if (!prefixes.length) return null;
    const cleanRaw = raw.replace(/\/+$/, "");
    const dirsByName = new Map<string, { name: string; path: string; is_dir: boolean; size: number; modified: string; mime: string }>();
    const filesByName = new Map<string, { name: string; path: string; is_dir: boolean; size: number; modified: string; mime: string }>();
    let truncated = false;
    for (const prefix of prefixes) {
      const page = await bucket.list({ prefix, delimiter: "/", limit: 500, include: ["customMetadata", "httpMetadata"] } as R2ListOptions);
      if (page.truncated) truncated = true;
      for (const p of page.delimitedPrefixes ?? []) {
        const sub = p.slice(prefix.length).replace(/\/$/, "");
        if (sub && !dirsByName.has(sub)) {
          dirsByName.set(sub, {
            name: sub, path: `${cleanRaw}/${sub}`, is_dir: true, size: 0, modified: "", mime: "inode/directory",
          });
        }
      }
      for (const o of page.objects) {
        const rel = o.key.slice(prefix.length);
        if (!rel || rel.includes("/") || rel.endsWith(".metadata.json") || filesByName.has(rel)) continue;
        filesByName.set(rel, {
          name: rel,
          path: `${cleanRaw}/${rel}`,
          is_dir: false,
          size: o.size,
          modified: (o.uploaded ? o.uploaded.toISOString() : "").replace(/\.\d{3}Z$/, "Z"),
          mime: o.httpMetadata?.contentType || o.customMetadata?.contentType || mimeOf(rel),
        });
      }
    }
    const dirs = [...dirsByName.values()];
    const files = [...filesByName.values()];
    if (!dirs.length && !files.length) return null;
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return json({
      path: cleanRaw,
      name: cleanRaw.split("/").pop() || "artifacts",
      size: 0, modified: "", mime: "inode/directory",
      is_dir: true, binary: false, truncated: false, text: "",
      entries: [...dirs, ...files], entries_truncated: truncated, source: "r2",
    });
  }
  return null;
}

export function parseR2Range(h: Hub, hdr: string | null): R2Range | undefined {
  if (!hdr || !hdr.startsWith("bytes=")) return undefined;
  const spec = hdr.slice(6).split(",")[0].trim();
  const dash = spec.indexOf("-");
  if (dash < 0) return undefined;
  const s = spec.slice(0, dash).trim();
  const e = spec.slice(dash + 1).trim();
  if (!s && e) {
    const suffix = Number(e);
    return Number.isFinite(suffix) && suffix > 0 ? { suffix } : undefined;
  }
  const start = Number(s);
  if (!Number.isFinite(start) || start < 0) return undefined;
  if (!e) return { offset: start };
  const end = Number(e);
  if (!Number.isFinite(end) || end < start) return undefined;
  return { offset: start, length: end - start + 1 };
}

/** Overview artifacts and controlled brain files: forwards to the owning runner when online, records approvals in
 *  Hub DO, and falls back directly to R2 artifacts/<key>/ (or legacy durable/<key>/) when the owning machine is offline or returns 404/503. */
export async function sessionArtifacts(h: Hub, request: Request, id: string, parts: string[], url: URL, copied: () => Response): Promise<Response> {
  // POST /v1/sessions/<id>/artifacts/<rel...>/feedback
  if (request.method === "POST" && parts[2] === "artifacts" && parts.length >= 5 && parts[parts.length - 1] === "feedback") {
    const rawBody = await request.arrayBuffer();
    let action = "";
    try { action = String((JSON.parse(new TextDecoder().decode(rawBody) || "{}") as Row | null)?.action ?? "").trim().toLowerCase(); } catch { /* runner validates */ }
    const response = await sessions.one(h, new Request(request.url, { method: request.method, headers: request.headers, body: rawBody }), id, url, copied);
    if (response.ok && action === "proceed") {
      const text = await response.text();
      try {
        const res = JSON.parse(text) as Row | null;
        if (res?.ok) {
          const relPath = typeof res?.artifact?.relPath === "string" ? res.artifact.relPath : parts.slice(3, -1).join("/");
          h.artifacts.approve(id, relPath, Number(res?.artifact?.approvedAt) || undefined, Number(res?.artifact?.mtime) || 0);
        }
      } catch { /* pass through as-is */ }
      return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    return response;
  }

  if (request.method !== "GET") return sessions.one(h, request, id, url, copied);

  const owner = h.board.machineOf(id) ?? h.found.get(id) ?? h.mirror.owner(id);
  const ownerOffline = Boolean(owner && !h.live(owner));
  const keys = artifactKeysFor(h, id);

  // GET /v1/sessions/<id>/artifacts
  if (parts[2] === "artifacts" && parts.length === 3) {
    if (!ownerOffline) {
      const response = await sessions.one(h, request, id, url, copied);
      if (response.ok) {
        const data = await objectOf(response);
        if (data && Array.isArray(data.artifacts)) {
          if (!data.artifacts.length && h.env.STATE) {
            const r2Arts = await h.artifacts.listArtifacts(id, keys, h.mirror.sessionItems(id));
            if (r2Arts.length) {
              return json({ boot: h.events.boot(), seq: h.events.head(), session: id, artifacts: r2Arts });
            }
          }
          h.artifacts.mergeApprovals(id, data.artifacts);
          const artMachine = response.headers.get("X-Agentix-Machine");
          if (artMachine) {
            for (const art of data.artifacts) {
              if (art && typeof art === "object" && art.path && !art.machine) art.machine = artMachine;
            }
          }
          return new Response(JSON.stringify(data), { status: response.status, statusText: response.statusText, headers: response.headers });
        }
        return new Response(JSON.stringify(data ?? {}), { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      if (response.status !== 404 && response.status !== 503 && response.status < 500) return response;
      await response.body?.cancel();
    }
    if (!h.env.STATE) return copied();
    return h.artifacts.listResponse(id, keys, h.events.boot(), h.events.head(), h.mirror.sessionItems(id));
  }

  // GET /v1/sessions/<id>/artifacts/<rel...>
  if (parts[2] === "artifacts" && parts.length >= 4) {
    const relParts = parts.slice(3);
    if (!ownerOffline) {
      const response = await sessions.one(h, request, id, url, copied);
      if (response.ok) {
        const data = await objectOf(response);
        if (data?.artifact) h.artifacts.mergeApproval(id, data.artifact);
        return new Response(JSON.stringify(data ?? {}), { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      if (response.status !== 404 && response.status !== 503 && response.status < 500) return response;
      await response.body?.cancel();
    }
    if (!h.env.STATE) return copied();
    return h.artifacts.detailResponse(id, keys, relParts);
  }

  // GET /v1/sessions/<id>/brain/<rel...>
  if (parts[2] === "brain" && parts.length >= 4) {
    const relParts = parts.slice(3);
    if (!ownerOffline) {
      const response = await sessions.one(h, request, id, url, copied);
      if (response.status !== 404 && response.status !== 503 && response.status < 500) {
        if (response.status >= 200 && response.status < 300) {
          const headers = new Headers(response.headers);
          hardenFileHeaders(headers, { htmlScripts: true, attachHtml: false, attachSvg: true });
          return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        }
        return response;
      }
      await response.body?.cancel();
    }
    if (!h.env.STATE) return copied();
    return h.artifacts.fileResponse(id, keys, relParts, request.headers.get("If-None-Match"));
  }

  return sessions.one(h, request, id, url, copied);
}
