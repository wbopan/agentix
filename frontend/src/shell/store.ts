// The shell's state: what it read from the hub, where it is, and the open chat. Plain objects changed in
// place by the modules that own them (hub reads, the change stream, the host protocol), which then call
// `changed()`; React reads them through `useShell()`.
import { useSyncExternalStore } from "react";
import { normalizeQuote } from "./quote";

export type Route = { name: "new" | "channels" | "wiki" } | { name: "chat"; id: string };
export type PageName = "chat" | "channels" | "wiki";

export interface Chat {
  id: string;
  items: Map<string, any>;
  state: any;
  hasOlder: boolean;
  oldestId: string | null;
  loaded: boolean;
  loadingOlder?: boolean;
  seq: number;
}

export interface Frame { el: HTMLIFrameElement | null; ready: boolean; win: any }

export interface DetailState {
  open: boolean; sessionId: string; tab: "status" | "steps"; info: any; expandedId: string; showAllSubs: boolean;
  fullItems: Map<string, any>; windowHrs: number; granSec: number; timelineOpen: boolean; showTriggers: boolean;
  search: string; filters: Set<string>; collapsedTurns: Set<string>; autoFollow: boolean;
}

export interface DraftEntry { text: string; quote: string | null }

export const S = {
  boot: "",
  seq: 0,
  sessions: new Map<string, any>(),
  pins: [] as any[],
  agents: {} as Record<string, string>,
  board: [] as any[],
  boardAt: 0,
  meta: null as any,
  person: null as { id: string; name: string; lang?: string } | null,
  route: { name: "new" } as Route,
  chat: null as Chat | null,
  // The app's pages, in the order they were first opened: each stays loaded once opened.
  frames: new Map<PageName, Frame>(),
  sending: false,
  homeError: null as string | null,
  note: "",
  drawer: false,
  lightbox: "",
  detail: null as DetailState | null,
  drafts: new Map<string, DraftEntry>(),
  quoteFocusTick: 0,
};

export const draftKey = (r: Route = S.route): string => (r.name === "chat" ? `chat:${r.id}` : "new");

export function getDraft(r: Route = S.route): DraftEntry {
  return S.drafts.get(draftKey(r)) || { text: "", quote: null };
}

export function setDraft(next: Partial<DraftEntry>, r: Route = S.route) {
  const k = draftKey(r);
  const prev = getDraft(r);
  const merged: DraftEntry = {
    text: next.text !== undefined ? next.text : prev.text,
    quote: next.quote !== undefined ? next.quote : prev.quote,
  };
  if (!merged.text && !merged.quote) S.drafts.delete(k);
  else S.drafts.set(k, merged);
  changed();
}

export function setPendingQuote(raw: string, focus = true) {
  const text = normalizeQuote(raw);
  if (!text) return;
  setDraft({ quote: text });
  if (focus) { S.quoteFocusTick += 1; changed(); }
}

let version = 0;
const listeners = new Set<() => void>();

export function changed() {
  version += 1;
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
export const useShell = () => useSyncExternalStore(subscribe, () => version);

export const narrow = () => window.matchMedia("(max-width: 799px)").matches;
export const touch = () => window.matchMedia("(pointer: coarse)").matches;

// The open chat when the route shows it.
export const routeChat = (): Chat | null => {
  const r = S.route;
  return r.name === "chat" && S.chat && S.chat.id === r.id ? S.chat : null;
};
