// Agent Markdown to HTML: CommonMark + GFM through markdown-it, with the rules agents' writing needs
// (CJK text around emphasis, bare URLs next to Chinese punctuation, @id mentions, TeX, the app's
// links, alerts, task lists, carousels and <agent-embed>). Raw HTML is always escaped.
import { chatRules, frontMatterLength } from "@agentix/protocol/dividers";
import MarkdownIt from "markdown-it";
import type { StateBlock, StateCore, StateInline, Token } from "markdown-it";
import cjkFriendly from "markdown-it-cjk-friendly";
import { alertClose, alertOpen, renderCarousel, renderCodeBlock } from "./blocks";
import { fsThumbUrl, linkIconAttr, renderAgentEmbedHtml, renderLinkHtml, safeUrl } from "./links";
import { mathPlugin } from "./math";
import { escapeHtml, Lru, settings } from "./settings";
import { lang } from "../shared/i18n";

// ---- Inline rules -----------------------------------------------------------------------------

// An agent's @id, the one pattern every reader uses (design-lint checks it): ids are what swarmd makes
// of a name (letters, digits and hyphens), may start with a digit or be one character, and the
// character before a mention is a word only when it is ASCII (回帖@parser is a mention).
const MENTION = /(^|[^A-Za-z0-9_@./&#-])@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)/g;
const CODE_MENTION = /^@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)$/;

function mention(state: StateInline, silent: boolean): boolean {
  if (!settings.mention || state.linkLevel > 0 || state.src.charCodeAt(state.pos) !== 0x40 /* @ */) return false;
  const start = Math.max(0, state.pos - 1);
  MENTION.lastIndex = start;
  const m = MENTION.exec(state.src);
  if (!m || m.index !== start || m.index + m[1].length !== state.pos) return false;
  const html = settings.mention(m[2]);
  if (!html) return false;
  if (!silent) state.push("md_html", "", 0).content = html;
  state.pos += 1 + m[2].length;
  return true;
}

// Bare URLs as agents write them: next to CJK text and full-width punctuation, inside **bold**. A URL
// stops at whitespace, quotes, CJK characters and full-width punctuation (，。：）】「」“”‘’—…);
// trailing ASCII punctuation, emphasis markers and an unbalanced ) stay outside. Tried at the `:` of
// the scheme, like markdown-it's own linkify.
const URL_STOP = "\\s<>\"'\\u00B7\\u2014\\u2018-\\u201F\\u2026\\u2E80-\\u303F\\u3040-\\u9FFF\\uAC00-\\uD7AF\\uF900-\\uFAFF\\uFE30-\\uFE4F\\uFF00-\\uFFEF";
const URL_REST = new RegExp(`^:\\/\\/[^${URL_STOP}]+`);
const NOT_BEFORE_URL = /[A-Za-z0-9/@.:=&;<-]/;

function bareUrl(state: StateInline, silent: boolean): boolean {
  if (state.linkLevel > 0 || state.src.charCodeAt(state.pos) !== 0x3a /* : */) return false;
  const scheme = /https?$/i.exec(state.pending);
  if (!scheme || !/^https?$/.test(scheme[0])) return false;
  const schemeStart = state.pos - scheme[0].length;
  if (schemeStart > 0 && NOT_BEFORE_URL.test(state.src[schemeStart - 1])) return false;
  const rest = URL_REST.exec(state.src.slice(state.pos, state.posMax));
  if (!rest) return false;
  let url = scheme[0] + rest[0];
  for (;;) {
    if (/[.,!?:;\]*_~]$/.test(url)) url = url.slice(0, -1);
    else if (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1);
    else break;
  }
  if (url.length <= scheme[0].length + 3) return false;
  const safe = safeUrl(url, "link");
  if (!safe) return false;
  if (!silent) {
    state.pending = state.pending.slice(0, -scheme[0].length);
    const escaped = escapeHtml(safe);
    state.push("md_html", "", 0).content = `<a href="${escaped}" rel="noopener noreferrer"${linkIconAttr(safe, escaped)}>${escaped}</a>`;
  }
  state.pos += url.length - scheme[0].length;
  return true;
}

const EMBED_INLINE = /^<agent-embed\b([^>]*?)(?:\/>|>([\s\S]*?)<\/agent-embed>)/i;

