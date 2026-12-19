// Structured user-facing messaging helpers: multi-bubble splitting, schema validation, and Reply Gate prompts.
// Replicates Claude Duet / Projects explicit messaging (`send_message`, `no_reply_needed`, `update_message`).

export const NO_REPLY_REASONS = [
  "nothing_to_add",
  "duplicate",
  "user_requested_silence",
  "not_for_me",
  "holding_updates",
  "other",
] as const;

export type NoReplyReason = (typeof NO_REPLY_REASONS)[number];

export interface AttachedOutput {
  kind: "file" | "link";
  ref: string;
  title?: string;
}

export interface CardButton {
  type: "button";
  id: string;
  label: string;
  done_label?: string;
  style?: "default" | "primary" | "danger";
}

export interface CardPayload {
  blocks: Record<string, unknown>[];
  source?: string;
}

const CARD_BLOCK_TYPES = new Set([
  "header",
  "section",
  "fields",
  "columns",
  "table",
  "progress",
  "route",
  "time",
  "context",
  "divider",
  "actions",
]);

const BUTTON_STYLES = new Set(["default", "primary", "danger"]);
const BADGE_TONES = new Set(["neutral", "positive", "negative", "attention"]);
const MAX_BUBBLES = 4;

const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const LIST_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const HEADING_RE = /^[ \t]*#{1,6}[ \t]+/;
const TABLE_LINE_RE = /^[ \t]*\|.*\|[ \t]*$/;
const QUOTE_LINE_RE = /^[ \t]*>/;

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
  return FENCE_RE.test(lines[0]) || TABLE_LINE_RE.test(lines[0]) || QUOTE_LINE_RE.test(lines[0]);
}

/**
 * Splits a Markdown reply into conversational bubbles following Claude Duet's verified rules:
 * - Blank lines separate bubbles.
 * - Fenced code blocks, tables, and blockquotes stay intact.
 * - A lead-in paragraph followed by a blank line and a list stays in the SAME bubble.
 * - A heading stays attached to the block immediately after it.
 * - Content with a card stays as a single bubble.
 * - Capped at MAX_BUBBLES (4); trailing blocks merge into the last bubble.
 */
