// Explicit messaging text: multi-bubble splitting, hidden wrapper blocks, and Reply Gate prompts. What the messaging
// tools accept (cards, attachments, reply chips) is defined in @agentix/protocol.

export { splitMessageBubbles } from "@agentix/protocol";

/** Wraps a silent idle-recycle handoff for a user message so the model receives it while UIs strip it cleanly. */
export function wrapHandoff(text: string): string {
  const safe = text.replace(/<\/agentix-handoff>/gi, "<\\/agentix-handoff>");
  return `<agentix-handoff>\n${safe}\n</agentix-handoff>`;
}

/** Strips hidden runner/system wrapper blocks (leading `<agentix-handoff>`, plus `<sent-at>`, `<voice-recording>`,
 *  `<agentix-reminder>`). Generic `<system-reminder>` text pasted by the user is intentionally preserved. */
const LEADING_HANDOFF_RE = /^\s*<agentix-handoff>[\s\S]*?<\/agentix-handoff>\s*/;
const HIDDEN_TAG_RE = /\s*<(voice-recording|sent-at|agentix-reminder|memory_updates)>[\s\S]*?<\/\1>\s*/g;
export function stripHiddenBlocks(text: string): string {
  if (!text) return "";
  let out = text;
  if (out.includes("<agentix-handoff>")) {
    out = out.replace(LEADING_HANDOFF_RE, "");
  }
  if (!out.includes("<sent-at>") && !out.includes("<voice-recording>") && !out.includes("<memory_updates>") && !out.includes("<agentix-reminder>")) {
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
  const why = kind === "reply_errored"
    ? `Your last reply tool returned an error (${lastError || "failed"}). That reply did not reach ${personName}.`
    : kind === "interim_sent"
      ? "You sent an interim send_message, request_decision or post_widget without last_message=true."
      : `Your turn ended without a closing reply. Plain text is not delivered to ${personName}.`;
  return `[agentix] [System check] ${why} If a reply is still needed, use send_message(last_message=true), request_decision(last_message=true) or post_widget(last_message=true). If you already gave the complete answer or no reply is needed, call no_reply_needed to avoid a duplicate.`;
}
