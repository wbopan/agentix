// Markdown shown as written: every character of the source stays in the text (so copying gives the
// source back), and the markers only style what they mark, dimmed, the way an editor highlights
// Markdown. For your own messages. `atom`, when given, is a sticky regex for tokens shown as
// atom.html(match) and never parsed further (the app's @mentions).
import { escapeHtml } from "./settings";

export type Atom = RegExp & { html: (m: RegExpExecArray) => string };

export function renderSource(src: unknown, atom?: Atom | null): string {
  const mk = (s: string) => `<span class="md-mk">${escapeHtml(s)}</span>`;
  const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
  const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

  // The index of the closing marker for an opening one at `from` (just past it), or -1.
  function findClose(s: string, from: number, marker: string): number {
    for (let j = from; j <= s.length - marker.length; j += 1) {
      const c = s[j];
      if (c === "\\") { j += 1; continue; }
      if (c === "`") {
        const run = s.slice(j).match(/^`+/)![0];
        const end = s.indexOf(run, j + run.length);
        if (end > 0) { j = end + run.length - 1; continue; }
      }
      if (!s.startsWith(marker, j) || j === from || isSpace(s[j - 1])) continue;
      if (marker.length === 1 && (s[j + 1] === marker || s[j - 1] === marker)) continue;
      if (marker === "_" && isWord(s[j + 1])) continue;
      return j;
    }
    return -1;
  }

  function inline(s: string): string {
    let out = "";
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      const rest = s.slice(i);
      if (atom) {
        atom.lastIndex = i;
        const m = atom.exec(s);
        if (m && m.index === i && m[0]) { out += atom.html(m); i += m[0].length; continue; }
      }
      if (c === "\\" && i + 1 < s.length && /[\\`*_~\[\]()#>!-]/.test(s[i + 1])) {
        out += mk("\\") + escapeHtml(s[i + 1]);
        i += 2;
        continue;
      }
      if (c === "`") {
        const run = rest.match(/^`+/)![0];
        const end = s.indexOf(run, i + run.length);
        if (end > i + run.length) {
          out += `<code class="md-src-code">${mk(run)}${escapeHtml(s.slice(i + run.length, end))}${mk(run)}</code>`;
          i = end + run.length;
          continue;
        }
        out += escapeHtml(run);
        i += run.length;
        continue;
      }
      const link = rest.match(/^\[([^\]\n]+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/);
      if (link) {
        out += `<span class="md-src-link">${mk("[")}${inline(link[1])}${mk(`](${link[2]})`)}</span>`;
        i += link[0].length;
        continue;
      }
      const marker = /^(\*\*|__|~~)/.test(rest) ? rest.slice(0, 2) : (c === "*" || c === "_" ? c : "");
      if (marker && !isSpace(s[i + marker.length]) && !(marker === "_" && isWord(s[i - 1]))) {
        const end = findClose(s, i + marker.length, marker);
        if (end > 0) {
          const tag = marker === "~~" ? "del" : (marker.length === 2 ? "strong" : "em");
          out += `<${tag}>${mk(marker)}${inline(s.slice(i + marker.length, end))}${mk(marker)}</${tag}>`;
          i = end + marker.length;
          continue;
        }
        out += escapeHtml(marker);
        i += marker.length;
        continue;
      }
      out += escapeHtml(c);
      i += 1;
    }
    return out;
  }

  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  let fence = "";
  return lines.map((line) => {
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length)) {
        fence = "";
        return mk(line);
      }
      return `<code class="md-src-code md-src-block">${escapeHtml(line)}</code>`;
    }
    if (f) {
      fence = f[1];
      return mk(line);
    }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^(\s*(?:>\s?)+)(.*)$/))) return `<span class="md-src-quote">${mk(m[1])}${inline(m[2])}</span>`;
    if ((m = line.match(/^(\s*#{1,6}\s)(.*)$/))) return `<strong class="md-src-heading">${mk(m[1])}${inline(m[2])}</strong>`;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return mk(line);
    if ((m = line.match(/^(\s*(?:[-*+•]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)(.*)$/))) {
      return `<span class="md-src-list">${escapeHtml(m[1])}</span>${inline(m[2])}`;
    }
    return inline(line);
  }).join("\n");
}
