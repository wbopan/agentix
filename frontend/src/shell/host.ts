// The shell as the app's native side for the app's own pages, which it loads in frames (/app/*.html,
// each opened by /bridge.js): bridge.js hands what a page posts to `AgentixHost.receive`, and asks
// `AgentixHost.complete` for what the app answers at its own addresses. Same messages as
// ChatWebHost.swift (`swarm`) and PagesWeb.swift (`page`).
import type { bridge } from "@agentix/protocol";
import { chatInit, loadOlder, openChat, send, stop, toChat } from "./chat";
import { loadBoard } from "./data";
import { closeAgentDetail, openAgentDetail } from "./detail";
import { api, pageApi } from "./hub";
import { agentLabels, looksFor } from "./looks";
import { addPendingAnnotation, changed, S, type Frame, type PageName, type Route } from "./store";
import { platform } from "./chat";

export const PAGES: Record<PageName, string> = { chat: "/app/index.html", channels: "/app/channels.html", wiki: "/app/pages.html" };

// The frame for a page, created (and so loaded) the first time it is shown.
export function frameFor(name: PageName): Frame {
  let f = S.frames.get(name);
  if (!f) {
    f = { el: null, ready: false, win: null };
    S.frames.set(name, f);
  }
  return f;
}

export const pageOf = (r: Route): PageName => (r.name === "channels" ? "channels" : r.name === "wiki" ? "wiki" : "chat");

// ---- Routes: #/chat/<id>, #/new, #/channels, #/wiki ---------------------------------------------

function parseRoute(): Route {
  const m = location.hash.match(/^#\/(chat|new|channels|wiki)(?:\/(.+))?$/);
  if (m?.[1] === "chat" && m[2]) {
    const id = decodeURIComponent(m[2]);
    if (!S.homeID || id !== "home-" + S.agents[S.homeID]) return { name: "chat", id };
  }
  if (m?.[1] === "channels" || m?.[1] === "wiki") return { name: m[1] };
  if (!S.homeID) return { name: "waiting" };
  history.replaceState(null, "", "#/chat/" + encodeURIComponent(S.homeID));
  return { name: "chat", id: S.homeID };
}

// A browser may reserve Command-N. When delivered, handle it in the shell and
// each same-origin page, since keyboard events don't bubble out of frames.
export function homeShortcut(e: KeyboardEvent) {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== "n" || e.isComposing) return;
  e.preventDefault();
  closeAgentDetail();
  S.lightbox = "";
  S.drawer = false;
  S.composerFocusTick++;
  if (S.route.name === "chat" && S.route.id === S.homeID) {
    changed();
    return;
  }
  history.pushState(null, "", "#/");
  go();
}

export function go() {
  S.route = parseRoute();
  S.drawer = false;
  const frame = frameFor(pageOf(S.route));
  if (frame.ready) show();
  changed();
}

function show() {
  const r = S.route;
  if (r.name === "chat") openChat(r.id);
}

// ---- What a page posts --------------------------------------------------------------------------

const frameOf = (win: Window): [PageName, Frame] | undefined =>
  [...S.frames.entries()].find(([, f]) => (f.el && f.el.contentWindow === win) || f.win === win);

function receive(handler: string, msg: unknown, win: Window) {
  const found = frameOf(win);
  if (!found || !msg || typeof msg !== "object") return;
  const [name, f] = found;
  f.win = win;
  if (handler === "swarm") chatMessage(f, msg as bridge.SwarmAction);
  else pageMessage(name, f, msg as bridge.PageOp);
}

const copy = (text: string) => { navigator.clipboard?.writeText(text).catch(() => {}); };
const openConversation = (id: string) => { location.hash = `#/chat/${encodeURIComponent(id)}`; };

function chatMessage(f: Frame, m: bridge.SwarmAction) {
  switch (m.action) {
    case "ready":
      f.ready = true;
      f.win?.SwarmChat?.receive(chatInit());
      f.win?.SwarmChat?.receive({ type: "inset", top: 0, bottom: 0 });
      if (S.route.name === "chat") show();
      break;
    case "stop": stop(); break;
    case "send": if (m.text) send(m.text, m.mode === "queue"); break;
    case "loadOlder": loadOlder(); break;
    case "retryLoad": if (S.chat) openChat(S.chat.id, true); break;
    case "answer": if (S.chat) api("POST", `/v1/requests/${encodeURIComponent(m.questionId)}`, JSON.parse(m.payload || "{}")).catch(() => {}); break;
    case "openSession": case "openMember": if (m.sessionId) openConversation(m.sessionId); break;
    case "agentMenu": openAgentDetail(m.sessionId || (S.chat && S.chat.id), m.tab === "steps" ? "steps" : "status"); break;
    case "composerQuote":
      if (m.text) {
        addPendingAnnotation({
          text: String(m.text),
          note: m.note,
          sourceKind: m.sourceKind,
          sourceLabel: m.sourceLabel,
          sourceLocation: m.sourceLocation,
          sourceLines: m.sourceLines,
          focus: m.focus !== false,
          unique: Boolean(m.unique),
          preserveWhitespace: m.preserveWhitespace,
        });
      }
      break;
    case "copyText": if (m.text) copy(m.text); break;
    case "previewImage": if (m.urls && m.urls.length) openLightbox(m.urls[m.index || 0]); break;
    default: break; // haptics, telemetry, selection and the native composer's state have no web side
  }
}

function pageMessage(name: PageName, f: Frame, m: bridge.PageOp) {
  switch (m.op) {
    case "ready":
      f.ready = true;
      f.win?.Page?.init({ page: name === "wiki" ? "memory" : "channels", platform: platform(), launch: {}, top: 0 });
      break;
    case "api": {
      const asDataURL = Boolean(m.body && m.body.as === "dataURL");
      pageApi(m.method || "GET", m.path, asDataURL ? undefined : m.body, asDataURL).then(([status, text]) => f.win?.Page?.reply(m.id, status, text));
      break;
    }
    case "looks":
      loadBoard().then(() => f.win?.Page?.reply(m.id, 200, JSON.stringify(looksFor(m.ids || []))));
      break;
    case "copy": if (m.text) copy(m.text); break;
    case "open": if (m.conversation) openConversation(m.conversation); break;
    default: break;
  }
}

/** What the app answers at its own addresses (bridge.js `SwarmDemoComplete`). */
async function complete(path: string) {
  if (!String(path).startsWith("/v1/agent-labels")) return null;
  await loadBoard();
  return agentLabels();
}

// ---- Images a page shows full size --------------------------------------------------------------

// Only an image, never a same-origin page or SVG opened in its place.
function safeImageUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let u: URL;
  try { u = new URL(raw, location.href); } catch (_) { return ""; }
  if (u.protocol === "data:") return /^data:image\/(?:png|jpe?g|gif|webp|avif);/i.test(raw) ? raw : "";
  if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "blob:") return "";
  if (/\.(?:html?|xhtml|xml)(?:$|\?|#)/i.test(u.pathname)) return "";
  return u.href;
}
function openLightbox(raw: unknown) {
  const href = safeImageUrl(raw);
  if (!href) return;
  S.lightbox = href;
  changed();
}

export function installHost() {
  window.AgentixHost = {
    post: receive,
    receive,
    complete,
    attachFrame: (name: PageName, win: Window) => { frameFor(name).win = win; },
    getState: () => ({ lightbox: S.lightbox }),
  };
}

// The chat page learns the window's size class again when it changes.
export function reinitChat() {
  const f = S.frames.get("chat");
  if (f && f.ready) f.win?.SwarmChat?.receive(chatInit());
}

export { toChat };
