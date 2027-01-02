// Marks: the app's `Looks`, from the same tables (badge-data.js). A conversation's mark is its own pick,
// else drawn from its agent's board id, else from its id.
import type { AgentRecord } from "@agentix/protocol";
import type { Look } from "../shared/badge";
import { plain } from "../shared/hub-data";
import { S, type ShellSession } from "./store";

const DATA = window.BADGE_DATA || { palette: [], glyphs: {}, rules: [] };
const RULES: [RegExp, string, number][] = (DATA.rules || [])
  .map(([src, glyph, w]): [RegExp, string, number] | null => {
    try { return [new RegExp(src, "gi"), glyph, w || 1]; } catch (_) { return null; }
  })
  .filter((r): r is [RegExp, string, number] => r !== null);
const valid = (shape: unknown) => (typeof shape === "string" && DATA.glyphs[shape] ? shape : null);

function autoShape(id: string, name = "", brief = ""): string {
  const count = (re: RegExp, s: string) => Math.min((s.match(re) || []).length, 2);
  let best = "asterisk", score = 0;
  for (const [re, glyph, w] of RULES) {
    const n = w * (2 * count(re, `${id} ${name}`) + 1.2 * count(re, brief));
    if (n > score) { score = n; best = glyph; }
  }
  return best;
}

function autoColor(key: string): string {
  const auto = DATA.palette.slice(0, -1);
  if (!auto.length) return "#45505E";
  let h = 7;
  for (const ch of key) h = (Math.imul(h, 31) + ch.codePointAt(0)!) >>> 0;
  return auto[h % auto.length].ink;
}

const boardLook = (a: AgentRecord): { shape?: string; color?: string } => {
  try { return JSON.parse(a.look || "{}") || {}; } catch (_) { return {}; }
};

export function lookOf(conv: string, record?: AgentRecord): Look & { conversation: string; shape: string; color: string } {
  const s = S.sessions.get(conv) || (S.chat && S.chat.id === conv ? S.chat.state : undefined);
  const agent = record?.name || S.agents[conv] || S.retiredAgents[conv];
  const a = record || (agent && S.board.find((b) => b.name === agent));
  const picked = a ? boardLook(a) : {};
  return {
    conversation: conv,
    shape: valid(s && s.shape) || valid(picked.shape) || (agent ? autoShape(agent) : "asterisk"),
    color: (s && s.color) || picked.color || autoColor(agent || conv),
  };
}

// A board agent's mark: its conversation's when it has one.
const agentLook = (a: AgentRecord) => (
  a.session_id
    ? lookOf(a.session_id, a)
    : { shape: valid(boardLook(a).shape) || autoShape(a.name), color: boardLook(a).color || autoColor(a.name) }
);

export const stateOf = (s: Pick<ShellSession, "waitingOnYou" | "working">) => (s.waitingOnYou ? "asking" : s.working ? "working" : "idle");

export interface AgentLookInfo {
  name: string;
  shape: string;
  color: string;
  known: boolean;
  conversation?: string;
}

export interface AgentLabelMark {
  shape: string;
  color: string;
  name: string;
  label: string;
  conversation?: string;
}

/** Names and marks by id for the pages (`AppModel.agentRef`): a board id, a conversation id or the person. */
export function looksFor(ids: string[]) {
  const out: Record<string, AgentLookInfo> = {};
  for (const raw of ids) {
    const id = String(raw).replace(/^@/, "");
    if (S.person && id.toLowerCase() === S.person.id.toLowerCase()) {
      out[raw] = { name: S.person.name, shape: "people", color: "#215B8B", known: true }; // design-lint: allow (web shell acts as app host for user badge)
      continue;
    }
    const a = S.board.find((b) => b.name === id || (b.retired || []).includes(id) || b.session_id === id);
    const conv = a ? a.session_id : S.sessions.has(id) ? id : null;
    if (!a && !conv) { out[raw] = { name: id, shape: "asterisk", color: "#45505E", known: false }; continue; }
    const look = conv ? lookOf(conv) : agentLook(a!);
    const s = conv && S.sessions.get(conv);
    out[raw] = { name: (a && (a.display_name || "")) || (s && plain(s.title)) || (a && a.name) || id, shape: look.shape, color: look.color, known: true };
    if (conv) out[raw].conversation = conv;
  }
  return out;
}

/** What the app answers at `/v1/agent-labels`: every board agent's label and mark. */
export function agentLabels() {
  const labels: Record<string, string> = {}, marks: Record<string, AgentLabelMark> = {};
  for (const a of S.board) {
    const label = a.display_name || a.name;
    if (label !== a.name) labels[a.name] = label;
    const conv = a.session_id || null;
    const look = agentLook(a);
    const r: AgentLabelMark = { shape: look.shape, color: look.color, name: a.name, label };
    if (conv) { r.conversation = conv; marks[conv] = r; }
    marks[a.name] = r;
    for (const old of a.retired || []) if (!marks[old]) marks[old] = r;
  }
  return { labels, looks: marks, pending: false };
}