function agentEmbedInline(state: StateInline, silent: boolean): boolean {
  if (state.src.charCodeAt(state.pos) !== 0x3c /* < */) return false;
  const m = EMBED_INLINE.exec(state.src.slice(state.pos, state.posMax));
  const html = m && renderAgentEmbedHtml(m[1]);
  if (!m || !html) return false;
  if (!silent) state.push("md_html", "", 0).content = html;
  state.pos += m[0].length;
  return true;
}

// ---- Block rules ------------------------------------------------------------------------------

// <agent-embed src="..."></agent-embed> on lines of its own.
function agentEmbedBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const line = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
  if (!/^<agent-embed\b/i.test(line(startLine).trim())) return false;
  let j = startLine;
  const lines = [line(startLine)];
  while (j < endLine && !/(\/>|<\/agent-embed>)\s*$/i.test(line(j).trim())) {
    j += 1;
    if (j < endLine) lines.push(line(j));
  }
  const m = lines.join("\n").trim().match(/^<agent-embed\b([^>]*?)(?:\/>|>([\s\S]*?)<\/agent-embed>)$/i);
  const html = m && renderAgentEmbedHtml(m[1]);
  if (!html) return false;
  if (silent) return true;
  const t = state.push("md_html_block", "", 0);
  t.content = html;
  t.map = [startLine, j + 1];
  state.line = j + 1;
  return true;
}

// ---- Core passes over the parsed tokens -------------------------------------------------------

function closing(tokens: Token[], open: number): number {
  const t = tokens[open];
  for (let i = open + 1; i < tokens.length; i += 1) {
    if (tokens[i].level === t.level && tokens[i].nesting === -1) return i;
  }
  return tokens.length - 1;
}

// Links and autolinks become the app's link HTML (files, agents, the board, web links with an icon),
// rendered with their label.
function appLinks(state: StateCore) {
  for (const block of state.tokens) {
    if (block.type !== "inline" || !block.children) continue;
    const kids = block.children;
    for (let i = 0; i < kids.length; i += 1) {
      if (kids[i].type !== "link_open") continue;
      const end = closing(kids, i);
      const href = String(kids[i].attrGet("href") ?? "");
      const label = state.md.renderer.renderInline(kids.slice(i + 1, end), state.md.options, state.env);
      const t = new state.Token("md_html", "", 0);
      t.content = renderLinkHtml(label, href, /<img\b/i.test(label));
      kids.splice(i, end - i + 1, t);
    }
  }
}

// Alerts, task items, tables' column counts, and the first paragraph of a list item drawn bare (the
// way a tight list draws it) so a list never changes look when one of its items gets a second line.
function appBlocks(state: StateCore) {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === "blockquote_open" && tokens[i + 1]?.type === "paragraph_open" && tokens[i + 2]?.type === "inline") {
      const inline = tokens[i + 2];
      const m = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\s|$)/i.exec(inline.content);
      if (m) {
        const kind = m[1].toLowerCase();
        const kids = inline.children || [];
        // The marker is the first text run; a line break may follow it.
        if (kids[0]?.type === "text") {
          kids[0].content = kids[0].content.replace(/^\[![A-Za-z]+\][ \t]*/, "");
          if (!kids[0].content) kids.shift();
        }
        if (kids[0] && (kids[0].type === "softbreak" || kids[0].type === "hardbreak")) kids.shift();
        const end = closing(tokens, i);
        if (!kids.length) {
          tokens[i + 1].hidden = true;
          tokens[closing(tokens, i + 1)].hidden = true;
        }
        const hasBody = tokens.slice(i + 1, end).some((x) => !x.hidden && (x.type !== "inline" || (x.children || []).length));
        t.meta = { alert: kind, hasBody };
        tokens[end].meta = { alert: kind, hasBody };
      }
    }
    if (t.type === "list_item_open" && tokens[i + 1]?.type === "paragraph_open") {
      tokens[i + 1].hidden = true;
      tokens[closing(tokens, i + 1)].hidden = true;
      const inline = tokens[i + 2];
      const kids = inline?.children || [];
      const listOpen = tokens.slice(0, i).reverse().find((x) => x.level === t.level - 1 && x.nesting === 1);
      const task = listOpen?.type === "bullet_list_open" && kids[0]?.type === "text" && /^\[( |x|X)\]\s+/.exec(kids[0].content);
      if (task && (kids[0].content.length > task[0].length || kids.length > 1)) {
        const checked = task[1].toLowerCase() === "x";
        kids[0].content = kids[0].content.slice(task[0].length);
        const box = new state.Token("md_html", "", 0);
        box.content = `<span class="task-box${checked ? " checked" : ""}">${checked ? "✓" : ""}</span><span>`;
        const close = new state.Token("md_html", "", 0);
        close.content = "</span>";
        kids.unshift(box);
        kids.push(close);
        t.attrJoin("class", "task-item");
      }
    }
    if (t.type === "table_open") {
      let cols = 0;
      for (let j = i + 1; j < tokens.length && tokens[j].type !== "tr_close"; j += 1) if (tokens[j].type === "th_open") cols += 1;
      t.meta = { cols: Math.min(Math.max(cols, 1), 8) };
    }
    if ((t.type === "th_open" || t.type === "td_open") && !t.attrGet("style")) t.attrSet("style", "text-align:left");
  }
  // One line of HTML per block: no newlines between tags, which would show in pre-wrap places.
  for (const t of tokens) t.block = false;
}

