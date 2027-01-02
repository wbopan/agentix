// Shared unified annotation model, `<annotations>` wire serialization and parser mirroring
// `app/Packages/AgentixCore/Sources/AgentixCore/DraftAnnotation.swift`.

import { composeQuoted, normalizeQuote, previewQuote, splitQuotedDraft } from "../shell/quote";
import { t } from "../shared/i18n";

export type AnnotationKind = "text" | "region";

export interface AnnotationSource {
  kind: "chat" | "file" | "pdf" | "image" | "web" | "artifact";
  label: string;
  location?: string;
  page?: number;
  lines?: string;
}

export interface NormalizedBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DraftAnnotation {
  id: string;
  kind: AnnotationKind;
  source: AnnotationSource;
  excerpt: string;
  contextBefore?: string;
  contextAfter?: string;
  rect?: NormalizedBox;
  attachmentName?: string;
  domHint?: string;
  note: string;
}

const OPEN_TAG = "<annotations>";
const CLOSE_TAG = "</annotations>";
const ESCAPED_CLOSE_TAG = "<\\/annotations>";
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export type AnnotationSegment =
  | { kind: "annotations"; annotations: DraftAnnotation[] }
  | { kind: "text"; text: string };

export function singleLine(raw: string): string {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

function escapeTag(s: string): string {
  return s.replace(/<(\\*)\/annotations>/g, "<\\$1/annotations>");
}

function unescapeTag(s: string): string {
  return s.replace(/<\\(\\*)\/annotations>/g, "<$1/annotations>");
}

function formatField(key: string, value: string): string {
  const parts = escapeTag(value).replace(/\r\n?/g, "\n").split("\n");
  if (parts.length <= 1) return `${key}: ${parts[0] || ""}`;
  return `${key}: ${parts[0]}\n${parts.slice(1).map((l) => `  ${l}`).join("\n")}`;
}

function compactExcerpt(text: string, limit = 28): string {
  if (!text) return "";
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

export function annotationTargetPreview(ann: DraftAnnotation): string {
  let prefix = ann.source.kind === "chat" ? "" : singleLine(ann.source.label);
  if (ann.source.kind === "pdf" && ann.source.page && ann.source.page > 0) {
    if (!prefix) prefix = `p.${ann.source.page}`;
    else if (!prefix.includes("p.")) prefix = `${prefix} p.${ann.source.page}`;
  }
  if (ann.kind === "text") {
    const ex = singleLine(ann.excerpt);
    if (prefix) return ex ? `${prefix}: ${ex}` : prefix;
    if (ex) return ex;
  }
  return prefix || singleLine(ann.source.label) || t("Annotation");
}

export function annotationPillLabel(ann: DraftAnnotation): string {
  const note = singleLine(ann.note);
  let prefix = ann.source.kind === "chat" ? "" : singleLine(ann.source.label);
  if (ann.source.kind === "pdf" && ann.source.page && ann.source.page > 0) {
    if (!prefix) prefix = `p.${ann.source.page}`;
    else if (!prefix.includes("p.")) prefix = `${prefix} p.${ann.source.page}`;
  }
  if (ann.kind === "text") {
    const ex = singleLine(ann.excerpt);
    if (note) {
      const shortEx = compactExcerpt(ex, 28);
      if (prefix) return shortEx ? `${prefix} “${shortEx}” ${note}` : `${prefix}: ${note}`;
      return shortEx ? `“${shortEx}” ${note}` : note;
    }
    if (ex) return prefix ? `${prefix}: ${ex}` : ex;
  }
  if (note) return prefix ? `${prefix}: ${note}` : note;
  return prefix || t("Annotation");
}

export function composeAnnotations(annotations: DraftAnnotation[], body: string): string {
  if (!annotations.length) return body;
  if (
    annotations.length === 1 &&
    annotations[0].kind === "text" &&
    annotations[0].source.kind === "chat" &&
    !annotations[0].note.trim() &&
    !annotations[0].contextBefore &&
    !annotations[0].contextAfter
  ) {
    return composeQuoted(annotations[0].excerpt, body);
  }

  const blocks = annotations.map((ann, idx) => {
    const lines: string[] = [];
    const label = singleLine(ann.source.label || ann.source.kind);
    lines.push(`[${idx + 1}] ${ann.kind} (${escapeTag(label)})`);
    if (ann.source.location?.trim()) lines.push(`Source: ${escapeTag(singleLine(ann.source.location))}`);
    if (ann.source.page && ann.source.page > 0) lines.push(`Page: ${ann.source.page}`);
    if (ann.source.lines?.trim()) lines.push(`Lines: ${escapeTag(singleLine(ann.source.lines))}`);
    if (ann.rect) {
      const { x, y, w, h } = ann.rect;
      lines.push(`BBox: ${x.toFixed(2)},${y.toFixed(2)},${w.toFixed(2)},${h.toFixed(2)}`);
    }
    if (ann.attachmentName?.trim()) lines.push(`Image: ${escapeTag(singleLine(ann.attachmentName))}`);
    if (ann.domHint?.trim()) lines.push(`DOM: ${escapeTag(singleLine(ann.domHint))}`);
    if (ann.excerpt) lines.push(formatField("Quote", ann.excerpt));
    if (ann.contextBefore || ann.contextAfter) {
      const single = previewQuote(ann.excerpt);
      const left = ann.contextBefore ? `…${ann.contextBefore} ` : "";
      const right = ann.contextAfter ? ` ${ann.contextAfter}…` : "";
      lines.push(`Context: ${escapeTag(`${left}[${single}]${right}`)}`);
    }
    if (ann.note.trim()) lines.push(formatField("Note", ann.note.trim()));
    return lines.join("\n");
  });

  const header = `${OPEN_TAG}\n${blocks.join("\n\n")}\n${CLOSE_TAG}`;
  return body ? `${header}\n\n${body}` : header;
}

function parseHeader(line: string): { kind: AnnotationKind; label: string } | null {
  const m = /^\[(\d+)\]\s+(text|region)\s+\((.+)\)$/.exec(line);
  if (!m) return null;
  return { kind: m[2] as AnnotationKind, label: unescapeTag(m[3]) };
}

function parseBox(raw: string): NormalizedBox | undefined {
  const nums = raw.split(",").map((p) => Number(p.trim()));
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) return undefined;
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  return { x: clamp01(nums[0]), y: clamp01(nums[1]), w: clamp01(nums[2]), h: clamp01(nums[3]) };
}

function parseEntries(inner: string): DraftAnnotation[] {
  const lines = inner.split("\n");
  const out: DraftAnnotation[] = [];
  let kind: AnnotationKind | null = null;
  let label = "";
  let location: string | undefined;
  let page: number | undefined;
  let lineRange: string | undefined;
  let rect: NormalizedBox | undefined;
  let attachmentName: string | undefined;
  let domHint: string | undefined;
  let quoteLines: string[] = [];
  let noteLines: string[] = [];
  let multi: "quote" | "note" | null = null;

  const flush = () => {
    if (!kind) return;
    let srcKind: AnnotationSource["kind"] = "file";
    if (page) srcKind = "pdf";
    else if (location) {
      if (/^https?:\/\//i.test(location)) srcKind = "web";
      else if (kind === "region") srcKind = "image";
      else srcKind = "file";
    } else if (label.toLowerCase() === "chat") {
      srcKind = "chat";
    } else {
      srcKind = kind === "region" ? "image" : "file";
    }
    out.push({
      id: `ann-${out.length + 1}`,
      kind,
      source: { kind: srcKind, label, location, page, lines: lineRange },
      excerpt: unescapeTag(quoteLines.join("\n")),
      rect,
      attachmentName,
      domHint,
      note: unescapeTag(noteLines.join("\n")).trim(),
    });
    kind = null;
    label = "";
    location = undefined;
    page = undefined;
    lineRange = undefined;
    rect = undefined;
    attachmentName = undefined;
    domHint = undefined;
    quoteLines = [];
    noteLines = [];
    multi = null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.startsWith("  ") && multi) {
      const content = line.slice(2);
      if (multi === "quote") quoteLines.push(content);
      else noteLines.push(content);
      continue;
    }
    if (!line) {
      if (multi) {
        let lookahead = idx + 1;
        while (lookahead < lines.length && !lines[lookahead]) lookahead += 1;
        if (lookahead < lines.length && lines[lookahead].startsWith("  ")) {
          if (multi === "quote") quoteLines.push("");
          else noteLines.push("");
          continue;
        }
      }
      multi = null;
      continue;
    }
    const h = parseHeader(line);
    if (h) {
      flush();
      kind = h.kind;
      label = h.label;
      multi = null;
      continue;
    }
    if (!kind) continue;
    if (line.startsWith("Source: ")) { location = unescapeTag(line.slice(8)); multi = null; }
    else if (line.startsWith("Page: ")) {
      const rawPage = line.slice(6).trim();
      if (/^\d+$/.test(rawPage)) {
        const p = Number(rawPage);
        if (p > 0) page = p;
      }
      multi = null;
    }
    else if (line.startsWith("Lines: ")) { lineRange = unescapeTag(line.slice(7)); multi = null; }
    else if (line.startsWith("BBox: ")) { rect = parseBox(line.slice(6)); multi = null; }
    else if (line.startsWith("Image: ")) { attachmentName = unescapeTag(line.slice(7)); multi = null; }
    else if (line.startsWith("DOM: ")) { domHint = unescapeTag(line.slice(5)); multi = null; }
    else if (line.startsWith("Quote: ")) { quoteLines = [line.slice(7)]; multi = "quote"; }
    else if (line.startsWith("Note: ")) { noteLines = [line.slice(6)]; multi = "note"; }
    else { multi = null; }
  }
  flush();
  return out;
}

function isRenderableAnnotation(ann: DraftAnnotation): boolean {
  if (ann.kind === "region") return true;
  return Boolean(ann.excerpt || ann.note.trim() || (ann.source.kind !== "chat" && ann.source.label));
}

/**
 * Splits a string (such as a single or multi-message `cite` payload) into ordered plain-text and
 * `<annotations>...</annotations>` segments, ignoring fenced code blocks and malformed blocks.
 */
export function splitAnnotationSegments(raw: string): AnnotationSegment[] {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  if (!text.includes(OPEN_TAG)) {
    return text.trim() ? [{ kind: "text", text }] : [];
  }
  const lines = text.split("\n");
  const segments: AnnotationSegment[] = [];
  let textLines: string[] = [];
  let fence = "";
  let annSeq = 0;

  const flushText = () => {
    const joined = textLines.join("\n").replace(/^\n+|\n+$/g, "");
    if (joined) segments.push({ kind: "text", text: joined });
    textLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fm = FENCE_LINE_RE.exec(line);
    if (fence) {
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && !fm[2].trim()) {
        fence = "";
      }
      textLines.push(line);
      continue;
    }
    if (fm && (fm[1][0] !== "`" || !fm[2].includes("`"))) {
      fence = fm[1];
      textLines.push(line);
      continue;
    }
    if (line === OPEN_TAG) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j] === OPEN_TAG) break;
        if (lines[j] === CLOSE_TAG) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i) {
        const innerLines = lines.slice(i + 1, closeIdx);
        const firstNonEmpty = innerLines.find((l) => l.length > 0);
        if (firstNonEmpty && parseHeader(firstNonEmpty)) {
          const parsed = parseEntries(innerLines.join("\n"));
          if (parsed.length && parsed.every(isRenderableAnnotation)) {
            flushText();
            const uniqueAnns = parsed.map((ann) => {
              annSeq += 1;
              return { ...ann, id: `ann-${annSeq}` };
            });
            segments.push({ kind: "annotations", annotations: uniqueAnns });
            i = closeIdx;
            continue;
          }
        }
      }
    }
    textLines.push(line);
  }
  flushText();
  return segments;
}

