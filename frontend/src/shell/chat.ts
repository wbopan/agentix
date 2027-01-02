// The transcript page (/app/index.html in the chat frame): the shell hands it what ChatWebHost.swift
// would (`SwarmChat.receive`), and sends what the composer and the page ask for to the hub.
import type { MediaAttachment } from "../chat/types";
import { camel, plain } from "../shared/hub-data";
import { finishSending, loadList, refreshList } from "./data";
import { openAgentDetail, renderDetailIfOpen } from "./detail";
import { api, apiCamel } from "./hub";
import { lookOf } from "./looks";
import { changed, moveDraft, narrow, S, touch, type Chat, type PinEntry, type ShellItem, type ShellSession } from "./store";
import { lang, t } from "../shared/i18n";

interface SessionPageResponse {
  seq?: number;
  hasOlder?: boolean;
  oldestId?: string | null;
  session?: ShellSession;
}

interface RecycleResponse {
  recycledTo?: string;
  agent?: string;
  session?: Record<string, unknown>;
  item?: ShellItem;
}

// To the transcript, once its page is up.
export const toChat = (msg: Record<string, unknown>) => {
  const f = S.frames.get("chat");
  if (f && f.ready) f.win?.SwarmChat?.receive(msg);
};

export const platform = () => (narrow() ? "ios" : "mac");
export const chatInit = () => ({ type: "init", readTracking: true, fillReply: true, draftScope: S.person?.id, platform: platform(), lang: lang(), phone: narrow(), hardwareKeyboard: !touch() });

// The app's `Item` for the page (`ChatWebHost.serializeItem`).
const media = (u: unknown) => (typeof u === "string" && u.startsWith("/") ? location.origin + u : u);
export function serializeItem(raw: unknown): Record<string, unknown> {
  const it = camel<ShellItem>(raw);
  const kind = it.kind;
  const role = kind === "user" ? "user" : kind === "agent" || kind === "commentary" ? "assistant" : kind === "tool" || kind === "thought" ? "tool" : "system";
  let status = "done";
  if (it.local === "failed") status = "failed";
  else if (it.queued) status = "queued";
  else if (it.local) status = it.local;
  else if (it.tool && it.tool.status) status = it.tool.status;
  else if (it.live) status = "sent";
  let text = it.text || "";
  if (kind === "note") {
    const timer = text.indexOf(" timer: Timer has expired");
    if (timer >= 0) text = t("Timer \"{name}\" went off", { name: text.slice(0, timer) });
    else if (text.endsWith(" finished")) text = t("Background task \"{name}\" finished", { name: text.slice(0, -9) });
  }
  const out: Record<string, unknown> = { ...it, role, status, text, live: !!it.live, queued: !!it.queued };
  if (kind === "inbox" && it.title) out.postTitle = it.title;
  if (kind === "tool" || kind === "thought") {
    const t = it.tool || {};
    out.icon = kind === "thought" ? "lightbulb" : t.icon || "build";
    out.waits = ["Waiting", "Timed", "Scheduled"].includes(t.verb || "");
  }
  if (it.tool) {
    const toolOut: Record<string, unknown> = { ...it.tool, running: it.tool.status === "running" };
    if (it.tool.member) out.member = it.tool.member;
    if (it.tool.artifact && it.tool.artifact.url) toolOut.artifact = { ...it.tool.artifact, url: media(it.tool.artifact.url) };
    out.tool = toolOut;
  }
  if (Array.isArray(it.media)) out.media = it.media.map((x: MediaAttachment) => ({ ...x, url: media(x.url), thumbUrl: x.thumbUrl ? media(x.thumbUrl) : undefined }));
  return out;
}

export function connectionState() {
  if (S.connection) return { state: S.connection };
  return S.chat?.refreshFailed ? { state: "stale" } : "";
}

export function sessionMeta(st: ShellSession) {
  return {
    connection: connectionState(),
    title: plain(st.title),
    working: !!st.working,
    state: { working: !!st.working, question: st.question || null, canSend: st.canSend !== false },
    question: st.question || null,
    readOnly: st.canSend === false || !!st.subagent,
    model: st.model || "",
    models: (st.models || []).map((m) => ({ id: m.id, name: m.name })),
    engine: st.engine || "",
    backgroundTasks: st.backgroundTasks || [],
    look: lookOf(st.id),
  };
}

const items = (chat: Chat) => [...chat.items.values()].map(serializeItem);

const readBoundary = (s: ShellSession) => (s.unreadAt || 0) > (s.readAt || 0) ? s.readAt || 0 : undefined;

// Apply edits to the visible chat as they arrive. While the snapshot is in
// flight, remember just those edits so a late response cannot undo them.
export function updateChat(chat: Chat, apply: (target: Chat) => void, seq = 0) {
  if (seq && seq <= chat.seq) return false;
  apply(chat);
  chat.pending?.push({ seq, apply });
  return true;
}

