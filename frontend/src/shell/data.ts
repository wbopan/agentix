// The conversation list and the board, read from the hub.
import { apiCamel, api } from "./hub";
import { changed, S } from "./store";

export async function loadList() {
  const d = await apiCamel("GET", "/v1/sessions");
  S.boot = d.boot || S.boot;
  S.seq = Math.max(S.seq, d.seq || 0);
  S.sessions = new Map((d.sessions || []).map((s: any) => [s.id, s]));
  S.pins = (d.pins && d.pins.toplevel) || [];
  S.agents = d.agents || {};
  await loadBoard();
  changed();
}

// The board's agents (names and marks), read again at most every 30 s.
export async function loadBoard(force?: boolean) {
  if (!force && Date.now() - S.boardAt < 30000) return;
  S.boardAt = Date.now();
  try { S.board = (await api("GET", "/api/agents")) || []; } catch (_) { /* marks fall back to ids */ }
}

let listTimer = 0;
export const refreshList = () => {
  clearTimeout(listTimer);
  listTimer = window.setTimeout(() => loadList().catch(() => {}), 300);
};
