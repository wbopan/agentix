// R2 state routes for runners (runner/state.py):
// - Global artifact files: /state/artifacts/ (LIST), /state/artifacts/<scope>/ (LIST), and
//   /state/artifacts/<scope>/<relPath> (GET / PUT / DELETE -> soft-delete into artifacts-trash/).
//   Stored as single files with Content-Type and sha256/mtime/size custom metadata so swarmd can
//   also serve App Overview directly from R2 when a machine is offline. R2 `durable/...` objects
//   remain readable until migrated under `artifacts/...`.
// - Per-machine archives: /state/<machine>/ (LIST) and /state/<machine>/(conv|files)/<key>, plus
//   /state/<machine>/org, the chat list's organization (blobs with monotonic X-State-Version).

import { dropBody } from "./artifacts";

export interface StateEnv { STATE: R2Bucket }

export const ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;
const TRASH_RETENTION_SECONDS = 30 * 86400;

const MACHINE_KEY = /^\/state\/([A-Za-z0-9._-]+)\/((?:conv|files)\/[^?#]{1,600}|org)$/;
const MACHINE_LIST = /^\/state\/([A-Za-z0-9._-]+)\/$/;
const ARTIFACTS_LIST = /^\/state\/artifacts\/(?:([A-Za-z0-9._-]+)\/)?$/;
const ARTIFACTS_OBJ = /^\/state\/artifacts\/([A-Za-z0-9._-]+)\/([^?#]{1,600})$/;

function decodeRelPath(raw: string): string | null {
  const parts = raw.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    let seg: string;
    try { seg = decodeURIComponent(part); } catch { return null; }
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) return null;
    clean.push(seg);
  }
  return clean.length ? clean.join("/") : null;
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function artifactsRoute(request: Request, env: StateEnv, path: string): Promise<Response> {
  const list = ARTIFACTS_LIST.exec(path);
  if (list) {
    if (request.method !== "GET") return new Response("method not allowed\n", { status: 405 });
    const byKey = new Map<string, Record<string, unknown>>();
    for (const root of ["artifacts", "durable"]) {
      const prefix = list[1] ? `${root}/${list[1]}/` : `${root}/`;
      let cursor: string | undefined;
      do {
        const page = await env.STATE.list({ prefix, cursor, include: ["customMetadata", "httpMetadata"] } as R2ListOptions);
        for (const o of page.objects) {
          const relKey = o.key.slice(`${root}/`.length);
          if (byKey.has(relKey)) continue;
          const uploaded = o.uploaded ? o.uploaded.getTime() / 1000 : 0;
          const mtime = Number(o.customMetadata?.mtime ?? 0) || uploaded;
          byKey.set(relKey, {
            key: relKey,
            size: Number(o.customMetadata?.size ?? o.size),
            mtime,
            sha256: o.customMetadata?.sha256 ?? "",
            contentType: o.httpMetadata?.contentType ?? o.customMetadata?.contentType ?? "application/octet-stream",
            uploaded,
          });
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    const items = [...byKey.values()].sort((a, b) => String(a.key).localeCompare(String(b.key)));
    return Response.json({ items });
  }

  const m = ARTIFACTS_OBJ.exec(path);
  if (!m) return new Response("not found\n", { status: 404 });
  const scope = m[1];
  const relPath = decodeRelPath(m[2]);
  if (!relPath) return new Response("invalid path\n", { status: 400 });
  const key = `artifacts/${scope}/${relPath}`;
  const legacyKey = `durable/${scope}/${relPath}`;

  if (request.method === "GET") {
    const o = (await env.STATE.get(key)) ?? (await env.STATE.get(legacyKey));
    if (!o) return new Response("not found\n", { status: 404 });
    const contentType = o.httpMetadata?.contentType ?? o.customMetadata?.contentType ?? "application/octet-stream";
    const sha256 = o.customMetadata?.sha256 ?? "";
    const uploaded = o.uploaded ? o.uploaded.getTime() / 1000 : 0;
    const mtime = o.customMetadata?.mtime ?? String(uploaded);
    const size = o.customMetadata?.size ?? String(o.size ?? 0);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "X-Artifact-Sha256": sha256,
      "X-Artifact-Mtime": mtime,
      "X-Artifact-Size": size,
    };
    if (sha256) headers.ETag = `"${sha256}"`;
    return new Response(o.body, { headers });
  }

  if (request.method === "PUT") {
    const contentType = request.headers.get("Content-Type") || "application/octet-stream";
    const mtimeRaw = Number(request.headers.get("X-Artifact-Mtime"));
    const mtime = Number.isFinite(mtimeRaw) && mtimeRaw > 0 ? mtimeRaw : Date.now() / 1000;
    const shaHeader = (request.headers.get("X-Artifact-Sha256") ?? "").trim().toLowerCase();
    const lenRaw = request.headers.get("Content-Length");
    const length = lenRaw !== null ? Number(lenRaw) : NaN;
    if (Number.isFinite(length) && length > ARTIFACT_MAX_BYTES) {
      return new Response("file exceeds 50 MB limit\n", { status: 413 });
    }
    let body: ReadableStream | ArrayBuffer;
    let size: number;
    let sha256: string;
    if (request.body && /^[0-9a-f]{64}$/.test(shaHeader) && Number.isFinite(length) && length > 0 && typeof FixedLengthStream !== "undefined") {
      body = request.body.pipeThrough(new FixedLengthStream(length));
      size = length;
      sha256 = shaHeader;
    } else {
      const buf = request.body ? await request.arrayBuffer() : new ArrayBuffer(0);
      if (buf.byteLength > ARTIFACT_MAX_BYTES) {
        return new Response("file exceeds 50 MB limit\n", { status: 413 });
      }
      body = buf;
      size = buf.byteLength;
      sha256 = /^[0-9a-f]{64}$/.test(shaHeader) ? shaHeader : await sha256Hex(buf);
    }
    await env.STATE.put(key, body, {
      customMetadata: { sha256, mtime: String(mtime), size: String(size), contentType },
      httpMetadata: { contentType },
    });
    return Response.json({ ok: true, key: `${scope}/${relPath}`, sha256, mtime, size });
  }

  if (request.method === "DELETE") {
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + TRASH_RETENTION_SECONDS;
    let trashKey: string | undefined;
    let trashed = false;
    for (const candidate of [key, legacyKey]) {
      const o = await env.STATE.get(candidate);
      if (!o) continue;
      const tk = `artifacts-trash/${Date.now()}/${scope}/${relPath}`;
      const payload = o.body instanceof ReadableStream && typeof FixedLengthStream !== "undefined" && o.size > 0
        ? o.body.pipeThrough(new FixedLengthStream(o.size))
        : o.body;
      if (!trashed) {
        await env.STATE.put(tk, payload, {
          customMetadata: {
            ...(o.customMetadata ?? {}),
            deletedAt: String(nowSec),
            expiresAt: String(expiresAt),
            originalKey: candidate,
          },
          httpMetadata: o.httpMetadata,
        });
        trashKey = tk;
        trashed = true;
      } else {
        await dropBody(o);
      }
      await env.STATE.delete(candidate);
    }
    if (!trashed) return Response.json({ ok: true, trashed: false });
    return Response.json({ ok: true, trashed: true, trashKey, expiresAt });
  }

  return new Response("method not allowed\n", { status: 405 });
}

export async function state(request: Request, env: StateEnv, path: string): Promise<Response> {
  if (path === "/state/artifacts" || path.startsWith("/state/artifacts/")) {
    return artifactsRoute(request, env, path);
  }
  const list = MACHINE_LIST.exec(path);
  if (list && request.method === "GET") {
    const items: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.STATE.list({ prefix: `${list[1]}/`, cursor, include: ["customMetadata"] } as R2ListOptions);
      for (const o of page.objects) {
        let metaObj: unknown = {};
        try { metaObj = JSON.parse(o.customMetadata?.meta ?? "{}"); } catch { metaObj = {}; }
        items.push({ key: o.key.slice(list[1].length + 1), version: Number(o.customMetadata?.version ?? 0), size: o.size,
          uploaded: o.uploaded.getTime() / 1000, meta: metaObj });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return Response.json({ items });
  }
  const m = MACHINE_KEY.exec(path);
  if (!m) return new Response("not found\n", { status: 404 });
  const key = `${m[1]}/${decodeURIComponent(m[2])}`;
  if (request.method === "GET") {
    const o = await env.STATE.get(key);
    if (!o) return new Response("not found\n", { status: 404 });
    return new Response(o.body, { headers: { "Content-Type": "application/gzip", "X-State-Version": o.customMetadata?.version ?? "0" } });
  }
  if (request.method === "PUT") {
    const version = Number(request.headers.get("X-State-Version"));
    if (!Number.isInteger(version) || version < 1) return new Response("X-State-Version must be a positive whole number\n", { status: 400 });
    let meta = request.headers.get("X-State-Meta") ?? "{}";
    if (meta.length > 1500) return new Response("X-State-Meta is too long\n", { status: 400 });
    try { JSON.parse(meta); } catch { meta = "{}"; }
    const kept = await env.STATE.head(key);
    const keptVersion = Number(kept?.customMetadata?.version ?? 0);
    if (kept && keptVersion >= version) return Response.json({ error: "older than what is kept", version: keptVersion }, { status: 409 });
    if (!request.body) return new Response("empty body\n", { status: 400 });
    // R2 needs the length of a streamed body up front.
    const length = Number(request.headers.get("Content-Length"));
    const body = Number.isFinite(length) && length > 0 && typeof FixedLengthStream !== "undefined"
      ? request.body.pipeThrough(new FixedLengthStream(length))
      : await request.arrayBuffer();
    await env.STATE.put(key, body, { customMetadata: { version: String(version), meta }, httpMetadata: { contentType: "application/gzip" } });
    return Response.json({ ok: true, version });
  }
  if (request.method === "DELETE") {
    await env.STATE.delete(key);
    return Response.json({ ok: true });
  }
  return new Response("method not allowed\n", { status: 405 });
}
