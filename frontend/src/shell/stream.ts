// The change stream (/v1/events), taken as the hub's own feed socket rather than the app's event
// stream: a cloudflared quick tunnel holds an event stream back until it ends, a WebSocket gets
// through. The hub sends {"h": status} and then {"e": text}, whole `data:` events (hub/src/feed.ts);
// "ping" is answered by the hub without waking it and keeps tunnels open.
import { camel } from "../shared/hub-data";
import { openChat, sessionMeta, serializeItem, toChat } from "./chat";
import { loadList, refreshList } from "./data";
import { renderDetailIfOpen } from "./detail";
import { changed, routeChat, S, type ShellItem, type ShellSession } from "./store";

interface FeedFrame {
  h?: number;
  e?: string;
}

interface StreamEvent {
  type?: string;
  seq?: number;
  boot?: string;
  session?: string;
  id?: string;
  remove?: string[];
  upsert?: ShellItem[];
  state?: ShellSession;
  progress?: Record<string, unknown> | null;
  liveSummary?: Record<string, unknown> | null;
  artifacts?: Record<string, unknown>[];
}

let stream: WebSocket | null = null;
let pinger = 0;
let reconnectTimer = 0;
let resetTimer = 0;
let reconnectDelay = 1000;
let reloading = false;

function scheduleReconnect() {
  if (reconnectTimer || stream || reloading) return;
  if (!navigator.onLine) return setConnection("offline");
  setConnection(reconnectDelay === 1000 && S.connection !== "stalled" ? "reconnecting" : "stalled");
  const wait = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  reconnectTimer = window.setTimeout(retryConnection, wait);
}

export async function retryConnection() {
  if (reloading || stream) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = 0;
  if (!navigator.onLine) return setConnection("offline");
  reloading = true;
  setConnection("reconnecting");
  try {
    await loadList();
    if (!navigator.onLine) return;
    connect();
    // The list watermark may have skipped changes during the outage.
    const chat = routeChat();
    if (chat) void openChat(chat.id, true);
    else S.chat = null;
  } catch {
    setConnection(navigator.onLine ? "stalled" : "offline");
  } finally {
    reloading = false;
    if (!stream) scheduleReconnect();
  }
}

window.addEventListener("offline", () => {
  clearTimeout(reconnectTimer);
  reconnectTimer = 0;
  clearInterval(pinger);
  stream?.close();
  stream = null;
  setConnection("offline");
});
window.addEventListener("online", retryConnection);

export function connect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = 0;
  if (!navigator.onLine) return setConnection("offline");
  if (stream) stream.close();
  clearInterval(pinger);
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${scheme}//${location.host}/v1/events?since=${S.seq}&boot=${encodeURIComponent(S.boot)}`);
  stream = ws;
  let pending = "";
  ws.onmessage = (m) => {
    if (stream !== ws || typeof m.data !== "string" || m.data === "pong") return;
    let frame: FeedFrame;
    try { frame = JSON.parse(m.data) as FeedFrame; } catch (_) { return; }
    if (frame.h !== undefined) {
      if (frame.h === 200) {
        reconnectDelay = 1000;
        setConnection("");
        toChat({ type: "decisionChanged" });
      } else ws.close();
      return;
    }
    if (typeof frame.e !== "string") return;
    const blocks = (pending + frame.e).split("\n\n");
    pending = blocks.pop() || "";
    for (const block of blocks) {
      const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (!data) continue;
      let ev: unknown;
      try { ev = JSON.parse(data); } catch (_) { continue; }
      event(camel<StreamEvent>(ev));
    }
  };
  ws.onopen = () => {
    if (stream !== ws) return;
    pinger = window.setInterval(() => { try { ws.send("ping"); } catch (_) { /* closing */ } }, 25000);
  };
  ws.onclose = () => {
    if (stream !== ws) return;
    clearInterval(pinger);
    stream = null;
    scheduleReconnect();
  };
}

function setConnection(state: typeof S.connection) {
  S.connection = state;
  if (S.chat) toChat({ type: "patch", sessionId: S.chat.id, connection: state ? { state } : "" });
}

function event(e: StreamEvent) {
  if (e.type !== "reset" && typeof e.seq === "number" && e.seq > S.seq) S.seq = e.seq;
  const chat = S.chat;
  const here = chat && (e.session || e.id) === chat.id;
  switch (e.type) {
    case "decision":
      toChat({ type: "decisionChanged", id: e.id });
      break;
    case "reset":
      toChat({ type: "decisionChanged" });
      if (e.boot) S.boot = e.boot;
      refreshList();
      clearTimeout(resetTimer);
      if (chat) resetTimer = window.setTimeout(() => {
        // A newer navigation or reload owns the transcript now. A hidden chat refreshes on return.
        if (S.chat !== chat) return;
        if (routeChat() === chat) void openChat(chat.id, true);
        else S.chat = null; // Discard the request identity too, so a late response cannot repopulate the cache.
      }, 400);
      break;
    case "list": case "pins": refreshList(); break;
    case "items":
      if (!here || (e.seq && e.seq <= chat!.seq)) break;
      for (const id of e.remove || []) chat!.items.delete(id);
      for (const it of e.upsert || []) chat!.items.set(it.id, it);
      toChat({ type: "patch", sessionId: chat!.id, upsert: (e.upsert || []).map(serializeItem), remove: e.remove || [] });
      renderDetailIfOpen();
      break;
    case "state": {
      const st = e.state;
      if (!st) break;
      const prev = S.sessions.get(st.id);
      if (prev) { S.sessions.set(st.id, { ...prev, ...st }); changed(); }
      else if (st.pin && st.pin !== "none") refreshList();
      if (chat && st.id === chat.id && !(e.seq && e.seq <= chat.seq)) {
        chat.state = { ...chat.state, ...st, models: st.models || chat.state.models };
        toChat({ type: "patch", sessionId: chat.id, ...sessionMeta(chat.state) });
        changed();
      }
      break;
    }
    case "progress": if (here) toChat({ type: "patch", sessionId: chat!.id, progress: e.progress || null }); break;
    case "liveSummary": if (here) toChat({ type: "patch", sessionId: chat!.id, liveSummary: e.liveSummary || null }); break;
    case "artifacts": if (here) toChat({ type: "patch", sessionId: chat!.id, artifacts: e.artifacts || [] }); break;
    default: break;
  }
}
