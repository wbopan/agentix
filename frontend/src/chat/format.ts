// Pure formatting, StepText, board communication parsing, time/day separators, explicit messaging
// normalization, and artifact/quote helpers shared across the chat frontend.
import type { AttachedOutput, BoardPost, ChatItem, MemberLook, RawBoardPost, ToolInfo, WidgetPayload } from "./types";

export type Lang = "en" | "zh";

type StepLike = Partial<ChatItem>;

export interface CardButtonSpec {
  id?: string;
  label?: string;
  done_label?: string;
  doneLabel?: string;
  style?: string;
}

export const L = (lang: Lang, en: string, zh: string) => (lang === "zh" ? zh : en);

// Only summarize explicit failures. A trace can quote unrelated errors deeper in its output.
export function failureLabel(text: string, lang: Lang): string {
  const line = text.slice(0, 256).split("\n", 1)[0];
  if (/\b(?:HTTP\s*429|too many requests|rate[ -]limit(?:ed| exceeded)?)\b|请求过于频繁|限流/i.test(line))
    return L(lang, "Rate limited", "请求受限");
  if (/\b(?:context_length_exceeded|context (?:length|window|limit) (?:exceeded|reached|is full)|exceeds? (?:the )?(?:maximum )?context length)\b|上下文(?:过长|已满)/i.test(line))
    return L(lang, "Context limit reached", "上下文已满");
  if (/\b(?:request timed out|deadline exceeded|ETIMEDOUT|gateway timeout)\b|请求超时/i.test(line))
    return L(lang, "Timed out", "请求超时");
  return "";
}

export function stepWaits(item: StepLike): boolean {
  if (typeof item.waits === "boolean") return item.waits;
  const t = item.tool;
  if (!t) return false;
  return ["Waiting", "Timed", "Scheduled"].includes(t.verb || "");
}

// The step as an English verb phrase, written by the runner: `doing` while it runs, `done` once finished.
export function stepLine(item: StepLike, running: boolean): string {
  if (item.kind === "thought") return stepSummary(item);
  const t: ToolInfo = item.tool || {};
  const said = running ? t.doing : t.done;
  if (said) return said;
  return [t.verb || t.name || item.title || "Tool", t.summary || item.detail || ""].filter(Boolean).join(" ");
}

// A step row sets its first word (the verb) apart from the rest.
export function stepParts(item: StepLike, running: boolean): [string, string] {
  if (item.kind === "thought") return ["Thought", stepSummary(item)];
  const t: ToolInfo = item.tool || {};
  if (Array.isArray(t.act) && t.act.length === 2) return [t.act[running ? 0 : 1], t.detail || ""];
  const line = stepLine(item, running);
  const i = line.indexOf(" ");
  return i < 0 ? [line, ""] : [line.slice(0, i), line.slice(i + 1)];
}

export function thoughtSections(text: unknown): string[] {
  const glued = String(text || "").replace(/\r\n?/g, "\n").replace(/([^\n])(\*\*[^*\n]+\*\*\n\n)/g, "$1\n\n$2");
  let lines = glued.split("\n");
  if (/^\s*\*\*[^*\n]*$/.test(lines[lines.length - 1] || "")) lines = lines.slice(0, -1);
  const heading = /^\s*\*\*[^*\n]+\*\*\s*$/;
  const hasHeads = lines.some((l) => heading.test(l));
  const sections: string[] = [];
  let cur: string[] = [];
  for (const line of lines) {
    if (hasHeads ? heading.test(line) : (line.trim() === "" && cur.some((l) => l.trim()))) {
      if (cur.some((l) => l.trim())) sections.push(cur.join("\n").trim());
      cur = [];
    }
    cur.push(line);
  }
  if (cur.some((l) => l.trim())) sections.push(cur.join("\n").trim());
  return sections;
}

export function stepSummary(item: StepLike): string {
  if (item.kind === "thought") {
    const first = String(item.text || "").split("\n")[0] || "";
    return first.replace(/\*\*/g, "");
  }
  return (item.tool && item.tool.summary) || item.detail || "";
}

const SUBAGENT_TOOLS = ["invoke_subagent", "Agent", "Task", "spawn_agent", "spawnAgent", "collaboration.spawn_agent"];
export function subagentCall(item: StepLike): boolean {
  return Boolean(item.kind === "tool" && item.tool && SUBAGENT_TOOLS.includes(String(item.tool.name || "").split("/").pop()!));
}

