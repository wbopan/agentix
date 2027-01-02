// The conversation list and the board, read from the hub.
import type { AgentRecord } from "@agentix/protocol";
import { apiCamel, api } from "./hub";
import { changed, moveDraft, S, type PinEntry, type ShellSession } from "./store";

interface SessionsResponse {
  archivedSessions?: string[];
  homeAgent?: string;
  boot?: string;
  seq?: number;
  sessions?: ShellSession[];
  pins?: { toplevel?: PinEntry[] };
  agents?: Record<string, string>;
}

let deferredList = false;

export function finishSending() {
  S.sending = false;
  if (deferredList) {
    deferredList = false;
    refreshList();
  }
  changed();
}

export async function loadList() {
  const previous = S.homeID;
  const d = await apiCamel<SessionsResponse>("GET", "/v1/sessions");
  const home = d.sessions?.find(s => s.isHome || (d.homeAgent && d.agents?.[s.id] === d.homeAgent))?.id || "";
  // A send or recycle response promotes the mounted transcript in place. A concurrent
  // list must neither navigate first nor restore its predecessor after the promotion.
  if (previous !== S.homeID) return refreshList();
  if (previous && home && previous !== home) {
    if (S.sending) {
      deferredList = true;
      return;
    }
    moveDraft(previous, home);
  }
  S.boot = d.boot || S.boot;
  S.seq = Math.max(S.seq, d.seq || 0);
  S.sessions = new Map((d.sessions || []).map((s) => [s.id, s]));
  // Manual marks can change on another device with only a list event.
  // An open detail snapshot must not keep blocking future read receipts.
  if (S.chat && S.sessions.has(S.chat.id)) S.chat.state.manualUnread = !!S.sessions.get(S.chat.id)?.manualUnread;
  S.pins = (d.pins && d.pins.toplevel) || [];
  S.agents = d.agents || {};
  S.archivedSessions = new Set(d.archivedSessions);
  S.homeID = home;
  if (S.homeID && previous !== S.homeID && (S.route.name === "waiting" && ["", "#/", "#/new"].includes(location.hash) ||
      S.route.name === "chat" && S.route.id === previous)) {
    location.replace('#/chat/' + encodeURIComponent(S.homeID));
  }
  await loadBoard();
  changed();
}

// The board's agents (names and marks), read again at most every 30 s.
export async function loadBoard(force?: boolean) {
  if (!force && Date.now() - S.boardAt < 30000) return;
  S.boardAt = Date.now();
  try { S.board = (await api<AgentRecord[]>("GET", "/api/agents")) || []; } catch (_) { /* marks fall back to ids */ }
}

let listTimer = 0;
export const refreshList = () => {
  clearTimeout(listTimer);
  listTimer = window.setTimeout(() => loadList().catch(() => {}), 300);
};