function showChat(chat: Chat) {
  const s = chat.state;
  toChat({
    type: "setSession", sessionId: chat.id, loading: false, refreshing: !!chat.pending,
    unreadBoundary: readBoundary(s), hasOlder: chat.hasOlder, items: items(chat),
    artifacts: s.artifacts || [], progress: s.progress || null, liveSummary: s.liveSummary || null,
    ...sessionMeta(s),
  });
}

export async function openChat(id: string, again?: boolean) {
  const chat: Chat = S.chat?.id === id ? S.chat :
    { id, items: new Map(), state: S.sessions.get(id) || { id, title: "" }, hasOlder: false, oldestId: null, loaded: false, seq: 0 };
  if (!again && chat.loaded) return showChat(chat);
  S.chat = chat;
  const pending: NonNullable<Chat["pending"]> = [];
  chat.pending = pending;
  chat.refreshFailed = false;
  if (chat.loaded) toChat({ type: "patch", sessionId: id, refreshing: true, connection: connectionState(), error: null });
  else toChat({ type: "setSession", sessionId: id, items: [], loading: true, ...sessionMeta(chat.state) });
  changed();
  let d: SessionPageResponse;
  try {
    const limit = Math.max(80, chat.items.size);
    d = await apiCamel<SessionPageResponse>("GET", `/v1/sessions/${encodeURIComponent(id)}?limit=${limit}`);
    if (!d?.session || d.session.id !== id || !Array.isArray(d.session.items)) throw new Error(t("Unexpected conversation response"));
  } catch (e) {
    if (S.chat !== chat || chat.pending !== pending) return;
    chat.pending = undefined;
    chat.refreshFailed = chat.items.size > 0;
    toChat({ type: "patch", sessionId: id, loading: false, refreshing: false, connection: connectionState(), error: (e as Error).message });
    changed();
    return;
  }
  if (S.chat !== chat || chat.pending !== pending) return;
  const s = d.session;
  chat.seq = d.seq || 0;
  chat.state = { ...chat.state, artifacts: [], progress: null, liveSummary: null, manualUnread: false, ...s, items: undefined };
  chat.hasOlder = !!d.hasOlder;
  chat.oldestId = d.oldestId || null;
  chat.loaded = true;
  const next = new Map((s.items || []).map(it => [it.id, it]));
  for (const it of chat.items.values()) if (it.local) next.set(it.id, it);
  chat.items = next;
  for (const change of pending) if (!change.seq || change.seq > chat.seq) change.apply(chat);
  chat.pending = undefined;
  showChat(chat);
  renderDetailIfOpen();
  changed();
}

export async function loadOlder() {
  const chat = S.chat;
  if (!chat || !chat.hasOlder || chat.loadingOlder) return;
  const current = chat.items;
  const edited = chat.loadingOlder = new Set<string>();
  chat.olderFailed = false;
  changed();
  try {
    const before = chat.oldestId || [...chat.items.values()].sort((a, b) => a.ord - b.ord)[0]?.id;
    const d = await apiCamel<SessionPageResponse>("GET", `/v1/sessions/${encodeURIComponent(chat.id)}?limit=80&before=${encodeURIComponent(before || "")}`);
    if (S.chat !== chat) return;
    if (chat.items !== current || d?.session?.id !== chat.id || !Array.isArray(d.session.items)) {
      throw new Error(t("History page no longer matches the conversation"));
    }
    const older = d.session.items.filter(it => !edited.has(it.id));
    for (const it of older) chat.items.set(it.id, it);
    chat.hasOlder = !!d.hasOlder;
    chat.oldestId = d.oldestId || chat.oldestId;
    toChat({ type: "patch", sessionId: chat.id, upsert: older.map(serializeItem), remove: [], hasOlder: chat.hasOlder });
    renderDetailIfOpen();
  } catch {
    if (S.chat !== chat) return;
    chat.olderFailed = true;
    toChat({ type: "olderFailed", sessionId: chat.id });
  } finally {
    chat.loadingOlder = undefined;
    if (S.chat === chat) changed();
  }
}

// ---- What the composer does ---------------------------------------------------------------------

let localSeq = 0;
export function setNote(text: string) { S.note = text; changed(); }

function makeLocalItem(text: string, queued: boolean): ShellItem {
  localSeq += 1;
  return {
    id: `local${localSeq}`,
    ord: 3_000_000_000 + localSeq,
    kind: "user",
    text,
    ts: Date.now() / 1000,
    live: true,
    local: "sending",
    ...(queued ? { queued: true } : {}),
  };
}