/** Formats any `<annotations>...</annotations>` blocks in text as readable Markdown quotes + notes. */
export function annotationsToMarkdown(raw: string): string {
  const segments = splitAnnotationSegments(raw);
  if (!segments.some((s) => s.kind === "annotations")) return raw;
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "text") {
      if (seg.text.trim()) parts.push(seg.text);
      continue;
    }
    for (const ann of seg.annotations) {
      const showSource = ann.source.kind !== "chat" && Boolean(ann.source.label);
      const sourceText = showSource
        ? (ann.source.kind === "pdf" && ann.source.page && !ann.source.label.includes("p.")
          ? `${ann.source.label} p.${ann.source.page}`
          : ann.source.label)
        : "";
      const quoteLines: string[] = [];
      if (sourceText) quoteLines.push(`> **${sourceText}**`);
      if (ann.kind === "text" && ann.excerpt) {
        for (const ln of ann.excerpt.replace(/\r\n?/g, "\n").split("\n")) {
          quoteLines.push(ln ? `> ${ln}` : ">");
        }
      } else if (ann.kind === "region" && !sourceText) {
        quoteLines.push(`> *${ann.attachmentName || "Region"}*`);
      }
      if (quoteLines.length) parts.push(quoteLines.join("\n"));
      if (ann.note.trim()) parts.push(ann.note.trim());
    }
  }
  return parts.join("\n\n");
}

