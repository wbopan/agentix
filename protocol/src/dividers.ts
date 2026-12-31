// Only whole lines count. In particular, leave table rows and inline code alone.
export const HTML_RULE = /^[ \t]*<hr[ \t]*\/?>[ \t]*$/i;
export function isDivider(line: string): boolean {
  return HTML_RULE.test(line) || /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
}

export function dividerLine(line: string): boolean {
  return isDivider(line.replace(/^(?:[ \t]*>)+/, ""));
}

export function onlyDividers(text: string): boolean {
  const lines = text.split(/[\r\n]/);
  return lines.some(dividerLine) && lines.every(line => /^[ \t>]*$/.test(line) || dividerLine(line));
}

// A leading pair of --- markers enclosing YAML metadata is literal content.
export function frontMatterLength(lines: string[]): number {
  if (lines[0]?.trimEnd() !== "---" || !lines[1]?.trim()) return 0;
  let hasKey = false;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) return hasKey ? i + 1 : 0;
    // A fence after an opening rule can itself contain YAML document markers.
    if (/^(?:`{3,}|~{3,})/.test(lines[i].trimStart())) return 0;
    if (!hasKey && /^(?:\s|#|$)/.test(lines[i])) continue;
    if (/^[^\s:#][^:]*:(?:\s|$)/.test(lines[i])) hasKey = true;
    else if (!hasKey) return 0;
  }
  return 0;
}
