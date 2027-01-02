// The shell's state: what it read from the hub, where it is, and the open chat. Plain objects changed in
// place by the modules that own them (hub reads, the change stream, the host protocol), which then call
// `changed()`; React reads them through `useShell()`.
import type { AgentRecord, PinTree, Triggers } from "@agentix/protocol";
import { useSyncExternalStore } from "react";
import { makeTextAnnotation, type AnnotationSource, type DraftAnnotation } from "../chat/annotations";
import { draftStore } from "../chat/draft-store";
import type { ChatItem } from "../chat/types";

export type Route = { name: "waiting" | "channels" | "wiki" } | { name: "chat"; id: string };
export type PageName = "chat" | "channels" | "wiki";

export interface ShellModelOption {
  id: string;
  name: string;
}

export interface ShellBackgroundTask {
  title?: string;
  [key: string]: unknown;
}

export interface ShellSession {
  isHome?: boolean;
  id: string;
  title?: string;
  cwd?: string;
  preview?: string;
  working?: boolean;
  waitingOnYou?: boolean;
  canSend?: boolean;
  subagent?: boolean;
  model?: string;
  models?: ShellModelOption[];
  engine?: string;
  question?: Record<string, unknown> | null;
  shape?: string | null;
  color?: string | null;
  pin?: string;
  updated?: number;
  unreadAt?: number;
  readAt?: number;
  manualUnread?: boolean;
  backgroundTasks?: ShellBackgroundTask[];
  artifacts?: Record<string, unknown>[];
  progress?: Record<string, unknown> | null;
  liveSummary?: Record<string, unknown> | null;
  items?: ShellItem[];
}

export type ShellItem = ChatItem & {
  tool?: ChatItem["tool"] & { command?: string };
  [key: string]: unknown;
};

export interface Timeline72h {
  start?: number;
  end?: number;
  fineStart?: number;
  fineBucketSeconds?: number;
  spend5mStart?: number;
  spend5m?: number[];
  spend15m?: number[];
  hourlySpend?: number[];
  spend24h?: number;
  workingSeconds24h?: number;
  estimated?: boolean;
  contextSeries?: [number, number][];
  recycles?: number[];
  compactions?: number[];
  callDots?: { ts: number; cat: string; n?: number }[];
}

export interface ContextUsage {
  used: number;
  max: number;
}

export interface ShellSessionInfo {
  model?: string;
  modelName?: string;
  timeline72h?: Timeline72h;
  cost48h?: { total: number; estimated?: boolean };
  context?: ContextUsage;
  triggers?: Triggers;
}

export type PinEntry = PinTree["toplevel"][number];

export interface Chat {
  id: string;
  items: Map<string, ShellItem>;
  state: ShellSession;
  hasOlder: boolean;
  oldestId: string | null;
  loaded: boolean;
  // IDs changed by the live feed while the previous page is in flight.
  loadingOlder?: Set<string>;
  olderFailed?: boolean;
  refreshFailed?: boolean;
  pending?: { seq: number; apply: (target: Chat) => void }[];
  seq: number;
}

export interface Frame { el: HTMLIFrameElement | null; ready: boolean; win: Window | null }

export interface DetailState {
  revealId?: string;
  open: boolean; sessionId: string; tab: "status" | "steps" | "overview"; info: ShellSessionInfo | null; expandedId: string; showAllSubs: boolean;
  fullItems: Map<string, ShellItem>; windowHrs: number; granSec: number; timelineOpen: boolean; showTriggers: boolean;
  search: string; filters: Set<string>; collapsedTurns: Set<string>; autoFollow: boolean;
}

export interface DraftEntry { text: string; annotations: DraftAnnotation[] }

export const S = {
  boot: "",
  seq: 0,
  sessions: new Map<string, ShellSession>(),
  archivedSessions: new Set<string>(),
  pins: [] as PinEntry[],
  agents: {} as Record<string, string>,
  retiredAgents: {} as Record<string, string>,
  board: [] as (AgentRecord & { unread?: boolean })[],
  boardAt: 0,
  homeID: "",
  person: null as { id: string; name: string; lang?: string; lang_auto?: boolean } | null,
  route: { name: "waiting" } as Route,
  chat: null as Chat | null,
  // The app's pages, in the order they were first opened: each stays loaded once opened.
  frames: new Map<PageName, Frame>(),
  sending: false,
  note: "",
  drawer: false,
  lightbox: "",
  detail: null as DetailState | null,
  drafts: new Map<string, DraftEntry>(),
  composerFocusTick: 0,
  connection: "" as "" | "offline" | "reconnecting" | "stalled",
  canContinue: false,
  below: null as { badge: string; count: number } | null,
  find: null as { query: string; index: number; total: number; hasOlder: boolean } | null,
};