// ---- The renderer -----------------------------------------------------------------------------

function parser() {
  const md = new MarkdownIt({ html: false, linkify: false, breaks: true, typographer: false });
  md.use(cjkFriendly);
  md.use(mathPlugin);
  // Agents indent prose. Keep entities as written.
  md.disable(["code", "entity"]);
  // Links keep the address as written; the app decides what each may open (renderLinkHtml, safeUrl).
  md.normalizeLink = (url) => url;
  md.normalizeLinkText = (text) => text;
  md.validateLink = () => true;
  md.inline.ruler.before("autolink", "agent_embed", agentEmbedInline);
  md.inline.ruler.after("text", "bare_url", bareUrl);
  md.inline.ruler.after("bare_url", "mention", mention);
  md.block.ruler.before("fence", "agent_embed", agentEmbedBlock, { alt: ["paragraph"] });
  md.core.ruler.push("app_links", appLinks);
  md.core.ruler.push("app_blocks", appBlocks);
  return md;
}

const md = parser().disable("lheading");
const rules = md.renderer.rules;
rules.md_html = (tokens, idx) => tokens[idx].content;
rules.md_html_block = (tokens, idx) => tokens[idx].content;
rules.s_open = () => "<del>";
rules.s_close = () => "</del>";
rules.softbreak = () => "<br>";
rules.hardbreak = () => "<br>";
rules.code_inline = (tokens, idx) => {
  // A code span that is nothing but an agent's @id shows as that agent (agents put mentions in
  // backticks); any other code stays literal.
  const inner = tokens[idx].content;
  const at = settings.mention && inner.trim().match(CODE_MENTION);
  return (at && settings.mention!(at[1])) || `<code>${escapeHtml(inner)}</code>`;
};
rules.image = (tokens, idx, options, env, self) => {
  const t = tokens[idx];
  const alt = escapeHtml(self.renderInlineAsText(t.children || [], options, env));
  const fullSrc = safeUrl(t.attrGet("src") ?? "", "img");
  if (!fullSrc) return alt;
  const displaySrc = fsThumbUrl(fullSrc);
  const fullAttr = displaySrc !== fullSrc ? ` data-full-src="${escapeHtml(fullSrc)}"` : "";
  return `<span class="md-img-frame"><img src="${escapeHtml(displaySrc)}"${fullAttr} alt="${alt}" loading="lazy" data-md-img="1"></span>`;
};
rules.fence = (tokens, idx, _options, _env, self) => {
  const t = tokens[idx];
  const code = t.content.replace(/\n$/, "");
  const lang = t.info.trim();
  if (lang.split(/\s+/)[0].toLowerCase() === "carousel") return renderCarousel(code, self === chat.renderer ? renderBubble : render);
  return renderCodeBlock(code, lang);
};
rules.table_open = (tokens, idx) => `<div class="md-table-wrap md-cols-${tokens[idx].meta?.cols || 1}"><table>`;
rules.table_close = () => "</table></div>";
rules.blockquote_open = (tokens, idx, options, _env, self) => {
  const meta = tokens[idx].meta;
  return meta?.alert ? alertOpen(meta.alert as string, !!meta.hasBody) : self.renderToken(tokens, idx, options);
};
rules.blockquote_close = (tokens, idx, options, _env, self) => {
  const meta = tokens[idx].meta;
  return meta?.alert ? alertClose(!!meta.hasBody) : self.renderToken(tokens, idx, options);
};