/** Splits a leading `<annotations>...</annotations>` block from user message text (does NOT match legacy `> `). */
export function splitLeadingAnnotations(raw: string): { annotations: DraftAnnotation[]; body: string } {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  if (!text.startsWith(`${OPEN_TAG}\n`)) return { annotations: [], body: raw };
  let searchFrom = OPEN_TAG.length + 1;
  let closeIdx = -1;
  while (true) {
    const candidate = text.indexOf(`\n${CLOSE_TAG}`, searchFrom);
    if (candidate < 0) break;
    const afterClose = candidate + 1 + CLOSE_TAG.length;
    if (afterClose === text.length || text[afterClose] === "\n") {
      closeIdx = candidate;
      break;
    }
    searchFrom = afterClose;
  }
  if (closeIdx < 0) return { annotations: [], body: raw };
  const inner = text.slice(OPEN_TAG.length + 1, closeIdx);
  const innerLines = inner.split("\n");
  if (innerLines.some((l) => l === OPEN_TAG)) return { annotations: [], body: raw };
  const firstNonEmpty = innerLines.find((l) => l.length > 0);
  if (!firstNonEmpty || !parseHeader(firstNonEmpty)) return { annotations: [], body: raw };
  const parsed = parseEntries(inner);
  if (!parsed.length || !parsed.every(isRenderableAnnotation)) return { annotations: [], body: raw };
  let body = text.slice(closeIdx + CLOSE_TAG.length + 1);
  while (body.startsWith("\n")) body = body.slice(1);
  return { annotations: parsed, body };
}

/** Splits either `<annotations>...</annotations>` OR legacy leading `> ` quote runs for draft restoration. */
export function splitDraftAnnotations(raw: string): { annotations: DraftAnnotation[]; body: string } {
  const modern = splitLeadingAnnotations(raw);
  if (modern.annotations.length) return modern;
  const legacy = splitQuotedDraft(raw);
  if (legacy.quote) {
    return {
      annotations: [{
        id: "ann-legacy-1",
        kind: "text",
        source: { kind: "chat", label: "Chat" },
        excerpt: legacy.quote,
        note: "",
      }],
      body: legacy.body,
    };
  }
  return { annotations: [], body: raw };
}

export function makeTextAnnotation(
  rawExcerpt: string,
  note = "",
  source: AnnotationSource = { kind: "chat", label: "Chat" },
  preserveWhitespace = false,
): DraftAnnotation | null {
  const excerpt = normalizeQuote(rawExcerpt, preserveWhitespace);
  if (!excerpt) return null;
  return {
    id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    kind: "text",
    source,
    excerpt,
    note: String(note || "").trim().slice(0, 2000),
  };
}