function ensureCarriedUserItem(chatItems: Map<string, ShellItem>, candidate: ShellItem | undefined) {
  if (!candidate) return;
  if (chatItems.has(candidate.id)) return;
  const wantText = String(candidate.text || "").trim();
  const alreadyPresent = [...chatItems.values()].some((it) =>
    !it.id.startsWith("sh~") &&
    it.kind === "user" &&
    String(it.text || "").trim() === wantText,
  );
  if (!alreadyPresent) chatItems.set(candidate.id, candidate);
}

function remapPinTree(pins: PinEntry[], from: string, to: string) {
  for (const p of pins) {
    if (p.session === from) p.session = to;
    for (const c of p.children || []) {
      if (c.session === from) c.session = to;
    }
  }
}

function buildRecycledFallbackItems(oldChat: Chat | null, from: string, nowSec: number, carried?: ShellItem): Map<string, ShellItem> {
  const out = new Map<string, ShellItem>();
  if (oldChat) {
    for (const it of [...oldChat.items.values()].sort((a, b) => a.ord - b.ord)) {
      if (it.local || it.live) continue;
      if (it.id.startsWith("sh~")) {
        out.set(it.id, { ...it, ord: it.ord - 10_000_000_000 });
      } else {
        const clamped = Math.max(0, Math.min(Number.isFinite(it.ord) ? it.ord : 0, 9_000_000_000));
        const mappedId = `sh~${from}~${it.id}`;
        out.set(mappedId, { ...it, id: mappedId, ord: -10_000_000_000 + clamped });
      }
    }
    const boundaryId = `sh~${from}~ev:boundary`;
    out.set(boundaryId, {
      id: boundaryId,
      ord: -500_000_000,
      kind: "event",
      event: "recycled",
      ts: nowSec,
      text: t("Context recycled"),
      meta: { trigger: "auto" },
    });
  }
  ensureCarriedUserItem(out, carried);
  return out;
}

// The conversation `to` that a recycle moved this one to: fetch its stitched transcript first while
// keeping the current view and optimistic bubble mounted, then promote in place without blanking.
async function followRecycle(from: string, d: RecycleResponse, localItem?: ShellItem) {
  const newId = d.recycledTo;
  if (!newId || newId === from) return;
  const oldSession = S.sessions.get(from);
  const oldChat = S.chat && S.chat.id === from ? S.chat : null;
  const agentName = d.agent || S.agents[from] || S.retiredAgents[from];
  const firstSend = from === "home-" + agentName;
  if (agentName && !firstSend) S.retiredAgents[from] = agentName;

  const carried = d.item || localItem;
  const responseSession = d.session ? camel<ShellSession>(d.session) : undefined;
  const baseState: ShellSession = {
    ...(oldSession || oldChat?.state || { id: newId, title: "" }),
    ...(responseSession || {}),
    id: newId,
    working: responseSession?.working ?? true,
  };
  if (!baseState.title && (oldSession?.title || oldChat?.state.title)) {
    baseState.title = oldSession?.title || oldChat?.state.title;
  }
  if (!baseState.shape && (oldSession?.shape || oldChat?.state.shape)) {
    baseState.shape = oldSession?.shape || oldChat?.state.shape;
  }
  if (!baseState.color && (oldSession?.color || oldChat?.state.color)) {
    baseState.color = oldSession?.color || oldChat?.state.color;
  }
  if (!baseState.pin && oldSession?.pin) baseState.pin = oldSession.pin;

  let nextChat: Chat;
  let artifacts: Record<string, unknown>[] = [];
  let progress: Record<string, unknown> | null = null;
  let liveSummary: Record<string, unknown> | null = null;

  try {
    const page = await apiCamel<SessionPageResponse>("GET", `/v1/sessions/${encodeURIComponent(newId)}?limit=80`);
    const s: Partial<ShellSession> = page.session || {};
    const mergedState: ShellSession = { ...baseState, ...s, id: newId, items: undefined };
    const nextItems = new Map<string, ShellItem>();
    for (const it of s.items || []) nextItems.set(it.id, it);
    ensureCarriedUserItem(nextItems, carried);
    nextChat = {
      id: newId,
      items: nextItems,
      state: mergedState,
      hasOlder: !!page.hasOlder,
      oldestId: page.oldestId || null,
      loaded: true,
      seq: page.seq || 0,
    };
    artifacts = s.artifacts || [];
    progress = s.progress || null;
    liveSummary = s.liveSummary || null;
  } catch (_) {
    nextChat = {
      id: newId,
      items: buildRecycledFallbackItems(firstSend ? null : oldChat, from, Date.now() / 1000, carried),
      state: baseState,
      hasOlder: oldChat?.hasOlder ?? false,
      oldestId: oldChat?.oldestId ?? null,
      loaded: true,
      seq: 0,
    };
  }

  if (S.homeID === from) S.homeID = newId;
  S.sessions.delete(from);
  S.sessions.set(newId, nextChat.state);
  if (agentName) S.agents[newId] = agentName;
  remapPinTree(S.pins, from, newId);

  moveDraft(from, newId);

  // Returning while the request is in flight mounts a different chat for the
  // same route. Follow its new ID too, but only reconcile the original view in place.
  if (S.route.name === "chat" && S.route.id === from) {
    const promotedFrom = oldChat && S.chat === oldChat ? from : undefined;
    S.chat = nextChat;
    S.route = { name: "chat", id: newId };
    history.replaceState(null, "", `#/chat/${encodeURIComponent(newId)}`);
    toChat({
      type: "setSession",
      sessionId: newId,
      promotedFrom,
      unreadBoundary: readBoundary(nextChat.state),
      loading: false,
      hasOlder: nextChat.hasOlder,
      items: items(nextChat),
      artifacts,
      progress,
      liveSummary,
      ...sessionMeta(nextChat.state),
    });
    if (S.detail?.open && S.detail.sessionId === from) {
      openAgentDetail(newId, S.detail.tab);
    }
  } else if (oldChat && localItem) {
    oldChat.items.delete(localItem.id);
  }
  changed();
  refreshList();
}

