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
  const rawBlocks: { raw: string; endsInList: boolean }[] = [];
  let endsInList = false;
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const fm = FENCE_RE.exec(line);
    if (fm) {
      endsInList = false;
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
        rawBlocks.push({ raw: cur.join("\n").trimEnd(), endsInList });
        cur = [];
      }
      continue;
    }
    // A lead-in and the first list item may share a block. Indented paragraphs
    // after a blank line continue the list, but a top-level paragraph ends it.
    if (fence === null) {
      if (!cur.length && !/^[ \t]/.test(line)) endsInList = false;
      if (LIST_LINE_RE.test(line.trimStart())) endsInList = true;
      else if (HEADING_RE.test(line) || TABLE_LINE_RE.test(line) || QUOTE_LINE_RE.test(line)) endsInList = false;
    }
    cur.push(line);
  }
  if (cur.length) rawBlocks.push({ raw: cur.join("\n").trimEnd(), endsInList });
  if (rawBlocks.length <= 1) return [text];

  const legacy = receipt !== undefined && !receipt.includes(LIST_NOTE);
  const merged: string[] = [];
  for (const [i, { raw }] of rawBlocks.entries()) {
    const block = raw.trimStart();
    // Old sends classified the entire accumulated bubble by its first line.
    // New sends compare adjacent blocks, so a list only absorbs one closing paragraph.
    const last = merged.length - 1;
    const previous = rawBlocks[i - 1];
    const prev = legacy ? merged[last] : previous?.raw.trimStart();
    const afterList = !legacy && previous?.endsInList;
    if (prev && (
      isHeading(merged[last]) ||
      (LIST_LINE_RE.test(block) && !isStructured(prev) && (!legacy || !LIST_LINE_RE.test(prev))) ||
      (afterList && !isStructured(block) && !isHeading(block))
    )) {
      merged[last] += `\n\n${afterList ? raw : block}`;
    } else {
      merged.push(block);
    }
  }

  // A one-ID receipt replays the normalized original text without splitting.
  if (!legacy && merged.length === 1) return [text];
  if (merged.length > limit) {
    return [...merged.slice(0, limit - 1), merged.slice(limit - 1).join("\n\n")];
  }
  return merged;
}
