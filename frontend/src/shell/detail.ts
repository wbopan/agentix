// Agent Detail (the Unified Trace Studio on a wide window, Status and Steps tabs on a narrow one):
// what it shows, and what it reads from the hub. Drawn by AgentDetail.tsx.
import { apiCamel } from "./hub";
import { changed, S, type DetailState, type ShellItem, type ShellSessionInfo } from "./store";
import { t } from "../shared/i18n";

const fresh = (): DetailState => ({
  open: false, sessionId: "", tab: "status", info: null, expandedId: "", showAllSubs: false,
  fullItems: new Map(), windowHrs: 24, granSec: 900, timelineOpen: true, showTriggers: false,
  search: "", filters: new Set(), collapsedTurns: new Set(), autoFollow: true,
});

// The detail's state, made once and kept across openings (its window, filters and folds stay).
export const detail = (): DetailState => (S.detail ??= fresh());

export async function openAgentDetail(sid: string | null | undefined, tab: DetailState["tab"], itemId?: string) {
  if (!sid) return;
  const d = detail();
  if (d.sessionId !== sid) {
    d.info = null;
    d.fullItems.clear();
    d.collapsedTurns.clear();
  }
  const target = itemId && S.chat?.id === sid ? S.chat.items.get(itemId) : undefined;
  Object.assign(d, { open: true, sessionId: sid, tab, expandedId: target?.id || "", revealId: target?.id, showAllSubs: false, showTriggers: false });
  if (target) {
    d.autoFollow = false;
    // An explicit link must be reachable even if the last inspection was filtered.
    d.search = "";
    d.filters.clear();
    if (target.kind !== "event") void expandStep(target.id, true);
  }
  changed();
  try {
    const info = await apiCamel<ShellSessionInfo>("GET", `/v1/sessions/${encodeURIComponent(sid)}/info`);
    if (d.open && d.sessionId === sid) { d.info = info; changed(); }
  } catch (_) { /* the detail shows what the chat has */ }
}

export function closeAgentDetail() {
  if (!S.detail || !S.detail.open) return;
  S.detail.open = false;
  changed();
}

export function renderDetailIfOpen() {
  if (S.detail?.open) changed();
}

// A step opened in full: its whole item, read once.
export async function expandStep(itemId: string, wide: boolean) {
  const d = detail();
  d.expandedId = !wide && d.expandedId === itemId ? "" : itemId;
  d.autoFollow = false;
  changed();
  if (d.expandedId && !d.fullItems.has(itemId) && d.sessionId) {
    const sid = d.sessionId;
    try {
      const r = await apiCamel<{ item?: ShellItem }>("GET", `/v1/sessions/${encodeURIComponent(sid)}/items/${encodeURIComponent(itemId)}`);
      if (r?.item && d.sessionId === sid) { d.fullItems.set(itemId, r.item); changed(); }
    } catch (_) { /* the short form stays */ }
  }
}

// ---- What a step is ------------------------------------------------------------------------------

export const CATS: [string, string, string][] = [
  ["user", "User", "#007AFF"],
  ["message", "Replies", "#248A3D"],
  ["shell", "Shell", "#C97A00"],
  ["file", "Files", "#0E8A8A"],
  ["board", "Board", "#5856D6"],
  ["thought", "Think", "#8E8E93"],
  ["error", "Errors", "#D70015"],
];
export const CAT_COLOR: Record<string, string> = Object.fromEntries([...CATS.map(([k, , c]) => [k, c]), ["wake", "#6E6E73"]]);