// Documents and cards keep their standard renderer. In chat, consume literal
// <hr> lines as block boundaries without enabling arbitrary HTML.
const chat = parser();
Object.assign(chat.renderer.rules, rules);
chat.renderer.rules.hr = () => "";
chat.use(chatRules);

// Only named fixed offsets. Ambiguous abbreviations and explicit UTC offsets
// stay literal. Link labels and code already have their own tokens here.
const zoneHours: Record<string, number> = { UTC: 0, GMT: 0, HKT: 8, JST: 9, EST: -5, EDT: -4, PST: -8, PDT: -7 };
const zonedTime = /(^|[^\w:])((?:(\d{4}-\d{2}-\d{2})[ T])?([01]?\d|2[0-3]):([0-5]\d)[ \u00a0]+(UTC|GMT|HKT|JST|EST|EDT|PST|PDT))(?![\w+−-])/g;
chat.core.ruler.push("time_hints", state => {
  for (const block of state.tokens) for (const token of block.children || []) {
    if (token.type !== "text" || !token.content.includes(":")) continue;
    const text = escapeHtml(token.content);
    const html = text.replace(zonedTime, (all, lead, label, date, hour, minute, zone) => {
      if (date) {
        const stamp = Date.parse(date + "T00:00Z");
        if (!Number.isFinite(stamp) || !new Date(stamp).toISOString().startsWith(date)) return all;
      }
      const clock = (date ? date + "T" : "") + hour.padStart(2, "0") + ":" + minute;
      return `${lead}<time datetime="${clock}" data-offset="${zoneHours[zone]}">${label}</time>`;
    });
    if (html === text) continue;
    token.type = "md_html";
    token.content = html;
  }
});

function renderChat(text: string): string {
  const lines = text.split("\n");
  const n = frontMatterLength(lines);
  if (!n) return chat.render(bullets(text));
  return renderCodeBlock(lines.slice(0, n).join("\n"), "yaml") + chat.render(bullets(lines.slice(n).join("\n")));
}

// Agents' • bullets are list items.
function bullets(text: string): string {
  if (!text.includes("•")) return text;
  let fence = "";
  return text.split("\n").map((line) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = "";
      return line;
    }
    return fence ? line : line.replace(/^(\s*)•(\s)/, "$1-$2");
  }).join("\n");
}

// What the HTML depends on besides the text: part of the cache key.
let nextFnId = 1;
const fnIds = new WeakMap<object, number>();
const fnId = (fn: object | null) => {
  if (!fn) return 0;
  let id = fnIds.get(fn);
  if (!id) { id = nextFnId++; fnIds.set(fn, id); }
  return id;
};
const contextKey = () =>
  `${lang()}\u0001${settings.sessionId || ""}\u0001${settings.allowDemoEmbed ? 1 : 0}\u0001${settings.contextKey || ""}\u0001${settings.fileBaseDir}\u0001${settings.fileMachine}\u0001${fnId(settings.conversationLink)}:${fnId(settings.mention)}`;

const cache = new Lru<string>(256);
const CACHE_MAX_LEN = 64000;

export function render(markdown: unknown): string {
  return renderCached(markdown, false);
}

export function renderBubble(markdown: unknown): string {
  return renderCached(markdown, true);
}

function renderCached(markdown: unknown, bubble: boolean): string {
  const text = String(markdown ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  const htmlForText = () => bubble ? renderChat(text) : md.render(bullets(text));
  if (text.length > CACHE_MAX_LEN) return htmlForText();
  const key = `${bubble ? "b" : "d"}${contextKey()}\u0000${text}`;
  let html = cache.get(key);
  if (html === undefined) {
    html = htmlForText();
    cache.set(key, html);
  }
  return html;
}
