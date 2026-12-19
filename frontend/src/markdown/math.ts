// TeX math through the KaTeX the pages load (katex/katex.min.js, offline). $...$ and \(...\) inline,
// $$...$$ and \[...\] displayed. A $ opens math only before a non-space and closes only after one,
// and not before a digit, so "$5 and $6" stays text; \$ is a literal dollar.
import type { MarkdownIt, StateBlock, StateInline } from "markdown-it";
import { escapeHtml } from "./settings";

const cache = new Map<string, string>();

export function renderMath(tex: string, display: boolean): string {
  const key = `${display ? "D" : "I"}${tex}`;
  let html = cache.get(key);
  if (html === undefined) {
    try {
      const katexApi = (globalThis as { katex?: { renderToString(s: string, o?: Record<string, unknown>): string } }).katex;
      html = katexApi!.renderToString(tex, { displayMode: display, throwOnError: false, strict: "ignore", maxExpand: 500 });
    } catch (_) {
      html = `<code>${escapeHtml(tex)}</code>`;
    }
    if (cache.size > 800) cache.clear();
    cache.set(key, html);
  }
  return html;
}

// Inline: tried at every `$` and `\`, before backslash escapes (math owns \( \[).
const INLINE = [
  { re: /^\$\$(.+?)\$\$/, display: true },
  { re: /^\\\[(.+?)\\\]/, display: true },
  { re: /^\\\((.+?)\\\)/, display: false },
  { re: /^\$(?=\S)((?:\\.|[^$\\])*?[^\s\\])\$(?!\d)/, display: false },
];

function mathInline(state: StateInline, silent: boolean): boolean {
  const ch = state.src.charCodeAt(state.pos);
  if (ch !== 0x24 /* $ */ && ch !== 0x5c /* \ */) return false;
  const rest = state.src.slice(state.pos, state.posMax);
  for (const { re, display } of INLINE) {
    const m = re.exec(rest);
    if (!m || !m[1].trim()) continue;
    if (!silent) {
      const t = state.push("md_html", "", 0);
      t.content = display ? `<span class="md-math">${renderMath(m[1], true)}</span>` : renderMath(m[1], false);
    }
    state.pos += m[0].length;
    return true;
  }
  return false;
}

// Displayed: a line opening with $$ or \[, closed on it or a later line; never closed, it is no math.
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineText = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const first = lineText(startLine).trim();
  if (!/^(\$\$|\\\[)/.test(first)) return false;
  const close = first.startsWith("$$") ? "$$" : "\\]";
  const rest = first.slice(2);
  let tex: string | null = null;
  let next = startLine + 1;
  if (rest.trimEnd().endsWith(close)) {
    tex = rest.trimEnd().slice(0, -close.length);
  } else if (!rest.includes(close)) {
    const body = [rest];
    for (let j = startLine + 1; j < endLine; j += 1) {
      const t = state.src.slice(state.bMarks[j], state.eMarks[j]).trimEnd();
      if (t.endsWith(close)) {
        body.push(t.slice(0, -close.length));
        tex = body.join("\n");
        next = j + 1;
        break;
      }
      body.push(state.src.slice(state.bMarks[j], state.eMarks[j]));
    }
  }
  if (tex === null || !tex.trim()) return false;
  if (silent) return true;
  const t = state.push("md_html_block", "", 0);
  t.content = `<div class="md-math">${renderMath(tex.trim(), true)}</div>`;
  t.map = [startLine, next];
  state.line = next;
  return true;
}

export function mathPlugin(md: MarkdownIt) {
  md.inline.ruler.before("escape", "math", mathInline);
  md.block.ruler.before("fence", "math", mathBlock, { alt: ["paragraph", "blockquote", "list"] });
}

// Replaces each rendered formula in a (cloned) tree with its TeX, so copied and quoted text reads
// as the source rather than KaTeX's glyphs.
export function mathToTex(root: Element): Element {
  for (const el of Array.from(root.querySelectorAll(".katex"))) {
    const tex = el.querySelector('annotation[encoding="application/x-tex"]');
    if (!tex) continue;
    const box = el.parentElement && el.parentElement.classList.contains("katex-display") ? el.parentElement : null;
    (box || el).replaceWith(box ? `$$${tex.textContent}$$` : `$${tex.textContent}$`);
  }
  return root;
}
