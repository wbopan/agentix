// Links and images as agents write them: the hub's files (brain paths, file://, machine:/path), the
// board (sidecar://swarm), other agents (conversation://), embeds, and plain web links with an icon.
import { apiBase, escapeHtml, settings, sym, unescapeHtml } from "./settings";
import { t } from "../shared/i18n";

export interface BrainPath { convId: string; relPath: string; fragment: string; query: string }

export function parseBrainPath(raw: unknown): BrainPath | null {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  let fragment = "";
  const hashIdx = s.indexOf("#");
  if (hashIdx >= 0) {
    fragment = s.slice(hashIdx + 1);
    s = s.slice(0, hashIdx);
  }
  let query = "";
  const qIdx = s.indexOf("?");
  if (qIdx >= 0) {
    query = s.slice(qIdx + 1);
    s = s.slice(0, qIdx);
  }
  const API = apiBase();
  if (s.startsWith(`${API}/v1/sessions/`)) {
    const m = s.slice(API.length).match(/^\/v1\/sessions\/([^/]+)\/brain\/(.+)$/i);
    if (!m) return null;
    return validateBrainParts(m[1], m[2], fragment, query);
  }
  if (/^file:\/\//i.test(s)) s = s.replace(/^file:\/\//i, "");
  const m = s.match(/(?:^|\/)brain\/([^/]+)\/(.+)$/);
  if (!m) return null;
  return validateBrainParts(m[1], m[2], fragment, query);
}

function validateBrainParts(rawConv: string, rawRel: string, fragment: string, query: string): BrainPath | null {
  let convId = rawConv;
  let relPath = rawRel;
  try { convId = decodeURIComponent(rawConv); } catch (_) { /* keep raw */ }
  try { relPath = decodeURIComponent(rawRel); } catch (_) { /* keep raw */ }
  if (!convId || !/^[A-Za-z0-9._-]+$/.test(convId)) return null;
  const segs = relPath.split("/");
  if (!segs.length || segs.some((seg) => !seg || seg === "." || seg === "..")) return null;
  if (segs[0] === ".system_generated") return null;
  return { convId, relPath: segs.join("/"), fragment, query };
}

export function brainMediaUrl(convId: string, relPath: string): string {
  const encodedRel = relPath.split("/").map(encodeURIComponent).join("/");
  return `${apiBase()}/v1/sessions/${encodeURIComponent(convId)}/brain/${encodedRel}`;
}

interface FileLink { path: string; lineStart: number | null; lineEnd: number | null; href: string }

// #L3 or #L3-L5 at the end of a file link.
function lineRange(frag: string): [number | null, number | null] {
  const lm = frag.match(/^L(\d+)(?:-L?(\d+))?$/i);
  return lm ? [Number(lm[1]), lm[2] ? Number(lm[2]) : null] : [null, null];
}

function parseFileLink(raw: unknown): FileLink | null {
  const trimmed = String(raw ?? "").trim();
  if (!/^file:\/\//i.test(trimmed)) return null;
  let rest = trimmed.slice(7);
  let lineStart: number | null = null;
  let lineEnd: number | null = null;
  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    [lineStart, lineEnd] = lineRange(rest.slice(hashIdx + 1));
    rest = rest.slice(0, hashIdx);
  }
  const qIdx = rest.indexOf("?");
  if (qIdx >= 0) rest = rest.slice(0, qIdx);
  // file://worker-vm/home/… names the machine the file is on; it reaches the app as worker-vm:/home/….
  let machine = "";
  if (!rest.startsWith("/")) {
    const slash = rest.indexOf("/");
    if (slash <= 0) return null;
    machine = rest.slice(0, slash);
    rest = rest.slice(slash);
    if (machine.toLowerCase() === "localhost") machine = "";
  }
  let path = rest;
  try { path = decodeURIComponent(rest); } catch (_) { /* keep raw */ }
  if (!path) return null;
  if (machine) path = `${machine}:${path}`;
  return { path, lineStart, lineEnd, href: trimmed };
}

function parseSwarmSidecar(raw: unknown) {
  const trimmed = String(raw ?? "").trim();
  if (!/^sidecar:\/\/swarm(?:\/|$|\?|#)/i.test(trimmed)) return null;
  let target = "board";
  let seq: number | null = null;
  let channel: string | null = null;
  const lower = trimmed.toLowerCase();
  if (lower.includes("/graph")) target = "graph";
  else if (lower.includes("/reel") || lower.includes("/frames")) target = "reel";
  else if (lower.includes("/overview")) target = "overview";
  const hashMatch = trimmed.match(/#(\d+)$/);
  if (hashMatch) seq = Number(hashMatch[1]);
  const qIdx = trimmed.indexOf("?");
  if (qIdx >= 0) {
    const params = new URLSearchParams(trimmed.slice(qIdx + 1).split("#")[0]);
    const s = params.get("seq");
    if (!seq && s && /^\d+$/.test(s)) seq = Number(s);
    if (params.get("channel")) channel = params.get("channel");
  }
  if (!seq) {
    const tail = trimmed.split("?")[0].split("#")[0].match(/\/(\d+)$/);
    if (tail) seq = Number(tail[1]);
  }
  return { target, seq, channel, href: trimmed };
}

function resolveEmbedSource(rawSrc: unknown) {
  const trimmed = String(rawSrc ?? "").trim();
  if (!trimmed) return null;
  const brain = parseBrainPath(trimmed);
  if (brain) {
    if (!/\.(html?)$/i.test(brain.relPath)) return null;
    if (settings.sessionId && brain.convId !== settings.sessionId) return null;
    return { convId: brain.convId, relPath: brain.relPath, url: brainMediaUrl(brain.convId, brain.relPath) };
  }
  if (settings.allowDemoEmbed && /^demo\/[A-Za-z0-9._/-]+\.html?$/i.test(trimmed) && !trimmed.includes("..")) {
    return { convId: settings.sessionId || "demo", relPath: trimmed.slice(5), url: trimmed };
  }
  return null;
}

// <agent-embed src="file:///.../brain/<conv>/x.html"> as a sandboxed frame, or null when the source is not allowed.
export function renderAgentEmbedHtml(attrs: string): string | null {
  const srcMatch = String(attrs || "").match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
  if (!srcMatch) return null;
  const resolved = resolveEmbedSource(unescapeHtml(srcMatch[1] || srcMatch[2] || srcMatch[3] || ""));
  if (!resolved) return null;
  const fileName = resolved.relPath.split("/").pop() || "widget.html";
  const conv = escapeHtml(resolved.convId), path = escapeHtml(resolved.relPath), url = escapeHtml(resolved.url);
  return `<div class="agent-embed" data-embed-conv="${conv}" data-embed-path="${path}" data-embed-url="${url}">` +
    `<button class="embed-expand-btn glass" type="button" data-open-artifact-conv="${conv}" data-open-artifact-path="${path}" data-open-artifact-url="${url}" aria-label="${escapeHtml(t("Open full screen"))}">` +
    sym("open_in_full", 15) +
    `</button>` +
    `<div class="agent-embed-stage">` +
    `<iframe class="agent-embed-frame" sandbox="allow-scripts" scrolling="no" title="${escapeHtml(fileName)}"></iframe>` +
    `</div></div>`;
}

function normalizePosixPath(baseDir: string, rel: string): string {
  const combined = rel.startsWith("/") ? rel : `${String(baseDir || "").replace(/\/+$/, "")}/${rel}`;
  const out: string[] = [];
  for (const seg of combined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}

function localFsUrl(absPath: string, machine: string): string {
  const encoded = absPath.split("/").map((s, i) => (i === 0 ? "" : encodeURIComponent(s))).join("/");
  return `${apiBase()}/v1/fs${encoded}${machine ? `?machine=${encodeURIComponent(machine)}` : ""}`;
}

const FS_THUMB_EXT_RE = /\.(?:png|jpe?g|webp|heic|heif|bmp|tiff?|avif)$/i;

// Appends ?thumb=1 (or &thumb=1) for raster /v1/fs/... inline previews. Servers that have not
// upgraded ignore the query parameter and return the original bytes; upgraded servers return a
// lightweight thumbnail while full-screen viewers request the original URL without thumb=1.
export function fsThumbUrl(url: string): string {
  const trimmed = String(url || "").trim();
  if (!trimmed) return "";
  const hashIdx = trimmed.indexOf("#");
  const baseAndQuery = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hash = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
  const qIdx = baseAndQuery.indexOf("?");
  const basePath = qIdx >= 0 ? baseAndQuery.slice(0, qIdx) : baseAndQuery;
  const query = qIdx >= 0 ? baseAndQuery.slice(qIdx + 1) : "";
  if (!/(?:^|\/)v1\/fs\//i.test(basePath)) return trimmed;
  let decodedPath = basePath;
  try { decodedPath = decodeURIComponent(basePath); } catch (_) { /* keep raw */ }
  if (!FS_THUMB_EXT_RE.test(decodedPath)) return trimmed;
  const params = new URLSearchParams(query);
  if (params.has("thumb")) return trimmed;
  return `${baseAndQuery}${query ? "&" : "?"}thumb=1${hash}`;
}

// The URL a link or image may load, or "" when it may not.
export function safeUrl(raw: unknown, kind?: "img" | "link"): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (kind === "img") {
    const brain = parseBrainPath(trimmed);
    if (brain) return brainMediaUrl(brain.convId, brain.relPath);
    if (/^(https?:|swarm:|blob:|data:image\/)/i.test(trimmed)) return trimmed;
    if (/^file:\/\//i.test(trimmed)) {
      const file = parseFileLink(trimmed);
      if (file) {
        const m = file.path.match(/^([A-Za-z0-9][\w.-]*):(\/.*)$/);
        return localFsUrl(m ? m[2] : file.path, m ? m[1] : (settings.fileMachine || ""));
      }
    }
    if (settings.fileBaseDir && !/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !trimmed.startsWith("//")) {
      const clean = trimmed.split("#")[0].split("?")[0];
      if (clean) return localFsUrl(normalizePosixPath(settings.fileBaseDir, clean), settings.fileMachine || "");
    }
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
    return "";
  }
  // Links (<a>): no swarm:, data:, blob:, javascript:, or relative paths.
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("#")) return trimmed;
  return "";
}

// agy names a conversation (a worker, usually) as [name](conversation://<id>).
function parseConversationLink(raw: unknown): string | null {
  const m = String(raw ?? "").trim().match(/^conversation:\/\/([A-Za-z0-9_-]+)\/?$/i);
  return m ? m[1] : null;
}

const fileExtKind = (pathStr: string, allowFolder: boolean): string => {
  const clean = String(pathStr || "").split("#")[0].split("?")[0];
  if (!clean) return "";
  if (allowFolder && clean.endsWith("/")) return "folder";
  const base = clean.split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = base.slice(dot + 1).toLowerCase();
  if (/^(swift|ts|tsx|js|jsx|mjs|cjs|py|rs|go|c|cc|cpp|h|hpp|java|kt|rb|sh|zsh|bash|css|scss|html|htm|xml|json|yaml|yml|toml|sql|diff|patch)$/.test(ext)) return "code";
  if (/^(md|mdx|txt|pdf|doc|docx|rtf|csv|xlsx|ppt|pptx|log)$/.test(ext)) return "doc";
  if (/^(png|jpg|jpeg|gif|webp|svg|heic|avif)$/.test(ext)) return "image";
  return "";
};

// The leading icon a link gets: a known site, a file type, the generic web, or none.
function linkIconKind(url: string, label: string, skipIcon?: boolean): string {
  if (skipIcon || /<img\b/i.test(String(label || ""))) return "";
  const raw = String(url || "").trim();
  if (!raw || raw.startsWith("#") || /^mailto:/i.test(raw)) return "";
  if (/^https?:\/\//i.test(raw)) {
    let host = "";
    let pathname = "";
    try {
      const u = new URL(raw);
      host = u.hostname.toLowerCase();
      pathname = u.pathname || "";
    } catch (_) {
      const m = raw.match(/^https?:\/\/([^/?#]+)(\/[^?#]*)?/i);
      host = m ? m[1].toLowerCase() : "";
      pathname = m && m[2] ? m[2] : "";
    }
    if (/(^|\.)(github\.com|githubusercontent\.com|gist\.github\.com)$/.test(host)) return "github";
    if (/(^|\.)arxiv\.org$/.test(host)) return "arxiv";
    if (/(^|\.)wikipedia\.org$/.test(host)) return "wiki";
    if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return "video";
    if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) return "x";
    return fileExtKind(pathname, false) || "web";
  }
  const ext = fileExtKind(raw, true);
  if (ext) return ext;
  if (/^file:\/\//i.test(raw) || /^[a-z0-9][\w.-]*:\//i.test(raw)) {
    const base = raw.split("#")[0].split("?")[0].split("/").pop() || "";
    return !base || !base.includes(".") ? "folder" : "doc";
  }
  return "";
}

export function linkIconAttr(url: string, label: string, skipIcon?: boolean): string {
  const k = linkIconKind(url, label, skipIcon);
  return k ? ` data-link-ico="${k}"` : "";
}

const fileAnchor = (cls: string, href: string, path: string, start: number | null, end: number | null, icoUrl: string, label: string, skipIcon?: boolean) =>
  `<a class="${cls}" href="${escapeHtml(href)}" data-open-file-path="${escapeHtml(path)}"` +
  `${start ? ` data-line-start="${start}"` : ""}${end ? ` data-line-end="${end}"` : ""}${linkIconAttr(icoUrl, label, skipIcon)}>${label}</a>`;

// A link with its label already rendered (labelHtml) to `url` as written.
export function renderLinkHtml(labelHtml: string, url: string, skipIcon?: boolean): string {
  const conv = parseConversationLink(url);
  if (conv) {
    const special = settings.conversationLink && settings.conversationLink(conv, labelHtml);
    return special || `<span class="member-ref" role="link" data-open-member="${escapeHtml(conv)}"><span class="member-ref-name">${labelHtml}</span></span>`;
  }
  const sidecar = parseSwarmSidecar(url);
  if (sidecar) {
    const seqAttr = sidecar.seq ? ` data-open-swarm-seq="${sidecar.seq}"` : "";
    const chAttr = sidecar.channel ? ` data-open-swarm-channel="${escapeHtml(sidecar.channel)}"` : "";
    return `<a class="md-link-swarm" href="${escapeHtml(sidecar.href)}" data-open-swarm-target="${escapeHtml(sidecar.target)}"${seqAttr}${chAttr}>${labelHtml}</a>`;
  }
  // worker-vm:/home/ada/x.png: a file on a named machine, opened like file://worker-vm/home/ada/x.png.
  const onMachine = /^([a-z0-9][\w.-]*):(\/(?!\/).*)$/i.exec(url);
  if (onMachine && !/^(https?|file|mailto|tel|data|javascript|vbscript|about|blob|conversation|swarm)$/i.test(onMachine[1])) {
    const file = parseFileLink(`file://${onMachine[1]}${onMachine[2]}`);
    if (file) return fileAnchor("md-link-file", url, file.path, file.lineStart, file.lineEnd, url, labelHtml, skipIcon);
  }
  if (/^file:\/\//i.test(url)) {
    const brain = parseBrainPath(url);
    if (brain) {
      const media = brainMediaUrl(brain.convId, brain.relPath);
      return `<a class="md-link-artifact" href="${escapeHtml(url)}" data-open-artifact-conv="${escapeHtml(brain.convId)}" data-open-artifact-path="${escapeHtml(brain.relPath)}" data-open-artifact-url="${escapeHtml(media)}"${linkIconAttr(url, labelHtml, skipIcon)}>${labelHtml}</a>`;
    }
    const file = parseFileLink(url);
    return file ? fileAnchor("md-link-file", file.href, file.path, file.lineStart, file.lineEnd, file.href, labelHtml, skipIcon) : labelHtml;
  }
  // Relative file links inside a local Markdown document ([Appendix](./appendix.md#L10-L20)).
  if (settings.fileBaseDir && !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("#") && !url.startsWith("//")) {
    let rest = url;
    let start: number | null = null;
    let end: number | null = null;
    const hashIdx = rest.indexOf("#");
    if (hashIdx >= 0) {
      [start, end] = lineRange(rest.slice(hashIdx + 1));
      rest = rest.slice(0, hashIdx);
    }
    const qIdx = rest.indexOf("?");
    if (qIdx >= 0) rest = rest.slice(0, qIdx);
    let decoded = rest;
    try { decoded = decodeURIComponent(rest); } catch (_) { /* keep raw */ }
    if (decoded) {
      const abs = normalizePosixPath(settings.fileBaseDir, decoded);
      const pathAttr = settings.fileMachine ? `${settings.fileMachine}:${abs}` : abs;
      return fileAnchor("md-link-file", `file://${abs}`, pathAttr, start, end, `file://${abs}`, labelHtml, skipIcon);
    }
  }
  const safe = safeUrl(url, "link");
  if (!safe) return labelHtml;
  // A browser-hosted transcript must not navigate its own frame away from
  // the conversation. Native hosts handle opening external URLs themselves.
  const target = typeof window !== "undefined" && window.AGENTIX_SHELL && /^https?:/i.test(safe) ? ' target="_blank"' : "";
  return `<a href="${escapeHtml(safe)}" rel="noopener noreferrer"${target}${linkIconAttr(safe, labelHtml, skipIcon)}>${labelHtml}</a>`;
}
