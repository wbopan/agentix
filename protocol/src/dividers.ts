// Only whole lines count. In particular, leave table rows and inline code alone.
export const HTML_RULE = /^[ \t]*<hr[ \t]*\/?>[ \t]*$/i;
export function isDivider(line: string): boolean {
  return HTML_RULE.test(line) || /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
}

export function onlyDividers(text: string): boolean {
  return !!text.trim() && text.split(/[\r\n]/).every(line => !line.trim() || isDivider(line));
}

// A leading pair of --- markers enclosing YAML metadata is literal content.
export function frontMatterLength(lines: string[]): number {
  if (lines[0]?.trimEnd() !== "---" || !lines[1]?.trim()) return 0;
  let hasKey = false;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) return hasKey ? i + 1 : 0;
    if (/^[^\s:#][^:]*:(?:\s|$)/.test(lines[i])) hasKey = true;
  }
  return 0;
}
