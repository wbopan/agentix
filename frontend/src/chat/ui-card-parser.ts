// Strict, zero-HTML-eval XML parser and allowlist sanitizer for declarative `<ui-card>` widgets.
// Never passes raw markup through DOMParser/innerHTML: unknown tags, event handlers, style
// attributes, and URL attributes are stripped before rendering.

export interface UiNode {
  tag: string;
  attrs: Record<string, string>;
  children: UiNode[];
  text: string;
}

export type UiAction =
  | { kind: "copy"; value: string }
  | { kind: "prompt"; value: string }
  | { kind: "press"; value: string };

export const UI_CARD_TAG_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = {
  "ui-card": new Set(["accent", "fallback"]),
  "ui-section": new Set(["title"]),
  "ui-list": new Set(["divider"]),
  "ui-grid": new Set(["cols"]),
  "ui-columns": new Set([]),
  "ui-panel": new Set([]),
  "ui-divider": new Set([]),
  "ui-tear": new Set([]),
  "ui-header": new Set(["title", "sub", "initials", "icon", "badge", "tone"]),
  "ui-date": new Set(["top", "n", "title", "sub"]),
  "ui-topline": new Set(["value", "over", "label", "delta", "tone", "tint"]),
  "ui-text": new Set(["role", "tone"]),
  "ui-badge": new Set(["tone"]),
  "ui-context": new Set(["text"]),
  "ui-nudge": new Set(["title", "sub", "icon"]),
  "ui-fact": new Set(["label", "value", "tone"]),
  "ui-kv": new Set(["label", "value", "tone"]),
  "ui-total": new Set(["label", "value", "tone"]),
  "ui-item": new Set(["title", "sub", "value", "icon", "initials", "n", "tone", "action"]),
  "ui-legend": new Set(["label", "value", "share", "tone"]),
  "ui-track": new Set(["title", "n", "by", "length", "now"]),
  "ui-faces": new Set(["names"]),
  "ui-face": new Set(["name", "tone"]),
  "ui-chart": new Set(["kind", "size", "max", "mark", "marklabel", "caption", "summary"]),
  "ui-point": new Set(["value", "label", "show", "now"]),
  "ui-meter": new Set(["kind", "size", "value", "max", "mark", "center", "tone", "label", "caption"]),
  "ui-seg": new Set(["value", "tone", "label", "off"]),
  "ui-bar": new Set(["label", "value", "amount", "max", "mark", "tone"]),
  "ui-score": new Set(["value", "max", "caption", "tone"]),
  "ui-goal": new Set(["value", "amount", "max", "mark", "sub", "tone"]),
  "ui-timeline": new Set([]),
  "ui-event": new Set(["title", "sub", "time", "at", "state", "n"]),
  "ui-days": new Set([]),
  "ui-day": new Set(["label", "icon", "dot", "value", "sub", "now"]),
  "ui-daybar": new Set(["label", "from", "mid", "to"]),
  "ui-route": new Set(["from", "to", "fromsub", "tosub", "note", "icon", "names"]),
  "ui-versus": new Set(["home", "away", "score", "note", "homesub", "awaysub", "hometone", "awaytone"]),
  "ui-group": new Set(["label", "name", "action"]),
  "ui-checklist": new Set(["title", "name", "action"]),
  "ui-option": new Set(["value", "selected", "disabled"]),
  "ui-actions": new Set([]),
  "ui-button": new Set(["kind", "size", "action"]),
};

const DROP_SUBTREE_TAGS = new Set(["script", "style", "iframe", "object", "embed", "template", "noscript", "svg", "math"]);
const MAX_INPUT_CHARS = 32768;
const MAX_NODES = 250;
const MAX_DEPTH = 16;

const ACCENT_MAP: Record<string, string> = {
  d1: "d1", blue: "d1",
  d2: "d2", teal: "d2",
  d3: "d3", green: "d3",
  d4: "d4", amber: "d4",
  d5: "d5", pink: "d5",
  d6: "d6", coral: "d6", red: "d6",
  d7: "d7", violet: "d7", purple: "d7",
  d8: "d8", slate: "d8", gray: "d8",
};

