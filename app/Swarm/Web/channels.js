// The Channels page. Top: the channel list, then a sequence
// diagram running left to right, one lane per agent, each post an arrow from its sender's lane to its
// addressees'. Bottom left: the force graph of who wrote to whom. Bottom right: the posts in full.
// The three follow one "current post": scrolling the diagram or the posts moves it, the other panel
// follows, and the graph lights the senders, addressees and links of the posts in view.
//
// The app hosts this page (`ChannelsView`, `PageWebHost`) and talks to it through `window.Page`
// (init, setTheme, select, reply, setTop, pinch) and the `page` message handler: {op: "api"} proxies
// one request to swarmd (`/api/agents`, `/api/channels`, `/api/posts`), {op: "looks"} asks the app for
// agents' names and marks (`AppModel.agentRef`: the page never makes a mark), {op: "channels"} hands
// the native channel menu (iPhone) the list and keeps the pick, {op: "open"} opens a conversation.
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const SVGNS = "http://www.w3.org/2000/svg";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = (n) => String(n).padStart(2, "0");
  const POSTS = 300;
  const RANGES = [
    { hours: 24, short: "24h", label: "Last 24 Hours" },
    { hours: 72, short: "3d", label: "Last 3 Days" },
    { hours: 168, short: "7d", label: "Last 7 Days" },
    { hours: 720, short: "30d", label: "Last 30 Days" },
  ];
  const DEFAULT_HOURS = 72;
  const rangeOf = (h) => RANGES.find((r) => r.hours === h) || RANGES[1];

  const S = { platform: "ios", channel: null, channels: [], links: [], active: [], posts: [], agents: new Map(), looks: new Map(), anchor: null, now: 0, since: 0 };

  // ---- Bridge -----------------------------------------------------------------------------------
  const pending = new Map();
  let callSeq = 0;
  const post = (msg) => { try { window.webkit.messageHandlers.page.postMessage(msg); } catch (_) { /* outside the app */ } };
  function call(msg) {
    const id = ++callSeq;
    return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); post({ ...msg, id }); });
  }
  const get = (path) => call({ op: "api", method: "GET", path, body: null });
  function reply(id, status, text) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (status >= 200 && status < 300) p.resolve(data);
    else p.reject(new Error((data && data.error) || `HTTP ${status}`));
  }

  // ---- Marks: names and marks come from the app, a batch at a time ------------------------------
  async function ensureLooks(ids) {
    const missing = [...new Set(ids)].filter((id) => id && !S.looks.has(id));
    if (!missing.length) return;
    try {
      const got = await call({ op: "looks", ids: missing });
      for (const [id, l] of Object.entries(got || {})) S.looks.set(id, l);
    } catch (_) { /* drawn grey below */ }
    for (const id of missing) if (!S.looks.has(id)) S.looks.set(id, { name: id, color: "#45505E", known: false });
  }
  const look = (id) => S.looks.get(id) || { name: id, color: "#45505E", known: false };
  const mentionsIn = (text) => [...String(text || "").matchAll(/(^|[^\w@./~-])@([a-z0-9][\w.-]*[a-z0-9]|[a-z0-9])/gi)].map((m) => m[2]);
  const idsOf = (posts) => posts.flatMap((p) => [p.sender, ...(p.to || []), ...mentionsIn(`${p.title} ${p.text}`)]);
  const nameOf = (id) => look(id).name || id;
  const mark = (id, size) => { const l = look(id); return Badge.svg({ shape: l.shape, color: l.color, hollow: l.hollow }, size, { badge: false }); };
  const chip = (id, size = 14) => `<span class="member-ref"><span class="member-ref-icon">${mark(id, size)}</span><span class="member-ref-name">${esc(nameOf(id))}</span></span>`;
  const recips = (p) => [...new Set((p.to || []).filter((t) => t && t !== p.sender))];
  // In the flat agent model, agents have at most one-level pin grouping (`pin` = "none" | "toplevel"
  // | "<host>"). Nested pinned agents that only talk within their host's group can optionally fold
  // into their pin host (`top` / `cross`), or every agent can be drawn flat (`all`).
  let FOLD = new Map();
  let savedC = {};
  try { savedC = JSON.parse(localStorage.getItem("channels.graph") || "{}"); } catch (_) {}
  const C = Object.assign({ level: "all", silent: true, person: false, repel: 260, link: 46, size: 1, hours: DEFAULT_HOURS }, savedC);
  if (!RANGES.some((r) => r.hours === C.hours)) C.hours = DEFAULT_HOURS;
  const saveC = () => localStorage.setItem("channels.graph", JSON.stringify(C));
  const personParam = () => (C.person ? "&person=1" : "");
  const windowPosts = () => (S.since > 0 ? S.posts.filter((p) => p.ts >= S.since) : S.posts);
  const fold = (id) => FOLD.get(id) || id;
  const snd = (p) => fold(p.sender);
  const rcv = (p) => { const s = snd(p); return [...new Set(recips(p).map(fold))].filter((t) => t !== s); };
  function computeFold() {
    const hostOf = (id) => {
      const pin = S.agents.get(id)?.pin || "none";
      return pin && pin !== "none" && pin !== "toplevel" && pin !== id ? pin : null;
    };
    const root = (id) => hostOf(id) || id;
    const partners = new Map();
    const meet = (a, b) => { if (!a || !b || a === b) return; (partners.get(a) || partners.set(a, new Set()).get(a)).add(b); (partners.get(b) || partners.set(b, new Set()).get(b)).add(a); };
    for (const l of S.links) meet(l.a, l.b);
    for (const p of windowPosts()) for (const t of recips(p)) meet(p.sender, t);
    const ids = new Set([
      ...partners.keys(),
      ...S.active.map((a) => a.name),
      ...S.channels.flatMap((c) => c.agents || []),
      ...S.posts.flatMap((p) => [p.sender, ...recips(p)]),
    ]);
    const shown = (id) => !hostOf(id) || C.level === "all" || (C.level === "cross" && [...(partners.get(id) || [])].some((o) => root(o) !== root(id)));
    FOLD = new Map();
    for (const id of ids) {
      if (shown(id)) continue;
      const up = hostOf(id);
      if (up) FOLD.set(id, up);
    }
  }

  // ---- Data -------------------------------------------------------------------------------------
  async function loadChannels() {
    const hours = C.hours;
    const person = C.person;
    const d = await get(`/api/channels?hours=${hours}${person ? "&person=1" : ""}`);
    if (hours !== C.hours || person !== C.person) return false;
    S.now = Number(d.now) || 0;
    S.since = S.now > 0 ? S.now - hours * 3600000 : 0;
    S.channels = bySize(d.channels);
    S.links = d.links || [];
    S.active = d.active || [];
    // A channel that is gone falls back to all of them, never to whichever channel happens to be first.
    if (S.channel && !S.channels.some((c) => c.name === S.channel)) S.channel = null;
    announce();
    return true;
  }
  async function loadAll() {
    // Pin host grouping for optional folding (`computeFold`).
    S.agents = new Map(((await get("/api/agents")) || []).map((a) => [a.name, { pin: a.pin || "none" }]));
    await loadChannels();
    await loadPosts();
    await ensureLooks([...S.active.map((a) => a.name), ...S.links.flatMap((l) => [l.a, l.b]), ...idsOf(S.posts)]);
  }
  async function loadPosts() {
    S.posts = (await get(`/api/posts?channel=${encodeURIComponent(S.channel || "")}&limit=${POSTS}${personParam()}`)) || [];
  }
  // The native channel menu (iPhone) gets the list and the pick ("" is All Channels).
  const announce = () => post({ op: "channels", selected: S.channel || "", list: S.channels.map((c) => ({ name: c.name, posts: recentOf(c), last: c.last })) });
  const indexPosts = () => { S.bySeq = new Map(S.posts.map((p) => [p.seq, p])); };

  // Older posts: scrolling either panel near its start loads the page before the oldest one held.
  const OLDER = { busy: false, done: false };
  async function loadOlder() {
    if (OLDER.busy || OLDER.done || !S.posts.length) return;
    OLDER.busy = true;
    const ch = S.channel, first = S.posts[0].seq;
    try {
      const older = (await get(`/api/posts?channel=${encodeURIComponent(ch || "")}&limit=${POSTS}&before=${first}${personParam()}`)) || [];
      if (ch !== S.channel || S.posts[0]?.seq !== first) return;
      const add = older.filter((p) => p.seq < first);
      if (!add.length) { OLDER.done = true; return; }
      await ensureLooks(idsOf(add));
      if (ch !== S.channel || S.posts[0]?.seq !== first) return;
      const oldX = Q.x.get(first), oldH = tlEl.scrollHeight, oldTop = tlEl.scrollTop, oldLeft = seqScroll.scrollLeft;
      S.posts = add.concat(S.posts);
      computeFold();
      renderSeq();
      buildGraph();
      // Prepend the new posts; a day heading the page ends on is already at the top of the list.
      lastDay = "";
      const html = postsHTML(add);
      const firstDay = postsEl.firstElementChild;
      if (firstDay && firstDay.classList.contains("day") && lastDay === new Date(S.posts[add.length].ts).toDateString()) firstDay.remove();
      postsEl.insertAdjacentHTML("afterbegin", html);
      lastDay = new Date(S.posts[S.posts.length - 1].ts).toDateString();
      quiet.seq = quiet.list = performance.now() + 160;
      seqScroll.scrollLeft = oldLeft + (Q.x.get(first) - oldX);
      tlEl.scrollTop = oldTop + (tlEl.scrollHeight - oldH);
      measurePosts();
      S.focusKey = null;
      setAnchor(S.anchor, "init");
    } catch (_) { /* try again on the next scroll */ } finally { OLDER.busy = false; }
  }
  const nearStart = () => {
    if (seqScroll.scrollLeft < seqScroll.clientWidth || tlEl.scrollTop < tlEl.clientHeight) loadOlder();
  };

  // ---- Channel list -----------------------------------------------------------------------------
  const chlist = $("#chlist");
  // Channels by size (the user, 16:16) over the days shown: the most posts in them first. A channel
  // quiet all that time is not listed (16:34: an old busy channel ranked third with nothing new).
  const recentOf = (c) => c.recent ?? 0;
  const bySize = (list) => (list || []).filter((c) => c.name && recentOf(c) > 0).sort((a, b) => recentOf(b) - recentOf(a) || b.last - a.last || a.name.localeCompare(b.name));
  function renderChannels() {
    chlist.innerHTML = `<button class="ch all${S.channel ? "" : " on"}" data-ch=""><span class="n">All Channels</span></button>` +
      `<div class="chhead">${esc(rangeOf(C.hours).label)}</div>` +
      S.channels.map((c) => `<button class="ch${c.name === S.channel ? " on" : ""}" data-ch="${esc(c.name)}" title="${esc(c.name)}"><span class="n">${esc(c.name)}</span></button>`).join("");
  }
  chlist.addEventListener("click", (e) => { const b = e.target.closest(".ch"); if (b) select(b.dataset.ch); });

  // ---- Sequence diagram -------------------------------------------------------------------------
  const seqScroll = $("#seqscroll"), seqCanvas = $("#seqcanvas"), seqSvg = $("#seqsvg"), lanesEl = $("#lanes");
  // The band under the posts in view and the line at the current post are layers of their own over
  // the diagram: moving them repaints nothing of the (thousands of pixels wide) drawing.
  const seqBand = $("#band"), seqHead = $("#head");
  const AXIS_H = 22, LEFT = 16, STEP = 22;
  // The names column and the rows shown: narrower and fewer in the iPhone's short strip.
  let LABEL_W = 150, ROWS = 7;
  // One lane per agent, and an agent never changes lane (the user, 16:15). What changes is the order
  // of the lanes: it follows the time window in view, the agents who posted and were written to most
  // in that window on top, so about seven rows show who is talking right there; the rest are a
  // vertical scroll away. Scrolling sideways reorders the lanes with a short slide.
  const Q = { x: new Map(), agents: [], order: [], y: new Map(), width: 0, height: 0, laneH: 26, span: new Map() };
  const rowY = (r) => AXIS_H + 4 + r * Q.laneH + Q.laneH / 2;

  function layoutSeq() {
    const small = window.innerWidth < 700;
    LABEL_W = small ? 112 : 150; ROWS = small ? 5 : 7;
    document.documentElement.style.setProperty("--label-w", `${LABEL_W}px`);
    Q.laneH = Math.max(18, Math.floor((seqScroll.clientHeight - AXIS_H - 8) / ROWS));
    // Posts sit one step apart; a pause of more than 20 minutes or a new day opens a wider gap.
    Q.x = new Map(); Q.ticks = []; Q.gaps = [];
    const room = seqScroll.clientWidth - LEFT - LABEL_W - 40;
    const step = Math.max(STEP, Math.min(96, room / Math.max(1, S.posts.length + 2)));
    let x = LEFT + 18, prev = null, lastLabel = -Infinity, lastText = "";
    for (const p of S.posts) {
      const d = new Date(p.ts);
      let label = null;
      if (prev) {
        const pd = new Date(prev.ts);
        if (d.toDateString() !== pd.toDateString()) { x += step + 34; label = { day: true }; }
        else if (p.ts - prev.ts > 20 * 60000) { Q.gaps.push(x + (step + 18) / 2); x += step + 18; label = {}; }
        else x += step;
      } else label = { day: true };
      if (!label && x - lastLabel > 96) label = {};
      const text = label && (label.day ? `${dayLabel(d)} ${clock(d)}` : clock(d));
      if (label && text !== lastText && (label.day || x - lastLabel > 44)) {
        lastText = text;
        Q.ticks.push({ x, text, day: !!label.day });
        lastLabel = x + (label.day ? 60 : 0);
      }
      Q.x.set(p.seq, x);
      prev = p;
    }
    Q.width = Math.max(x + LABEL_W + 16, seqScroll.clientWidth);
    // Every agent in the posts, and where its lane starts: at its first post.
    Q.span = new Map();
    for (const p of S.posts) for (const id of [snd(p), ...rcv(p)]) if (id && !Q.span.has(id)) Q.span.set(id, Q.x.get(p.seq));
    const keep = Q.order.filter((id) => Q.span.has(id));
    Q.agents = [...keep, ...[...Q.span.keys()].filter((id) => !keep.includes(id))];
    Q.height = seqScroll.clientHeight;
  }

  // The order for the window in view: a post scores its sender 1 and each addressee.5; ties keep
  // the order they had, so lanes only move when the activity really differs.
  // Posts are in x order: the first index at or after x, by halving.
  function postAt(x) {
    let lo = 0, hi = S.posts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (Q.x.get(S.posts[m].seq) < x) lo = m + 1; else hi = m; }
    return lo;
  }
  function* postsIn(x0, x1) { for (let i = postAt(x0); i < S.posts.length && Q.x.get(S.posts[i].seq) <= x1; i++) yield S.posts[i]; }
  function rankWindow() {
    const x0 = seqScroll.scrollLeft, x1 = x0 + seqScroll.clientWidth - LABEL_W;
    const score = new Map();
    for (const p of postsIn(x0, x1)) {
      score.set(snd(p), (score.get(snd(p)) || 0) + 1);
      for (const r of rcv(p)) score.set(r, (score.get(r) || 0) + 0.5);
    }
    const prevIdx = new Map(Q.agents.map((id, i) => [id, i]));
    return Q.agents.slice().sort((a, b) => (score.get(b) || 0) - (score.get(a) || 0) || prevIdx.get(a) - prevIdx.get(b));
  }

  const msgHTML = (p) => {
    if (!p) return "";
    const x = Q.x.get(p.seq), ys = Q.y.get(snd(p)), c = look(snd(p)).color;
    if (x == null || ys == null) return "";
    const rs = rcv(p).filter((r) => Q.y.has(r));
    let g = "";
    if (rs.length) {
      const all = [ys, ...rs.map((r) => Q.y.get(r))];
      g += `<line x1="${x}" x2="${x}" y1="${Math.min(...all).toFixed(1)}" y2="${Math.max(...all).toFixed(1)}" stroke="${c}" stroke-width="2" stroke-linecap="round"/>`;
      for (const r of rs) {
        const yr = Q.y.get(r), dir = yr > ys ? 1 : -1;
        g += `<path d="M${x - 4.5} ${(yr - dir * 7).toFixed(1)}L${x} ${yr.toFixed(1)}L${x + 4.5} ${(yr - dir * 7).toFixed(1)}Z" fill="${c}"/>`;
      }
      g += `<circle cx="${x}" cy="${ys.toFixed(1)}" r="4" fill="${c}"/>`;
    } else g += `<circle cx="${x}" cy="${ys.toFixed(1)}" r="4" fill="var(--card-bg)" stroke="${c}" stroke-width="2"/>`;
    const tip = `${nameOf(p.sender)}${rs.length ? " → " + rs.map(nameOf).join(", ") : ""}${p.title ? ": " + p.title : ""}`;
    return `<g class="msg" data-seq="${p.seq}"><rect class="hit" x="${x - 9}" y="${AXIS_H}" width="18" height="${Q.height - AXIS_H}"/>${g}<title>${esc(tip)}</title></g>`;
  };

  function renderSeq() {
    indexPosts();
    layoutSeq();
    seqCanvas.style.width = `${Q.width}px`;
    seqCanvas.style.height = `${Q.height}px`;
    // The drawing is only as wide as the view (it stays put while the canvas under it scrolls, and its
    // content slides the other way): a diagram tens of thousands of pixels wide made WebKit repaint
    // all of it on every change.
    seqSvg.setAttribute("width", seqScroll.clientWidth);
    seqSvg.setAttribute("height", Q.height);
    let h = `<g id="world"><g id="axis"></g><g id="alines">`;
    for (const id of Q.agents) h += `<line class="aline" data-id="${esc(id)}" x1="0" x2="0" y1="0" y2="0" stroke="${look(id).color}"><title>${esc(nameOf(id))}</title></line>`;
    h += `</g><g id="msgs"></g><g id="litmsgs"></g></g>`;
    seqSvg.innerHTML = h;
    Q.worldEl = seqSvg.querySelector("#world"); Q.axisEl = seqSvg.querySelector("#axis");
    Q.msgsEl = seqSvg.querySelector("#msgs"); Q.litEl = seqSvg.querySelector("#litmsgs");
    Q.lineEls = new Map([...seqSvg.querySelectorAll(".aline")].map((el) => [el.dataset.id, el]));
    Q.litLines = new Set();
    seqBand.style.height = `${Q.height}px`; seqHead.style.height = `${Q.height - AXIS_H + 6}px`;
    seqHead.style.opacity = "0";
    S.focusKey = null;
    lanesEl.innerHTML = "";
    Q.labelEls = new Map();
    for (const id of Q.agents) {
      const el = document.createElement("div");
      el.className = "lane";
      el.dataset.id = id;
      el.innerHTML = `${mark(id, Math.min(16, Q.laneH - 4))}<span>${esc(nameOf(id))}</span>`; // design-lint: allow (a lane label: mark and name at the diagram's right edge, not a span)
      lanesEl.appendChild(el);
      Q.labelEls.set(id, el);
    }
    Q.order = rankWindow();
    Q.y = new Map(Q.order.map((id, r) => [id, rowY(r)]));
    Q.anim = null; Q.drawnX = null; S.litMsgs = null;
    placeLanes(true);
  }

  // Lanes at their current y: the lines, the names and the arrows in and near the window in view
  // (only those are drawn, so a slide redraws a few dozen shapes, not hundreds).
  function placeLanes(full) {
    Q.worldEl.setAttribute("transform", `translate(${-seqScroll.scrollLeft} 0)`);
    for (const [id, el] of Q.labelEls) el.style.transform = `translateY(${(Q.y.get(id) - 12).toFixed(1)}px)`;
    const w = seqScroll.clientWidth, x0 = seqScroll.scrollLeft - w, x1 = seqScroll.scrollLeft + 2 * w;
    if (!full && !Q.anim && Q.drawnX && seqScroll.scrollLeft - w / 2 > Q.drawnX[0] && seqScroll.scrollLeft + 1.5 * w < Q.drawnX[1]) return;
    Q.drawnX = [x0, x1];
    for (const [id, el] of Q.lineEls) {
      const y = Q.y.get(id).toFixed(1), a = Math.max(x0, Q.span.get(id) - 6), b = Math.max(a, Math.min(x1, Q.width));
      el.setAttribute("y1", y); el.setAttribute("y2", y); el.setAttribute("x1", a); el.setAttribute("x2", b);
    }
    let ax = "";
    for (const g of Q.gaps) if (g >= x0 && g <= x1) ax += `<line class="gap" x1="${g}" x2="${g}" y1="${AXIS_H - 4}" y2="${Q.height}"/>`;
    for (const t of Q.ticks) if (t.x >= x0 - 120 && t.x <= x1) ax += `<text class="tick${t.day ? " day" : ""}" x="${t.x - 3}" y="14">${esc(t.text)}</text>`;
    Q.axisEl.innerHTML = ax;
    let h = "";
    for (const p of postsIn(x0, x1)) h += msgHTML(p);
    Q.msgsEl.innerHTML = h;
    if (S.litMsgs) Q.litEl.innerHTML = S.litMsgs.map((s) => msgHTML(S.bySeq.get(s))).join("");
  }

  // Scrolling sideways: rank the window; if the order changed, slide every lane to its new row.
  function syncLabels() {
    lanesEl.style.transform = `translateY(${-seqScroll.scrollTop}px)`;
    const order = rankWindow();
    if (order.join("\u0000") === Q.order.join("\u0000")) { if (!Q.anim) placeLanes(false); return; }
    Q.order = order;
    Q.anim = { from: new Map(Q.y), to: new Map(order.map((id, r) => [id, rowY(r)])), t0: performance.now() };
    if (!Q.animFrame) Q.animFrame = requestAnimationFrame(slide);
  }
  function slide() {
    Q.animFrame = 0;
    const a = Q.anim;
    if (!a) return;
    const t = Math.min(1, (performance.now() - a.t0) / 260), e = 1 - Math.pow(1 - t, 3);
    for (const [id, y] of a.to) { const y0 = a.from.get(id) ?? y; Q.y.set(id, y0 + (y - y0) * e); }
    if (t >= 1) Q.anim = null;
    placeLanes(true);
    if (Q.anim) Q.animFrame = requestAnimationFrame(slide);
    else applyLaneFocus();
  }
  function applyLaneFocus() {
    const lit = G.lit;
    for (const l of lanesEl.children) l.classList.toggle("dim", lit.size > 0 && !lit.has(l.dataset.id));
    // Only the lines whose state changes are touched.
    for (const id of Q.litLines) if (!lit.has(id)) Q.lineEls.get(id)?.classList.remove("lit");
    for (const id of lit) if (!Q.litLines.has(id)) Q.lineEls.get(id)?.classList.add("lit");
    Q.litLines = new Set(lit);
  }
  // Trackpad sideways swipes scroll the diagram natively; a mouse wheel's vertical turn does too
  // when every lane already fits.
  // The lanes do not scroll up or down (the user, 16:20): the busiest rows of the window are the ones
  // shown, the rest are cut off below. A vertical swipe or wheel turn moves the diagram sideways.
  seqScroll.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      seqScroll.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    }
  }, { passive: false });
  seqSvg.addEventListener("click", (e) => {
    const g = e.target.closest(".msg");
    if (g) setAnchor(Number(g.dataset.seq), "seq-click");
  });

  // ---- Posts ------------------------------------------------------------------------------------
  const tlEl = $("#timeline"), postsEl = $("#posts");
  const ARR = '<svg class="arr" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 5h7M6 2.5L8.5 5 6 7.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  function dayLabel(d) {
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const n = Math.round((day(new Date()) - day(d)) / 86400000);
    if (n === 0) return "Today";
    if (n === 1) return "Yesterday";
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  if (window.SwarmMarkdown) SwarmMarkdown.mention = (id) => (look(id).known ? chip(id, 13) : null);
  // Rendered Markdown is kept per post: a refresh lays out only what is new.
  const bodyCache = new Map();
  function body(text) {
    const hit = bodyCache.get(text);
    if (hit) return hit;
    const html = bodyRaw(text);
    bodyCache.set(text, html);
    return html;
  }
  function bodyRaw(text) {
    const t = String(text || "").replace(/^\s*(?:@[\w.-]+[ \t,，]*)+/, "").replace(/^\s+/, "");
    try { return SwarmMarkdown.render(t); } catch (_) { return `<p>${esc(t)}</p>`; }
  }
  let lastDay = "";
  function postsHTML(list) {
    let h = "";
    for (const p of list) {
      const d = new Date(p.ts);
      if (d.toDateString() !== lastDay) { lastDay = d.toDateString(); h += `<div class="day">${dayLabel(d)}</div>`; }
      const rs = recips(p);
      h += `<article class="post" data-seq="${p.seq}"><div class="hd"><span class="t">${clock(d)}</span>${chip(p.sender)}` +
        `${rs.length ? ARR + rs.slice(0, 4).map((r) => chip(r)).join(" ") + (rs.length > 4 ? ` +${rs.length - 4}` : "") : ""}` +
        `${S.channel ? "" : `<span class="chn"># ${esc(p.channel)}</span>`}</div>` +
        `${p.title ? `<div class="tt">${esc(p.title)}</div>` : ""}` +
        `${p.cite ? `<div class="post-cite">${body(p.cite)}</div>` : ""}` +
        `${p.text ? `<div class="bd">${body(p.text)}</div>` : ""}</article>`;
    }
    return h;
  }
  function renderPosts() {
    lastDay = "";
    if (!S.posts.length) { postsEl.innerHTML = `<div class="empty">No Posts</div>`; measurePosts(); return; }
    postsEl.innerHTML = postsHTML(S.posts);
    S.curEl = null; S.focusKey = null;
    measurePosts();
  }
  // New posts are appended in place without re-rendering the whole list.
  function appendPosts(more) {
    if (!postsEl.querySelector(".post")) { renderPosts(); return; }
    const prevCount = postsEl.children.length;
    postsEl.insertAdjacentHTML("beforeend", postsHTML(more));
    if (more.length <= 5 && window.SwarmMotion) {
      for (let i = prevCount; i < postsEl.children.length; i++) {
        const node = postsEl.children[i];
        if (node.classList.contains("post")) window.SwarmMotion.reveal(node, 0, { duration: 220 });
      }
    }
    S.focusKey = null;
    measurePosts();
  }
  postsEl.addEventListener("click", (e) => {
    if (String(window.getSelection() || "")) return;
    const row = e.target.closest(".post");
    if (row) setAnchor(Number(row.dataset.seq), "list-click");
  });

  // ---- One current post across the panels -------------------------------------------------------
  // Each scroller has a reading line that slides with its scroll position (top or left at the start,
  // bottom or right at the end), so the first and last posts can both become current. The post on the
  // line is current; moving one panel moves the other to put the same post on its line.
  const quiet = { seq: 0, list: 0 };
  const frac = (pos, max) => (max > 0 ? Math.min(1, Math.max(0, pos / max)) : 0);
  function seqLine() {
    const m = seqScroll.scrollWidth - seqScroll.clientWidth;
    const span = seqScroll.clientWidth - LEFT - LABEL_W - 24;
    return seqScroll.scrollLeft + LEFT + 12 + span * frac(seqScroll.scrollLeft, m);
  }
  function listLine() {
    const m = tlEl.scrollHeight - tlEl.clientHeight;
    return tlEl.scrollTop + 20 + (tlEl.clientHeight - 60) * frac(tlEl.scrollTop, m);
  }
  function nearestBySeq() {
    const line = seqLine();
    const i = postAt(line), a = S.posts[i - 1], b = S.posts[i];
    if (!a || !b) return a || b || null;
    return line - Q.x.get(a.seq) <= Q.x.get(b.seq) - line ? a : b;
  }
  // Where each post sits in the posts panel, measured once after layout: scrolling reads no layout.
  const PG = { rows: [], bySeq: new Map() };
  function measurePosts() {
    PG.rows = [...postsEl.querySelectorAll(".post")].map((el) => ({ seq: Number(el.dataset.seq), el, top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight }));
    PG.bySeq = new Map(PG.rows.map((r) => [r.seq, r]));
  }
  // The first row whose top is at or below y.
  function rowAt(y) {
    let lo = 0, hi = PG.rows.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (PG.rows[m].top < y) lo = m + 1; else hi = m; }
    return lo;
  }
  function nearestByList() {
    const line = listLine();
    const i = rowAt(line + 0.5) - 1;
    return i >= 0 ? PG.rows[i].seq : PG.rows.length ? PG.rows[0].seq : null;
  }
  // Scroll a panel so `target` (a coordinate in its content) lands on its reading line.
  function seqTo(x) {
    const m = seqScroll.scrollWidth - seqScroll.clientWidth, span = seqScroll.clientWidth - LEFT - LABEL_W - 24;
    if (m <= 0) return;
    const s = (x - LEFT - 12) / (1 + span / m);
    quiet.seq = performance.now() + 120;
    seqScroll.scrollLeft = Math.max(0, Math.min(m, s));
  }
  function listTo(y) {
    const m = tlEl.scrollHeight - tlEl.clientHeight, span = tlEl.clientHeight - 60;
    if (m <= 0) return;
    const s = (y - 20) / (1 + span / m);
    quiet.list = performance.now() + 120;
    tlEl.scrollTop = Math.max(0, Math.min(m, s));
  }

  function setAnchor(seq, from) {
    if (seq == null) return;
    const changed = seq !== S.anchor;
    S.anchor = seq;
    const g = PG.bySeq.get(seq), row = g && g.el;
    if (from === "seq" || from === "seq-click") {
      if (g) {
        // While the diagram is dragged the posts follow at most every 120 ms: each step brings new
        // posts into view that have to be laid out and painted, and every frame of that was too much
        // with thousands of posts loaded. When the diagram rests they settle on the post exactly.
        const now = performance.now();
        if (from === "seq-click" || now - (S.listSyncAt || 0) > 120) { S.listSyncAt = now; listTo(g.top); }
        clearTimeout(S.seqSettle);
        S.seqSettle = setTimeout(() => {
          if (S.anchor !== seq) return;
          const top = g.el.offsetTop;
          if (top !== g.top) measurePosts();
          listTo(top); syncFocus();
        }, 140);
      }
    }
    if (from === "list" || from === "list-click") seqTo(Q.x.get(seq));
    if ((from === "seq-click" || from === "list-click") && row) {
      row.classList.add("flash");
      setTimeout(() => row.classList.remove("flash"), 60);
    }
    if (changed && S.curEl && S.curEl !== row) S.curEl.classList.remove("cur");
    if (row && row !== S.curEl) row.classList.add("cur");
    S.curEl = row;
    const hx = Q.x.get(seq);
    if (hx != null) { seqHead.style.transform = `translateX(${hx - 0.75}px)`; seqHead.style.opacity = ".8"; }
    syncFocus();
  }
  seqScroll.addEventListener("scroll", () => {
    syncLabels();
    nearStart();
    if (performance.now() < quiet.seq) return;
    const p = nearestBySeq();
    if (p) setAnchor(p.seq, "seq");
  }, { passive: true });
  let remeasureT = 0;
  tlEl.addEventListener("scroll", () => {
    nearStart();
    // Posts scrolled into view take their real height; re-read the positions once scrolling rests.
    clearTimeout(remeasureT); remeasureT = setTimeout(() => {
      measurePosts(); S.focusKey = null;
      if (performance.now() >= quiet.list) setAnchor(nearestByList(), "list"); else syncFocus();
    }, 150);
    if (performance.now() < quiet.list) { syncFocus(); return; }
    setAnchor(nearestByList(), "list");
  }, { passive: true });

  // The posts in the posts panel's view are "now": the diagram shades them, the graph lights them.
  let focusFrame = 0;
  function syncFocus() {
    if (focusFrame) return;
    focusFrame = requestAnimationFrame(() => {
      focusFrame = 0;
      const top = tlEl.scrollTop, bottom = top + tlEl.clientHeight;
      const vis = [];
      for (let i = Math.max(0, rowAt(top) - 1); i < PG.rows.length; i++) {
        const r = PG.rows[i];
        if (r.bottom < top) continue;
        if (r.top > bottom) break;
        vis.push(r.seq);
      }
      const key = vis.join(",");
      if (key === S.focusKey) return;
      S.focusKey = key;
      const set = new Set(vis);
      const lit = new Set(), links = new Set();
      for (const s of vis) {
        const p = S.bySeq.get(s);
        if (!p) continue;
        lit.add(snd(p));
        for (const t of rcv(p)) { lit.add(t); links.add(keyOf(snd(p), t)); }
      }
      G.lit = lit; G.litLinks = links;
      style();
      // Diagram: the band under the posts in view, their arrows at full strength, other lanes dimmed.
      const xs = vis.map((s) => Q.x.get(s)).filter((x) => x != null);
      if (xs.length) { const x0 = Math.min(...xs) - 10; seqBand.style.transform = `translateX(${x0}px)`; seqBand.style.width = `${Math.max(...xs) + 10 - x0}px`; }
      seqSvg.classList.toggle("focus", xs.length > 0);
      // The dimmed arrows are one group at lower opacity; the ones in view are copies drawn over it.
      S.litMsgs = vis;
      Q.litEl.innerHTML = vis.map((s) => msgHTML(S.bySeq.get(s))).join("");
      applyLaneFocus();
    });
  }

  // ---- Graph: force simulation, as in the app ---------------------------------------------------
  const graphEl = $("#graph"), gview = $("#gview"), linksEl = $("#links"), nodesEl = $("#nodes");
  const G = { nodes: new Map(), links: [], alpha: 0, target: 0, view: { x: 0, y: 0, k: 1 }, fitted: false, frame: 0, members: new Set(), lit: new Set(), litLinks: new Set(), follow: null, hover: null, nmFrame: 0 };
  const keyOf = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

  function buildGraph(refit = false) {
    const ch = S.channel ? S.channels.find((c) => c.name === S.channel) : null;
    const all = !S.channel;
    const weight = new Map();
    for (const a of S.active) weight.set(fold(a.name), (weight.get(fold(a.name)) || 0) + a.posts);
    const pairs = new Map();
    const addPair = (a, b, n, inCh) => {
      if (!a || !b || a === b) return;
      const k = keyOf(a, b);
      const p = pairs.get(k) || { a: a < b ? a : b, b: a < b ? b : a, n: 0, key: k, inCh: false };
      p.n += n; p.inCh = p.inCh || inCh;
      pairs.set(k, p);
    };
    const inWin = windowPosts();
    for (const l of S.links) addPair(fold(l.a), fold(l.b), l.n, all || (l.channels || []).includes(S.channel));
    for (const p of inWin) for (const t of rcv(p)) addPair(snd(p), t, 0, true);
    for (const p of pairs.values()) if (p.n === 0) p.n = 1;
    const chAgents = ch ? [...new Set((ch.agents || []).map(fold))].filter((id) => weight.has(id)) : [];
    const ids = new Set([...weight.keys(), ...chAgents]);
    // Agents that only were written to (never posted in these days) show only when asked for.
    if (!C.silent) for (const [k, p] of pairs) if (!weight.has(p.a) || !weight.has(p.b)) pairs.delete(k);
    for (const p of pairs.values()) { ids.add(p.a); ids.add(p.b); }
    const postAgents = new Set();
    for (const p of inWin) { postAgents.add(snd(p)); for (const t of rcv(p)) postAgents.add(t); }
    G.members = all ? new Set(ids) : new Set([...chAgents, ...postAgents].filter((id) => ids.has(id)));
    for (const [id, n] of G.nodes) if (!ids.has(id)) { n.el.remove(); G.nodes.delete(id); }
    let placed = 0;
    for (const id of ids) {
      const posts = weight.get(id) || 0;
      const size = Math.round(Math.max(18, Math.min(38, 16 + Math.sqrt(posts) * 3)) * (S.platform === "mac" ? 0.85 : 1) * C.size);
      let n = G.nodes.get(id);
      if (!n) {
        const nb = [...pairs.values()].find((p) => (p.a === id && G.nodes.has(p.b)) || (p.b === id && G.nodes.has(p.a)));
        const o = nb ? G.nodes.get(nb.a === id ? nb.b : nb.a) : null;
        const ang = (placed++ * 2.39996) % (Math.PI * 2), rad = o ? 30 : 40 + Math.sqrt(placed) * 30;
        n = { id, x: (o ? o.x : 0) + Math.cos(ang) * rad, y: (o ? o.y : 0) + Math.sin(ang) * rad, vx: 0, vy: 0, fx: null, fy: null, nmHide: true };
        n.el = document.createElement("div");
        n.el.className = "node nm-hide";
        n.el.dataset.id = id;
        nodesEl.appendChild(n.el);
        G.nodes.set(id, n);
      }
      if (n.size !== size) {
        n.size = size;
        n.el.innerHTML = `<span class="mk" style="--ring:${((6 * 224) / size).toFixed(1)}">${mark(id, size)}</span><span class="nm" style="top:${size / 2 + 2}px">${esc(nameOf(id))}</span>`; // design-lint: allow (a graph node: mark with its name below, not a span)
        n.nmW = 0;
      }
      n.r = size / 2; n.posts = posts; n.deg = 0;
    }
    const old = new Map(G.links.map((l) => [l.key, l]));
    G.links = [...pairs.values()].map((p) => {
      const l = old.get(p.key) || p;
      if (!l.el) { l.el = document.createElementNS(SVGNS, "path"); linksEl.appendChild(l.el); }
      old.delete(p.key);
      return Object.assign(l, { n: p.n, inCh: p.inCh });
    });
    for (const l of old.values()) l.el.remove();
    for (const l of G.links) { const p = G.nodes.get(l.a), o = G.nodes.get(l.b); if (p) p.deg++; if (o) o.deg++; }
    // Only a new agent or a new link wakes the simulation; a refresh with nothing new leaves it still.
    const shape = [...ids].sort().join() + "|" + G.links.length;
    if (shape !== G.shape) { G.shape = shape; G.alpha = Math.max(G.alpha, G.fitted ? 0.5 : 1); G.settled = false; }
    if (!G.fitted) { for (let i = 0; i < 260; i++) tick(); fit(); G.fitted = true; }
    else if (refit) { G.alpha = Math.max(G.alpha, 0.8); for (let i = 0; i < 120; i++) tick(); G.alpha = 0; G.settled = true; draw(); }
    style();
    run();
  }

  function tick() {
    const nodes = [...G.nodes.values()], a = G.alpha;
    for (let i = 0; i < nodes.length; i++) {
      const p = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const o = nodes[j];
        let dx = o.x - p.x, dy = o.y - p.y, d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
        if (d2 > 160000) continue;
        const f = (-C.repel * a) / d2;
        p.vx += dx * f; p.vy += dy * f; o.vx -= dx * f; o.vy -= dy * f;
      }
    }
    for (const l of G.links) {
      const p = G.nodes.get(l.a), o = G.nodes.get(l.b);
      if (!p || !o) continue;
      const dx = o.x - p.x, dy = o.y - p.y, d = Math.hypot(dx, dy) || 1;
      const rest = C.link + p.r + o.r, k = (0.05 + Math.min(0.1, Math.log(l.n + 1) * 0.03)) * a, f = ((d - rest) / d) * k;
      p.vx += dx * f; p.vy += dy * f; o.vx -= dx * f; o.vy -= dy * f;
    }
    for (const n of nodes) { const g = (G.members.has(n.id) ? 0.06 : 0.012) * a; n.vx -= n.x * g; n.vy -= n.y * g; }
    for (let i = 0; i < nodes.length; i++) {
      const p = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const o = nodes[j];
        const min = p.r + o.r + (G.members.has(p.id) || G.members.has(o.id) ? 18 : 6);
        const dx = o.x - p.x, dy = o.y - p.y, d = Math.hypot(dx, dy);
        if (d >= min || d === 0) continue;
        const push = ((min - d) / d) * 0.5;
        p.x -= dx * push; p.y -= dy * push; o.x += dx * push; o.y += dy * push;
      }
    }
    for (const n of nodes) {
      if (n.fx != null) { n.x = n.fx; n.y = n.fy; n.vx = n.vy = 0; continue; }
      n.vx *= 0.6; n.vy *= 0.6; n.x += n.vx; n.y += n.vy;
    }
    G.alpha += (G.target - G.alpha) * 0.0228;
  }
  function run() {
    if (G.frame) return;
    const step = () => {
      G.frame = 0;
      if (G.follow) followView();
      if (G.alpha < 0.01 && G.target === 0 && !G.follow) {
        draw();
        // Once the layout has settled, frame it, unless the graph was moved by hand.
        if (!G.touched && !G.settled) { G.settled = true; const b = bounds(focused() ? G.members : null); if (b) glideTo(viewFor(b, focused() ? 1.4 : 1.6)); }
        return;
      }
      if (G.alpha >= 0.01 || G.target) tick();
      draw();
      G.frame = requestAnimationFrame(step);
    };
    G.frame = requestAnimationFrame(step);
  }
  const ksOf = (k) => Math.max(0.7, Math.min(1.15, Math.sqrt(k)));
  // Panning moves one layer (`gview`); only zoom and the simulation move marks and redraw lines.
  function pan() { gview.style.transform = `translate(${G.view.x.toFixed(1)}px, ${G.view.y.toFixed(1)}px)`; nameSoon(); }
  function draw() {
    pan();
    const { k } = G.view, cx = graphEl.clientWidth / 2, cy = graphEl.clientHeight / 2, ks = ksOf(k);
    for (const n of G.nodes.values()) {
      n.sx = cx + n.x * k; n.sy = cy + n.y * k;
      n.el.style.transform = `translate(${n.sx.toFixed(1)}px, ${n.sy.toFixed(1)}px) scale(${ks.toFixed(3)})`;
    }
    nameSoon();
    for (const l of G.links) {
      const p = G.nodes.get(l.a), o = G.nodes.get(l.b);
      if (p && o) l.el.setAttribute("d", linkPath(p, o, l));
      const sw = ((l.w || 1.5) * ks).toFixed(2);
      if (l.sw !== sw) { l.sw = sw; l.el.style.strokeWidth = sw; }
    }
  }
  function linkPath(p, o, l) {
    const f = (v) => v.toFixed(1);
    const dx = o.sx - p.sx, dy = o.sy - p.sy, ax = Math.abs(dx), ay = Math.abs(dy);
    const diag = Math.min(ax, ay), sx = Math.sign(dx), sy = Math.sign(dy);
    const straightFirst = (l.key.length + l.key.charCodeAt(0)) % 2 === 0;
    const r0 = ax > ay ? [sx * (ax - diag), 0] : [0, sy * (ay - diag)];
    const b = straightFirst ? [p.sx + r0[0], p.sy + r0[1]] : [p.sx + sx * diag, p.sy + sy * diag];
    const len1 = Math.hypot(b[0] - p.sx, b[1] - p.sy), len2 = Math.hypot(o.sx - b[0], o.sy - b[1]);
    const r = Math.min(14, len1 / 2, len2 / 2);
    if (r < 1) return `M${f(p.sx)} ${f(p.sy)}L${f(o.sx)} ${f(o.sy)}`;
    const u1 = [(b[0] - p.sx) / len1, (b[1] - p.sy) / len1], u2 = [(o.sx - b[0]) / len2, (o.sy - b[1]) / len2];
    return `M${f(p.sx)} ${f(p.sy)}L${f(b[0] - u1[0] * r)} ${f(b[1] - u1[1] * r)}Q${f(b[0])} ${f(b[1])} ${f(b[0] + u2[0] * r)} ${f(b[1] + u2[1] * r)}L${f(o.sx)} ${f(o.sy)}`;
  }
  function style() {
    const anyLit = G.lit.size > 0;
    for (const n of G.nodes.values()) {
      const cls = (G.lit.has(n.id) ? "node in lit" : G.members.has(n.id) ? "node in" : "node out") + (n.nmHide ? " nm-hide" : "");
      if (n.el.className !== cls) n.el.className = cls;
    }
    nameSoon();
    // Only the lines whose state changed are touched, so a scroll step repaints a few, not all.
    for (const l of G.links) {
      const lit = G.litLinks.has(l.key), inCh = l.inCh && G.members.has(l.a) && G.members.has(l.b);
      const state = lit ? "lit" : inCh ? (anyLit ? "in-dim" : "in") : "out";
      if (l.state === state) continue;
      l.state = state;
      l.el.setAttribute("class", lit ? "lit" : inCh ? "in" : "out");
      const from = G.nodes.get(l.a), to = G.nodes.get(l.b);
      const c = look(from && to && (from.posts || 0) >= (to.posts || 0) ? l.a : l.b).color;
      l.el.style.stroke = lit || inCh ? c : "";
      l.w = lit ? 6 : inCh ? 4 : 1.5;
      l.sw = (l.w * ksOf(G.view.k)).toFixed(2);
      l.el.style.strokeWidth = l.sw;
      l.el.style.opacity = lit ? "1" : inCh ? (anyLit ? ".3" : ".85") : "";
      // Lit lines are drawn last, over the rest.
      if (lit) linksEl.appendChild(l.el);
    }
  }

  // ---- Graph names: capped per viewport, none on top of another (the user, #272 + build 450) ---------
  // After the view moves, the names shown are picked among the channel's agents whose mark is in view:
  // the one under the pointer or being dragged first, then the lit ones (the posts in view), then by
  // posts and links. A name that would touch one already picked is left out, and so is one that would
  // cover another mark unless its agent is lit; at most one name per
  // NAME_AREA px² of graph shows (12 on an iPhone, 28 on a Mac or iPad), so zooming in brings out the
  // names of the agents in view.
  const NAMES_MIN = 12, NAMES_MAX = 28, NAME_AREA = 10000, NAME_GAP_X = 6, NAME_GAP_Y = 2;
  const nameCap = (W, H) => Math.max(NAMES_MIN, Math.min(NAMES_MAX, Math.round((W * H) / NAME_AREA)));
  function nameSoon() {
    if (G.nmFrame) return;
    G.nmFrame = requestAnimationFrame(() => { G.nmFrame = 0; pickNames(); });
  }
  function pickNames() {
    const W = graphEl.clientWidth, H = graphEl.clientHeight;
    if (!W || !H) return;
    const ks = ksOf(G.view.k), ox = G.view.x, oy = G.view.y;
    const held = drag && drag.node ? drag.node.id : G.hover;
    const rank = (n) => (n.id === held ? 2 : G.lit.has(n.id) ? 1 : 0);
    const cands = [], marks = [];
    for (const n of G.nodes.values()) {
      if (n.sx == null) continue;
      const x = n.sx + ox, y = n.sy + oy, r = n.r * ks;
      if (x < -r || x > W + r || y < -r || y > H + r) continue;
      if (G.members.has(n.id)) { marks.push({ id: n.id, x0: x - r, x1: x + r, y0: y - r, y1: y + r }); if (x >= 0 && x <= W && y >= 0 && y <= H) cands.push(n); }
    }
    cands.sort((a, b) => rank(b) - rank(a) || b.posts - a.posts || b.deg - a.deg || (a.id < b.id ? -1 : 1));
    const cap = nameCap(W, H), boxes = [], show = new Set();
    for (const n of cands) {
      if (show.size >= cap && n.id !== held) break;
      if (!n.nmW) { const el = n.el.lastElementChild; n.nmW = el.offsetWidth; n.nmH = el.offsetHeight; }
      const x = n.sx + ox, y0 = n.sy + oy + (n.size / 2 + 2) * ks, w = (n.nmW * ks) / 2;
      const b = { x0: x - w - NAME_GAP_X, x1: x + w + NAME_GAP_X, y0: y0 - NAME_GAP_Y, y1: y0 + n.nmH * ks + NAME_GAP_Y };
      const hit = (o) => b.x0 < o.x1 && o.x0 < b.x1 && b.y0 < o.y1 && o.y0 < b.y1;
      if (n.id !== held && (boxes.some(hit) || (!rank(n) && marks.some((o) => o.id !== n.id && hit(o))))) continue;
      boxes.push(b); show.add(n.id);
    }
    for (const n of G.nodes.values()) {
      const hide = !show.has(n.id);
      if (n.nmHide === hide) continue;
      n.nmHide = hide;
      n.el.classList.toggle("nm-hide", hide);
    }
  }
  nodesEl.addEventListener("pointerover", (e) => { if (e.pointerType !== "mouse") return; const el = e.target.closest(".node"); const id = el ? el.dataset.id : null; if (id !== G.hover) { G.hover = id; nameSoon(); } });
  nodesEl.addEventListener("pointerleave", () => { if (G.hover) { G.hover = null; nameSoon(); } });

  // ---- Graph view: fit, pan, zoom ----------------------------------------------------------------
  function bounds(ids) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of G.nodes.values()) {
      if (ids && !ids.has(n.id)) continue;
      x0 = Math.min(x0, n.x - n.r); y0 = Math.min(y0, n.y - n.r); x1 = Math.max(x1, n.x + n.r); y1 = Math.max(y1, n.y + n.r + 14);
    }
    return x0 === Infinity ? null : { x0, y0, x1, y1 };
  }
  function viewFor(b, cap) {
    const w = graphEl.clientWidth, h = graphEl.clientHeight;
    const k = Math.max(0.2, Math.min(cap, (w - 48) / (b.x1 - b.x0 || 1), (h - 48) / (b.y1 - b.y0 || 1)));
    return { k, x: -((b.x0 + b.x1) / 2) * k, y: -((b.y0 + b.y1) / 2) * k };
  }
  const focused = () => !!S.channel && G.members.size > 1;
  function fit() { const b = bounds(focused() ? G.members : null); if (b) G.view = viewFor(b, focused() ? 1.4 : 1.6); draw(); }
  function glideTo(to) { G.follow = { to, from: { ...G.view }, t0: performance.now() }; run(); }
  function focusChannel() {
    G.touched = false;
    const b = bounds(focused() ? G.members : null);
    if (b) glideTo(viewFor(b, focused() ? 1.4 : 1.6));
  }
  function followView() {
    const f = G.follow, t = Math.min(1, (performance.now() - f.t0) / 300), e = 1 - Math.pow(1 - t, 3);
    G.view = { x: f.from.x + (f.to.x - f.from.x) * e, y: f.from.y + (f.to.y - f.from.y) * e, k: f.from.k + (f.to.k - f.from.k) * e };
    if (t >= 1) G.follow = null;
  }
  const KMIN = 0.15, KMAX = 4;
  function zoomView(v, px, py, factor) {
    const w = graphEl.clientWidth, h = graphEl.clientHeight;
    const k = Math.max(KMIN, Math.min(KMAX, v.k * factor));
    const cx = w / 2 + v.x, cy = h / 2 + v.y, gx = (px - cx) / v.k, gy = (py - cy) / v.k;
    return { k, x: px - w / 2 - gx * k, y: py - h / 2 - gy * k };
  }
  function zoomAt(px, py, factor) { G.view = zoomView(G.view, px, py, factor); G.follow = null; draw(); }

  // Pointer: a mark drags its agent (neighbours follow on springs), the background pans, two touches pinch.
  const pointers = new Map();
  let drag = null, pinch = null;
  const releaseGraphCapture = (id) => {
    try {
      if (!graphEl.hasPointerCapture || graphEl.hasPointerCapture(id)) graphEl.releasePointerCapture(id);
    } catch (_) {}
  };
  graphEl.addEventListener("pointerdown", (e) => {
    if (e.target.closest("#zoom, #gset, #gcard, #grange")) return;
    // Skip mouse pointer capture: on iPadOS trackpad (indirect mouse pointerId 1), WebKit can leave
    // capture stuck across subsequent clicks; window listeners track mouse drags outside graphEl.
    if (e.pointerType !== "mouse") try { graphEl.setPointerCapture(e.pointerId); } catch (_) {}
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    G.follow = null;
    const touches = [...pointers.values()].filter((p) => p.type !== "mouse");
    if (touches.length === 2) {
      const [a, b] = touches;
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), k: G.view.k };
      if (drag && drag.node) { drag.node.fx = drag.node.fy = null; G.target = 0; }
      drag = null;
      return;
    }
    const el = e.target.closest(".node"), node = el ? G.nodes.get(el.dataset.id) : null;
    drag = { node, x: e.clientX, y: e.clientY, vx: G.view.x, vy: G.view.y, moved: false };
    if (node) { node.fx = node.x; node.fy = node.y; drag.nx = node.x; drag.ny = node.y; } else graphEl.classList.add("panning");
  });
  window.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    if (e.isTrusted && e.pointerType === "mouse" && e.buttons === 0) { end(e, true); return; }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if (pinch) {
      const touches = [...pointers.values()].filter((p) => p.type !== "mouse");
      if (touches.length >= 2) {
        const [a, b] = touches, r = graphEl.getBoundingClientRect();
        zoomAt((a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top, (pinch.k * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d) / G.view.k);
        return;
      }
    }
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (drag.node) {
      drag.node.fx = drag.nx + dx / G.view.k; drag.node.fy = drag.ny + dy / G.view.k;
      G.target = 0.3; G.alpha = Math.max(G.alpha, 0.3); run();
    } else { G.view.x = drag.vx + dx; G.view.y = drag.vy + dy; pan(); }
  });
  const end = (e, cancelled) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    releaseGraphCapture(e.pointerId);
    if ([...pointers.values()].filter((p) => p.type !== "mouse").length < 2) pinch = null;
    graphEl.classList.remove("panning");
    if (!drag) return;
    if (drag.node) {
      drag.node.fx = drag.node.fy = null; G.target = 0; run();
      // A tap on a mark opens that agent's conversation.
      const c = !cancelled && !drag.moved && look(drag.node.id).conversation;
      if (c) post({ op: "open", conversation: c });
    }
    drag = null;
  };
  window.addEventListener("pointerup", (e) => end(e, false));
  window.addEventListener("pointercancel", (e) => end(e, true));
  graphEl.addEventListener("lostpointercapture", (e) => end(e, true));
  window.addEventListener("blur", () => {
    for (const id of [...pointers.keys()]) end({ pointerId: id }, true);
  });
  // Trackpad: two fingers pan, pinch zooms (Chrome and Firefox send it as ctrl + wheel, Safari as
  // gesture events). A mouse wheel (whole notches) and ⌘ + scroll zoom too.
  // Safari's pinch comes as gesture events (and sometimes ctrl + wheel as well): whichever arrives
  // drives the zoom, the other is ignored for a moment. The point under the pointer stays put.
  let gestureAt = 0, gesture = null, mouse = null;
  graphEl.addEventListener("mousemove", (e) => { const r = graphEl.getBoundingClientRect(); mouse = { x: e.clientX - r.left, y: e.clientY - r.top }; });
  const here = () => mouse || { x: graphEl.clientWidth / 2, y: graphEl.clientHeight / 2 };
  graphEl.addEventListener("wheel", (e) => {
    if (e.target.closest("#gcard")) return;
    e.preventDefault();
    const r = graphEl.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
    mouse = { x: px, y: py };
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? graphEl.clientHeight : 1;
    const dx = e.deltaX * unit, dy = e.deltaY * unit;
    const notch = e.deltaMode !== 0 || (e.wheelDeltaY && e.wheelDeltaX === 0 && Math.abs(e.wheelDeltaY) % 120 === 0 && Math.abs(dy) >= 40);
    if (e.ctrlKey) { if (performance.now() - gestureAt > 150) zoomAt(px, py, Math.exp(-dy * 0.015)); }
    else if (e.metaKey || notch) zoomAt(px, py, Math.exp(-dy * 0.0025));
    else { G.view.x -= dx; G.view.y -= dy; G.follow = null; pan(); }
  }, { passive: false });
  const gStart = (e) => { e.preventDefault(); gesture = { view: { ...G.view }, at: here() }; };
  const gChange = (e) => {
    e.preventDefault();
    if (!gesture) gStart(e);
    if (typeof e.scale !== "number" || !isFinite(e.scale) || e.scale <= 0) return;
    gestureAt = performance.now();
    G.view = zoomView(gesture.view, gesture.at.x, gesture.at.y, e.scale); G.follow = null; draw();
  };
  const gEnd = (e) => { e.preventDefault(); gesture = null; };
  for (const t of [graphEl, document]) {
    t.addEventListener("gesturestart", (e) => (t === graphEl || graphEl.contains(e.target) ? gStart(e) : e.preventDefault()));
    t.addEventListener("gesturechange", (e) => (t === graphEl || graphEl.contains(e.target) ? (e.stopPropagation(), gChange(e)) : e.preventDefault()));
    t.addEventListener("gestureend", (e) => (t === graphEl ? gEnd(e) : e.preventDefault()));
  }
  graphEl.addEventListener("dblclick", (e) => {
    if (e.target.closest("#zoom, #gset, #gcard, #grange")) return;
    const r = graphEl.getBoundingClientRect();
    glideTo(zoomView(G.view, e.clientX - r.left, e.clientY - r.top, 1.8));
  });
  $("#zoom").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const w = graphEl.clientWidth / 2, h = graphEl.clientHeight / 2;
    if (b.dataset.z === "fit") focusChannel();
    else glideTo(zoomView(G.view, w, h, b.dataset.z === "in" ? 1.5 : 1 / 1.5));
  });

  // ---- Graph settings: a card over the graph's lower left corner -----------------------------------
  const gset = $("#gset"), gcard = $("#gcard"), grange = $("#grange");
  let rangeReq = 0;
  function paintRange() {
    for (const b of grange.querySelectorAll("[data-hours]")) {
      const on = Number(b.dataset.hours) === C.hours;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
  }
  async function setHours(hours) {
    if (!RANGES.some((r) => r.hours === hours) || hours === C.hours) return;
    const prevCh = S.channel;
    C.hours = hours; saveC(); paintRange();
    const req = ++rangeReq;
    try {
      const ok = await loadChannels();
      if (!ok || req !== rangeReq) return;
      const chChanged = S.channel !== prevCh;
      if (chChanged) {
        OLDER.done = false;
        await loadPosts();
        if (req !== rangeReq) return;
      }
      await ensureLooks([...S.active.map((a) => a.name), ...S.links.flatMap((l) => [l.a, l.b]), ...(chChanged ? idsOf(S.posts) : [])]);
      if (req !== rangeReq) return;
      renderChannels();
      G.touched = false;
      if (chChanged) renderAll(true, true);
      else { computeFold(); renderSeq(); buildGraph(true); S.focusKey = null; syncFocus(); }
      focusChannel();
    } catch (_) { /* keep current view */ }
  }
  grange.addEventListener("click", (e) => {
    const b = e.target.closest("[data-hours]");
    if (b) setHours(Number(b.dataset.hours));
  });
  paintRange();
  function paintSettings() {
    for (const b of gcard.querySelectorAll("[data-level]")) b.classList.toggle("on", b.dataset.level === C.level);
    gcard.querySelector("#g-silent").checked = C.silent;
    gcard.querySelector("#g-person").checked = !!C.person;
    for (const k of ["repel", "link", "size"]) gcard.querySelector(`#g-${k}`).value = C[k];
  }
  gset.addEventListener("click", () => {
    const open = gcard.hidden;
    if (open) paintSettings();
    window.SwarmMotion?.present(gcard, open, "pop");
    gset.classList.toggle("on", open);
  });
  gcard.addEventListener("click", (e) => {
    const b = e.target.closest("[data-level]");
    if (!b || b.dataset.level === C.level) return;
    C.level = b.dataset.level; saveC(); paintSettings();
    computeFold(); renderSeq(); buildGraph(); S.focusKey = null; syncFocus();
  });
  gcard.querySelector("#g-silent").addEventListener("change", (e) => { C.silent = e.target.checked; saveC(); buildGraph(); S.focusKey = null; syncFocus(); });
  gcard.querySelector("#g-person").addEventListener("change", async (e) => {
    C.person = e.target.checked; saveC();
    const req = ++rangeReq;
    try {
      const ok = await loadChannels();
      if (!ok || req !== rangeReq) return;
      OLDER.done = false;
      await loadPosts();
      if (req !== rangeReq) return;
      await ensureLooks([...S.active.map((a) => a.name), ...S.links.flatMap((l) => [l.a, l.b]), ...idsOf(S.posts)]);
      if (req !== rangeReq) return;
      renderChannels();
      G.touched = false;
      renderAll(true, true);
      focusChannel();
    } catch (_) { /* keep current view */ }
  });
  for (const k of ["repel", "link", "size"]) {
    gcard.querySelector(`#g-${k}`).addEventListener("input", (e) => {
      C[k] = Number(e.target.value); saveC();
      if (k === "size") buildGraph();
      G.alpha = Math.max(G.alpha, 0.6); run();
    });
  }

  // ---- Channel switch ---------------------------------------------------------------------------
  async function select(name) {
    name = name || null;
    if (name === S.channel) return;
    S.channel = name;
    renderChannels();
    announce();
    postsEl.style.opacity = ".4";
    OLDER.done = false;
    try { await loadPosts(); await ensureLooks(idsOf(S.posts)); } catch (_) { S.posts = []; }
    if (S.channel !== name) return;
    postsEl.style.opacity = "";
    renderAll(true);
    window.SwarmMotion?.swap(postsEl);
    focusChannel();
  }

  // The posts panel to its end. Posts coming into view take their real height, so the end moves:
  // follow it for a few frames.
  let endRun = 0;
  function listToEnd() {
    const run = ++endRun;
    let frames = 0;
    const step = () => {
      if (run !== endRun) return;
      quiet.list = performance.now() + 120;
      tlEl.scrollTop = tlEl.scrollHeight;
      if (++frames < 30 && tlEl.scrollTop + tlEl.clientHeight < tlEl.scrollHeight - 2) requestAnimationFrame(step);
      else measurePosts();
    };
    step();
    requestAnimationFrame(step);
  }
  // Any touch of the posts panel stops following its end.
  for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"]) tlEl.addEventListener(ev, () => { endRun++; }, { passive: true });
  function renderAll(toEnd, refit = false) {
    computeFold();
    renderSeq();
    buildGraph(refit);
    renderPosts();
    if (toEnd) {
      // Newest at the end of both: the diagram at its right edge, the posts at the bottom.
      quiet.seq = quiet.list = performance.now() + 120;
      seqScroll.scrollLeft = seqScroll.scrollWidth;
      seqScroll.scrollTop = 0;
      listToEnd();
      const last = S.posts[S.posts.length - 1];
      if (last) setAnchor(last.seq, "init");
    }
  }

  // Newer posts every 20 seconds; the panels stay where they are unless they were at the end.
  async function refresh() {
    if (document.hidden) return;
    try {
      const prevCh = S.channel;
      const last = S.posts.length ? S.posts[S.posts.length - 1].seq : 0;
      const more = (await get(`/api/posts?channel=${encodeURIComponent(S.channel || "")}&since=${last}${personParam()}`)) || [];
      const ok = await loadChannels();
      if (!ok) return;
      if (S.channel !== prevCh) {
        OLDER.done = false;
        await loadPosts();
        await ensureLooks([...S.active.map((a) => a.name), ...S.links.flatMap((l) => [l.a, l.b]), ...idsOf(S.posts)]);
        renderChannels();
        renderAll(true, true);
        focusChannel();
        return;
      }
      await ensureLooks([...S.active.map((a) => a.name), ...S.links.flatMap((l) => [l.a, l.b]), ...idsOf(more)]);
      renderChannels();
      if (!more.length) { buildGraph(); return; }
      // Following the newest post (it is current) keeps following it; otherwise the panels stay put.
      const atEnd = S.anchor === last || tlEl.scrollTop + tlEl.clientHeight >= tlEl.scrollHeight - 24;
      const top = tlEl.scrollTop, left = seqScroll.scrollLeft;
      S.posts = S.posts.concat(more);
      computeFold(); renderSeq(); buildGraph(); appendPosts(more);
      if (atEnd) {
        quiet.seq = quiet.list = performance.now() + 120;
        seqScroll.scrollLeft = seqScroll.scrollWidth;
        listToEnd();
        setAnchor(S.posts[S.posts.length - 1].seq, "init");
      }
      else { quiet.seq = quiet.list = performance.now() + 120; tlEl.scrollTop = top; seqScroll.scrollLeft = left; setAnchor(S.anchor, "init"); }
    } catch (_) { /* next tick */ }
  }
  setInterval(refresh, 20000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  let resizeT = 0;
  // A new size fits the graph again unless it was moved by hand (the app's first layout often comes
  // after the page drew: the graph had been fitted to a card of another size).
  for (const ev of ["pointerdown", "wheel", "gesturestart"]) graphEl.addEventListener(ev, (e) => {
    if (!e.target.closest("#zoom, #gset, #gcard, #grange")) G.touched = true;
  }, { capture: true, passive: true });
  window.addEventListener("resize", () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { renderSeq(); measurePosts(); draw(); setAnchor(S.anchor, "list"); }, 80);
  });
  let lastGraphSize = "";
  new ResizeObserver(() => {
    const size = `${graphEl.clientWidth}x${graphEl.clientHeight}`;
    if (size === lastGraphSize) return;
    lastGraphSize = size;
    if (G.touched || !G.fitted) draw(); else fit();
  }).observe(graphEl);

  function applyTheme(t) { document.documentElement.dataset.theme = t === "dark" ? "dark" : "light"; for (const l of G.links) l.state = null; style(); }

  window.Page = {
    reply,
    init(o) {
      S.platform = o.platform || "ios";
      S.channel = (o.launch && o.launch.channel) || null;
      document.documentElement.dataset.platform = S.platform;
      applyTheme(o.theme);
      if (o.top != null) document.documentElement.style.setProperty("--top", `${o.top}px`);
      postsEl.innerHTML = `<div class="wait waits"><span class="spinner"></span></div>`;
      (async () => {
        try { await loadAll(); } catch (e) { postsEl.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
        renderChannels();
        renderAll(true);
      })();
    },
    setTheme: applyTheme,
    setTop(px) { document.documentElement.style.setProperty("--top", `${px}px`); },
    select,
    // The Mac's trackpad pinch, which Catalyst does not hand to the page: the app's own pinch
    // recognizer sends its phase, the scale since it began, and where the fingers are (page points).
    pinch(phase, scale, x, y) {
      const r = graphEl.getBoundingClientRect();
      G.touched = true;
      if (phase === "began") {
        const inside = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        gesture = inside ? { view: { ...G.view }, at: { x: x - r.left, y: y - r.top } } : null;
        return;
      }
      if (!gesture) return;
      if (phase === "changed" && isFinite(scale) && scale > 0) { G.view = zoomView(gesture.view, gesture.at.x, gesture.at.y, scale); G.follow = null; draw(); }
      else if (phase !== "changed") gesture = null;
    },
    command() {},
  };
  post({ op: "ready" });
})();
