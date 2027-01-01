import { z } from "zod";

// A deliberately small markup grammar, independent of HTML parsing and error recovery.
// Only inert, quoted data attributes are allowed. Render values as text, never as markup.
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

// Attribute values are decoded on the client. Reject escapes and invisible
// separators before interpreting an action. A press is a stable receipt id.
function validAction(raw: string): boolean {
  if (/[\p{Cc}\p{Cf}]|&(?:#|[a-z][a-z0-9]*;)/iu.test(raw)) return false;
  const value = raw.trim();
  if (/^press:\s*[A-Za-z0-9_-]{1,40}$/.test(value)) return true;
  const match = /^(?:copy|prompt):\s*(\S.*)$/u.exec(value);
  if (!match || match[1].length > 1000) return false;
  // Match the renderer's blocked schemes and explicit requests to open a URI.
  // Plain labels and key:value pairs are local text.
  return !/[/\\]{2}|(?:^|[^a-z])(?:javascript|data|vbscript|https?|file|mailto|tel|ftp|blob|wss?|about|swarm|sidecar|sms):|\b(?:open|launch|visit)\s+[a-z][a-z0-9+.-]*:/i.test(match[1]);
}

function cardError(code: string): string | null {
  if (code.length > 32768 || code.includes("\0")) return "Use at most 32768 characters and no NUL characters";
  const tag = /<(\/?)(ui-[a-z-]+)/y;
  const attr = /\s+([a-zA-Z-]+)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/y;
  const end = /\s*(\/?)>/y;
  const stack: string[] = [];
  let pos = 0;
  let count = 0;
  while (pos < code.length) {
    tag.lastIndex = pos;
    const match = tag.exec(code);
    if (!match) return `Expected a ui-* tag at offset ${pos}`;
    const [, closing, name] = match;
    if (closing) {
      if (stack.at(-1) !== name) return `Unexpected </${name}>. Expected ${stack.length ? `</${stack.at(-1)}>` : "<ui-card>"}`;
      stack.pop();
    } else {
      if (!UI_CARD_TAG_ATTRS[name]) return `Unknown tag <${name}>`;
      if ((name === "ui-card") !== (stack.length === 0)) return "Use a single <ui-card> root";
      if (stack.length >= 16 || ++count > 250) return "Limit cards to 16 levels and 250 elements";
      stack.push(name);
    }
    pos = tag.lastIndex;
    const seen = new Set<string>();
    while (!closing) {
      attr.lastIndex = pos;
      const field = attr.exec(code);
      if (!field) break;
      const key = field[1].toLowerCase();
      if (!UI_CARD_TAG_ATTRS[name].has(key)) return `Unsupported attribute ${key} on <${name}>`;
      if (seen.has(key)) return `Duplicate attribute ${key} on <${name}>`;
      if (key === "action" && !validAction(field[2] ?? field[3])) {
        return `Invalid action on <${name}>. Use press:ID, prompt:text or copy:text without URLs or escapes`;
      }
      seen.add(key);
      pos = attr.lastIndex;
    }
    end.lastIndex = pos;
    const suffix = end.exec(code);
    if (!suffix || (closing && suffix[1])) {
      const key = /^\s+([\w-]+)/.exec(code.slice(pos))?.[1];
      return key ? `Quote ${key} on <${name}>, e.g. ${key}="true"` : `Malformed <${name}> at offset ${pos}`;
    }
    if (suffix[1]) stack.pop();
    if (!stack.length) return end.lastIndex === code.length ? null : "Unexpected content after </ui-card>";
    pos = code.indexOf("<", end.lastIndex);
    if (pos < 0) return `Missing </${stack.at(-1)}>`;
  }
  return "Expected one <ui-card>";
}

export const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
export function byteText(limit: number) {
  return z.string().trim().min(1).refine(v => utf8Bytes(v) <= limit, "Text exceeds " + limit + " UTF-8 bytes")
    .describe("Nonempty text, up to " + limit + " UTF-8 bytes.");
}

const draftBody = z.string().min(1).max(8192).refine(s => !!s.trim() && !/[\r\x00]/.test(s) && utf8Bytes(s) <= 8192,
  "Use nonempty LF text up to 8192 UTF-8 bytes.");
// Keep Unicode escapes out of MCP schema patterns. Go clients reject them during tools/list.
const heading = z.string().trim().min(1).max(256).refine(s => !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s),
  "Draft headings cannot contain control or bidirectional formatting characters.");
export const Draft = z.strictObject({
  type: z.literal("draft"), channel: heading, recipient: heading, subject: heading.optional(), body: draftBody,
  reply_to: z.strictObject({ from: heading, snippet: byteText(1024), at: heading.optional() }).optional(),
  paste_only: z.boolean().optional().describe("Offer a copyable message without a Send action."),
});
export type Draft = z.infer<typeof Draft>;
const id = z.string().regex(/^msg_[1-9]\d*$/);
export const DraftRequest = z.discriminatedUnion("action", [
  z.strictObject({ id, action: z.literal("read") }),
  z.strictObject({ id, action: z.literal("send"), body: draftBody, subject: heading.or(z.literal("")).optional() }),
  z.strictObject({ id, action: z.literal("cancel") }),
]);
export type DraftRequest = z.infer<typeof DraftRequest>;
export const DraftResult = z.strictObject({ message_id: id, status: z.enum(["sent", "failed"]) });
export type DraftView = Draft & {
  owner: string;
  status: "open" | "submitted" | "cancelled";
  canEditSubject?: boolean;
  /** The owner's report for this submission. The Hub never infers external delivery. */
  delivery_status?: "sending" | z.infer<typeof DraftResult>["status"];
};

const RenderedWidget = z.strictObject({
  type: z.enum(["ui-card", "visualize"]),
  widget_code: byteText(64 * 1024),
}).superRefine((w, ctx) => {
  const error = w.type === "ui-card" && cardError(w.widget_code);
  if (error) ctx.addIssue({ code: "custom", path: ["widget_code"], message: error });
});

// Keep the published tool schema flat for engines without union support.
export const Widget = z.strictObject({
  ...Draft.partial().shape, type: z.enum(["ui-card", "visualize", "draft"]),
  widget_code: byteText(64 * 1024).optional(),
}).superRefine((w, ctx) => {
  const result = (w.type === "draft" ? Draft : RenderedWidget).safeParse(w);
  if (!result.success) {
    for (const issue of result.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  }
});
export type Widget = z.infer<typeof Widget>;

export const LastMessage = z.boolean().optional().describe("Set true on the final reply to close the turn after parallel calls finish.");

export const PostWidget = z.strictObject({
  last_message: LastMessage,
  text: byteText(1024),
  widget: Widget,
  notify: z.boolean().optional(),
});
export type PostWidget = z.infer<typeof PostWidget>;

// Keep the serialized JSON bounded before parsing nested values.
export const ArtifactStateRequest = z.strictObject({
  session: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/),
  path: z.string().max(512).regex(/\.html?$/i).refine(path =>
    path.split("/").every(part => part.trim() === part && !!part && part !== "." && part !== ".." &&
      !/[\\:%?#\x00-\x1f\x7f]/.test(part))),
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
  json: z.string().refine(s => utf8Bytes(s) <= 16384).optional(),
});
export type ArtifactStateRequest = z.infer<typeof ArtifactStateRequest>;