function newClientMsgId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

let lastFailedSend: { sessionId: string; text: string; queue: boolean; clientMsgId: string } | null = null;

export async function send(text: string, queue: boolean): Promise<boolean> {
  const r = S.route;
  if (r.name !== "chat" || !text.trim() || S.sending) return false;
  S.sending = true;
  S.note = "";
  changed();
  let chat: Chat | null = null;
  let localItem: ShellItem | undefined;
  const clientMsgId =
    lastFailedSend && lastFailedSend.sessionId === r.id && lastFailedSend.text === text && lastFailedSend.queue === queue
      ? lastFailedSend.clientMsgId
      : newClientMsgId();
  try {
    chat = S.chat && S.chat.id === r.id ? S.chat : null;
    const expectQueued = Boolean(chat?.state.working && !chat?.state.question && queue);
    localItem = makeLocalItem(text, expectQueued);
    if (chat) {
      chat.items.set(localItem.id, localItem);
      toChat({ type: "patch", sessionId: r.id, upsert: [serializeItem(localItem)], remove: [] });
    }
    const body: Record<string, unknown> = { text, device: "Web", client_msg_id: clientMsgId };
    if (queue) body.invert = true;
    const d = await apiCamel<RecycleResponse>("POST", `/v1/sessions/${encodeURIComponent(r.id)}/messages`, body, { "X-Agentix-Recycle": "1" });
    lastFailedSend = null;
    if (d && d.recycledTo && d.recycledTo !== r.id) {
      await followRecycle(r.id, d, localItem);
      return true;
    }
    const it = d && d.item;
    if (chat && S.chat === chat) {
      chat.items.delete(localItem.id);
      const upsert: Record<string, unknown>[] = [];
      if (it) {
        if (!chat.items.has(it.id)) upsert.push(serializeItem(it));
        updateChat(chat, target => { if (!target.items.has(it.id)) target.items.set(it.id, it); });
      }
      toChat({ type: "patch", sessionId: r.id, upsert, remove: [localItem.id] });
    }
    return true;
  } catch (e) {
    lastFailedSend = { sessionId: r.id, text, queue, clientMsgId };
    if (chat && localItem && S.chat === chat) {
      chat.items.delete(localItem.id);
      toChat({ type: "patch", sessionId: chat.id, upsert: [], remove: [localItem.id] });
    }
    S.note = (e as Error).message;
    return false;
  } finally {
    finishSending();
  }
}

export async function recycle() {
  const r = S.route;
  if (r.name !== "chat" || S.archivedSessions.has(r.id) || S.sending) return;
  S.sending = true;
  S.note = "";
  changed();
  try {
    const d = await apiCamel<RecycleResponse>("POST", `/v1/sessions/${encodeURIComponent(r.id)}/recycle`, {
      device: "Web",
      client_msg_id: newClientMsgId(),
    });
    if (d && d.recycledTo && d.recycledTo !== r.id) await followRecycle(r.id, d);
  } catch (e) {
    S.note = (e as Error).message;
  } finally {
    finishSending();
  }
}

export async function stop() {
  if (!S.chat) return;
  try { await api("POST", `/v1/sessions/${encodeURIComponent(S.chat.id)}/cancel`); }
  catch (e) { toChat({ type: "command", name: "stopFailed" }); setNote((e as Error).message); }
}

export async function setModel(model: string) {
  const chat = S.chat;
  if (!chat) return;
  const was = chat.state.model;
  chat.state.model = model;
  changed();
  try {
    await api("POST", `/v1/sessions/${encodeURIComponent(chat.id)}/model`, { model });
  } catch (e) {
    chat.state.model = was;
    setNote((e as Error).message);
  }
}

export { loadList };
