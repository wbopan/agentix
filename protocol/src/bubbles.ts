import { MAX_BUBBLES } from "./messaging";

const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const LIST_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const HEADING_RE = /^[ \t]*#{1,6}[ \t]+/;
const TABLE_LINE_RE = /^[ \t]*\|.*\|[ \t]*$/;
const QUOTE_LINE_RE = /^[ \t]*>/;

// The same ID count can describe different boundaries when the last bubble is capped.
// Mark multi-bubble sends containing lists so replay can still target edits in old transcripts.
const LIST_NOTE = ", lists grouped";

export function bubbleCountNote(text: string, count: number): string {
  if (count <= 1) return "";
  const hasList = text.split(/[\r\n]/).some(line => LIST_LINE_RE.test(line.trimStart()));
  return ` (${count} bubbles${hasList ? LIST_NOTE : ""})`;
}

function isHeading(block: string): boolean {
  return !block.includes("\n") && HEADING_RE.test(block);
}

function isStructured(block: string): boolean {
  return FENCE_RE.test(block) || TABLE_LINE_RE.test(block.split("\n", 1)[0]) || QUOTE_LINE_RE.test(block);
}

/** A receipt fixes both the original cap and the list rule for a completed send. */
export function splitMessageBubbles(
  rawText: string, hasCard = false, limit = MAX_BUBBLES, receipt?: string,
): string[] {
  const text = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!text) return [];
  if (hasCard || limit === 1) return [text];

  // Split on blank lines outside fenced code blocks. Keep indentation for nested lists.
  const rawBlocks: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const fm = FENCE_RE.exec(line);
    if (fm) {
      const mark = fm[1];
      if (fence === null) {
        fence = mark;
      } else if (line.trimStart().startsWith(fence) && line.trimStart().slice(fence.length).trim() === "") {
        fence = null;
      }
      cur.push(line);
      continue;
    }
    if (fence === null && line.trim() === "") {
      if (cur.length) {
        rawBlocks.push(cur.join("\n").trimEnd());
        cur = [];
      }
      continue;
    }
    cur.push(line);
  }
  if (cur.length) rawBlocks.push(cur.join("\n").trimEnd());
  if (rawBlocks.length <= 1) return rawBlocks;

  const legacy = receipt !== undefined && !receipt.includes(LIST_NOTE);
  const merged: string[] = [];
  for (const [i, raw] of rawBlocks.entries()) {
    const block = raw.trimStart();
    // Old sends classified the entire accumulated bubble by its first line.
    // New sends compare adjacent blocks, so a list only absorbs one closing paragraph.
    const last = merged.length - 1;
    const prev = legacy ? merged[last] : rawBlocks[i - 1]?.trimStart();
    if (prev && (
      isHeading(merged[last]) ||
      (LIST_LINE_RE.test(block) && !isStructured(prev) && (!legacy || !LIST_LINE_RE.test(prev))) ||
      (!legacy && LIST_LINE_RE.test(prev) && !isStructured(block) && !isHeading(block))
    )) {
      const nested = !legacy && LIST_LINE_RE.test(prev) && LIST_LINE_RE.test(block);
      merged[last] += `\n\n${nested ? raw : block}`;
    } else {
      merged.push(block);
    }
  }

  if (merged.length > limit) {
    return [...merged.slice(0, limit - 1), merged.slice(limit - 1).join("\n\n")];
  }
  return merged;
}
