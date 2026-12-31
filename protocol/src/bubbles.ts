import MarkdownIt, { type Token } from "markdown-it";
import { chatRules, dividerLine, frontMatterLength, onlyDividers } from "./dividers";
import { MAX_BUBBLES } from "./messaging";

const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const LIST_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const HEADING_RE = /^[ \t]*#{1,6}[ \t]+/;
const TABLE_LINE_RE = /^[ \t]*\|.*\|[ \t]*$/;
const QUOTE_LINE_RE = /^[ \t]*>/;

// The same ID count can describe different boundaries when the last bubble is capped.
// Mark multi-bubble sends containing lists so replay can still target edits in old transcripts.
const LIST_NOTE = ", lists grouped";
const RULE_NOTE = ", rule boundaries";

export function bubbleCountNote(text: string, count: number): string {
  const lines = text.split(/[\r\n]/);
  const rules = lines.some(dividerLine);
  if (count <= 1) return rules && !onlyDividers(text) ? ` (1 bubble${RULE_NOTE})` : "";
  const hasList = lines.some(line => LIST_LINE_RE.test(line.trimStart()));
  return ` (${count} bubbles${hasList ? LIST_NOTE : ""}${rules ? RULE_NOTE : ""})`;
}

function isHeading(block: string): boolean {
  return !block.includes("\n") && HEADING_RE.test(block);
}

function isStructured(block: string): boolean {
  return FENCE_RE.test(block) || TABLE_LINE_RE.test(block.split("\n", 1)[0]) || QUOTE_LINE_RE.test(block);
}

// Let the same block grammar as the chat renderer decide which lines are
// rules, including inside lists. A dash underline may be a setext heading,
// and a fence-like line can itself be part of an indented code sample.
const chat = new MarkdownIt().disable("code").use(chatRules);
function ruleLayout(lines: string[]) {
  const metadata = frontMatterLength(lines);
  const tokens: Token[] = [];
  const body = lines.slice(metadata).join("\n").replace(/^([ \t]*)•([ \t])/gm, "$1-$2");
  chat.block.parse(body, chat, {}, tokens);
  const rules = new Set<number>();
  const fences = new Map<number, number>();
  for (const token of tokens) {
    if (!token.map) continue;
    const [start, end] = token.map;
    if (token.type === "hr") rules.add(metadata + start);
    if (token.type === "fence") fences.set(metadata + start, metadata + end);
  }
  return { metadata, rules, fences };
}

/** A receipt fixes both the original cap and the list rule for a completed send. */
export function splitMessageBubbles(
  rawText: string, hasCard = false, limit = MAX_BUBBLES, receipt?: string,
): string[] {
  const text = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!text) return [];
  // Old receipts must keep their original IDs, including standalone rule bubbles.
  const omitRules = receipt === undefined || receipt.includes(RULE_NOTE);
  if (hasCard || (!omitRules && limit === 1)) return [text];
  const lines = text.split("\n");
  if (omitRules && onlyDividers(text)) return [];
  const layout = omitRules && lines.some(dividerLine) ? ruleLayout(lines) : null;

  // Split on blank lines outside fenced code blocks. Keep indentation for nested lists.
  const rawBlocks: { raw: string; endsInList: boolean; boundary: boolean }[] = [];
  let boundary = false;
  let removed = false;
  let endsInList = false;
  let cur: string[] = [];
  let fence: string | null = null;
  function flush() {
    if (!cur.length) return;
    rawBlocks.push({ raw: cur.join("\n").trimEnd(), endsInList, boundary });
    cur = [];
    boundary = false;
  }
  let protectedUntil = layout?.metadata ?? 0;
  for (const [i, line] of lines.entries()) {
    if (layout) {
      const end = layout.fences.get(i);
      if (end !== undefined) {
        protectedUntil = end;
        endsInList = LIST_LINE_RE.test(line);
      }
      if (i < protectedUntil) {
        cur.push(line);
        continue;
      }
      // A blank quote line between two rules has no content of its own.
      if (boundary && !cur.length && /^[ \t>]+$/.test(line)) continue;
      if (layout.rules.has(i)) {
        if (cur.every(part => /^[ \t>]+$/.test(part))) cur = [];
        flush();
        boundary = removed = true;
        endsInList = false;
        continue;
      }
    } else {
      // Keep the original fence handling for old receipts and ordinary prose.
      const fm = FENCE_RE.exec(line);
      if (fm) {
        endsInList = false;
        if (!fence) fence = fm[1];
        else if (line.trim() === fence) fence = null;
        cur.push(line);
        continue;
      }
    }
    if (fence === null && !line.trim()) {
      flush();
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
  flush();
  if (!removed && (rawBlocks.length <= 1 || limit === 1)) return [text];

  const legacy = !omitRules && !receipt.includes(LIST_NOTE);
  const merged: string[] = [];
  for (const [i, { raw }] of rawBlocks.entries()) {
    const block = raw.trimStart();
    // Old sends classified the entire accumulated bubble by its first line.
    // New sends compare adjacent blocks, so a list only absorbs one closing paragraph.
    const last = merged.length - 1;
    const previous = rawBlocks[i - 1];
    const prev = legacy ? merged[last] : previous?.raw.trimStart();
    const afterList = !legacy && previous?.endsInList;
    if (!rawBlocks[i].boundary && prev && (
      isHeading(merged[last]) ||
      (LIST_LINE_RE.test(block) && !isStructured(prev) && (!legacy || !LIST_LINE_RE.test(prev))) ||
      (afterList && !isStructured(block) && !isHeading(block))
    )) {
      merged[last] += `\n\n${afterList ? raw : block}`;
    } else {
      merged.push(block);
    }
  }

  // Preserve the original whitespace when no boundaries were removed.
  if (!removed && !legacy && merged.length === 1) return [text];
  if (merged.length > limit) {
    return [...merged.slice(0, limit - 1), merged.slice(limit - 1).join("\n\n")];
  }
  return merged;
}