export function classify(it: ShellItem | null | undefined): string {
  if (!it) return "file";
  const k = it.kind;
  if (k === "user") return "user";
  if (k === "inbox" || k === "wake") return it.cite && String(it.cite).trim() ? "user" : "wake";
  if (k === "agent" || k === "commentary") return "message";
  if (k === "thought") return "thought";
  if (k === "error") return "error";
  if (k === "tool") {
    const t = it.tool || {};
    if (t.status === "failed") return "error";
    const nm = String(t.name || "").toLowerCase();
    const ic = String(t.icon || "").toLowerCase();
    if (nm.includes("send_message") || nm === "user_message") return "message";
    if (/post|read_board|agentix|spawn|agents|conversation|no_reply|subscribe/.test(nm)) return "board";
    if (ic === "terminal" || ic === "command" || /command|exec|bash|shell|terminal/.test(nm)) return "shell";
    return "file";
  }
  return "wake";
}

const PROSE_KINDS = new Set(["thought", "agent", "commentary", "user", "inbox", "wake"]);
const PROSE_TOOLS = new Set([
  "think", "thinking", "thought", "reasoning", "reflect",
  "sequentialthinking", "sequential_thinking",
  "send_message", "user_message", "update_message",
  "post", "post_message", "no_reply_needed", "report_issue",
  "ask_question", "feedback", "spawn", "swarm", "invoke_subagent", "agent",
]);

function stripMcpPrefix(name: string): string {
  return name.replace(/^mcp__.+?__/, "").replace(/^mcp_[^_]+_[^_]+_/, "");
}

function rawToolName(it: ShellItem): string {
  const name = String(it.tool?.name || "");
  if (name === "call_mcp_tool" && typeof it.tool?.args === "string") {
    try {
      const parsed = JSON.parse(it.tool.args) as Record<string, unknown>;
      if (typeof parsed?.ToolName === "string" && parsed.ToolName) {
        return parsed.ToolName;
      }
    } catch (_) { /* fall back to outer name */ }
  }
  return name;
}

/** Whether a step is thinking or prose-paragraph-primary and should render in full without folding. */
export function isProseStep(it: ShellItem | null | undefined): boolean {
  if (!it) return false;
  if (PROSE_KINDS.has(it.kind)) return true;
  if (it.kind !== "tool") return false;
  const name = stripMcpPrefix(rawToolName(it)).toLowerCase();
  if (PROSE_TOOLS.has(name)) return true;
  return name.startsWith("think_") || name.endsWith("_thinking") || name.endsWith("_thought");
}

export function bodyText(it: ShellItem | null | undefined): string {
  if (!it) return "";
  if (it.kind === "user") return it.text || "";
  if (it.kind === "inbox" || it.kind === "wake") {
    const c = (it.cite || "").trim();
    const b = (it.text || "").trim();
    if (c && b && c !== b) return `${c}\n\n${b}`;
    return c || b;
  }
  if (it.kind === "tool") {
    const t = it.tool || {};
    if (t.name === "user_message" && t.msg && Array.isArray(t.msg.bubbles)) return t.msg.bubbles.filter(Boolean).join("\n\n");
    if (t.post) return t.post;
    return [t.done || t.doing || t.name, t.command, t.args, t.output].filter(Boolean).join("\n\n");
  }
  return it.text || "";
}

// ---- Numbers --------------------------------------------------------------------------------------

export function shortTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(Math.round(n));
}
export function shortMoney(v: number, est?: boolean): string {
  const p = est ? "~" : "";
  if (!Number.isFinite(v) || v <= 0) return `${p}$0`;
  if (v < 0.001) return "<$0.001";
  return `${p}$${v >= 0.1 ? v.toFixed(2) : v.toFixed(3)}`;
}
export function shortSpan(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0m";
  const m = Math.round(sec / 60);
  if (m < 1) return `${Math.round(sec)}s`;
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}
export function clockOf(ts: number): string {
  if (!ts || ts <= 0) return "";
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
export function relCountdown(ts: number): string {
  const mins = Math.round((ts - Date.now() / 1000) / 60);
  if (mins <= 0) return t("due now");
  if (mins < 60) return t("in {m}m", { m: mins });
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h < 18) return m ? t("in {h}h {m}m", { h, m }) : t("in {h}h", { h });
  return t("tomorrow");
}
