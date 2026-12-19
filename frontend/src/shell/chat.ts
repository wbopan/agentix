// The transcript page (/app/index.html in the chat frame): the shell hands it what ChatWebHost.swift
// would (`SwarmChat.receive`), and sends what the composer and the page ask for to the hub.
import type { MediaAttachment } from "../chat/types";
import { camel, plain } from "../shared/hub-data";
import { loadList, refreshList } from "./data";
import { renderDetailIfOpen } from "./detail";
import { api, apiCamel } from "./hub";
import { lookOf } from "./looks";
import { changed, narrow, S, touch, type Chat, type ShellItem, type ShellSession } from "./store";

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
const chatLang = () => (S.person && S.person.lang === "zh" ? "zh" : "en");
export const chatInit = () => ({ type: "init", platform: platform(), lang: chatLang(), phone: narrow(), hardwareKeyboard: !touch() });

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
    if (timer >= 0) text = `Timer "${text.slice(0, timer)}" went off`;
    else if (text.endsWith(" finished")) text = `Background task "${text.slice(0, -9)}" finished`;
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

export function sessionMeta(st: ShellSession) {
  return {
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

export async function openChat(id: string, again?: boolean) {
  if (!again && S.chat && S.chat.id === id && S.chat.loaded) {
    toChat({ type: "setSession", sessionId: id, items: items(S.chat), hasOlder: S.chat.hasOlder, ...sessionMeta(S.chat.state) });
    return;
  }
  const chat: Chat = { id, items: new Map(), state: S.sessions.get(id) || { id, title: "" }, hasOlder: false, oldestId: null, loaded: false, seq: 0 };
  S.chat = chat;
  toChat({ type: "setSession", sessionId: id, items: [], loading: true, ...sessionMeta(chat.state) });
  changed();
  try {
    const d = await apiCamel<SessionPageResponse>("GET", `/v1/sessions/${encodeURIComponent(id)}?limit=80`);
    if (S.chat !== chat) return;
    const s: Partial<ShellSession> = d.session || {};
    chat.seq = d.seq || 0;
    chat.state = { ...chat.state, ...s, items: undefined };
    chat.hasOlder = !!d.hasOlder;
    chat.oldestId = d.oldestId || null;
    chat.loaded = true;
    for (const it of s.items || []) chat.items.set(it.id, it);
    toChat({
      type: "setSession", sessionId: id, loading: false, hasOlder: chat.hasOlder, items: items(chat),
      artifacts: s.artifacts || [], progress: s.progress || null, liveSummary: s.liveSummary || null,
      ...sessionMeta(chat.state),
    });
    changed();
    if ((s.unreadAt || 0) > (s.readAt || 0)) api("POST", `/v1/sessions/${encodeURIComponent(id)}/read`, {}).catch(() => {});
  } catch (e) {
    if (S.chat === chat) toChat({ type: "patch", sessionId: id, loading: false, error: (e as Error).message });
  }
}

export async function loadOlder() {
  const chat = S.chat;
  if (!chat || !chat.hasOlder || chat.loadingOlder) return;
  chat.loadingOlder = true;
  try {
    const before = chat.oldestId || [...chat.items.values()].sort((a, b) => a.ord - b.ord)[0]?.id;
    const d = await apiCamel<SessionPageResponse>("GET", `/v1/sessions/${encodeURIComponent(chat.id)}?limit=80&before=${encodeURIComponent(before || "")}`);
    if (S.chat !== chat) return;
    const older = (d.session && d.session.items) || [];
    for (const it of older) chat.items.set(it.id, it);
    chat.hasOlder = !!d.hasOlder;
    chat.oldestId = d.oldestId || chat.oldestId;
    toChat({ type: "patch", sessionId: chat.id, upsert: older.map(serializeItem), remove: [], hasOlder: chat.hasOlder });
    renderDetailIfOpen();
  } catch (_) { /* the page asks again when it scrolls up */ }
  chat.loadingOlder = false;
}

export function openHome() {
  S.chat = null;
  const active = [...S.sessions.values()].filter((s) => s.working || s.waitingOnYou).slice(0, 6)
    .map((s) => ({ id: s.id, title: plain(s.title), preview: plain(s.preview), working: !!s.working, waitingOnYou: !!s.waitingOnYou, updated: s.updated }));
  toChat({ type: "setHome", active, error: S.homeError || null });
  changed();
}

// ---- What the composer does ---------------------------------------------------------------------

let noteTimer = 0;
export function setNote(text: string) { S.note = text; changed(); }
function flashNote(text: string) {
  clearTimeout(noteTimer);
  setNote(text);
  if (text) noteTimer = window.setTimeout(() => { if (S.note === text) setNote(""); }, 3500);
}

// The conversation `to` that a recycle moved this one to: the shell follows it there.
function followRecycle(from: string, d: RecycleResponse) {
  if (!d.recycledTo) return;
  if (d.session) {
    const s = camel<ShellSession>(d.session);
    S.sessions.delete(from);
    S.sessions.set(s.id, s);
  }
  if (d.agent) S.agents[d.recycledTo] = d.agent;
  location.hash = `#/chat/${encodeURIComponent(d.recycledTo)}`;
  refreshList();
  flashNote("Context recycled");
}

// The engine|model picked on New Chat.
export const NEW_CHOICE = "agentix.engine";

export async function send(text: string, queue: boolean, pick?: string): Promise<boolean> {
  const r = S.route;
  if (!text.trim() || S.sending) return false;
  S.sending = true;
  S.note = "";
  changed();
  try {
    if (r.name === "new") {
      const [engine, model] = (pick || "|").split("|");
      const body: Record<string, unknown> = { text, device: "Web" };
      if (engine) body.engine = engine;
      if (model) body.model = model;
      S.homeError = null;
      const d = await api<{ session?: Record<string, unknown>; agent?: string }>("POST", "/v1/sessions", body);
      const s = camel<ShellSession>(d.session);
      S.sessions.set(s.id, s);
      if (d.agent) S.agents[s.id] = d.agent;
      location.hash = `#/chat/${encodeURIComponent(s.id)}`;
      refreshList();
    } else if (r.name === "chat") {
      const body: Record<string, unknown> = { text, device: "Web" };
      if (queue) body.invert = true;
      const d = await apiCamel<RecycleResponse>("POST", `/v1/sessions/${encodeURIComponent(r.id)}/messages`, body, { "X-Agentix-Recycle": "1" });
      if (d && d.recycledTo && d.recycledTo !== r.id) {
        followRecycle(r.id, d);
        return true;
      }
      const it = d && d.item;
      if (it && S.chat && S.chat.id === r.id && !S.chat.items.has(it.id)) {
        S.chat.items.set(it.id, it);
        toChat({ type: "patch", sessionId: r.id, upsert: [serializeItem(it)], remove: [] });
      }
    }
    return true;
  } catch (e) {
    S.note = (e as Error).message;
    if (r.name === "new") { S.homeError = (e as Error).message; openHome(); }
    return false;
  } finally {
    S.sending = false;
    changed();
  }
}

export async function recycle() {
  const r = S.route;
  if (r.name !== "chat" || S.sending) return;
  S.sending = true;
  S.note = "";
  changed();
  try {
    const d = await apiCamel<RecycleResponse>("POST", `/v1/sessions/${encodeURIComponent(r.id)}/recycle`, { device: "Web" });
    if (d && d.recycledTo && d.recycledTo !== r.id) followRecycle(r.id, d);
  } catch (e) {
    S.note = (e as Error).message;
  } finally {
    S.sending = false;
    changed();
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
