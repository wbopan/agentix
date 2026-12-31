// Offline Overview artifacts from R2 (artifacts/<key>/<relPath>, with legacy durable/<key>/<relPath> read fallback)
// and approval state in Hub DO SQLite.
// Keeps the exact JSON shape and security rules of runner.py's /v1/sessions/<id>/(artifacts|brain) endpoints
// so App Overview stays fast and readable even while a container is restarting or offline.

import type { Row, Sql } from "./board";
import { hardenFileHeaders } from "./fspage";

/** Lets go of an R2 object's body that will not be read (a `head` answer, or a test double, has none). */
export async function dropBody(obj: object): Promise<void> {
  const body = "body" in obj ? (obj.body as { cancel?: () => Promise<void> } | null | undefined) : undefined;
  await body?.cancel?.();
}

export const PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export const ALLOWED_EXT: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".rst": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".ndjson": "application/x-ndjson; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "application/toml; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".diff": "text/x-diff; charset=utf-8",
  ".patch": "text/x-diff; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  ".epub": "application/epub+zip",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".zip": "application/zip",
};

export const TEXT_EXT = new Set([
  ".md", ".markdown", ".mdx", ".txt", ".log", ".rst", ".csv", ".tsv", ".html", ".htm",
  ".json", ".jsonl", ".ndjson", ".yaml", ".yml", ".toml", ".xml", ".diff", ".patch", ".svg",
]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS artifact_approvals (
  session TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  approved_at REAL NOT NULL,
  mtime REAL NOT NULL,
  sha256 TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (session, rel_path)
) WITHOUT ROWID;
`;

export interface ArtifactSummary {
  id: string;
  name: string;
  relPath: string;
  kind: string;
  summary: string;
  updatedAt: string;
  mtime: number;
  size: number;
  userFacing: boolean;
  requestFeedback: boolean;
  approved: boolean;
  approvedAt: number | null;
  url: string;
  path?: string;
}

const EXCLUDED_SEGMENTS = new Set([".git", "node_modules", "scratch", ".system_generated"]);
const TRANSCRIPT_PATH_RE = /(?:\[[^\]]*\]\(file:\/\/([^)\s]+)\)|~\/artifacts\/([A-Za-z0-9._/-]+)|\/(?:home|Users)\/[^/\s"'`<>)]+\/artifacts\/([A-Za-z0-9._/-]+))/g;

