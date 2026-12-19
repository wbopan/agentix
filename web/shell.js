// The web client's shell: the agents, Channels and the Wiki on the left (a drawer on a phone), the page on the
// right, and the composer under a chat. It plays the app's native side for the app's own pages, which it loads
// in frames (/app/*.html, each opened by /bridge.js): it reads the hub (/v1, /api, signed in by the site's cookie),
// keeps the change stream (/v1/events) open, and hands each page what the app would (`SwarmChat.receive` for the
// transcript, `Page.init` and `Page.reply` for Channels and the Wiki).
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const narrow = () => window.matchMedia("(max-width: 799px)").matches;
  const touch = () => window.matchMedia("(pointer: coarse)").matches;

  const S = {
    boot: "", seq: 0, sessions: new Map(), pins: [], agents: {}, board: [], boardAt: 0, meta: null, person: null,
    route: { name: "new" }, chat: null, frames: new Map(), sending: false,
  };

  // ---- The hub ------------------------------------------------------------------------------------------------
  async function api(method, path, body, extraHeaders) {
    const headers = Object.assign({}, body === undefined ? {} : { "Content-Type": "application/json" }, extraHeaders || {});
    const r = await fetch(path, {
      method, credentials: "same-origin",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // The cookie went (signed out elsewhere, or the key changed): the sign-in page.
    if (r.status === 401) { location.reload(); throw new Error("Signed out"); }
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!r.ok) {
      const e = new Error((data && data.error) || (typeof data === "string" && data.trim()) || `HTTP ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return data;
  }

  // The hub writes snake_case; the pages read what the app decodes, camelCase.
  // Preserve structured explicit-message payloads (`tool.msg`) verbatim so card/block keys stay canonical.
  const camelKey = (k) => k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
  function camel(v) {
    if (Array.isArray(v)) return v.map(camel);
    if (!v || typeof v !== "object") return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) out[camelKey(k)] = k === "msg" ? x : camel(x);
    return out;
  }

  // ---- Marks: the app's `Looks`, from the same tables (badge-data.js) -----------------------------------------
  const DATA = window.BADGE_DATA || { palette: [], glyphs: {}, rules: [] };
  const RULES = (DATA.rules || []).map(([src, glyph, w]) => { try { return [new RegExp(src, "gi"), glyph, w || 1]; } catch (_) { return null; } }).filter(Boolean);
  const valid = (shape) => (shape && DATA.glyphs[shape] ? shape : null);
  function autoShape(id, name = "", brief = "") {
    const count = (re, s) => (s.match(re) || []).length;
    let best = "asterisk", score = 0;
    for (const [re, glyph, w] of RULES) {
      const n = w * (2 * count(re, `${id} ${name}`) + count(re, brief));
      if (n > score) { score = n; best = glyph; }
    }
    return best;
  }
  function autoColor(key) {
    const auto = DATA.palette.slice(0, -1);
    if (!auto.length) return "#45505E";
    let h = 7;
    for (const ch of key) h = (Math.imul(h, 31) + ch.codePointAt(0)) >>> 0;
    return auto[h % auto.length].ink;
  }
  const boardLook = (a) => { try { return JSON.parse(a.look || "{}") || {}; } catch (_) { return {}; } };
  /** A conversation's mark: its own pick, else drawn from its agent's board id, else from its id. */
  function lookOf(conv) {
    const s = S.sessions.get(conv);
    const agent = S.agents[conv];
    const a = agent && S.board.find((b) => b.name === agent);
    const picked = a ? boardLook(a) : {};
    return {
      conversation: conv,
      shape: valid(s && s.shape) || valid(picked.shape) || (agent ? autoShape(agent) : "asterisk"),
      color: (s && s.color) || picked.color || autoColor(agent || conv),
    };
  }
  const stateOf = (s) => (s.waitingOnYou ? "asking" : s.working ? "working" : "idle");

  // ---- The agents on the left ---------------------------------------------------------------------------------
  const plain = (t) => String(t || "").replace(/```[\s\S]*?```/g, " ").replace(/[`*_#>]+/g, "").replace(/\s+/g, " ").trim();
  function row(conv, child) {
    const s = S.sessions.get(conv);
    if (!s) return "";
    const on = S.route.name === "chat" && S.route.id === conv;
    return `<a class="row agent${child ? " child" : ""}${on ? " on" : ""}" href="#/chat/${encodeURIComponent(conv)}">` +
      `<span class="row-mark">${window.Badge.svg(lookOf(conv), 26)}</span>` +
      `<span class="row-text"><span class="row-title">${esc(plain(s.title) || S.agents[conv] || "Untitled")}</span>` +
      `<span class="row-sub">${esc(plain(s.preview))}</span></span></a>`;
  }
  function renderAgents() {
    const html = [];
    const seen = new Set();
    for (const p of S.pins) {
      html.push(row(p.session, false));
      seen.add(p.session);
      for (const c of p.children || []) { html.push(row(c.session, true)); seen.add(c.session); }
    }
    // Pinned conversations the pin list did not name yet (it comes with the next list).
    for (const conv of S.sessions.keys()) if (!seen.has(conv)) html.push(row(conv, false));
    const next = html.join("");
    const box = $("agents");
    if (box.dataset.html !== next) { box.innerHTML = next; box.dataset.html = next; }
    window.Badge.setMembers([...S.sessions.values()].map((s) => ({ ...lookOf(s.id), state: stateOf(s) === "idle" ? "still" : stateOf(s) })));
    for (const el of document.querySelectorAll("[data-route]")) el.classList.toggle("on", el.dataset.route === S.route.name);
  }

  async function loadList() {
    const d = camel(await api("GET", "/v1/sessions"));
    S.boot = d.boot || S.boot;
    S.seq = Math.max(S.seq, d.seq || 0);
    S.sessions = new Map((d.sessions || []).map((s) => [s.id, s]));
    S.pins = (d.pins && d.pins.toplevel) || [];
    S.agents = d.agents || {};
    await loadBoard();
    renderAgents();
    renderBar();
  }
  async function loadBoard(force) {
    if (!force && Date.now() - S.boardAt < 30000) return;
    S.boardAt = Date.now();
    try { S.board = (await api("GET", "/api/agents")) || []; } catch (_) { /* marks fall back to ids */ }
  }

  // ---- Routes: #/chat/<id>, #/new, #/channels, #/wiki ----------------------------------------------------------
  function parseRoute() {
    const m = location.hash.match(/^#\/(chat|new|channels|wiki)(?:\/(.+))?$/);
    if (!m) return { name: "new" };
    return m[1] === "chat" && m[2] ? { name: "chat", id: decodeURIComponent(m[2]) } : { name: m[1] === "chat" ? "new" : m[1] };
  }
  function go() {
    S.route = parseRoute();
    closeDrawer();
    const page = S.route.name === "channels" ? "channels" : S.route.name === "wiki" ? "wiki" : "chat";
    const frame = frameFor(page);
    for (const [name, f] of S.frames) f.el.hidden = name !== page;
    if (frame.ready) show();
    $("composer").hidden = page !== "chat";
    renderAgents();
    renderBar();
    syncComposer();
  }
  function show() {
    const r = S.route;
    if (r.name === "chat") openChat(r.id);
    else if (r.name === "new") openHome();
  }

  function renderBar() {
    const r = S.route;
    let mark = "", title = "Agentix", sub = "";
    if (r.name === "chat") {
      const s = S.sessions.get(r.id) || (S.chat && S.chat.id === r.id ? S.chat.state : null);
      mark = window.Badge.svg(lookOf(r.id), 28);
      title = plain(s && s.title) || "Conversation";
      sub = (s && s.cwd) || "";
    } else if (r.name === "channels") title = "Channels";
    else if (r.name === "wiki") title = "Wiki";
    else title = "New Chat";
    $("bar-mark").innerHTML = mark;
    $("bar-title").textContent = title;
    $("bar-sub").textContent = sub.replace(/^\/(?:home|Users)\/[^/]+/, "~");
    document.title = r.name === "new" ? "Agentix" : `${title} - Agentix`;
  }

  // ---- Frames: the app's pages ------------------------------------------------------------------------------------
  const PAGES = { chat: "/app/index.html", channels: "/app/channels.html", wiki: "/app/pages.html" };
  function frameFor(name) {
    let f = S.frames.get(name);
    if (f) return f;
    const el = document.createElement("iframe");
    el.src = PAGES[name];
    el.title = name;
    f = { el, ready: false, win: null };
    S.frames.set(name, f);
    $("frames").appendChild(el);
    return f;
  }
  const frameOf = (win) => [...S.frames.entries()].find(([, f]) => f.el.contentWindow === win);
  const platform = () => (narrow() ? "ios" : "mac");
  const chatLang = () => (S.person && S.person.lang === "zh" ? "zh" : "en");

  /** What a page posts to the native side (bridge.js). */
  function receive(handler, msg, win) {
    const found = frameOf(win);
    if (!found || !msg) return;
    const [name, f] = found;
    f.win = win;
    if (handler === "swarm") chatMessage(f, msg);
    else pageMessage(name, f, msg);
  }

  // The transcript ------------------------------------------------------------------------------------------------
  const toChat = (msg) => { const f = S.frames.get("chat"); if (f && f.ready) f.win.SwarmChat.receive(msg); };

  function chatMessage(f, m) {
    switch (m.action) {
      case "ready":
        f.ready = true;
        f.win.SwarmChat.receive({ type: "init", platform: platform(), lang: chatLang(), phone: narrow(), hardwareKeyboard: !touch() });
        f.win.SwarmChat.receive({ type: "inset", top: 0, bottom: 0 });
        if (S.route.name === "chat" || S.route.name === "new") show();
        break;
      case "stop": stop(); break;
      case "send": if (m.text) send(m.text, m.mode === "queue"); break;
      case "loadOlder": loadOlder(); break;
      case "retryLoad": if (S.chat) openChat(S.chat.id, true); break;
      case "answer": if (S.chat) api("POST", `/v1/requests/${encodeURIComponent(m.questionId)}`, JSON.parse(m.payload || "{}")).catch(() => {}); break;
      case "openSession": case "openMember": if (m.sessionId) location.hash = `#/chat/${encodeURIComponent(m.sessionId)}`; break;
      case "agentMenu": openAgentDetail(m.sessionId || (S.chat && S.chat.id), m.tab === "steps" ? "steps" : "status"); break;
      case "copyText": if (m.text) navigator.clipboard?.writeText(m.text).catch(() => {}); break;
      case "previewImage": if (m.urls && m.urls.length) openLightbox(m.urls[m.index || 0]); break;
      default: break; // haptics, telemetry, selection and the native composer's state have no web side
    }
  }

  // The app's `Item` for the page (`ChatWebHost.serializeItem`).
  const media = (u) => (typeof u === "string" && u.startsWith("/") ? location.origin + u : u);
  function serializeItem(raw) {
    const it = camel(raw);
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
    const out = Object.assign({}, it, { role, status, text, live: !!it.live, queued: !!it.queued });
    if (kind === "inbox" && it.title) out.postTitle = it.title;
    if (kind === "tool" || kind === "thought") {
      const t = it.tool || {};
      out.icon = kind === "thought" ? "lightbulb" : t.icon || "build";
      out.waits = ["Waiting", "Timed", "Scheduled"].includes(t.verb || "");
    }
    if (it.tool) {
      out.tool = Object.assign({}, it.tool, { running: it.tool.status === "running" });
      if (it.tool.member) out.member = it.tool.member;
      if (it.tool.artifact && it.tool.artifact.url) out.tool.artifact = Object.assign({}, it.tool.artifact, { url: media(it.tool.artifact.url) });
    }
    if (Array.isArray(it.media)) out.media = it.media.map((x) => Object.assign({}, x, { url: media(x.url), thumbUrl: x.thumbUrl ? media(x.thumbUrl) : undefined }));
    return out;
  }

  function sessionMeta(st) {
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

  async function openChat(id, again) {
    if (!again && S.chat && S.chat.id === id && S.chat.loaded) { toChat(Object.assign({ type: "setSession", sessionId: id, items: [...S.chat.items.values()].map(serializeItem), hasOlder: S.chat.hasOlder }, sessionMeta(S.chat.state))); return; }
    const chat = { id, items: new Map(), state: S.sessions.get(id) || { id, title: "" }, hasOlder: false, oldestId: null, loaded: false, seq: 0 };
    S.chat = chat;
    toChat(Object.assign({ type: "setSession", sessionId: id, items: [], loading: true }, sessionMeta(chat.state)));
    syncComposer();
    try {
      const d = camel(await api("GET", `/v1/sessions/${encodeURIComponent(id)}?limit=80`));
      if (S.chat !== chat) return;
      const s = d.session || {};
      chat.seq = d.seq || 0;
      chat.state = Object.assign({}, chat.state, s, { items: undefined });
      chat.hasOlder = !!d.hasOlder;
      chat.oldestId = d.oldestId || null;
      chat.loaded = true;
      for (const it of s.items || []) chat.items.set(it.id, it);
      toChat(Object.assign({
        type: "setSession", sessionId: id, loading: false, hasOlder: chat.hasOlder,
        items: [...chat.items.values()].map(serializeItem),
        artifacts: s.artifacts || [], progress: s.progress || null, liveSummary: s.liveSummary || null,
      }, sessionMeta(chat.state)));
      renderBar();
      syncComposer();
      if ((s.unreadAt || 0) > (s.readAt || 0)) api("POST", `/v1/sessions/${encodeURIComponent(id)}/read`, {}).catch(() => {});
    } catch (e) {
      if (S.chat === chat) toChat({ type: "patch", sessionId: id, loading: false, error: e.message });
    }
  }

  async function loadOlder() {
    const chat = S.chat;
    if (!chat || !chat.hasOlder || chat.loadingOlder) return;
    chat.loadingOlder = true;
    try {
      const before = chat.oldestId || [...chat.items.values()].sort((a, b) => a.ord - b.ord)[0]?.id;
      const d = camel(await api("GET", `/v1/sessions/${encodeURIComponent(chat.id)}?limit=80&before=${encodeURIComponent(before || "")}`));
      if (S.chat !== chat) return;
      const items = (d.session && d.session.items) || [];
      for (const it of items) chat.items.set(it.id, it);
      chat.hasOlder = !!d.hasOlder;
      chat.oldestId = d.oldestId || chat.oldestId;
      toChat({ type: "patch", sessionId: chat.id, upsert: items.map(serializeItem), remove: [], hasOlder: chat.hasOlder });
      renderAgentDetailIfOpen();
    } catch (_) { /* the page asks again when it scrolls up */ }
    chat.loadingOlder = false;
  }

  // ---- Agent Detail Unified Trace Studio (Proposal A on desktop; 2-tab on mobile) --------------------------------
  let detailState = {
    open: false, sessionId: "", tab: "status", info: null, expandedId: "", showAllSubs: false,
    fullItems: new Map(), windowHrs: 24, granSec: 900, timelineOpen: true, showTriggers: false,
    search: "", filters: new Set(), collapsedTurns: new Set(), autoFollow: true, selectedSlot: null,
  };
  const AD_CATS = [
    ["user", "User", "#007AFF"],
    ["message", "Replies", "#248A3D"],
    ["shell", "Shell", "#C97A00"],
    ["file", "Files", "#0E8A8A"],
    ["board", "Board", "#5856D6"],
    ["thought", "Think", "#8E8E93"],
    ["error", "Errors", "#D70015"],
  ];
  const AD_CAT_COLOR = Object.fromEntries([...AD_CATS.map(([k, , c]) => [k, c]), ["wake", "#6E6E73"]]);

  function classifyDetailItem(it) {
    if (!it) return "file";
    const k = it.kind;
    if (k === "user") return "user";
    if (k === "inbox" || k === "wake") return (it.cite && String(it.cite).trim()) ? "user" : "wake";
    if (k === "agent" || k === "commentary") return "message";
    if (k === "thought") return "thought";
    if (k === "error") return "error";
    if (k === "tool") {
      const t = it.tool || {};
      if (t.status === "failed") return "error";
      const nm = String(t.name || "").toLowerCase();
      const ic = String(t.icon || "").toLowerCase();
      if (nm.includes("send_message") || nm === "user_message") return "message";
      if (/post|read_board|agentix|spawn|agents|conversation|no_reply|subscribe/.test(nm)) return "board";
      if (ic === "terminal" || ic === "command" || /command|exec|bash|shell|terminal/.test(nm)) return "shell";
      return "file";
    }
    return "wake";
  }

  function fullItemBodyText(it) {
    if (!it) return "";
    if (it.kind === "user") return it.text || "";
    if (it.kind === "inbox" || it.kind === "wake") {
      const c = (it.cite || "").trim();
      const b = (it.text || "").trim();
      if (c && b && c !== b) return `${c}\n\n${b}`;
      return c || b;
    }
    if (it.kind === "tool") {
      const t = it.tool || {};
      if (t.name === "user_message" && t.msg && Array.isArray(t.msg.bubbles)) {
        return t.msg.bubbles.filter(Boolean).join("\n\n");
      }
      if (t.post) return t.post;
      return [t.done || t.doing || t.name, t.command, t.args, t.output].filter(Boolean).join("\n\n");
    }
    return it.text || "";
  }

  function ensureDetailModal() {
    let el = $("agent-detail-modal");
    if (el) return el;
    el = document.createElement("div");
    el.id = "agent-detail-modal";
    el.hidden = true;
    el.innerHTML = `<div class="ad-scrim"></div><div class="ad-sheet" role="dialog" aria-modal="true" aria-label="Agent Detail">` +
      `<div class="ad-head"><div class="ad-title-wrap"><span class="ad-title"></span><span class="ad-sub"></span></div>` +
      `<div class="ad-tabs" role="tablist"><button type="button" class="ad-tab" data-ad-tab="status" role="tab">Status</button>` +
      `<button type="button" class="ad-tab" data-ad-tab="steps" role="tab">Steps</button></div>` +
      `<div class="ad-head-right"><span class="ad-head-cost"></span>` +
      `<button type="button" class="ad-hbtn" data-ad-toggle-timeline="1">Timeline</button>` +
      `<button type="button" class="ad-hbtn" data-ad-toggle-triggers="1">Triggers</button>` +
      `<button type="button" class="ad-close" aria-label="Close">&times;</button></div></div>` +
      `<div class="ad-body"></div></div>`;
    el.querySelector(".ad-scrim").addEventListener("click", closeAgentDetail);
    el.querySelector(".ad-close").addEventListener("click", closeAgentDetail);
    el.querySelector(".ad-tabs").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ad-tab]");
      if (!btn) return;
      detailState.tab = btn.dataset.adTab === "steps" ? "steps" : "status";
      renderAgentDetail();
    });
    el.querySelector(".ad-head-right").addEventListener("click", (e) => {
      if (e.target.closest("[data-ad-toggle-timeline]")) { detailState.timelineOpen = !detailState.timelineOpen; renderAgentDetail(); return; }
      if (e.target.closest("[data-ad-toggle-triggers]")) { detailState.showTriggers = !detailState.showTriggers; renderAgentDetail(); return; }
    });
    el.querySelector(".ad-body").addEventListener("input", (e) => {
      if (e.target && e.target.matches("[data-ad-search]")) {
        detailState.search = e.target.value || "";
        const pos = e.target.selectionStart;
        renderAgentDetail();
        const inp = el.querySelector("[data-ad-search]");
        if (inp) { inp.focus(); try { inp.setSelectionRange(pos, pos); } catch (_) {} }
      }
    });
    el.querySelector(".ad-body").addEventListener("click", async (e) => {
      const winBtn = e.target.closest("[data-ad-win]");
      if (winBtn) {
        detailState.windowHrs = Number(winBtn.dataset.adWin) || 24;
        if (detailState.windowHrs !== 6 && detailState.granSec === 300) detailState.granSec = 900;
        detailState.selectedSlot = null;
        renderAgentDetail();
        return;
      }
      const granBtn = e.target.closest("[data-ad-gran]");
      if (granBtn) {
        detailState.granSec = Number(granBtn.dataset.adGran) || 900;
        if (detailState.granSec === 300) detailState.windowHrs = 6;
        detailState.selectedSlot = null;
        renderAgentDetail();
        return;
      }
      const chip = e.target.closest("[data-ad-filter]");
      if (chip) {
        const k = chip.dataset.adFilter;
        if (k === "all") detailState.filters.clear();
        else if (detailState.filters.has(k)) detailState.filters.delete(k);
        else detailState.filters.add(k);
        renderAgentDetail();
        return;
      }
      if (e.target.closest("[data-ad-fold-all]")) {
        const turns = [...el.querySelectorAll("[data-ad-turn]")].map((n) => n.dataset.adTurn);
        const allFolded = turns.length > 0 && turns.every((tid) => detailState.collapsedTurns.has(tid));
        detailState.collapsedTurns = allFolded ? new Set() : new Set(turns);
        renderAgentDetail();
        return;
      }
      if (e.target.closest("[data-ad-live-toggle]")) {
        detailState.autoFollow = !detailState.autoFollow;
        renderAgentDetail();
        return;
      }
      const turnHdr = e.target.closest("[data-ad-turn-toggle]");
      if (turnHdr) {
        const tid = turnHdr.dataset.adTurnToggle;
        if (detailState.collapsedTurns.has(tid)) detailState.collapsedTurns.delete(tid);
        else detailState.collapsedTurns.add(tid);
        renderAgentDetail();
        return;
      }
      if (e.target.closest("[data-ad-older]")) { await loadOlder(); renderAgentDetail(); return; }
      if (e.target.closest("[data-ad-toggle-subs]")) { detailState.showAllSubs = !detailState.showAllSubs; renderAgentDetail(); return; }
      const stepRow = e.target.closest("[data-ad-step]");
      if (stepRow) {
        const itemId = stepRow.dataset.adStep;
        const wide = window.matchMedia && window.matchMedia("(min-width: 900px)").matches;
        detailState.expandedId = (!wide && detailState.expandedId === itemId) ? "" : itemId;
        detailState.autoFollow = false;
        renderAgentDetail();
        if (detailState.expandedId && !detailState.fullItems.has(itemId) && detailState.sessionId) {
          try {
            const r = camel(await api("GET", `/v1/sessions/${encodeURIComponent(detailState.sessionId)}/items/${encodeURIComponent(itemId)}`));
            if (r && r.item) { detailState.fullItems.set(itemId, r.item); renderAgentDetail(); }
          } catch (_) {}
        }
      }
    });
    document.body.appendChild(el);
    return el;
  }

  function closeAgentDetail() {
    detailState.open = false;
    const el = $("agent-detail-modal");
    if (el) el.hidden = true;
  }

  function escHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
  }
  function shortTok(n) {
    if (!Number.isFinite(n) || n <= 0) return "0";
    return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(Math.round(n));
  }
  function shortMoney(v, est) {
    const p = est ? "~" : "";
    if (!Number.isFinite(v) || v <= 0) return `${p}$0`;
    if (v < 0.001) return "<$0.001";
    return `${p}$${v >= 10 ? v.toFixed(2) : v >= 0.1 ? v.toFixed(2) : v.toFixed(3)}`;
  }
  function shortSpan(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "0m";
    const m = Math.round(sec / 60);
    if (m < 1) return `${Math.round(sec)}s`;
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60), rm = m % 60;
    return rm ? `${h}h ${rm}m` : `${h}h`;
  }
  function clockOf(ts) {
    if (!ts || ts <= 0) return "";
    const d = new Date(ts * 1000);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  function relCountdown(ts) {
    const mins = Math.round((ts - Date.now() / 1000) / 60);
    if (mins <= 0) return "due now";
    if (mins < 60) return `in ${mins}m`;
    const h = Math.floor(mins / 60), m = mins % 60;
    if (h < 18) return m ? `in ${h}h ${m}m` : `in ${h}h`;
    return "tomorrow";
  }

  function renderWebTimelineSvg(t72, ctxMax, liveItems) {
    const use5m = detailState.granSec === 300 && Array.isArray(t72.spend5m) && t72.spend5m.length;
    const use15m = (detailState.granSec === 900 || detailState.granSec === 300) && !use5m && Array.isArray(t72.spend15m) && t72.spend15m.length;
    const spend = use5m ? t72.spend5m : (use15m ? t72.spend15m : (Array.isArray(t72.hourlySpend) ? t72.hourlySpend : []));
    const bucketSec = use5m ? 300 : (use15m ? (Number(t72.fineBucketSeconds) || 900) : 3600);
    const start = use5m ? Number(t72.spend5mStart) : (use15m ? Number(t72.fineStart) : Number(t72.start));
    const end = Math.max(start + bucketSec * 4, Number(t72.end) || Date.now() / 1000);
    const visSec = Math.min(detailState.windowHrs * 3600, Math.max(bucketSec * 4, end - start));
    const baseViewW = 1140;
    const pxPerSec = baseViewW / Math.max(1, visSec);
    const svgW = Math.max(baseViewW, Math.ceil((end - start) * pxPerSec));
    const H = 182, ctxTop = 16, ctxBot = 50, ctxH = ctxBot - ctxTop;
    const dotTop = 58, dotBot = 102, spTop = 118, spBot = 164, spH = spBot - spTop;
    const xOfTs = (ts) => Math.max(0, Math.min(svgW, (ts - start) * pxPerSec));
    const slotW = bucketSec * pxPerSec;

    const pts = (Array.isArray(t72.contextSeries) ? t72.contextSeries : [])
      .filter((p) => Array.isArray(p) && p.length >= 2 && p[1] > 0)
      .sort((a, b) => a[0] - b[0]);
    const ceiling = Math.max(Number(ctxMax) || 0, ...pts.map((p) => p[1]), 1);
    const recs = (Array.isArray(t72.recycles) ? t72.recycles : []).slice().sort((a, b) => a - b);
    const comps = (Array.isArray(t72.compactions) ? t72.compactions : []).slice().sort((a, b) => a - b);

    const chunks = [];
    let cur = [];
    for (const p of pts) {
      if (cur.length && recs.some((r) => cur[cur.length - 1][0] < r && p[0] >= r)) { chunks.push(cur); cur = []; }
      cur.push(p);
    }
    if (cur.length) chunks.push(cur);

    let linePaths = "";
    for (const ch of chunks) {
      if (ch.length < 2) continue;
      let d = "";
      for (let i = 0; i < ch.length; i++) {
        const x = xOfTs(ch[i][0]).toFixed(1);
        const y = (ctxBot - Math.max(0.03, Math.min(1, ch[i][1] / ceiling)) * ctxH).toFixed(1);
        d += i === 0 ? `M ${x} ${y}` : ` L ${x} ${y}`;
      }
      linePaths += `<path d="${d}" fill="none" stroke="currentColor" stroke-opacity="0.78" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`;
    }

    // 6-row Categorized Call Dots (server callDots + live session items)
    const rowY = { user: dotTop + 4, wake: dotTop + 4, error: dotTop + 4, message: dotTop + 11.5, shell: dotTop + 19, file: dotTop + 26.5, board: dotTop + 34, thought: dotTop + 40.5 };
    const dotBins = new Map();
    const pushDot = (ts, cat, n) => {
      if (!ts || ts < start || ts > end || !(cat in rowY)) return;
      const bx = Math.round(xOfTs(ts) / 5) * 5;
      const key = `${bx}-${cat}`;
      dotBins.set(key, (dotBins.get(key) || 0) + (n || 1));
    };
    for (const d of (Array.isArray(t72.callDots) ? t72.callDots : [])) pushDot(d.ts, d.cat, d.n);
    for (const it of (liveItems || [])) if (it.ts) pushDot(it.ts, classifyDetailItem(it), 1);
    let dotsSvg = "";
    for (const [key, cnt] of dotBins.entries()) {
      const [bxStr, cat] = key.split("-");
      const bx = Number(bxStr), y = rowY[cat], col = AD_CAT_COLOR[cat] || "#8E8E93";
      const r = cat === "thought" ? 1.6 : (cat === "error" ? 3.5 : (cat === "user" ? 3.1 : Math.min(3.1, 1.7 + Math.log2(cnt + 1) * 0.45)));
      const op = cat === "thought" ? "0.42" : (cat === "user" || cat === "error" ? "0.95" : "0.84");
      dotsSvg += `<circle cx="${bx.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="${col}" fill-opacity="${op}"/>`;
    }

    const visSlots = Math.min(spend.length, Math.max(1, Math.round(visSec / bucketSec)));
    const sliceStart = Math.max(0, spend.length - visSlots);
    const visSlice = spend.slice(sliceStart);
    const maxVis = Math.max(...visSlice, 0);
    const sumVis = visSlice.reduce((a, b) => a + b, 0);
    const peakIdx = maxVis > 0 ? sliceStart + visSlice.indexOf(maxVis) : -1;
    const peakPct = (sumVis > 0 && maxVis > 0) ? Math.round((maxVis / sumVis) * 100) : 0;
    const maxAll = Math.max(...spend, 0.05);

    let bars = "";
    const gap = slotW > 7 ? 1.8 : 1.0;
    const bw = Math.max(2.2, slotW - gap);
    for (let i = 0; i < spend.length; i++) {
      const v = Number(spend[i]) || 0;
      const bx = i * slotW + gap / 2;
      if (v <= 0.0005) {
        bars += `<rect x="${bx.toFixed(1)}" y="${(spBot - 1.5).toFixed(1)}" width="${bw.toFixed(1)}" height="1.5" rx="0.75" fill="currentColor" fill-opacity="0.06"/>`;
        continue;
      }
      const bh = Math.max(3, (v / maxAll) * (spH - 2));
      const isPeak = i === peakIdx;
      bars += `<rect x="${bx.toFixed(1)}" y="${(spBot - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.8" fill="currentColor" fill-opacity="${isPeak ? "0.92" : "0.24"}"/>`;
      if (isPeak) {
        const t0 = start + i * bucketSec, t1 = Math.min(end, t0 + bucketSec);
        const nearRight = (svgW - bx) < 130;
        const lx = nearRight ? Math.max(4, bx - 4) : Math.min(svgW - 4, bx + bw + 5);
        const anc = nearRight ? "end" : "start";
        bars += `<text x="${lx.toFixed(1)}" y="${Math.max(dotBot + 11, spBot - bh + 7).toFixed(1)}" text-anchor="${anc}" font-size="9.5" font-weight="600" fill="currentColor">${escHtml(shortMoney(v))}${peakPct ? ` (${peakPct}%)` : ""} ${escHtml(clockOf(t0))}–${escHtml(clockOf(t1))}</text>`;
      }
    }

    let cuts = "";
    for (const r of recs) {
      const rx = xOfTs(r).toFixed(1);
      cuts += `<line x1="${rx}" y1="${ctxTop - 2}" x2="${rx}" y2="${spBot}" stroke="#00A3A3" stroke-width="1.3"/><text x="${rx}" y="11" text-anchor="middle" font-size="8.5" font-weight="700" fill="#00A3A3">R</text>`;
    }
    for (const c of comps) {
      const cx = xOfTs(c).toFixed(1);
      cuts += `<line x1="${cx}" y1="${ctxTop - 2}" x2="${cx}" y2="${spBot}" stroke="#E07A00" stroke-width="1.15" stroke-dasharray="2.5 2.2"/><text x="${cx}" y="11" text-anchor="middle" font-size="8.5" font-weight="700" fill="#E07A00">C</text>`;
    }

    let ticks = "";
    const stepSec = detailState.windowHrs <= 6 ? 3600 : (detailState.windowHrs <= 24 ? 3 * 3600 : 6 * 3600);
    const tzOff = -new Date().getTimezoneOffset() * 60;
    const firstTick = Math.ceil((start + tzOff) / stepSec) * stepSec - tzOff;
    for (let ts = firstTick; ts < end - 900; ts += stepSec) {
      const tx = xOfTs(ts).toFixed(1);
      ticks += `<text x="${tx}" y="${H - 3}" text-anchor="middle" font-size="9.5" fill="currentColor" fill-opacity="0.45">${escHtml(clockOf(ts))}</text>`;
    }
    ticks += `<text x="${svgW - 2}" y="${H - 3}" text-anchor="end" font-size="9.5" font-weight="600" fill="currentColor" fill-opacity="0.68">Now</text>`;

    return `<svg width="${svgW}" height="${H}" viewBox="0 0 ${svgW} ${H}" style="display:block">` +
      `<line x1="0" y1="${ctxBot}" x2="${svgW}" y2="${ctxBot}" stroke="currentColor" stroke-opacity="0.09"/>` +
      `<line x1="0" y1="${dotBot + 3}" x2="${svgW}" y2="${dotBot + 3}" stroke="currentColor" stroke-opacity="0.09"/>` +
      `<line x1="0" y1="${spBot}" x2="${svgW}" y2="${spBot}" stroke="currentColor" stroke-opacity="0.09"/>` +
      `${linePaths}${dotsSvg}${bars}${cuts}${ticks}</svg>`;
  }

  async function openAgentDetail(sid, tab) {
    if (!sid) return;
    detailState.open = true;
    detailState.sessionId = sid;
    detailState.tab = tab === "steps" ? "steps" : "status";
    detailState.expandedId = "";
    detailState.showAllSubs = false;
    detailState.showTriggers = false;
    const modal = ensureDetailModal();
    modal.hidden = false;
    renderAgentDetail();
    try {
      const info = camel(await api("GET", `/v1/sessions/${encodeURIComponent(sid)}/info`));
      if (detailState.open && detailState.sessionId === sid) {
        detailState.info = info;
        renderAgentDetail();
      }
    } catch (_) {}
  }

  function renderAgentDetailIfOpen() {
    if (detailState.open) renderAgentDetail();
  }

  function buildDetailTriggersHtml(st, info) {
    const bgTasks = Array.isArray(st.backgroundTasks) ? st.backgroundTasks : [];
    const wakes = (info && info.triggers && Array.isArray(info.triggers.scheduledWakes)) ? info.triggers.scheduledWakes : [];
    const subs = (info && info.triggers && Array.isArray(info.triggers.subscriptions)) ? info.triggers.subscriptions : [];
    const shownSubs = detailState.showAllSubs ? subs : subs.slice(0, 3);
    const hiddenSubs = Math.max(0, subs.length - shownSubs.length);
    if (!bgTasks.length && !wakes.length && !subs.length) {
      return `<div class="ad-quiet"><b>Passive only</b><span>No scheduled check-ins, subscriptions, or background tasks</span></div>`;
    }
    const rows = [];
    for (const bg of bgTasks) rows.push(`<div class="ad-trow"><div class="ad-tmain"><b>${escHtml(bg.title || "Background task")}</b><span>Background task</span></div><div class="ad-tright live">Running</div></div>`);
    for (const w of wakes) rows.push(`<div class="ad-trow"><div class="ad-tmain"><b>${escHtml(w.title || "Scheduled check-in")}</b><span>${escHtml(w.selfWake ? `Check-in in #${w.channel}` : `Check-in from @${w.sender}`)}</span></div><div class="ad-tright"><b>${escHtml(clockOf(w.at))}</b><span>${escHtml(relCountdown(w.at))}</span></div></div>`);
    for (const s of shownSubs) {
      const ch = s.channel === "*" ? "All channels" : `#${s.channel}`;
      rows.push(`<div class="ad-trow"><div class="ad-tmain"><b>${escHtml(ch)} ${escHtml(s.sender ? `from @${s.sender}` : "all posts")}</b><span>${s.once ? "One-shot subscription" : "Persistent subscription"}</span></div><div class="ad-tright"><span class="ad-pill">${s.once ? "Once" : "Always"}</span></div></div>`);
    }
    if (hiddenSubs > 0) rows.push(`<button type="button" class="ad-trow ad-tbtn" data-ad-toggle-subs="1"><div class="ad-tmain"><b>+${hiddenSubs} more subscriptions</b><span>Show all ${subs.length} channel listeners</span></div></button>`);
    else if (detailState.showAllSubs && subs.length > 3) rows.push(`<button type="button" class="ad-trow ad-tbtn" data-ad-toggle-subs="1"><div class="ad-tmain"><span>Show fewer subscriptions</span></div></button>`);
    return `<div class="ad-tgroup">${rows.join("")}</div>`;
  }

  function renderDetailTimelineBand(t72, ctx, items) {
    if (!t72) return "";
    const wins = [6, 24, 72].map((h) => `<button type="button" class="ad-seg${detailState.windowHrs === h ? " active" : ""}" data-ad-win="${h}">${h}h</button>`).join("");
    const grans = [[300, "5m"], [900, "15m"], [3600, "1h"]].map(([sec, lbl]) => `<button type="button" class="ad-seg${detailState.granSec === sec ? " active" : ""}" data-ad-gran="${sec}">${lbl}</button>`).join("");
    const dotKey = AD_CATS.map(([k, lbl, col]) => `<span class="ad-dk"><i style="background:${col}"></i>${lbl}</span>`).join("");
    return `<div class="ad-tl-band"><div class="ad-tl-bar"><div class="ad-tl-left">` +
      `<span class="ad-tl-title">Trajectory &amp; Spend</span><div class="ad-segs">${wins}</div><div class="ad-segs">${grans}</div>` +
      `<div class="ad-dot-key">${dotKey}</div></div>` +
      `<span class="ad-tl-meta">${escHtml(shortSpan(t72.workingSeconds24h))} active</span></div>` +
      `<div class="ad-chart-scroll">${renderWebTimelineSvg(t72, ctx && ctx.max, items)}</div></div>`;
  }

  function renderDetailTraceHtml(chat, st, wide) {
    const items = chat ? [...chat.items.values()].sort((a, b) => (a.ord || 0) - (b.ord || 0)) : [];
    const q = detailState.search.trim().toLowerCase();
    const totals = {};
    for (const it of items) {
      if (!["user", "inbox", "wake", "agent", "commentary", "thought", "tool", "error"].includes(it.kind)) continue;
      const c = classifyDetailItem(it);
      const b = c === "wake" ? "user" : c;
      totals[b] = (totals[b] || 0) + 1;
    }
    const totalAll = Object.values(totals).reduce((a, b) => a + b, 0);
    const matches = (it) => {
      if (detailState.filters.size) {
        const c = classifyDetailItem(it);
        if (!detailState.filters.has(c === "wake" ? "user" : c)) return false;
      }
      if (q) return (fullItemBodyText(it) + " " + (it.sender || "") + " " + ((it.tool && it.tool.name) || "")).toLowerCase().includes(q);
      return true;
    };

    // Group into collapsible Turns
    const entries = [];
    const visibleFlat = [];
    let curOpener = null, curSteps = [], turnNum = 0;
    const flush = (isLatest) => {
      const all = [...(curOpener ? [curOpener] : []), ...curSteps];
      if (!all.length) { curOpener = null; curSteps = []; return; }
      turnNum += 1;
      const vis = all.filter(matches);
      if (vis.length) {
        const tid = (curOpener && curOpener.id) || all[0].id || `t-${turnNum}`;
        entries.push({ kind: "turn", id: tid, num: turnNum, opener: curOpener, steps: vis, all, isLatest, isRunning: isLatest && !!st.working });
        visibleFlat.push(...vis);
      }
      curOpener = null; curSteps = [];
    };
    for (const it of items) {
      if (it.kind === "event" && ["compacted", "recycled", "moved"].includes(it.event || "")) { flush(false); entries.push({ kind: "event", item: it }); continue; }
      if (["user", "inbox", "wake"].includes(it.kind)) { if (curOpener || curSteps.length) flush(false); curOpener = it; continue; }
      if (["tool", "thought", "agent", "commentary", "error"].includes(it.kind)) curSteps.push(it);
    }
    flush(true);

    if (wide && (!detailState.expandedId || !visibleFlat.some((x) => x.id === detailState.expandedId)) && visibleFlat.length) {
      detailState.expandedId = visibleFlat[visibleFlat.length - 1].id;
    }

    const chips = `<button type="button" class="ad-chip${!detailState.filters.size ? " active" : ""}" data-ad-filter="all">All <b>${totalAll}</b></button>` +
      AD_CATS.map(([k, lbl, col]) => {
        const n = totals[k] || 0;
        const on = detailState.filters.has(k);
        if (!n && !on) return "";
        return `<button type="button" class="ad-chip${on ? " active-sub" : ""}${k === "error" ? " err" : ""}" data-ad-filter="${k}"><i style="background:${col}"></i>${lbl} <b>${n}</b></button>`;
      }).join("");

    const toolbar = `<div class="ad-toolbar"><input type="search" class="ad-search" data-ad-search="1" value="${escHtml(detailState.search)}" placeholder="Search messages, tools, output">` +
      `<div class="ad-filters">${chips}</div>` +
      `<button type="button" class="ad-tact" data-ad-fold-all="1">Fold turns</button>` +
      `<button type="button" class="ad-tact${st.working && detailState.autoFollow ? " live" : ""}" data-ad-live-toggle="1">Live</button></div>`;

    let listHtml = (chat && chat.hasOlder ? `<div class="ad-older-wrap"><button type="button" class="ad-older" data-ad-older="1">Load earlier turns</button></div>` : "") + `<div class="ad-turns">`;
    for (const e of entries) {
      if (e.kind === "event") {
        const it = e.item;
        listHtml += `<div class="ad-event">${escHtml(it.event === "compacted" ? "Context compacted" : it.event === "recycled" ? "Context recycled" : (it.text || "Session moved"))} ${escHtml(clockOf(it.ts))}</div>`;
        continue;
      }
      const folded = !q && detailState.collapsedTurns.has(e.id);
      const isUser = e.opener && (e.opener.kind === "user" || !!(e.opener.cite && e.opener.cite.trim()));
      const badge = isUser ? "You" : ((e.opener && e.opener.sender) ? `@${e.opener.sender}` : (e.opener && e.opener.source === "timer" ? "Timer" : "System"));
      const prev = plain(fullItemBodyText(e.opener || e.steps[0])).slice(0, 120) || `Turn #${e.num}`;
      const rows = folded ? "" : e.steps.map((it) => {
        const cat = classifyDetailItem(it);
        const col = AD_CAT_COLOR[cat] || "#8E8E93";
        const isRunning = e.isRunning && it.kind === "tool" && it.tool && it.tool.status === "running";
        const selected = detailState.expandedId === it.id;
        const line = plain(fullItemBodyText(it)).slice(0, 160) || (it.tool && it.tool.name) || it.kind;
        const meta = isRunning ? "running" : (it.tool && it.tool.secs ? `${Number(it.tool.secs).toFixed(1)}s` : clockOf(it.ts));
        const inlinePre = (!wide && selected) ? `<pre class="ad-step-pre">${escHtml(fullItemBodyText(detailState.fullItems.get(it.id) || it).slice(0, 8000))}</pre>` : "";
        return `<div class="ad-step${cat === "error" ? " err" : ""}${selected ? " selected" : ""}${isRunning ? " running" : ""}" data-ad-step="${escHtml(it.id)}">` +
          `<div class="ad-step-line"><span class="ad-step-l"><i class="ad-dot" style="background:${col}"></i><span class="ad-step-title">${escHtml(line)}</span></span>` +
          `<span class="ad-step-meta">${escHtml(meta)}</span></div>${inlinePre}</div>`;
      }).join("");
      listHtml += `<div class="ad-turn${isUser ? " user" : ""}${e.isRunning ? " live" : ""}${folded ? " folded" : ""}" data-ad-turn="${escHtml(e.id)}">` +
        `<button type="button" class="ad-turn-head" data-ad-turn-toggle="${escHtml(e.id)}">` +
        `<span class="ad-chev">${folded ? "▸" : "▾"}</span><span class="ad-tnum">#${e.num}</span>` +
        `<span class="ad-tbadge${isUser ? " user" : ""}">${escHtml(badge)}</span>` +
        `<span class="ad-tprev">${escHtml(prev)}</span>` +
        `<span class="ad-tmeta">${escHtml(clockOf((e.opener || e.steps[0]).ts))}</span></button>` +
        (folded ? `<div class="ad-tfold">${e.all.length} steps</div>` : `<div class="ad-turn-steps">${rows}</div>`) + `</div>`;
    }
    if (!entries.length) listHtml += `<div class="ad-empty">${q ? "No matching steps" : "No steps yet"}</div>`;
    listHtml += `</div>`;

    if (!wide) return toolbar + `<div class="ad-mobile-scroll">${listHtml}</div>`;
    const selItem = visibleFlat.find((x) => x.id === detailState.expandedId);
    const fullSel = selItem ? (detailState.fullItems.get(selItem.id) || selItem) : null;
    let detailPane = `<div class="ad-empty">Select a message or step</div>`;
    if (fullSel) {
      const cat = classifyDetailItem(fullSel);
      const col = AD_CAT_COLOR[cat] || "#8E8E93";
      const fullTxt = fullItemBodyText(fullSel);
      detailPane = `<div class="ad-reader-head"><span class="ad-reader-pill" style="color:${col}"><i class="ad-dot" style="background:${col}"></i>${escHtml(fullSel.tool && fullSel.tool.name ? fullSel.tool.name : fullSel.kind)}</span>` +
        `<span class="ad-reader-meta">${escHtml(clockOf(fullSel.ts))} ${fullTxt.length} chars</span></div>` +
        `<pre class="ad-step-pre ad-pane-pre">${escHtml(fullTxt)}</pre>`;
    }
    return toolbar + `<div class="ad-steps-split"><div class="ad-steps-col">${listHtml}</div><div class="ad-detail-col">${detailPane}</div></div>`;
  }

  function renderAgentDetail() {
    const modal = $("agent-detail-modal");
    if (!modal || !detailState.open) return;
    const chat = S.chat && S.chat.id === detailState.sessionId ? S.chat : null;
    const st = (chat && chat.state) || S.sessions.get(detailState.sessionId) || {};
    const title = plain(st.title) || detailState.sessionId;
    const info = detailState.info;
    const t72 = info && info.timeline72h;
    const c48 = info && info.cost48h;
    const ctx = info && info.context;
    const modelLabel = (info && (info.modelName || info.model)) || st.model || "";
    const stateLabel = st.working ? "Working" : (Array.isArray(st.backgroundTasks) && st.backgroundTasks.length ? "Waiting" : "Idle");
    const costStr = t72 ? shortMoney(t72.spend24h, t72.estimated) : (c48 ? shortMoney(c48.total, c48.estimated) : "–");
    const wide = window.matchMedia && window.matchMedia("(min-width: 900px)").matches;
    const items = chat ? [...chat.items.values()] : [];

    modal.querySelector(".ad-title").textContent = title;
    modal.querySelector(".ad-sub").textContent = [modelLabel, stateLabel, ctx && ctx.max ? `Ctx ${shortTok(ctx.used)} / ${shortTok(ctx.max)}` : ""].filter(Boolean).join("  ");
    modal.querySelector(".ad-head-cost").textContent = costStr;
    modal.querySelectorAll(".ad-tab").forEach((b) => {
      const on = b.dataset.adTab === detailState.tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });

    const body = modal.querySelector(".ad-body");
    if (wide) {
      const trigDrawer = detailState.showTriggers
        ? `<div class="ad-triggers-drawer"><div class="ad-sec-hdr"><span>Active &amp; Upcoming</span></div>${buildDetailTriggersHtml(st, info)}</div>`
        : "";
      body.className = "ad-body ad-studio";
      body.innerHTML = (detailState.timelineOpen ? renderDetailTimelineBand(t72, ctx, items) : "") + trigDrawer + renderDetailTraceHtml(chat, st, true);
      const scroller = body.querySelector(".ad-chart-scroll");
      if (scroller) scroller.scrollLeft = scroller.scrollWidth;
      return;
    }

    body.className = "ad-body";
    if (detailState.tab === "status") {
      const ctxStr = ctx ? `${shortTok(ctx.used)} / ${shortTok(ctx.max)}` : "–";
      const ctxPct = ctx && ctx.max > 0 ? Math.min(100, Math.round((ctx.used / ctx.max) * 100)) : 0;
      body.innerHTML = `<div class="ad-status-wrap">${renderDetailTimelineBand(t72, ctx, items)}` +
        `<div class="ad-sec"><div class="ad-sec-hdr"><span>Context</span><b>${escHtml(ctxStr)}</b></div><div class="ad-bar"><div class="ad-bar-fill" style="width:${ctxPct}%"></div></div></div>` +
        `<div class="ad-sec"><div class="ad-sec-hdr"><span>Active &amp; Upcoming</span></div>${buildDetailTriggersHtml(st, info)}</div></div>`;
      const scroller = body.querySelector(".ad-chart-scroll");
      if (scroller) scroller.scrollLeft = scroller.scrollWidth;
    } else {
      body.innerHTML = renderDetailTraceHtml(chat, st, false);
    }
  }

  function openHome() {
    S.chat = null;
    const active = [...S.sessions.values()].filter((s) => s.working || s.waitingOnYou).slice(0, 6)
      .map((s) => ({ id: s.id, title: plain(s.title), preview: plain(s.preview), working: !!s.working, waitingOnYou: !!s.waitingOnYou, updated: s.updated }));
    toChat({ type: "setHome", active, error: S.homeError || null });
    syncComposer();
  }

  // ---- Safe inline image lightbox (never window.open same-origin SVG/HTML) ----------------------------------------
  function safeImageUrl(raw) {
    if (typeof raw !== "string" || !raw.trim()) return "";
    let u;
    try { u = new URL(raw, location.href); } catch (_) { return ""; }
    if (u.protocol === "data:") {
      return /^data:image\/(?:png|jpe?g|gif|webp|avif);/i.test(raw) ? raw : "";
    }
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "blob:") return "";
    if (/\.(?:html?|xhtml|xml)(?:$|\?|#)/i.test(u.pathname)) return "";
    return u.href;
  }
  function openLightbox(raw) {
    const href = safeImageUrl(raw);
    if (!href) return;
    let box = $("lightbox");
    if (!box) {
      box = document.createElement("div");
      box.id = "lightbox";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");
      box.innerHTML = '<button type="button" class="lightbox-close" aria-label="Close">×</button><img alt="">';
      box.addEventListener("click", (e) => { if (e.target === box || e.target.classList.contains("lightbox-close")) box.hidden = true; });
      document.body.appendChild(box);
    }
    box.querySelector("img").src = href;
    box.hidden = false;
  }

  // ---- The change stream (/v1/events) ------------------------------------------------------------------------------
  // Taken as the Hub's own feed socket rather than the app's event stream: a cloudflared quick tunnel holds an event
  // stream back until it ends, a WebSocket gets through. The Hub sends {"h": status} and then {"e": text}, whole
  // `data:` events (swarmd/src/feed.ts); "ping" is answered by the Hub without waking it and keeps tunnels open.
  let stream = null;
  let pinger = 0;
  let reconnectTimer = 0;
  let reconnectDelay = 1000;
  let listTimer = 0;
  const refreshList = () => { clearTimeout(listTimer); listTimer = setTimeout(() => loadList().catch(() => {}), 300); };

  function scheduleReconnect() {
    if (reconnectTimer || stream) return;
    const wait = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = 0;
      loadList()
        .then(() => {
          setConnection("");
          connect();
          if (S.chat) openChat(S.chat.id, true);
        })
        .catch(() => scheduleReconnect());
    }, wait);
  }

  function connect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    if (stream) stream.close();
    clearInterval(pinger);
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${scheme}//${location.host}/v1/events?since=${S.seq}&boot=${encodeURIComponent(S.boot)}`);
    stream = ws;
    let pending = "";
    ws.onmessage = (m) => {
      if (typeof m.data !== "string" || m.data === "pong") return;
      let frame;
      try { frame = JSON.parse(m.data); } catch (_) { return; }
      if (frame.h !== undefined) {
        if (frame.h === 200) reconnectDelay = 1000;
        return void setConnection(frame.h === 200 ? "" : "Reconnecting");
      }
      if (typeof frame.e !== "string") return;
      const blocks = (pending + frame.e).split("\n\n");
      pending = blocks.pop();
      for (const block of blocks) {
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        let ev;
        try { ev = JSON.parse(data); } catch (_) { continue; }
        event(camel(ev));
      }
    };
    ws.onopen = () => {
      reconnectDelay = 1000;
      pinger = setInterval(() => { try { ws.send("ping"); } catch (_) { /* closing */ } }, 25000);
    };
    ws.onclose = () => {
      if (stream !== ws) return;
      clearInterval(pinger);
      stream = null;
      setConnection("Reconnecting");
      scheduleReconnect();
    };
  }
  function setConnection(text) { if (S.chat) toChat({ type: "patch", sessionId: S.chat.id, connection: text }); }

  function event(e) {
    if (e.type !== "reset" && e.seq > S.seq) S.seq = e.seq;
    const chat = S.chat;
    const here = chat && (e.session || e.id) === chat.id;
    switch (e.type) {
      case "reset":
        if (e.boot) S.boot = e.boot;
        refreshList();
        if (chat) setTimeout(() => openChat(chat.id, true), 400);
        break;
      case "list": case "pins": refreshList(); break;
      case "items":
        if (!here || (e.seq && e.seq <= chat.seq)) break;
        for (const id of e.remove || []) chat.items.delete(id);
        for (const it of e.upsert || []) chat.items.set(it.id, it);
        toChat({ type: "patch", sessionId: chat.id, upsert: (e.upsert || []).map(serializeItem), remove: e.remove || [] });
        renderAgentDetailIfOpen();
        break;
      case "state": {
        const st = e.state;
        if (!st) break;
        const prev = S.sessions.get(st.id);
        if (prev) { S.sessions.set(st.id, Object.assign({}, prev, st)); renderAgents(); }
        else if (st.pin && st.pin !== "none") refreshList();
        if (chat && st.id === chat.id && !(e.seq && e.seq <= chat.seq)) {
          chat.state = Object.assign({}, chat.state, st, { models: st.models || chat.state.models });
          toChat(Object.assign({ type: "patch", sessionId: chat.id }, sessionMeta(chat.state)));
          renderBar();
          renderAgentDetailIfOpen();
          syncComposer();
        }
        break;
      }
      case "progress": if (here) toChat({ type: "patch", sessionId: chat.id, progress: e.progress || null }); break;
      case "liveSummary": if (here) toChat({ type: "patch", sessionId: chat.id, liveSummary: e.liveSummary || null }); break;
      case "artifacts": if (here) toChat({ type: "patch", sessionId: chat.id, artifacts: e.artifacts || [] }); break;
      default: break;
    }
  }

  // ---- Channels and the Wiki ---------------------------------------------------------------------------------------
  function pageMessage(name, f, m) {
    switch (m.op) {
      case "ready":
        f.ready = true;
        f.win.Page.init({ page: name === "wiki" ? "memory" : "channels", platform: platform(), launch: {}, top: 0 });
        break;
      case "api": {
        const opts = m.body && m.body.as === "dataURL";
        pageApi(m.method || "GET", m.path, opts ? undefined : m.body, opts)
          .then(([status, text]) => f.win.Page.reply(m.id, status, text));
        break;
      }
      case "looks":
        looks(m.ids || []).then((out) => f.win.Page.reply(m.id, 200, JSON.stringify(out)));
        break;
      case "copy": if (m.text) navigator.clipboard?.writeText(m.text).catch(() => {}); break;
      case "open": if (m.conversation) location.hash = `#/chat/${encodeURIComponent(m.conversation)}`; break;
      default: break;
    }
  }

  async function pageApi(method, path, body, asDataURL) {
    try {
      const r = await fetch(path, {
        method, credentials: "same-origin",
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body && method !== "GET" ? JSON.stringify(body) : method === "POST" || method === "PUT" ? "{}" : undefined,
      });
      if (r.status === 401) location.reload();
      if (asDataURL && r.ok) {
        const blob = await r.blob();
        const url = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
        return [200, JSON.stringify(url)];
      }
      return [r.status, await r.text()];
    } catch (e) {
      return [599, JSON.stringify({ error: e.message })];
    }
  }

  /** Names and marks by id for the pages (`AppModel.agentRef`): a board id, a conversation id or the person. */
  async function looks(ids) {
    await loadBoard();
    const out = {};
    for (const raw of ids) {
      const id = String(raw).replace(/^@/, "");
      if (S.person && id.toLowerCase() === S.person.id.toLowerCase()) {
        out[raw] = { name: S.person.name, shape: "people", color: "#215B8B", known: true };
        continue;
      }
      const a = S.board.find((b) => b.name === id || (b.retired || []).includes(id) || b.session_id === id);
      const conv = a ? a.session_id : S.sessions.has(id) ? id : null;
      if (!a && !conv) { out[raw] = { name: id, shape: "asterisk", color: "#45505E", known: false }; continue; }
      const look = conv ? lookOf(conv) : { shape: valid(boardLook(a).shape) || autoShape(a.name), color: boardLook(a).color || autoColor(a.name) };
      const s = conv && S.sessions.get(conv);
      out[raw] = { name: (a && (a.display_name || "")) || (s && plain(s.title)) || (a && a.name) || id, shape: look.shape, color: look.color, known: true };
      if (conv) out[raw].conversation = conv;
    }
    return out;
  }

  /** What the app answers at its own addresses (bridge.js `SwarmDemoComplete`). */
  async function complete(path) {
    if (!String(path).startsWith("/v1/agent-labels")) return null;
    await loadBoard();
    const labels = {}, marks = {};
    for (const a of S.board) {
      const label = a.display_name || a.name;
      if (label !== a.name) labels[a.name] = label;
      const conv = a.session_id || null;
      const look = conv ? lookOf(conv) : { shape: valid(boardLook(a).shape) || autoShape(a.name), color: boardLook(a).color || autoColor(a.name) };
      const r = { shape: look.shape, color: look.color, name: a.name, label };
      if (conv) { r.conversation = conv; marks[conv] = r; }
      marks[a.name] = r;
      for (const old of a.retired || []) if (!marks[old]) marks[old] = r;
    }
    return { labels, looks: marks, pending: false };
  }

  // ---- The composer ------------------------------------------------------------------------------------------------
  const draft = $("draft"), sendBtn = $("send"), stopBtn = $("stop"), recycleBtn = $("recycle"), modelSel = $("model"), note = $("composer-note");
  const CHOICE = "agentix.engine";
  let noteTimer = null;
  function flashNote(text) {
    clearTimeout(noteTimer);
    note.textContent = text;
    if (text) noteTimer = setTimeout(() => { if (note.textContent === text) note.textContent = ""; }, 3500);
  }

  /** The model menu: on New Chat every engine and its models, in a chat its own engine's models. */
  function syncComposer() {
    const r = S.route;
    const chat = r.name === "chat" && S.chat && S.chat.id === r.id ? S.chat : null;
    let options = [];
    let value = "";
    if (r.name === "new") {
      for (const e of (S.meta && S.meta.engines) || []) {
        const models = e.models && e.models.length ? e.models : [{ id: "", name: e.name }];
        options.push({ group: e.name, items: models.map((m) => ({ value: `${e.id}|${m.id}`, label: m.name })) });
      }
      const saved = localStorage.getItem(CHOICE) || "";
      const all = options.flatMap((g) => g.items.map((i) => i.value));
      const first = (S.meta && S.meta.engines || []).map((e) => `${e.id}|${e.model || (e.models && e.models[0] ? e.models[0].id : "")}`).find((v) => all.includes(v));
      value = all.includes(saved) ? saved : first || all[0] || "";
    } else if (chat) {
      const models = chat.state.models || [];
      options = models.length ? [{ group: "", items: models.map((m) => ({ value: m.id, label: m.name })) }] : [];
      value = chat.state.model || "";
      if (value && !models.some((m) => m.id === value)) options.unshift({ group: "", items: [{ value, label: value }] });
    }
    const html = options.map((g) => {
      const items = g.items.map((i) => `<option value="${esc(i.value)}">${esc(i.label)}</option>`).join("");
      return g.group ? `<optgroup label="${esc(g.group)}">${items}</optgroup>` : items;
    }).join("");
    if (modelSel.dataset.html !== html) { modelSel.innerHTML = html; modelSel.dataset.html = html; }
    modelSel.value = value;
    $("model-name").textContent = modelSel.selectedOptions[0] ? modelSel.selectedOptions[0].textContent : "";
    modelSel.parentElement.hidden = !options.length;
    const working = !!(chat && chat.state.working);
    const readOnly = !!(chat && (chat.state.canSend === false || chat.state.subagent));
    stopBtn.hidden = !working;
    if (recycleBtn) {
      const isBoardAgent = !!(r.name === "chat" && (S.agents[r.id] || S.board.some((b) => b.session_id === r.id)));
      recycleBtn.hidden = !(isBoardAgent && !readOnly);
      recycleBtn.disabled = S.sending || working;
    }
    draft.disabled = readOnly;
    draft.placeholder = readOnly ? "This conversation takes no messages" : r.name === "new" ? "What are we working on?" : "Ask anything";
    syncSend();
  }
  function syncSend() {
    sendBtn.disabled = S.sending || !draft.value.trim() || draft.disabled;
    if (recycleBtn) {
      const chat = S.route.name === "chat" && S.chat && S.chat.id === S.route.id ? S.chat : null;
      recycleBtn.disabled = S.sending || !!(chat && chat.state.working);
    }
  }
  function grow() {
    draft.style.height = "auto";
    draft.style.height = `${Math.min(draft.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
  }

  async function send(text, queue) {
    const r = S.route;
    if (!text.trim() || S.sending) return;
    S.sending = true;
    note.textContent = "";
    syncSend();
    try {
      if (r.name === "new") {
        const [engine, model] = (modelSel.value || "|").split("|");
        const body = { text, device: "Web" };
        if (engine) body.engine = engine;
        if (model) body.model = model;
        S.homeError = null;
        const d = await api("POST", "/v1/sessions", body);
        const s = camel(d.session);
        S.sessions.set(s.id, s);
        if (d.agent) S.agents[s.id] = d.agent;
        location.hash = `#/chat/${encodeURIComponent(s.id)}`;
        refreshList();
      } else if (r.name === "chat") {
        const body = { text, device: "Web" };
        if (queue) body.invert = true;
        const d = camel(await api("POST", `/v1/sessions/${encodeURIComponent(r.id)}/messages`, body, { "X-Agentix-Recycle": "1" }));
        if (d && d.recycledTo && d.recycledTo !== r.id) {
          if (d.session) {
            const s = camel(d.session);
            S.sessions.delete(r.id);
            S.sessions.set(s.id, s);
          }
          if (d.agent) S.agents[d.recycledTo] = d.agent;
          location.hash = `#/chat/${encodeURIComponent(d.recycledTo)}`;
          refreshList();
          flashNote("Context recycled");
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
      note.textContent = e.message;
      if (r.name === "new") { S.homeError = e.message; openHome(); }
      return false;
    } finally {
      S.sending = false;
      syncSend();
    }
  }

  async function recycle() {
    const r = S.route;
    if (r.name !== "chat" || S.sending) return;
    S.sending = true;
    note.textContent = "";
    syncSend();
    try {
      const d = camel(await api("POST", `/v1/sessions/${encodeURIComponent(r.id)}/recycle`, { device: "Web" }));
      if (d && d.recycledTo && d.recycledTo !== r.id) {
        if (d.session) {
          const s = camel(d.session);
          S.sessions.delete(r.id);
          S.sessions.set(s.id, s);
        }
        if (d.agent) S.agents[d.recycledTo] = d.agent;
        location.hash = `#/chat/${encodeURIComponent(d.recycledTo)}`;
        refreshList();
        flashNote("Context recycled");
      }
    } catch (e) {
      note.textContent = e.message;
    } finally {
      S.sending = false;
      syncSend();
    }
  }

  async function stop() {
    if (!S.chat) return;
    try { await api("POST", `/v1/sessions/${encodeURIComponent(S.chat.id)}/cancel`); }
    catch (e) { toChat({ type: "command", name: "stopFailed" }); note.textContent = e.message; }
  }

  $("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = draft.value;
    if (!text.trim()) return;
    draft.value = "";
    grow();
    toChat({ type: "composerSent" });
    if (!(await send(text, false)) && !draft.value) { draft.value = text; grow(); }
    syncSend();
  });
  draft.addEventListener("input", () => { grow(); syncSend(); });
  draft.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing || touch()) return;
    e.preventDefault();
    $("composer").requestSubmit();
  });
  stopBtn.addEventListener("click", () => { toChat({ type: "command", name: "stop" }); });
  if (recycleBtn) recycleBtn.addEventListener("click", recycle);
  modelSel.addEventListener("change", async () => {
    $("model-name").textContent = modelSel.selectedOptions[0] ? modelSel.selectedOptions[0].textContent : "";
    if (S.route.name === "new") { localStorage.setItem(CHOICE, modelSel.value); return; }
    if (!S.chat) return;
    const model = modelSel.value;
    try {
      await api("POST", `/v1/sessions/${encodeURIComponent(S.chat.id)}/model`, { model });
      S.chat.state.model = model;
    } catch (e) { note.textContent = e.message; syncComposer(); }
  });

  // ---- The drawer (phones) -------------------------------------------------------------------------------------------
  function openDrawer() { document.body.classList.add("drawer-open"); $("scrim").hidden = false; }
  function closeDrawer() { document.body.classList.remove("drawer-open"); $("scrim").hidden = true; }
  $("menu").addEventListener("click", openDrawer);
  $("scrim").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeDrawer(); closeAgentDetail(); } });

  // An iPhone's keyboard does not shrink the page: hold the shell to what is visible so the composer stays above it.
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => { document.documentElement.style.setProperty("--shell-h", `${vv.height}px`); window.scrollTo(0, 0); };
    vv.addEventListener("resize", fit);
    fit();
  }
  let wasNarrow = narrow();
  window.addEventListener("resize", () => {
    if (narrow() === wasNarrow) return;
    wasNarrow = narrow();
    closeDrawer();
    for (const [name, f] of S.frames) {
      if (!f.ready) continue;
      if (name === "chat") f.win.SwarmChat.receive({ type: "init", platform: platform(), lang: chatLang(), phone: narrow(), hardwareKeyboard: !touch() });
    }
  });

  window.AgentixHost = { receive, complete };
  window.addEventListener("hashchange", go);

  (async () => {
    try { S.person = await api("GET", "/person.json"); } catch (_) { /* marks only */ }
    try { S.meta = camel(await api("GET", "/v1/meta")); } catch (_) { S.meta = { engines: [] }; }
    try { await loadList(); } catch (e) { note.textContent = e.message; }
    go();
    connect();
  })();
})();