const VALID_TONES = new Set(["accent", "positive", "negative", "muted", "faint", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"]);

export function normalizeUiAccent(raw: string | undefined): string {
  const key = String(raw || "").trim().toLowerCase();
  return ACCENT_MAP[key] || "d1";
}

export function normalizeUiTone(raw: string | undefined): string {
  const key = String(raw || "").trim().toLowerCase();
  return VALID_TONES.has(key) ? key : "";
}

export function parseUiBool(val: string | undefined): boolean {
  if (val === undefined) return false;
  const s = val.trim().toLowerCase();
  return s === "" || s === "true" || s === "1" || s === "yes";
}

export function parseUiNum(val: string | undefined): number | null {
  if (val === undefined || val === null) return null;
  const cleaned = String(val).trim().replace(/,/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]{2,8}));/g, (m, hex, dec, named) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      return cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    switch (named) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return "\"";
      case "apos": return "'";
      case "nbsp": return " ";
      default: return m;
    }
  });
}

const PRESS_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const UNSAFE_ACTION_TEXT = /[\p{Cc}\p{Cf}]|&(?:#|[a-z][a-z0-9]*;)/iu;
// As in the protocol, a scheme must start outside a word. "News:" and
// "metadata:" are labels, even though they end in "ws:" and "data:".
const DISALLOWED_URI_RE = /[/\\]{2}|(?:^|[^a-z])(?:javascript|data|vbscript|https?|file|mailto|tel|ftp|blob|wss?|about|swarm|sidecar|sms):|\b(?:open|launch|visit)\s+[a-z][a-z0-9+.-]*:/i;

function parseAttributes(tag: string, rawAttrs: string): Record<string, string> {
  const allowed = UI_CARD_TAG_ATTRS[tag];
  if (!allowed || !rawAttrs.trim()) return {};
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z][a-zA-Z0-9_-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawAttrs)) !== null) {
    const rawName = m[1].toLowerCase();
    if (rawName.startsWith("on") || rawName === "style" || rawName === "href" || rawName === "src") continue;
    if (!allowed.has(rawName)) continue;
    const rawVal = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : "true");
    if (rawName === "action" && UNSAFE_ACTION_TEXT.test(rawVal)) continue;
    attrs[rawName] = decodeXmlEntities(rawVal).trim();
  }
  return attrs;
}

export function parseUiAction(raw: string | undefined, selections?: Record<string, string>): UiAction | null {
  if (!raw || UNSAFE_ACTION_TEXT.test(raw)) return null;
  const text = raw.trim();
  const colon = text.indexOf(":");
  if (colon <= 0) return null;
  const kind = text.slice(0, colon);
  if (kind !== "copy" && kind !== "prompt" && kind !== "press") return null;
  let value = text.slice(colon + 1).trim();
  if (!value || value.length > 1000) return null;
  if (kind === "press") {
    return PRESS_ID_RE.test(value) ? { kind, value } : null;
  }
  if (DISALLOWED_URI_RE.test(value)) return null;
  if (kind === "prompt" && selections) {
    value = value.replace(/\$([a-zA-Z0-9_-]+)/g, (_, name: string) => {
      return Object.prototype.hasOwnProperty.call(selections, name) ? selections[name] : `$${name}`;
    });
    if (UNSAFE_ACTION_TEXT.test(value)) return null;
    value = value.trim();
    if (!value || value.length > 1000 || DISALLOWED_URI_RE.test(value)) return null;
  }
  return { kind, value };
}

export type InlineTextSegment =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "br" };