/** Extracts candidate `artifacts/<scope>/<rel>` keys mentioned in mirrored transcript items. */
export function extractArtifactKeysFromItems(items: Row[]): { scope: string; rel: string; rawPath: string }[] {
  const out: { scope: string; rel: string; rawPath: string }[] = [];
  const seen = new Set<string>();
  const addArtifactPath = (raw: string) => {
    const cleaned = raw.trim().replace(/^file:\/\//i, "").split("#")[0].split("?")[0];
    const m = /(?:^~\/|^\/(?:home|Users)\/[^/]+\/)artifacts\/([A-Za-z0-9._-]+)\/(.+)$/.exec(cleaned);
    if (!m) return;
    const scope = m[1];
    const rel = m[2].replace(/^\/+/, "").replace(/\/+$/, "");
    if (!validScope(scope) || !rel || rel.endsWith(".metadata.json")) return;
    const segs = rel.split("/");
    if (segs.some((s) => !s || s === "." || s === ".." || s.startsWith(".") || EXCLUDED_SEGMENTS.has(s))) return;
    if (!ALLOWED_EXT[extOf(rel)]) return;
    const key = `${scope}/${rel}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ scope, rel, rawPath: `~/artifacts/${scope}/${rel}` });
  };
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    if (it.kind === "tool") {
      const tool = it.tool ?? {};
      const tname = String(tool.name ?? "");
      if (tname === "write_file" || tname === "edit_file" || tname === "Write" || tname === "Edit") {
        const candidates = [tool.path, tool.summary, tool.detail, tool.artifact?.relPath];
        for (const c of candidates) {
          if (typeof c === "string") {
            addArtifactPath(c);
            for (const m of c.matchAll(TRANSCRIPT_PATH_RE)) addArtifactPath(m[1] ? m[1] : m[2] ? `~/artifacts/${m[2]}` : `~/artifacts/${m[3]}`);
          }
        }
      }
    } else if (it.kind === "agent" && typeof it.text === "string") {
      for (const m of it.text.matchAll(TRANSCRIPT_PATH_RE)) {
        addArtifactPath(m[1] ? m[1] : m[2] ? `~/artifacts/${m[2]}` : `~/artifacts/${m[3]}`);
      }
    }
  }
  return out;
}

interface ParsedMeta {
  summary?: string;
  updatedAt?: string;
  userFacing?: boolean;
  requestFeedback?: boolean;
}

function extOf(name: string): string {
  const base = name.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function artifactKind(name: string): string {
  const ext = extOf(name);
  if (ext === ".md") return "markdown";
  if (ext === ".html") return "html";
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"].includes(ext)) return "image";
  return "file";
}

function isoUtc(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  return new Date(ts * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function encodeRelPath(rel: string): string {
  return rel.split("/").map((s) => encodeURIComponent(s)).join("/");
}

function artifactUrl(session: string, rel: string): string {
  return `/v1/sessions/${encodeURIComponent(session)}/brain/${encodeRelPath(rel)}`;
}

function parseMetadata(raw: unknown): ParsedMeta {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: ParsedMeta = {};
  if ("UserFacing" in obj || "userFacing" in obj) {
    out.userFacing = Boolean("UserFacing" in obj ? obj.UserFacing : obj.userFacing);
  }
  if ("RequestFeedback" in obj || "requestFeedback" in obj) {
    out.requestFeedback = Boolean("RequestFeedback" in obj ? obj.RequestFeedback : obj.requestFeedback);
  }
  const summary = "Summary" in obj ? obj.Summary : obj.summary;
  if (typeof summary === "string") out.summary = summary.trim();
  const updatedAt = "UpdatedAt" in obj ? obj.UpdatedAt : obj.updatedAt;
  if (typeof updatedAt === "string" && updatedAt.trim()) out.updatedAt = updatedAt.trim();
  return out;
}

function validateRelSegments(relParts: string[]): { rel: string; ext: string; mime: string } | { error: string; status: number } {
  if (!relParts.length) return { error: "empty path", status: 403 };
  const clean: string[] = [];
  for (const seg of relParts) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".") || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return { error: "invalid or hidden path segment", status: 403 };
    }
    clean.push(seg);
  }
  const rel = clean.join("/");
  if (rel.endsWith(".metadata.json")) return { error: "metadata files are not directly readable", status: 403 };
  const ext = extOf(rel);
  const mime = ALLOWED_EXT[ext];
  if (!mime) return { error: "unsupported file extension", status: 403 };
  return { rel, ext, mime };
}

function validScope(key: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(key) && key !== "." && key !== "..";
}

function normalizeEtag(tag: string): string {
  return tag.trim().replace(/^W\//i, "");
}

export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const target = normalizeEtag(etag);
  return ifNoneMatch.split(",").some((part) => normalizeEtag(part) === target);
}

export class Artifacts {
  constructor(
    private sql: Sql,
    private bucket?: R2Bucket,
    private now: () => number = () => Date.now() / 1000,
  ) {
    sql.exec(SCHEMA);
  }

  private one(query: string, ...bindings: unknown[]): Row | undefined {
    return this.sql.exec(query, ...bindings).toArray()[0];
  }

  approve(session: string, relPath: string, approvedAt?: number, mtime = 0, sha256 = ""): void {
    const at = Number.isFinite(approvedAt) && (approvedAt as number) > 0 ? (approvedAt as number) : this.now();
    const mt = Number.isFinite(mtime) && mtime >= 0 ? mtime : 0;
    this.sql.exec(
      `INSERT OR REPLACE INTO artifact_approvals (session, rel_path, approved_at, mtime, sha256)
       VALUES (?, ?, ?, ?, ?)`,
      session, relPath, at, mt, sha256,
    );
  }

  clearApproval(session: string, relPath: string): void {
    this.sql.exec("DELETE FROM artifact_approvals WHERE session = ? AND rel_path = ?", session, relPath);
  }

  /** Read-only check of approval state; never mutates or deletes `artifact_approvals`. */
  peekApproval(session: string, relPath: string, mtime = 0, sha256 = ""): { approved: boolean; approvedAt: number | null; stale: boolean } {
    const row = this.one("SELECT approved_at, mtime, sha256 FROM artifact_approvals WHERE session = ? AND rel_path = ?", session, relPath);
    if (!row) return { approved: false, approvedAt: null, stale: false };
    const recMtime = Number(row.mtime) || 0;
    const recSha = String(row.sha256 || "");
    const matches = recSha && sha256
      ? recSha === sha256
      : recMtime > 0 && mtime > 0
        ? Math.abs(recMtime - mtime) < 1e-3
        : true;
    if (!matches) {
      return { approved: false, approvedAt: null, stale: true };
    }
    return { approved: true, approvedAt: Number(row.approved_at), stale: false };
  }

  approvalOf(session: string, relPath: string, mtime: number, sha256 = ""): { approved: boolean; approvedAt: number | null } {
    const check = this.peekApproval(session, relPath, mtime, sha256);
    if (check.stale) {
      this.clearApproval(session, relPath);
    }
    return { approved: check.approved, approvedAt: check.approvedAt };
  }

  /** Overlays Hub DO approval state onto an artifact summary returned by a live runner, and syncs live approvals back into DO. */
  mergeApproval(session: string, artifact: Row | null | undefined): Row | null | undefined {
    if (!artifact || typeof artifact.relPath !== "string") return artifact;
    const mtime = Number(artifact.mtime) || 0;
    if (artifact.approved && artifact.approvedAt != null) {
      this.approve(session, artifact.relPath, Number(artifact.approvedAt), mtime);
      return artifact;
    }
    const kept = this.approvalOf(session, artifact.relPath, mtime);
    if (kept.approved) {
      artifact.approved = true;
      artifact.approvedAt = kept.approvedAt;
    }
    return artifact;
  }

  mergeApprovals(session: string, artifacts: Row[]): Row[] {
    for (const art of artifacts) this.mergeApproval(session, art);
    return artifacts;
  }

  private async readCompanionMeta(fullKey: string): Promise<ParsedMeta> {
    if (!this.bucket) return {};
    try {
      const obj = await this.bucket.get(`${fullKey}.metadata.json`);
      if (!obj) return {};
      const text = await obj.text();
      return parseMetadata(JSON.parse(text));
    } catch {
      return {};
    }
  }

  private async findObject(keys: string[], rel: string): Promise<{ obj: R2ObjectBody; fullKey: string } | null> {
    if (!this.bucket) return null;
    for (const root of ["artifacts", "durable"]) {
      for (const scope of keys) {
        if (!validScope(scope)) continue;
        const fullKey = `${root}/${scope}/${rel}`;
        const obj = await this.bucket.get(fullKey);
        if (obj) return { obj, fullKey };
      }
    }
    return null;
  }

  private objectMeta(obj: { size: number; uploaded?: Date; customMetadata?: Record<string, string> }): { size: number; mtime: number; sha256: string } {
    const uploaded = obj.uploaded ? obj.uploaded.getTime() / 1000 : 0;
    const mtime = Number(obj.customMetadata?.mtime ?? 0) || uploaded;
    const size = Number(obj.customMetadata?.size ?? obj.size);
    const sha256 = obj.customMetadata?.sha256 ?? "";
    return { size: Number.isFinite(size) ? size : obj.size, mtime, sha256 };
  }

  private buildSummary(
    session: string,
    rel: string,
    meta: { size: number; mtime: number; sha256: string },
    fileMeta: ParsedMeta,
    readOnly = false,
  ): ArtifactSummary {
    const approval = readOnly
      ? this.peekApproval(session, rel, meta.mtime, meta.sha256)
      : this.approvalOf(session, rel, meta.mtime, meta.sha256);
    return {
      id: rel,
      name: rel.split("/").pop() ?? rel,
      relPath: rel,
      kind: artifactKind(rel),
      summary: fileMeta.summary ?? "",
      updatedAt: fileMeta.updatedAt || isoUtc(meta.mtime),
      mtime: meta.mtime,
      size: meta.size,
      userFacing: fileMeta.userFacing ?? true,
      requestFeedback: Boolean(fileMeta.requestFeedback),
      approved: approval.approved,
      approvedAt: approval.approvedAt,
      url: artifactUrl(session, rel),
    };
  }

  async listArtifacts(
    session: string,
    keys: string[],
    mirrorItems?: Row[],
    opts?: { readOnly?: boolean },
  ): Promise<ArtifactSummary[]> {
    if (!this.bucket) return [];
    const seen = new Map<string, { fullKey: string; meta: { size: number; mtime: number; sha256: string }; path?: string }>();
    const metaKeys = new Set<string>();

    for (const root of ["artifacts", "durable"]) {
      for (const scope of keys) {
        if (!validScope(scope)) continue;
        const prefix = `${root}/${scope}/`;
        let cursor: string | undefined;
        do {
          const page = await this.bucket.list({ prefix, cursor, include: ["customMetadata", "httpMetadata"] } as R2ListOptions);
          for (const o of page.objects) {
            const rel = o.key.slice(prefix.length);
            if (!rel) continue;
            if (rel.endsWith(".metadata.json")) {
              metaKeys.add(o.key);
              continue;
            }
            const segs = rel.split("/");
            if (segs.some((s) => !s || s === "." || s === ".." || s.startsWith(".") || EXCLUDED_SEGMENTS.has(s))) continue;
            const ext = extOf(rel);
            if (!ALLOWED_EXT[ext]) continue;
            const meta = this.objectMeta(o);
            if (meta.size > PREVIEW_MAX_BYTES) continue;
            if (!seen.has(rel)) seen.set(rel, { fullKey: o.key, meta, path: `~/artifacts/${scope}/${rel}` });
          }
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
      }
    }

    // Also resolve any `~/artifacts/<other_scope>/<rel>` files referenced in mirrored transcript items (e.g. ~/artifacts/shared/...).
    if (mirrorItems?.length) {
      for (const ref of extractArtifactKeysFromItems(mirrorItems)) {
        const displayRel = keys.includes(ref.scope) ? ref.rel : `${ref.scope}/${ref.rel}`;
        if (seen.has(displayRel) || seen.has(ref.rel)) continue;
        const fullKey = `artifacts/${ref.scope}/${ref.rel}`;
        const head = typeof this.bucket.head === "function" ? await this.bucket.head(fullKey) : await this.bucket.get(fullKey);
        if (!head) continue;
        await dropBody(head);
        const meta = this.objectMeta(head);
        if (meta.size > PREVIEW_MAX_BYTES) continue;
        seen.set(displayRel, { fullKey, meta, path: ref.rawPath });
      }
    }

    const out: ArtifactSummary[] = [];
    for (const [rel, entry] of seen) {
      const fileMeta = metaKeys.has(`${entry.fullKey}.metadata.json`)
        ? await this.readCompanionMeta(entry.fullKey)
        : {};
      const summary = this.buildSummary(session, rel, entry.meta, fileMeta, opts?.readOnly === true);
      if (entry.path) summary.path = entry.path;
      out.push(summary);
    }
    out.sort((a, b) => (b.mtime - a.mtime) || a.relPath.localeCompare(b.relPath));
    return out.slice(0, 50);
  }

  async listResponse(session: string, keys: string[], boot: string, seq: number, mirrorItems?: Row[]): Promise<Response> {
    const artifacts = await this.listArtifacts(session, keys, mirrorItems);
    return Response.json({ boot, seq, session, artifacts });
  }

  async detailResponse(session: string, keys: string[], relParts: string[]): Promise<Response> {
    const checked = validateRelSegments(relParts);
    if ("error" in checked) return Response.json({ error: checked.error }, { status: checked.status });
    const found = await this.findObject(keys, checked.rel);
    if (!found) return Response.json({ error: "not found" }, { status: 404 });
    const meta = this.objectMeta(found.obj);
    if (meta.size > PREVIEW_MAX_BYTES) {
      await dropBody(found.obj);
      return Response.json({ error: "file exceeds 16 MB limit" }, { status: 413 });
    }
    const content = TEXT_EXT.has(checked.ext) ? await found.obj.text() : (await dropBody(found.obj), null);
    const fileMeta = await this.readCompanionMeta(found.fullKey);
    const summary = this.buildSummary(session, checked.rel, meta, fileMeta);
    return Response.json({ artifact: summary, content, mime: checked.mime });
  }

  async fileResponse(session: string, keys: string[], relParts: string[], ifNoneMatch: string | null): Promise<Response> {
    const checked = validateRelSegments(relParts);
    if ("error" in checked) return Response.json({ error: checked.error }, { status: checked.status });
    const found = await this.findObject(keys, checked.rel);
    if (!found) return Response.json({ error: "not found" }, { status: 404 });
    const meta = this.objectMeta(found.obj);
    if (meta.size > PREVIEW_MAX_BYTES) {
      await dropBody(found.obj);
      return Response.json({ error: "file exceeds 16 MB limit" }, { status: 413 });
    }
    const etag = meta.sha256 ? `"${meta.sha256}"` : `"${Math.floor(meta.mtime * 1000)}-${meta.size}"`;
    if (etagMatches(ifNoneMatch, etag)) {
      await dropBody(found.obj);
      return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": "private, max-age=3600" } });
    }
    const headers = new Headers({
      "Content-Type": checked.mime,
      "Cache-Control": "private, max-age=3600",
      ETag: etag,
      "Content-Length": String(meta.size),
    });
    hardenFileHeaders(headers, { htmlScripts: true, attachHtml: false, attachSvg: true });
    return new Response(found.obj.body, { status: 200, headers });
  }
}
