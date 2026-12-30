// Explicit messaging text: multi-bubble splitting, hidden wrapper blocks, and Reply Gate prompts. What the messaging
// tools accept (cards, attachments, reply chips) is defined in @agentix/protocol.

import { MAX_BUBBLES } from "@agentix/protocol";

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
 * - Capped at the board limit (default 4); trailing blocks merge into the last bubble.
 */
export function splitMessageBubbles(rawText: string, hasCard = false, limit = MAX_BUBBLES): string[] {
  const text = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!text) return [];
  if (hasCard || limit === 1) return [text];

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
  if (merged.length > limit) {
    const head = merged.slice(0, limit - 1);
    const tail = merged.slice(limit - 1).join("\n\n");
    return [...head, tail];
  }
  return merged;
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