export function isPendingLook(look: MemberLook | null | undefined): boolean {
  return Boolean(look && look.pending && !look.shape);
}

export function lookSig(look: MemberLook | null | undefined): string {
  if (!look) return "";
  if (look.shape) return `${look.shape}/${look.color}`;
  return look.pending ? "pending" : "";
}

export function stepIcon(item: StepLike): string {
  if (item.icon) return item.icon;
  if (item.kind === "thought") return "lightbulb";
  return (item.tool && item.tool.icon) || "build";
}

// ---- Board Communication ----------------------------------------------------

const BOARD_TOOLS = ["post_message", "read_board", "swarm"];

export function boardToolName(item: StepLike): string {
  if (item.kind !== "tool" || !item.tool) return "";
  const name = String(item.tool.name || "").split("/").pop() || "";
  return BOARD_TOOLS.includes(name) ? name : "";
}

export function mentionsIn(text: unknown): string[] {
  const out: string[] = [];
  String(text || "").replace(/(^|[\s(（【"'])@(#?[\w.-]+)/g, (_, __, name) => {
    const who = name.replace(/[.,:;!?)）】]+$/, "");
    if (who && !out.includes(who)) out.push(who);
    return "";
  });
  return out;
}

export function seqIn(text: unknown): number | null {
  const m = String(text || "").match(/#(\d+)/);
  return m ? Number(m[1]) : null;
}

export function boardPosts(item: ChatItem): BoardPost[] {
  const t: ToolInfo = item.tool || {};
  const name = boardToolName(item);
  if (t.status === "failed" || t.status === "canceled") return [];
  if (name === "post_message") {
    if (!t.post) return [];
    const seq = seqIn(t.summary);
    return [{ id: item.id, dir: "out", title: t.title || "", text: t.post, to: mentionsIn(t.post), seq: seq ?? undefined, ts: item.ts }];
  }
  if (name === "read_board") {
    return (t.posts || []).map((p: RawBoardPost, i: number) => ({
      id: `${item.id}-${i}`, dir: "in", agent: p.agent, title: p.title || "", text: p.text || "",
      seq: p.seq, done: Boolean(p.done), ts: item.ts,
    }));
  }
  if (name === "swarm" && t.member) {
    const agent = typeof t.member === "string" ? t.member : String(t.member.name || t.member.id || "");
    const seq = seqIn(t.summary);
    return [{ id: item.id, dir: "spawn", agent, title: t.title || "", text: t.post || "", seq: seq ?? undefined, ts: item.ts }];
  }
  return [];
}

export function boardBody(post: BoardPost): string {
  let text = String(post.text || "");
  const names = post.dir === "out" ? (post.to || []) : [];
  text = text.replace(/^(?:@[\w.#-]+[ \t]*)+/, (m) => {
    const mentioned = mentionsIn(m);
    return post.dir === "out" && !mentioned.every((w) => names.includes(w)) ? m : "";
  });
  text = text.replace(/^\[done\][ \t]*/i, "");
  return text.replace(/^\s+/, "");
}

export function boardWho(name: unknown): string {
  return String(name || "").replace(/^@/, "");
}

// ---- Time & Note Formatting -------------------------------------------------

export function formatSpan(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  if (s < 3600) return s % 60 === 0 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 60)}m ${s % 60}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function formatNote(text: unknown): string {
  const s = String(text || "");
  const idx = s.indexOf(" timer: Timer has expired");
  if (idx >= 0) return `Timer "${s.slice(0, idx)}" went off`;
  if (s.endsWith(" finished")) return `Background task "${s.slice(0, -9)}" finished`;
  return s;
}

export const TIME_SEP_GAP = 15 * 60;
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function dayStamp(ts: number): number {
  const d = new Date(ts * 1000);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function formatClock(ts: unknown): string {
  if (typeof ts !== "number" || !ts) return "";
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// Resolve undated times on hover, using today's date in the source zone.
// The browser applies the local daylight-saving offset on the indicated date.
export function localClock(value: string, hours: number, lang: Lang) {
  const offset = hours * 3_600_000;
  const fixed = value.includes("T");
  const day = fixed ? value.slice(0, 10) : new Date(Date.now() + offset).toISOString().slice(0, 10);
  const local = new Date(Date.parse(day + "T" + value.slice(-5) + "Z") - offset);
  const wall = new Date(local.getTime() - local.getTimezoneOffset() * 60000).toISOString();
  const localDay = wall.slice(0, 10);
  const shift = fixed || localDay === day ? "" : localDay > day ? L(lang, " next day", " 次日") : L(lang, " previous day", " 前一天");
  return L(lang, "Local time ", "本地时间 ") + (fixed ? localDay + " " : "") + wall.slice(11, 16) + shift;
}

export function dayHeading(ts: unknown, lang: Lang): string {
  if (typeof ts !== "number" || !ts) return "";
  const d = new Date(ts * 1000);
  const now = new Date();
  const days = Math.round((dayStamp(now.getTime() / 1000) - dayStamp(ts)) / 86400000);
  if (days === 0) return L(lang, "Today", "今天");
  if (days === 1) return L(lang, "Yesterday", "昨天");
  if (days > 1 && days < 7) return lang === "zh" ? WEEKDAYS_ZH[d.getDay()] : WEEKDAYS_EN[d.getDay()];
  if (lang === "zh") {
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
  }
  const md = `${MONTHS_EN[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? md : `${md}, ${d.getFullYear()}`;
}

export function timeSepLabel(ts: unknown, since: unknown, lang: Lang): string {
  if (typeof ts !== "number" || !ts) return "";
  const clock = formatClock(ts);
  const cur = dayStamp(ts);
  if (typeof since === "number" && since > 0) {
    if (cur !== dayStamp(since)) return `${dayHeading(ts, lang)} ${clock}`.trim();
    if (ts - since >= TIME_SEP_GAP) return clock;
    return "";
  }
  return cur !== dayStamp(Date.now() / 1000) ? `${dayHeading(ts, lang)} ${clock}`.trim() : "";
}

export function formatHoverTimestamp(ts: unknown, lang: Lang): string {
  if (typeof ts !== "number" || !ts) return "";
  const clock = formatClock(ts);
  if (!clock) return "";
  const heading = dayHeading(ts, lang);
  return heading ? `${heading} ${clock}` : clock;
}

export function needsTimeGap(ts: unknown, since: unknown, day: unknown): boolean {
  if (typeof ts !== "number" || !ts) return false;
  if (day) return true;
  return typeof since === "number" && since > 0 && ts - since >= TIME_SEP_GAP;
}

// ---- Connection errors & Item Normalization ---------------------------------

export const NET_NOTICE_RE = /^\s*(?:⚠️?\s*)?There was a network issue connecting to the server/;
const CONN_ERROR_RE = /\b(?:unexpected )?EOF\b|\bECONN(?:RESET|REFUSED|ABORTED)\b|\bETIMEDOUT\b/;
const CONN_PHRASE_RE = /TLS handshake timeout|connection (?:reset by peer|refused|dropped)|broken pipe|i\/o timeout|no such host|network is unreachable|stream disconnected before completion|error sending request/i;

export function isConnectionError(text: unknown): boolean {
  const s = String(text || "");
  return NET_NOTICE_RE.test(s) || CONN_ERROR_RE.test(s) || CONN_PHRASE_RE.test(s);
}

export function stripVoiceRecording(text: string): string {
  return text.indexOf("<voice-recording>") < 0
    ? text
    : text.replace(/\s*<voice-recording>[\s\S]*?<\/voice-recording>\s*/g, "\n\n").trim();
}

export function normalizeItem(raw: Record<string, unknown>): ChatItem {
  const item = Object.assign({ id: "", ord: 0, kind: "", ts: 0, text: "" }, raw) as ChatItem;
  if (typeof item.ord !== "number") item.ord = 0;
  if (item.kind === "user" && typeof item.text === "string") item.text = stripVoiceRecording(item.text);
  if ((item.kind === "agent" || item.kind === "commentary") && NET_NOTICE_RE.test(String(item.text || ""))) item.kind = "error";
  if (item.kind === "error") item.conn = isConnectionError(item.text);
  return item;
}

// ---- Explicit Messaging & Cards ---------------------------------------------

export const NO_REPLY_RE = /^[\s`*_]*NO_REPLY/;
const NO_REPLY_LINE_RE = /^[ \t]*[*_`]*NO_REPLY(?:[*_`]*[ \t.。!！]*$|(?=[A-Z]))/;
const CARD_PRESS_RE = /^Pressed the button "(.+)" \(action_id: ([^)]+)\) on card (msg_\d+)\.$/;
export const SLASH_COMPACT_RE = /^\/compact(?:\s+[\s\S]*)?$/i;
export const SLASH_RECYCLE_BARE_RE = /^\/recycle\s*$/i;
export const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

export function parseCardPress(text: unknown): { label: string; actionId: string; msgId: string } | null {
  const m = CARD_PRESS_RE.exec(String(text || "").trim());
  if (!m) return null;
  return { label: m[1], actionId: m[2], msgId: m[3] };
}

export function normalizeUserMsg(tool: ToolInfo | undefined) {
  const raw: Record<string, unknown> = tool && tool.msg && typeof tool.msg === "object" ? tool.msg : {};
  const ids = Array.isArray(raw.ids) ? raw.ids.map(String).filter(Boolean) : [];
  const headId = String(raw.head_id || raw.headId || ids[0] || "");
  const bubbles = Array.isArray(raw.bubbles)
    ? raw.bubbles.map((b: unknown) => String(b || "").trim()).filter(Boolean)
    : [];
  const refsRaw = raw.referenced_agent_ids || raw.referencedAgentIds;
  const refs = Array.isArray(refsRaw) ? refsRaw.map((s: unknown) => String(s || "").trim().replace(/^@/, "")).filter(Boolean).slice(0, 3) : [];
  const qrRaw = raw.suggested_replies || raw.suggestedReplies;
  const suggestedReplies = Array.isArray(qrRaw) ? qrRaw.map((s: unknown) => String(s || "").trim()).filter(Boolean).slice(0, 3) : [];
  const outRaw = raw.attached_outputs || raw.attachedOutputs;
  const attachedOutputs: AttachedOutput[] = Array.isArray(outRaw)
    ? outRaw.filter((o: unknown): o is AttachedOutput => {
        if (!o || typeof o !== "object") return false;
        const rec = o as Record<string, unknown>;
        return (rec.kind === "file" || rec.kind === "link") && Boolean(rec.ref);
      }).slice(0, 6)
    : [];
  const rawCard = raw.card && typeof raw.card === "object" ? (raw.card as Record<string, unknown>) : null;
  const card = rawCard && Array.isArray(rawCard.blocks) && rawCard.blocks.length ? rawCard : null;
  const cardDesign = raw.card_design && typeof raw.card_design === "object"
    ? (raw.card_design as Record<string, unknown>)
    : (raw.cardDesign && typeof raw.cardDesign === "object" ? (raw.cardDesign as Record<string, unknown>) : null);
  const rawWidget = raw.widget && typeof raw.widget === "object" ? (raw.widget as Record<string, unknown>) : null;
  const widgetType = rawWidget ? String(rawWidget.type || "").trim() : "";
  const widgetCode = rawWidget ? String(rawWidget.widget_code ?? rawWidget.widgetCode ?? "").trim() : "";
  const widgetTitle = rawWidget && typeof rawWidget.title === "string" ? rawWidget.title.trim() : undefined;
  const widget: WidgetPayload | null = widgetType === "draft" ? { type: "draft" } : (widgetType === "ui-card" || widgetType === "visualize") && widgetCode
    ? (widgetTitle ? { type: widgetType, widget_code: widgetCode, title: widgetTitle } : { type: widgetType, widget_code: widgetCode })
    : null;
  const lastMessage = Boolean(raw.last_message ?? raw.lastMessage);
  const notify = raw.notify !== false;
  const decisionIds = raw.decision_ids ?? raw.decisionIds;
  const live = Array.isArray(decisionIds) && decisionIds.length > 0;
  return { live, decisionIds: live ? decisionIds.map(String) : undefined, ids, headId, bubbles, refs, suggestedReplies, attachedOutputs, card, cardDesign, widget, lastMessage, notify };
}

export function cardHeaderText(card: Record<string, unknown> | null | undefined): string {
  if (!card || !Array.isArray(card.blocks)) return "";
  const h = (card.blocks as Record<string, unknown>[]).find((b) => b && b.type === "header" && typeof b.text === "string");
  return h && typeof h.text === "string" ? h.text.trim() : "";
}

export function findCardButton(
  card: Record<string, unknown> | null | undefined,
  actionId: string,
  cardDesign: Record<string, unknown> | null | undefined,
  lang: Lang,
): CardButtonSpec | null {
  if (!actionId) return null;
  if (card && Array.isArray(card.blocks)) {
    for (const b of card.blocks as Record<string, unknown>[]) {
      if (!b || b.type !== "actions" || !Array.isArray(b.elements)) continue;
      for (const el of b.elements as CardButtonSpec[]) {
        if (el && String(el.id || "") === actionId) return el;
      }
    }
  }
  if (cardDesign && typeof cardDesign === "object") {
    if (actionId === "dismiss") {
      const dismissLbl = String(cardDesign.dismiss_label || cardDesign.dismissLabel || "").trim() || L(lang, "Later", "稍后再说");
      return { id: "dismiss", label: dismissLbl, done_label: L(lang, "Deferred", "已暂缓"), style: "default" };
    }
    if (Array.isArray(cardDesign.options)) {
      for (let i = 0; i < cardDesign.options.length; i += 1) {
        const opt = cardDesign.options[i] as Record<string, unknown>;
        if (!opt || typeof opt !== "object") continue;
        const oid = String(opt.id || opt.button_id || opt.button || opt.value || opt.key || `opt_${i + 1}`).trim();
        if (oid && oid === actionId) {
          const lbl = String(opt.label || opt.title || opt.text || oid).trim();
          return { id: oid, label: lbl, done_label: L(lang, `Selected ${lbl}`, `已选择 ${lbl}`), style: "primary" };
        }
      }
    }
  }
  return null;
}

export function isExplicitSilentTool(it: StepLike | null | undefined): boolean {
  return Boolean(it && it.kind === "tool" && it.tool && it.tool.name === "no_reply_needed" && it.tool.status === "done");
}

export function isExplicitUserMsgTool(it: StepLike | null | undefined): boolean {
  return Boolean(it && it.kind === "tool" && it.tool && it.tool.name === "user_message" && it.tool.status === "done");
}

export function isExplicitUpdateTool(it: StepLike | null | undefined): boolean {
  return Boolean(it && it.kind === "tool" && it.tool && it.tool.name === "update_message" && it.tool.status === "done");
}

export function isExplicitMessagingTool(it: StepLike | null | undefined): boolean {
  return isExplicitUserMsgTool(it) || isExplicitSilentTool(it) || isExplicitUpdateTool(it);
}

export function isNoReply(text: unknown): boolean {
  return NO_REPLY_RE.test(String(text || ""));
}

export function stripNoReplyLines(text: unknown): string {
  const raw = String(text || "");
  if (!raw || isNoReply(raw) || !raw.includes("NO_REPLY")) return raw;
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let fence = "";
  let removed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fm = FENCE_RE.exec(line);
    if (fm) {
      const mark = fm[1];
      if (!fence) fence = mark[0].repeat(mark.length);
      else if (line.trimStart().startsWith(fence) && !line.trimStart().slice(fence.length).trim()) fence = "";
      out.push(line);
      continue;
    }
    if (!fence && NO_REPLY_LINE_RE.test(line)) { removed = true; continue; }
    out.push(line);
  }
  return removed ? out.join("\n").replace(/\n{3,}/g, "\n\n").trim() : raw;
}

// ---- Quotes, Pending Items & Artifacts --------------------------------------

export function splitLeadingQuote(raw: unknown): { quote: string; body: string } {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  if (!lines.length || !/^\s*>/.test(lines[0])) return { quote: "", body: text };
  const quoteLines: string[] = [];
  let i = 0;
  while (i < lines.length && /^\s*>/.test(lines[i])) {
    quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
    i += 1;
  }
  while (i < lines.length && lines[i].trim() === "") i += 1;
  const quote = quoteLines.join("\n");
  const body = lines.slice(i).join("\n");
  if (!quote.trim()) return { quote: "", body: text };
  return { quote, body };
}

export function squash(text: unknown): string {
  return String(text || "").replace(/\s+/g, " ").trim();
}

export function isPendingUserItem(item: StepLike | null | undefined): boolean {
  return Boolean(
    item &&
    item.kind === "user" &&
    (item.local === "sending" || item.local === "failed" || item.queued === true || item.live === true),
  );
}

export function userHistory(items: ChatItem[]): string[] {
  const out: string[] = [];
  for (let i = items.length - 1; i >= 0 && out.length < 50; i -= 1) {
    const it = items[i];
    if (it.kind !== "user" || !it.text) continue;
    const t = String(it.text).trim();
    if (!t || (out.length && out[out.length - 1] === t)) continue;
    out.push(t);
  }
  return out;
}

export function pendingKind(item: StepLike): "failed" | "queued" | "sending" {
  if (item.local === "failed") return "failed";
  if (item.queued) return "queued";
  return "sending";
}

export function userAttachmentCount(item: StepLike): number {
  const media = Array.isArray(item.media) ? item.media : [];
  const names = new Set(media.map((m) => m.name));
  const extra = (Array.isArray(item.attachments) ? item.attachments : []).filter((n: string) => !names.has(n));
  return media.length + extra.length;
}

export function pendingContentKey(item: StepLike): string {
  return `${squash(item.text)}|${userAttachmentCount(item)}`;
}

export function inferArtifactKind(nameOrPath: unknown): string {
  const clean = String(nameOrPath || "").split("?")[0].split("#")[0].toLowerCase();
  if (/\.(md|markdown)$/.test(clean)) return "markdown";
  if (/\.(html?|htm)$/.test(clean)) return "html";
  if (/\.(png|jpe?g|webp|gif|svg|heic)$/.test(clean)) return "image";
  return "file";
}

export function artifactIcon(kind: string): string {
  switch (kind) {
    case "markdown": return "description";
    case "html": return "widgets";
    case "image": return "image";
    default: return "article";
  }
}

export function sameOriginFetchUrl(url: string): string {
  if (!url) return "";
  if (window.location && window.location.protocol === "swarm:") {
    if (/^swarm:\/\/api\//i.test(url)) {
      return `swarm://app/__api/${url.slice("swarm://api/".length)}`;
    }
    if (url.startsWith("/v1/")) {
      return `swarm://app/__api${url}`;
    }
  }
  return url;
}

export function langFromPath(filePath: unknown): string {
  const ext = (String(filePath || "").split(".").pop() || "").toLowerCase();
  const map: Record<string, string> = {
    js: "js", mjs: "js", cjs: "js", ts: "ts", tsx: "tsx", jsx: "jsx",
    py: "python", swift: "swift", rs: "rust", go: "go", sh: "bash", zsh: "zsh",
    json: "json", yaml: "yaml", yml: "yaml", toml: "toml", css: "css",
    html: "html", htm: "html", xml: "xml", diff: "diff", patch: "diff",
    sql: "sql", md: "markdown", txt: "text",
  };
  return map[ext] || "text";
}

export function fileOutputSub(ref: unknown): string {
  const clean = String(ref || "").split(/[?#]/)[0];
  const parts = clean.split("/").filter(Boolean);
  const base = parts[parts.length - 1] || clean;
  const extM = /\.([A-Za-z0-9]{1,8})$/.exec(base);
  const extMap: Record<string, string> = {
    md: "Markdown", txt: "Text", pdf: "PDF", json: "JSON", yaml: "YAML", yml: "YAML",
    html: "HTML", css: "CSS", js: "JavaScript", ts: "TypeScript", py: "Python", swift: "Swift",
    csv: "CSV", zip: "Archive", tar: "Archive", gz: "Archive",
  };
  const kindLabel = extM ? (extMap[extM[1].toLowerCase()] || extM[1].toUpperCase()) : "File";
  const dir = parts.length > 2 ? parts.slice(-3, -1).join("/") : (parts.length === 2 ? parts[0] : "");
  return dir ? `${kindLabel} / ${dir}` : kindLabel;
}

export function parseCardTimestampMs(obj: Record<string, unknown> | null | undefined): number {
  if (!obj || typeof obj !== "object") return 0;
  if (typeof obj.timestamp === "number" && Number.isFinite(obj.timestamp)) {
    return obj.timestamp > 1e12 ? obj.timestamp : obj.timestamp * 1000;
  }
  if (typeof obj.iso === "string" && obj.iso.trim()) {
    const parsed = Date.parse(obj.iso.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function formatCardCountdown(targetMs: number, lang: Lang): string {
  const diff = Math.round((targetMs - Date.now()) / 1000);
  if (diff <= 0) return L(lang, "Expired", "已到期");
  if (diff < 3600) {
    const m = Math.floor(diff / 60);
    const s = diff % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  const h = Math.floor(diff / 3600);
  const m = Math.floor((diff % 3600) / 60);
  return m ? L(lang, `${h}h ${m}m`, `${h} 小时 ${m} 分`) : L(lang, `${h}h`, `${h} 小时`);
}

export function formatCardRelative(targetMs: number, lang: Lang): string {
  const diff = Math.round((targetMs - Date.now()) / 60000);
  if (Math.abs(diff) < 1) return L(lang, "Just now", "刚刚");
  if (diff > 0) {
    if (diff < 60) return L(lang, `in ${diff}m`, `${diff} 分钟后`);
    const h = Math.round(diff / 60);
    return L(lang, `in ${h}h`, `${h} 小时后`);
  }
  const ago = -diff;
  if (ago < 60) return L(lang, `${ago}m ago`, `${ago} 分钟前`);
  const h = Math.round(ago / 60);
  return L(lang, `${h}h ago`, `${h} 小时前`);
}
