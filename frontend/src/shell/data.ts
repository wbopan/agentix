// The conversation list and the board, read from the hub.
import type { AgentRecord } from "@agentix/protocol";
import { apiCamel, api } from "./hub";
import { changed, S, type PinEntry, type ShellSession } from "./store";

interface SessionsResponse {
  homeAgent?: string;
  boot?: string;
  seq?: number;
  sessions?: ShellSession[];
  pins?: { toplevel?: PinEntry[] };
  agents?: Record<string, string>;
}

export async function loadList() {
  const d = await apiCamel<SessionsResponse>("GET", "/v1/sessions");
  S.boot = d.boot || S.boot;
  S.seq = Math.max(S.seq, d.seq || 0);
  S.sessions = new Map((d.sessions || []).map((s) => [s.id, s]));
  S.pins = (d.pins && d.pins.toplevel) || [];
  S.agents = d.agents || {};
  const previous = S.homeID;
  S.homeID = d.sessions?.find(s => s.isHome || (d.homeAgent && S.agents[s.id] === d.homeAgent))?.id || "";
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
