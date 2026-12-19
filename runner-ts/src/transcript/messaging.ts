// Explicit user-facing messaging helpers for the runner (parity with hub/src/messages.ts and runner/messaging.py).
// Normalizes send_message, update_message, and no_reply_needed MCP tool calls into the structured tool.msg wire shape
// rendered by the Agentix app, formats per-message <sent-at> and <agentix-reminder> wrappers, and extracts previews.

export const MAX_BUBBLES = 4;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const LIST_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const HEADING_RE = /^[ \t]*#{1,6}[ \t]+/;
const TABLE_LINE_RE = /^[ \t]*\|.*\|[ \t]*$/;
const QUOTE_LINE_RE = /^[ \t]*>/;
const SUGGESTED_BAD_RE = /[\r\n<`]|&amp;|\]\(/;
const MSG_ID_RE = /\bmsg_\d+\b/g;
const DEVICE_SAFE_RE = /[^A-Za-z0-9 _-]/g;
const POST_REF_RE = /^[a-z0-9][a-z0-9-]*#\d+$/i;

export const USER_MESSAGE_REMINDER =
  "<agentix-reminder>" +
  "Plain text is not delivered to the user; only send_message reaches them. " +
  "For a quick lookup, answer directly with send_message(last_message=true). " +
  "When entering multi-step or longer work, call send_message (without last_message=true) in parallel with your first batch of tools, " +
  "then close your turn with send_message(last_message=true) or no_reply_needed." +
  "</agentix-reminder>";

export interface AttachedOutput {
  kind: "file" | "link";
  ref: string;
  title?: string;
}

export interface UserMessagePayload {
  ids: string[];
  head_id: string;
  bubbles: string[];
  referenced_agent_ids: string[];
  suggested_replies: string[];
  attached_outputs: AttachedOutput[];
  last_message: boolean;
  notify: boolean;
  card?: Record<string, unknown>;
  card_design?: Record<string, unknown>;
}

export interface UpdateMessagePayload {
  message_id: string;
  text?: string;
  card?: Record<string, unknown>;
  card_design?: Record<string, unknown>;
}

export interface NoReplyPayload {
  reason: string;
  note?: string;
}

function isDict(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isListBlock(block: string): boolean {
  const lines = block.split("\n").filter((l) => l.trim());
  return lines.length > 0 && LIST_LINE_RE.test(lines[0]);
}

function isHeadingBlock(block: string): boolean {
  const lines = block.split("\n").filter((l) => l.trim());
  return lines.length === 1 && HEADING_RE.test(lines[0]);
}

function isStructuredBlock(block: string): boolean {
  const lines = block.split("\n").filter((l) => l.trim());
  if (!lines.length) return false;
  const first = lines[0];
  return FENCE_RE.test(first) || TABLE_LINE_RE.test(first) || QUOTE_LINE_RE.test(first);
}

/** Split a Markdown reply into conversational bubbles (exact parity with hub/src/messages.ts). */
export function splitMessageBubbles(rawText: unknown, hasCard = false): string[] {
  if (typeof rawText !== "string") return [];
  const text = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!text) return [];
  if (hasCard) return [text];

  const rawBlocks: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const fm = FENCE_RE.exec(line);
    if (fm) {
      const mark = fm[1];
      if (fence === null) {
        fence = mark[0].repeat(mark.length);
      } else {
        const trimmedStart = line.trimStart();
        if (trimmedStart.startsWith(fence) && trimmedStart.slice(fence.length).trim() === "") {
          fence = null;
        }
      }
      cur.push(line);
      continue;
    }
    if (fence === null && line.trim() === "") {
      if (cur.length) {
        rawBlocks.push(cur.join("\n").trim());
        cur = [];
      }
      continue;
    }
    cur.push(line);
  }
  if (cur.length) rawBlocks.push(cur.join("\n").trim());
  if (rawBlocks.length <= 1) return rawBlocks;

  const merged: string[] = [];
  for (const block of rawBlocks) {
    if (merged.length) {
      const prev = merged[merged.length - 1];
      if (isHeadingBlock(prev)) {
        merged[merged.length - 1] = `${prev}\n\n${block}`;
        continue;
      }
      if (isListBlock(block) && !isListBlock(prev) && !isStructuredBlock(prev)) {
        merged[merged.length - 1] = `${prev}\n\n${block}`;
        continue;
      }
    }
    merged.push(block);
  }

  if (merged.length > MAX_BUBBLES) {
    return [...merged.slice(0, MAX_BUBBLES - 1), merged.slice(MAX_BUBBLES - 1).join("\n\n")];
  }
  return merged;
}

export function normalizeReferencedAgentIds(
  raw: unknown,
  resolveAgent?: ((ref: string) => string | null | undefined) | null,
): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const rawS = String(item ?? "").trim();
    if (!rawS) continue;
    const resolved = typeof resolveAgent === "function" ? resolveAgent(rawS) : null;
    const s = String(resolved || rawS).trim().replace(/^@+/, "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 3) break;
  }
  return out;
}

export function validateSuggestedReplies(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || s.length > 24) continue;
    if (SUGGESTED_BAD_RE.test(s)) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 3) break;
  }
  return out;
}

export function normalizeAttachedOutputs(raw: unknown): AttachedOutput[] {
  if (!Array.isArray(raw)) return [];
  const out: AttachedOutput[] = [];
  for (const entry of raw) {
    if (!isDict(entry)) continue;
    const kind = String(entry.kind ?? "").trim();
    const ref = String(entry.ref ?? "").trim();
    if ((kind !== "file" && kind !== "link") || !ref || ref.length > 2048) continue;
    if (kind === "link" && !/^https?:\/\//i.test(ref)) continue;
    if (kind === "file" && !(ref.startsWith("/") || ref.startsWith("~/"))) continue;
    const row: AttachedOutput = { kind, ref };
    if (typeof entry.title === "string" && entry.title.trim()) {
      row.title = entry.title.trim().slice(0, 120);
    }
    out.push(row);
    if (out.length >= 6) break;
  }
  return out;
}

export function parseSendMessageIds(output: unknown): string[] {
  if (typeof output !== "string" || !output) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const m of output.matchAll(MSG_ID_RE)) {
    const id = m[0];
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function buildUserMessagePayload(
  args: unknown,
  output = "",
  resolveAgent?: ((ref: string) => string | null | undefined) | null,
): UserMessagePayload {
  const a = isDict(args) ? args : {};
  const card = isDict(a.card) && Array.isArray(a.card.blocks) ? a.card : null;
  const cardDesign = isDict(a.card_design) ? a.card_design : null;
  const bubbles = splitMessageBubbles(a.text ?? "", Boolean(card));
  const ids = parseSendMessageIds(output);
  const payload: UserMessagePayload = {
    ids,
    head_id: ids[0] ?? "",
    bubbles,
    referenced_agent_ids: normalizeReferencedAgentIds(a.referenced_agent_ids, resolveAgent),
    suggested_replies: validateSuggestedReplies(a.suggested_replies),
    attached_outputs: normalizeAttachedOutputs(a.attached_outputs),
    last_message: Boolean(a.last_message),
    notify: a.notify !== false,
  };
  if (card !== null) payload.card = card;
  if (cardDesign !== null) payload.card_design = cardDesign;
  return payload;
}

export function buildUpdateMessagePayload(args: unknown): UpdateMessagePayload {
  const a = isDict(args) ? args : {};
  const payload: UpdateMessagePayload = { message_id: String(a.message_id ?? "").trim() };
  if (typeof a.text === "string") payload.text = a.text;
  if (isDict(a.card) && Array.isArray(a.card.blocks)) payload.card = a.card;
  if (isDict(a.card_design)) payload.card_design = a.card_design;
  return payload;
}

export function buildNoReplyPayload(args: unknown): NoReplyPayload {
  const a = isDict(args) ? args : {};
  const payload: NoReplyPayload = { reason: String(a.reason ?? "").trim() };
  if (typeof a.note === "string" && a.note.trim()) {
    payload.note = a.note.trim().slice(0, 240);
  }
  return payload;
}

export function isUserMessageItem(item: unknown, includeFailed = false): boolean {
  if (!isDict(item) || item.kind !== "tool") return false;
  const tool = item.tool;
  if (!isDict(tool) || tool.name !== "user_message") return false;
  if (!includeFailed && tool.status !== "done") return false;
  return true;
}

export function isNoReplyItem(item: unknown, includeFailed = false): boolean {
  if (!isDict(item) || item.kind !== "tool") return false;
  const tool = item.tool;
  if (!isDict(tool) || tool.name !== "no_reply_needed") return false;
  if (!includeFailed && tool.status !== "done") return false;
  return true;
}

export function isUpdateMessageItem(item: unknown, includeFailed = false): boolean {
  if (!isDict(item) || item.kind !== "tool") return false;
  const tool = item.tool;
  if (!isDict(tool) || tool.name !== "update_message") return false;
  if (!includeFailed && tool.status !== "done") return false;
  return true;
}

export function isExplicitMessagingItem(item: unknown, includeFailed = true): boolean {
  return (
    isUserMessageItem(item, includeFailed) ||
    isNoReplyItem(item, includeFailed) ||
    isUpdateMessageItem(item, includeFailed)
  );
}

export function isTerminalMessagingItem(item: unknown): boolean {
  if (isNoReplyItem(item)) return true;
  if (isUserMessageItem(item)) {
    const tool = (item as Record<string, unknown>).tool;
    const msg = isDict(tool) ? tool.msg : null;
    return isDict(msg) && Boolean(msg.last_message);
  }
  return false;
}

export function userMessageNotify(item: unknown): boolean {
  const tool = isDict(item) ? item.tool : null;
  const msg = isDict(tool) ? tool.msg : null;
  if (isDict(msg)) return msg.notify !== false;
  return true;
}

export function userMessageText(item: unknown): string {
  const tool = isDict(item) ? item.tool : null;
  const msg = isDict(tool) ? tool.msg : null;
  if (!isDict(msg)) return "";
  if (Array.isArray(msg.bubbles)) {
    const parts = msg.bubbles.filter((b): b is string => typeof b === "string" && b.trim().length > 0).map((b) => b.trim());
    if (parts.length) return parts.join("\n\n");
  }
  if (isDict(msg.card) && Array.isArray(msg.card.blocks)) {
    for (const b of msg.card.blocks) {
      if (isDict(b) && (b.type === "header" || b.type === "section") && typeof b.text === "string" && b.text.trim()) {
        return b.text.trim();
      }
    }
  }
  return "";
}

export function normalizeDeviceLabel(device: unknown): string {
  if (typeof device !== "string") return "";
  const cleaned = device.replace(DEVICE_SAFE_RE, "").trim();
  if (!cleaned) return "";
  const low = cleaned.toLowerCase();
  if (low === "iphone") return "iPhone";
  if (low === "ipad") return "iPad";
  if (low === "mac" || low === "macos" || low === "catalyst" || low === "macbook") return "Mac";
  if (low === "web" || low === "browser") return "Web";
  return cleaned.slice(0, 24);
}

const LEADING_HANDOFF_RE = /^\s*<agentix-handoff>[\s\S]*?<\/agentix-handoff>\s*/;
const SENT_AT_MESSAGE_ID_RE = /<sent-at>[^<]*\bmessage_id:\s*([a-z0-9][a-z0-9-]*#\d+)\s*<\/sent-at>/gi;

export function normalizePostRef(ref: unknown): string {
  const mid = String(ref ?? "").trim();
  return mid && POST_REF_RE.test(mid) ? mid.toLowerCase() : "";
}

export function extractSentAtMessageId(text: unknown): string {
  if (typeof text !== "string" || !text || !text.includes("<sent-at>")) return "";
  const body = text.includes("<agentix-handoff>") ? text.replace(LEADING_HANDOFF_RE, "") : text;
  let last = "";
  for (const m of body.matchAll(SENT_AT_MESSAGE_ID_RE)) last = m[1].toLowerCase();
  return last;
}

export function formatSentAt(ts: number, tzName = "Asia/Shanghai", device = "", messageId = ""): string {
  const d = new Date(ts * 1000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tzName,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  let stamp = `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")} (${tzName})`;
  const dev = normalizeDeviceLabel(device);
  if (dev) stamp = `${stamp}, ${dev}`;
  const mid = normalizePostRef(messageId);
  if (mid) stamp = `${stamp}, message_id: ${mid}`;
  return `<sent-at>${stamp}</sent-at>`;
}