export function splitMessageBubbles(rawText: string, hasCard = false): string[] {
  const text = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!text) return [];
  if (hasCard) return [text];

  // Phase 1: split into raw blocks on blank lines outside fenced code blocks.
  const rawBlocks: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const fm = FENCE_RE.exec(line);
    if (fm) {
      const mark = fm[1];
      if (fence === null) {
        fence = mark[0].repeat(mark.length);
      } else if (line.trimStart().startsWith(fence) && line.trimStart().slice(fence.length).trim() === "") {
        fence = null;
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

  // Phase 2: merge lead-in + list, and heading + following block.
  const merged: string[] = [];
  for (const block of rawBlocks) {
    if (merged.length > 0) {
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

  // Phase 3: cap at MAX_BUBBLES so long multi-section responses don't shatter into spam.
  if (merged.length > MAX_BUBBLES) {
    const head = merged.slice(0, MAX_BUBBLES - 1);
    const tail = merged.slice(MAX_BUBBLES - 1).join("\n\n");
    return [...head, tail];
  }
  return merged;
}

/** Validates and filters suggested_replies (1..3 plain single-line strings <= 24 chars). Invalid items are dropped individually. */
export function validateSuggestedReplies(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || s.length > 24) continue;
    if (/[\r\n<`]|&amp;|\]\(/.test(s)) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 3) break;
  }
  return out;
}

const MAX_ATTACHED_OUTPUTS = 6;
const MAX_CARD_BYTES = 32 * 1024;
const CARD_DESIGN_KEYS = new Set(["theme", "accent", "layout"]);

/** Validates attached_outputs array ({ kind: "file" | "link", ref, title? }). Throws via `refuse` on malformed entries. */
export function validateAttachedOutputs(raw: unknown, refuse: (msg: string) => never): AttachedOutput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) refuse("attached_outputs must be an array");
  if (raw.length > MAX_ATTACHED_OUTPUTS) refuse(`attached_outputs allows at most ${MAX_ATTACHED_OUTPUTS} items`);
  const out: AttachedOutput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") refuse("each attached_outputs entry must be an object");
    const e = entry as Record<string, unknown>;
    const kind = String(e.kind ?? "").trim();
    if (kind !== "file" && kind !== "link") refuse(`attached_outputs.kind must be "file" or "link" (got "${kind}")`);
    const ref = String(e.ref ?? "").trim();
    if (!ref || ref.length > 2048) refuse("attached_outputs.ref must be 1..2048 characters");
    if (kind === "link" && !/^https?:\/\//i.test(ref)) refuse("attached_outputs link ref must be an http(s) URL");
    if (kind === "file" && !ref.startsWith("/") && !ref.startsWith("~/")) {
      refuse("attached_outputs file ref must be an absolute path or ~/ path");
    }
    const title = typeof e.title === "string" && e.title.trim() ? e.title.trim().slice(0, 120) : undefined;
    out.push(title ? { kind, ref, title } : { kind, ref });
  }
  return out;
}

/** Validates a Block-kit interactive card payload (matching Claude Duet's block constraints). */
export function validateCard(raw: unknown, refuse: (msg: string) => never): CardPayload | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) refuse("card must be an object");
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.blocks) || obj.blocks.length === 0) refuse("card.blocks must be a non-empty array");
  if (obj.blocks.length > 12) refuse("card.blocks allows at most 12 blocks");

  let totalButtons = 0;
  let primaryButtons = 0;
  let tableCount = 0;
  const seenActionIds = new Set<string>();

  for (const b of obj.blocks) {
    if (!b || typeof b !== "object" || Array.isArray(b)) refuse("each card block must be an object");
    const block = b as Record<string, unknown>;
    const type = String(block.type ?? "").trim();
    if (!CARD_BLOCK_TYPES.has(type)) refuse(`unsupported card block type "${type}"`);

    if (type === "header") {
      const t = String(block.text ?? "").trim();
      if (!t || t.length > 80) refuse("card header.text must be 1..80 characters");
    } else if (type === "section") {
      const t = String(block.text ?? "").trim();
      if (!t || t.length > 5000) refuse("card section.text must be 1..5000 characters");
    } else if (type === "context") {
      const t = String(block.text ?? "").trim();
      if (!t || t.length > 200) refuse("card context.text must be 1..200 characters");
    } else if (type === "fields") {
      if (!Array.isArray(block.fields) || block.fields.length === 0 || block.fields.length > 10) {
        refuse("card fields.fields must have 1..10 items");
      }
      for (const f of block.fields) {
        if (!f || typeof f !== "object" || Array.isArray(f)) refuse("each card field must be an object");
        const fld = f as Record<string, unknown>;
        const label = String(fld.label ?? "").trim();
        const value = String(fld.value ?? "").trim();
        if (!label || label.length > 80) refuse("card field.label must be 1..80 characters");
        if (!value || value.length > 240) refuse("card field.value must be 1..240 characters");
      }
    } else if (type === "columns") {
      if (!Array.isArray(block.columns) || block.columns.length < 2 || block.columns.length > 3) {
        refuse("card columns.columns must have 2..3 items");
      }
      for (const c of block.columns) {
        if (!c || typeof c !== "object" || Array.isArray(c)) refuse("each card column must be an object");
        const col = c as Record<string, unknown>;
        const label = String(col.label ?? "").trim();
        const value = String(col.value ?? "").trim();
        if (!label || label.length > 60) refuse("card column.label must be 1..60 characters");
        if (!value || value.length > 120) refuse("card column.value must be 1..120 characters");
        if (col.caption !== undefined && String(col.caption).trim().length > 120) {
          refuse("card column.caption must be at most 120 characters");
        }
      }
    } else if (type === "table") {
      tableCount += 1;
      if (tableCount > 1) refuse("card allows at most 1 table block");
      if (!Array.isArray(block.headers) || block.headers.length === 0 || block.headers.length > 5) {
        refuse("card table.headers must have 1..5 columns");
      }
      for (const h of block.headers) {
        const hs = String(h ?? "").trim();
        if (!hs || hs.length > 60) refuse("card table header must be 1..60 characters");
      }
      if (!Array.isArray(block.rows) || block.rows.length > 10) {
        refuse("card table.rows allows at most 10 rows");
      }
      for (const row of block.rows) {
        if (!Array.isArray(row) || row.length > block.headers.length) {
          refuse("card table row must be an array matching headers");
        }
        for (const cell of row) {
          if (String(cell ?? "").length > 200) refuse("card table cell must be at most 200 characters");
        }
      }
    } else if (type === "progress") {
      if (typeof block.value !== "number" || !Number.isFinite(block.value) || block.value < 0) {
        refuse("card progress.value must be a non-negative finite number");
      }
      if (block.max !== undefined && (typeof block.max !== "number" || !Number.isFinite(block.max) || block.max <= 0)) {
        refuse("card progress.max must be a positive finite number");
      }
      if (block.label !== undefined && String(block.label).trim().length > 120) {
        refuse("card progress.label must be at most 120 characters");
      }
    } else if (type === "route") {
      if (!Array.isArray(block.legs) || block.legs.length === 0 || block.legs.length > 4) {
        refuse("card route.legs must have 1..4 items");
      }
      for (const l of block.legs) {
        if (!l || typeof l !== "object" || Array.isArray(l)) refuse("each card route leg must be an object");
        const leg = l as Record<string, unknown>;
        const from = String(leg.from ?? "").trim();
        const to = String(leg.to ?? "").trim();
        if (!from || from.length > 80 || !to || to.length > 80) {
          refuse("card route leg requires from and to (1..80 characters each)");
        }
        if (leg.meta !== undefined && String(leg.meta).trim().length > 120) {
          refuse("card route leg.meta must be at most 120 characters");
        }
      }
    } else if (type === "time") {
      if (block.timestamp === undefined && (typeof block.iso !== "string" || !block.iso.trim())) {
        refuse("card time requires timestamp (Unix ms/s) or iso string");
      }
      if (block.timestamp !== undefined && (typeof block.timestamp !== "number" || !Number.isFinite(block.timestamp))) {
        refuse("card time.timestamp must be a finite number");
      }
    } else if (type === "actions") {
      if (!Array.isArray(block.elements) || block.elements.length === 0) {
        refuse("card actions.elements must be a non-empty array");
      }
      for (const el of block.elements) {
        if (!el || typeof el !== "object") refuse("each card action element must be an object");
        const btn = el as Record<string, unknown>;
        if (btn.type !== undefined && btn.type !== "button") refuse("card actions only support type \"button\"");
        const id = String(btn.id ?? "").trim();
        const label = String(btn.label ?? "").trim();
        if (!id || id.length > 40) refuse("card button.id must be 1..40 characters");
        if (seenActionIds.has(id)) refuse(`duplicate card button.id "${id}"`);
        seenActionIds.add(id);
        if (!label || label.length > 30) refuse("card button.label must be 1..30 characters");
        if (btn.done_label !== undefined && String(btn.done_label).trim().length > 30) {
          refuse("card button.done_label must be at most 30 characters");
        }
        const style = btn.style === undefined ? "default" : String(btn.style);
        if (!BUTTON_STYLES.has(style)) refuse(`card button.style must be default, primary or danger (got "${style}")`);
        totalButtons += 1;
        if (style === "primary") primaryButtons += 1;
      }
    }
    if (block.accessory && typeof block.accessory === "object") {
      const acc = block.accessory as Record<string, unknown>;
      if (acc.type === "badge") {
        if (acc.tone !== undefined && !BADGE_TONES.has(String(acc.tone))) {
          refuse(`card badge.tone must be neutral, positive, negative or attention`);
        }
      }
    }
  }
  if (totalButtons > 4) refuse("card allows at most 4 buttons total");
  if (primaryButtons > 1) refuse("card allows at most 1 primary button");

  const out: CardPayload = { blocks: obj.blocks as Record<string, unknown>[] };
  if (typeof obj.source === "string" && obj.source.trim()) {
    const src = obj.source.trim();
    if (src.length > 80) refuse("card.source must be at most 80 characters");
    out.source = src;
  }
  return out;
}

export function validateCardDesign(raw: unknown, refuse: (msg: string) => never): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) refuse("card_design must be an object");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!CARD_DESIGN_KEYS.has(k)) refuse(`card_design does not accept ${k}`);
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (!s || s.length > 40) refuse(`card_design.${k} must be 1..40 characters`);
    out[k] = s;
  }
  return out;
}

/** Enforces a 32 KB serialized UTF-8 ceiling on card + card_design so slim transcripts stay bounded. */
export function validateCardBudget(
  card: CardPayload | undefined,
  cardDesign: Record<string, unknown> | undefined,
  refuse: (msg: string) => never,
): void {
  if (!card && !cardDesign) return;
  const total = new TextEncoder().encode(JSON.stringify({ card: card ?? null, card_design: cardDesign ?? null })).length;
  if (total > MAX_CARD_BYTES) refuse(`card and card_design combined must be at most ${MAX_CARD_BYTES} bytes`);
}

/** Wraps a silent idle-recycle handoff for a user message so the model receives it while UIs strip it cleanly. */
export function wrapHandoff(text: string): string {
  const safe = text.replace(/<\/agentix-handoff>/gi, "<\\/agentix-handoff>");
  return `<agentix-handoff>\n${safe}\n</agentix-handoff>`;
}

/** Strips hidden runner/system wrapper blocks (leading `<agentix-handoff>`, plus `<sent-at>`, `<voice-recording>`,
 *  `<agentix-reminder>`). Generic `<system-reminder>` text pasted by the user is intentionally preserved. */
const LEADING_HANDOFF_RE = /^\s*<agentix-handoff>[\s\S]*?<\/agentix-handoff>\s*/;
const HIDDEN_TAG_RE = /\s*<(voice-recording|sent-at|agentix-reminder)>[\s\S]*?<\/\1>\s*/g;
export function stripHiddenBlocks(text: string): string {
  if (!text) return "";
  let out = text;
  if (out.includes("<agentix-handoff>")) {
    out = out.replace(LEADING_HANDOFF_RE, "");
  }
  if (!out.includes("<sent-at>") && !out.includes("<voice-recording>") && !out.includes("<agentix-reminder>")) {
    return out.trim();
  }
  return out.replace(HIDDEN_TAG_RE, "\n\n").trim();
}

const SENT_AT_MESSAGE_ID_RE = /<sent-at>[^<]*\bmessage_id:\s*([a-z0-9][a-z0-9-]*#\d+)\s*<\/sent-at>/gi;

/** Extracts the pre-recorded `channel#seq` message ID embedded inside `<sent-at>`, if present.
 *  Ignores any leading `<agentix-handoff>` wrapper and returns the last match (the runner-appended tag). */
export function extractSentAtMessageId(text: string): string {
  if (!text || !text.includes("<sent-at>")) return "";
  const body = text.includes("<agentix-handoff>") ? text.replace(LEADING_HANDOFF_RE, "") : text;
  let last = "";
  SENT_AT_MESSAGE_ID_RE.lastIndex = 0;
  for (let m = SENT_AT_MESSAGE_ID_RE.exec(body); m; m = SENT_AT_MESSAGE_ID_RE.exec(body)) {
    last = m[1].toLowerCase();
  }
  return last;
}

/** Builds the Reply Gate bounce prompt when an agent ends a turn without closing it cleanly. */
export function buildReplyGateBounce(
  kind: "silent_turn" | "interim_sent" | "reply_errored",
  personName: string,
  lastError = "",
): string {
  if (kind === "reply_errored") {
    return `[agentix] [System check] Your send_message call this turn returned an error (${lastError || "failed"}), so it did not reach ${personName}. Call send_message(last_message=true) again with what ${personName} should see, or call no_reply_needed if no message is warranted.`;
  }
  if (kind === "interim_sent") {
    return `[agentix] [System check] You sent an interim send_message earlier in this turn without last_message=true, and then stopped. Plain text outside send_message is not delivered to ${personName}.\n1. If your earlier send_message already gave the complete answer, call no_reply_needed now and do not duplicate it.\n2. Otherwise, call send_message(last_message=true) now with your final reply, or call no_reply_needed with a brief reason if nothing further is needed.`;
  }
  return `[agentix] [System check] Your last turn ended without calling send_message(last_message=true) or no_reply_needed, so nothing you wrote in plain text was delivered to ${personName}.\n1. Check whether you already sent a message to ${personName} for the latest request in this turn. If yes, call no_reply_needed now and do not send a duplicate.\n2. Otherwise, call send_message(last_message=true) now to deliver your reply, or call no_reply_needed with a brief reason if ${personName} does not need a message.`;
}