/** Parses plain text with `**bold**`, literal `\n` line breaks, and `\\` escapes into safe segments. */
export function parseUiInlineText(raw: string): InlineTextSegment[] {
  const normalized = String(raw || "").replace(/[\r\n]+/g, " ");
  if (!normalized) return [];
  const out: InlineTextSegment[] = [];
  let buf = "";
  const flushText = () => {
    if (!buf) return;
    const boldRe = /\*\*([^*\n]+)\*\*/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = boldRe.exec(buf)) !== null) {
      if (m.index > last) out.push({ kind: "text", text: buf.slice(last, m.index) });
      out.push({ kind: "bold", text: m[1] });
      last = m.index + m[0].length;
    }
    if (last < buf.length) out.push({ kind: "text", text: buf.slice(last) });
    buf = "";
  };

  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === "\\" && i + 1 < normalized.length) {
      const next = normalized[i + 1];
      if (next === "n") {
        flushText();
        out.push({ kind: "br" });
        i += 1;
        continue;
      }
      if (next === "\\") {
        buf += "\\";
        i += 1;
        continue;
      }
    }
    buf += normalized[i];
  }
  flushText();
  return out;
}

export interface UiCardParseResult {
  root: UiNode | null;
  error?: string;
}

export function parseUiCard(source: string): UiCardParseResult {
  const raw = String(source || "").trim();
  if (!raw) return { root: null, error: "empty" };
  if (raw.length > MAX_INPUT_CHARS) return { root: null, error: "too_large" };

  // Strip XML comments before tokenizing.
  const input = raw.replace(/<!--[\s\S]*?-->/g, "");
  const stack: UiNode[] = [];
  let root: UiNode | null = null;
  let nodeCount = 0;
  let dropDepth = 0;
  let dropTag = "";
  let pos = 0;

  while (pos < input.length) {
    const lt = input.indexOf("<", pos);
    if (lt < 0) {
      const tail = decodeXmlEntities(input.slice(pos)).replace(/\s+/g, " ");
      if (dropDepth === 0 && stack.length && tail.trim()) {
        const top = stack[stack.length - 1];
        top.text = top.text ? `${top.text} ${tail.trim()}` : tail.trim();
      }
      break;
    }
    if (lt > pos) {
      const chunk = decodeXmlEntities(input.slice(pos, lt)).replace(/\s+/g, " ");
      if (dropDepth === 0 && stack.length && chunk.trim()) {
        const top = stack[stack.length - 1];
        top.text = top.text ? `${top.text} ${chunk.trim()}` : chunk.trim();
      }
    }

    let gt = -1;
    let quote = "";
    for (let i = lt + 1; i < input.length; i += 1) {
      const ch = input[i];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === "\"" || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = i;
        break;
      }
    }
    if (gt < 0) break;
    const inside = input.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inside || inside.startsWith("?") || inside.startsWith("!")) continue;

    if (inside.startsWith("/")) {
      const closeName = inside.slice(1).trim().toLowerCase();
      if (dropDepth > 0) {
        if (closeName === dropTag) {
          dropDepth -= 1;
          if (dropDepth === 0) dropTag = "";
        }
        continue;
      }
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tag === closeName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const body = selfClosing ? inside.slice(0, -1).trim() : inside;
    const spaceIdx = body.search(/\s/);
    const tag = (spaceIdx < 0 ? body : body.slice(0, spaceIdx)).toLowerCase();
    const rawAttrs = spaceIdx < 0 ? "" : body.slice(spaceIdx + 1);

    if (dropDepth > 0) {
      if (!selfClosing && tag === dropTag) dropDepth += 1;
      continue;
    }
    if (DROP_SUBTREE_TAGS.has(tag)) {
      if (!selfClosing) {
        dropDepth = 1;
        dropTag = tag;
      }
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(UI_CARD_TAG_ATTRS, tag)) {
      continue;
    }
    if (nodeCount >= MAX_NODES || stack.length >= MAX_DEPTH) continue;

    const node: UiNode = {
      tag,
      attrs: parseAttributes(tag, rawAttrs),
      children: [],
      text: "",
    };
    nodeCount += 1;

    if (!root) {
      if (tag !== "ui-card") return { root: null, error: "missing_root" };
      root = node;
    } else if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    }

    if (!selfClosing) stack.push(node);
  }

  if (!root || root.tag !== "ui-card") return { root: null, error: "missing_root" };
  return { root };
}