export const draftKey = (r: Route = S.route): string => (r.name === "chat" ? `chat:${r.id}` : r.name);

const storage = (key: string) => draftStore<DraftEntry>(S.person?.id || "", key, "composer");
const loadedDrafts = new Set<string>();
function restoreDraft(key: string) {
  if (!loadedDrafts.has(key) && key.startsWith("chat:")) {
    loadedDrafts.add(key);
    const stored = storage(key).read();
    if (stored && typeof stored.text === "string" && Array.isArray(stored.annotations) &&
        stored.annotations.every(a => typeof a?.source?.label === "string" && typeof a.source.kind === "string" &&
          typeof a.id === "string" && typeof a.note === "string" && typeof a.excerpt === "string")) {
      S.drafts.set(key, stored);
    }
  }
  return S.drafts.get(key);
}

export function moveDraft(from: string, to: string) {
  const draft = restoreDraft(`chat:${from}`);
  if (!draft || from === to) return;
  // The promoted ID can already have another tab's copy in local storage.
  // Keep this tab's in-flight follow-up and any quotes together.
  if (!S.drafts.has(`chat:${to}`)) {
    loadedDrafts.add(`chat:${to}`);
    S.drafts.delete(`chat:${from}`);
    S.drafts.set(`chat:${to}`, draft);
    storage(`chat:${to}`).write(draft);
    storage(`chat:${from}`).write();
  }
}

export function getDraft(r: Route = S.route): DraftEntry {
  return restoreDraft(draftKey(r)) || { text: "", annotations: [] };
}

export function setDraft(next: Partial<DraftEntry>, r: Route = S.route) {
  const k = draftKey(r);
  const prev = getDraft(r);
  const merged: DraftEntry = {
    text: next.text !== undefined ? next.text : prev.text,
    annotations: next.annotations !== undefined ? next.annotations : prev.annotations,
  };
  if (!merged.text && !merged.annotations.length) S.drafts.delete(k);
  else S.drafts.set(k, merged);
  storage(k).write(S.drafts.get(k));
  changed();
}

export interface PendingAnnotationInput {
  text: string;
  note?: string;
  sourceKind?: string;
  sourceLabel?: string;
  sourceLocation?: string;
  sourceLines?: string;
  focus?: boolean;
  unique?: boolean;
  preserveWhitespace?: boolean;
}

export function addPendingAnnotation(input: PendingAnnotationInput) {
  const validKind = (k?: string): AnnotationSource["kind"] =>
    k === "file" || k === "pdf" || k === "image" || k === "web" || k === "artifact" ? k : "chat";
  const srcKind = validKind(input.sourceKind);
  const source: AnnotationSource = {
    kind: srcKind,
    label: input.sourceLabel || (srcKind === "chat" ? "Chat" : "Selection"),
    location: input.sourceLocation,
    lines: input.sourceLines,
  };
  const ann = makeTextAnnotation(input.text, input.note || "", source, Boolean(input.preserveWhitespace));
  if (!ann) return;
  const prev = getDraft();
  if (input.unique && prev.annotations.some((a) => a.excerpt === ann.excerpt && a.note === ann.note)) return;
  const nextList = [...prev.annotations, ann].slice(0, 20);
  setDraft({ annotations: nextList });
  if (input.focus) { S.composerFocusTick += 1; changed(); }
}

export function removePendingAnnotation(id: string, r: Route = S.route) {
  const prev = getDraft(r);
  setDraft({ annotations: prev.annotations.filter((a) => a.id !== id) }, r);
}

export function updatePendingAnnotationNote(id: string, note: string, r: Route = S.route) {
  const prev = getDraft(r);
  const trimmed = note.trim().slice(0, 2000);
  setDraft({
    annotations: prev.annotations.map((a) => (a.id === id ? { ...a, note: trimmed } : a)),
  }, r);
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
export const chatCovered = () => S.route.name !== "chat" || S.drawer || !!S.lightbox || !!S.detail?.open;

// The open chat when the route shows it.
export const routeChat = (): Chat | null => {
  const r = S.route;
  return r.name === "chat" && S.chat && S.chat.id === r.id ? S.chat : null;
};
