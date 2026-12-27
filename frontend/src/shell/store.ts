// The shell's state: what it read from the hub, where it is, and the open chat. Plain objects changed in
// place by the modules that own them (hub reads, the change stream, the host protocol), which then call
// `changed()`; React reads them through `useShell()`.
import type { AgentRecord, PinTree, Triggers } from "@agentix/protocol";
import { useSyncExternalStore } from "react";
import { makeTextAnnotation, type AnnotationSource, type DraftAnnotation } from "../chat/annotations";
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
  loadingOlder?: boolean;
  seq: number;
}

export interface Frame { el: HTMLIFrameElement | null; ready: boolean; win: Window | null }

export interface DetailState {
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
  board: [] as AgentRecord[],
  boardAt: 0,
  homeID: "",
  person: null as { id: string; name: string; lang?: string } | null,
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
};

export const draftKey = (r: Route = S.route): string => (r.name === "chat" ? `chat:${r.id}` : r.name);

export function moveDraft(from: string, to: string) {
  const draft = S.drafts.get(`chat:${from}`);
  if (!draft || from === to) return;
  S.drafts.delete(`chat:${from}`);
  if (!S.drafts.has(`chat:${to}`)) S.drafts.set(`chat:${to}`, draft);
}

export function getDraft(r: Route = S.route): DraftEntry {
  return S.drafts.get(draftKey(r)) || { text: "", annotations: [] };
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

// The open chat when the route shows it.
export const routeChat = (): Chat | null => {
  const r = S.route;
  return r.name === "chat" && S.chat && S.chat.id === r.id ? S.chat : null;
};
