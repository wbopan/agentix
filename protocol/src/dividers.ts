import type { MarkdownIt } from "markdown-it";

// Consume literal <hr> lines as block boundaries without enabling raw HTML.
export function chatRules(md: MarkdownIt): void {
  md.block.ruler.before("hr", "chat_rule", (state, start, _end, silent) => {
    const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
    if (!/^<hr[ \t]*\/?>[ \t]*$/i.test(line)) return false;
    if (!silent) {
      state.push("hr", "hr", 0).map = [start, start + 1];
      state.line = start + 1;
    }
    return true;
  }, { alt: ["paragraph", "reference", "blockquote", "list"] });
}

// Fast path for receipts and previously stored rule-only bubbles, including
// containers such as "> ---" and "1. ***". Never strip prefixes from content.
export function dividerLine(line: string): boolean {
  let rest = line.trim();
  for (;;) {
    if (/^<hr[ \t]*\/?>$/i.test(rest) || /^([-*_])(?:[ \t]*\1){2,}$/.test(rest)) return true;
    const prefix = /^(?:>[ \t]*|(?:[-*+•]|\d{1,9}[.)])[ \t]+)/.exec(rest);
    if (!prefix) return false;
    rest = rest.slice(prefix[0].length);
  }
}

export function onlyDividers(text: string): boolean {
  const lines = text.split(/[\r\n]/);
  return lines.every(line => /^[ \t>]*$/.test(line) || dividerLine(line)) && lines.some(dividerLine);
}

// Only treat a leading pair of --- markers as metadata if the entire body
// consists of mapping entries, their continuations, comments and blank lines.
export function frontMatterLength(lines: string[]): number {
  if (lines[0]?.trimEnd() !== "---" || !lines[1]?.trim()) return 0;
  let hasKey = false;
  let nested = false;
  let literal = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) return hasKey ? i + 1 : 0;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    // Indentation alone is ambiguous after prose like "Status: OK".
    // Only accept a nested collection or literal after a key that opens it.
    if (/`{3,}|~{3,}/.test(line) || dividerLine(line)) return 0;
    if (literal && /^\s/.test(line)) continue;
    if (nested && /^(?:\s*-\s|\s+[\w.-]+:(?:\s|$))/.test(line)) continue;
    const key = /^[\w.-]+:(?:\s+(.*))?$/u.exec(line);
    if (!key) return 0;
    hasKey = true;
    const value = key[1]?.trim() ?? "";
    nested = !value || value.startsWith("#");
    literal = /^[|>][-+]?$/u.test(value);
  }
  return 0;
}
