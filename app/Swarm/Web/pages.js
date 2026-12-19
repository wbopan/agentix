// The Wiki and Runtime pages (Runtime's sections: Usage, Plugins, Processes, Settings). The app hosts this page under its native header and talks to it
// through `window.Page` (init, setTheme, setTab, command, reply) and the `page` message handler:
// {op: "api"} proxies one the runner request, {op: "detail"} tells the header a detail was pushed
// (narrow windows), {op: "copy"} copies text.
(() => {
  "use strict";

  // ---- Icons (stroke 1.8, 24 grid) ---------------------------------------------------------------
  const P = {
    brain: '<path d="M9.5 4.5A2.5 2.5 0 0 0 7 7a2.6 2.6 0 0 0-2.3 3.7A2.7 2.7 0 0 0 5.5 15.5 2.6 2.6 0 0 0 9 18.6a2 2 0 0 0 3 .9V6a2 2 0 0 0-2.5-1.5Z"/><path d="M14.5 4.5A2.5 2.5 0 0 1 17 7a2.6 2.6 0 0 1 2.3 3.7 2.7 2.7 0 0 1-.8 4.8A2.6 2.6 0 0 1 15 18.6a2 2 0 0 1-3 .9"/>',
    puzzle: '<path d="M10 4.5a2 2 0 1 1 4 0V6h3.5a1 1 0 0 1 1 1v3.5H17a2 2 0 1 0 0 4h1.5V18a1 1 0 0 1-1 1H14v-1.5a2 2 0 1 0-4 0V19H6.5a1 1 0 0 1-1-1v-3.5H7a2 2 0 1 0 0-4H5.5V7a1 1 0 0 1 1-1H10Z"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    chev: '<path d="m9 6 6 6-6 6"/>',
    chevd: '<path d="m6 9 6 6 6-6"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    pencil: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16Z"/><path d="m13.5 6.5 4 4"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    redo: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v4.5h-4.5"/>',
    doc: '<path d="M7 3.5h6.5L18 8v12.5H7Z"/><path d="M13 3.5V8.5h5"/>',
    folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2H10l2 2h6.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/>',
    person: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
    spark: '<path d="M12 3.5 13.8 10 20.5 12l-6.7 2L12 20.5 10.2 14 3.5 12l6.7-2Z"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    warn: '<path d="M12 4 21 19.5H3Z"/><path d="M12 10v4.5M12 17.2v.3"/>',
    more: '<circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/>',
    terminal: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4"/>',
    book: '<path d="M5 4.5h9.5a2 2 0 0 1 2 2v13H7a2 2 0 0 1-2-2Z"/><path d="M5 17.5a2 2 0 0 1 2-2h9.5"/>',
    chat: '<path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 19 17h-7l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 5 5.5Z"/>',
    minus: '<path d="M5 12h14"/>',
    trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12.5h8L17 7"/>',
    copy: '<rect x="8" y="8" width="11.5" height="11.5" rx="2"/><path d="M5 15.5V6a1.5 1.5 0 0 1 1.5-1.5H16"/>',
    x: '<path d="m7 7 10 10M17 7 7 17"/>',
    bolt: '<path d="M13 3.5 5.5 13.5H12l-1 7 7.5-10H12Z"/>',
    branch: '<circle cx="7" cy="5.5" r="2"/><circle cx="7" cy="18.5" r="2"/><circle cx="17" cy="8" r="2"/><path d="M7 7.5v9M17 10c0 4-10 3-10 6.5"/>',
    box: '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M16 7l2 2M14 9l2 2"/>',
    globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.5 3.5 5.5 3.5 8.5s-1 6-3.5 8.5c-2.5-2.5-3.5-5.5-3.5-8.5s1-6 3.5-8.5Z"/>',
    cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
    minusc: '<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="M7.5 12h9" stroke="#fff"/>',
  };
  const ic = (name, size = 16, color = "currentColor", sw = 1.8) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${P[name]}</svg>`;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const $ = (sel, root = document) => root.querySelector(sel);
  const listEl = $("#list");
  const detailEl = $("#detail");

  // ---- State ------------------------------------------------------------------------------------
  const S = {
    page: "memory",   // the Wiki page; "memory" is its name in the bridge and the runner's /v1/memory routes
    platform: "ios",
    narrow: false,
    pushed: false,
    launch: {},
    // wiki
    tl: null, born: {}, tlTimer: 0, files: null, rules: [], instr: {}, instrError: null, drafts: {}, memError: null,
    status: null, statusError: null, statusTimer: 0, dreamTriggering: false,
    range: null, pick: null, open: new Set(), query: "", searching: false,
    newFile: null, newRule: null,
    // plugins
    plugins: null, plugError: null, plugin: null, details: {}, checking: new Set(),
    // environment (the Repositories and Settings sections; Plugins is the above)
    tab: "usage", env: null, envStatus: null, envError: null, adding: null, field: null, secretsEdit: false,
    // usage: the accounts' limits (`/v1/usage`) and each agent's share over `usageDays` (`/v1/usage/agents`)
    usage: null, usageError: null, usageDays: 7, agentUse: {}, agentsAll: false, agentUseError: null, reposEdit: false,
    // processes: each machine's memory, CPU and disk, and its processes by kind (`/v1/processes`)
    procs: null, procsError: null, procMachine: null, procOpen: new Set(),
  };

  // ---- Bridge -----------------------------------------------------------------------------------
  const pending = new Map();
  let seq = 0;
  const post = (msg) => {
    try { window.webkit.messageHandlers.page.postMessage(msg); } catch (_) { /* opened outside the app */ }
  };
  function api(method, path, body) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      post({ op: "api", id, method, path, body: body === undefined ? null : body });
    });
  }
  const get = (path) => api("GET", path);

  function reply(id, status, text) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (status >= 200 && status < 300) p.resolve(data);
    else {
      const e = new Error((data && data.error) || (typeof data === "string" && data) || `HTTP ${status}`);
      e.status = status;
      p.reject(e);
    }
  }

  // ---- Time and numbers -------------------------------------------------------------------------
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n) => String(n).padStart(2, "0");
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const daysAgo = (d) => Math.round((startOfDay(new Date()) - startOfDay(d)) / 86400000);
  const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const md = (d) => `${MON[d.getMonth()]} ${d.getDate()}`;
  const toDate = (v) => (typeof v === "number" ? new Date(v * 1000) : new Date(v));
  function short(v) {   // "14:02", "Yesterday", "Nov 26"
    if (v == null) return "";
    const d = toDate(v), n = daysAgo(d);
    return n === 0 ? hm(d) : n === 1 ? "Yesterday" : md(d);
  }
  const kfmt = (n) => (n == null ? "" : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(n));
  const secs = (s) => (s == null ? "" : s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`);
  const tokensOf = (bytes) => Math.round(bytes / 4);
  const utf8 = (s) => new TextEncoder().encode(s || "").length;

  // ---- Days -------------------------------------------------------------------------------------
  // The timeline counts Hong Kong days; an entry shows only the day it was added, never the hour.
  const HK = 8 * 3600000;
  const WD = ["S", "M", "T", "W", "T", "F", "S"];
  const todayKey = () => new Date(Date.now() + HK).toISOString().slice(0, 10);
  const keyDate = (k) => new Date(k + "T12:00:00Z");
  const addDays = (k, n) => new Date(keyDate(k).getTime() + n * 86400000).toISOString().slice(0, 10);
  function dayName(k) {
    const t = todayKey();
    if (k === t) return "Today";
    if (k === addDays(t, -1)) return "Yesterday";
    const d = keyDate(k);
    return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
  }
  const rangeName = ([a, b]) => (a === b ? dayName(a) : `${dayName(a)} – ${dayName(b)}`);

  // ---- Wiki model -------------------------------------------------------------------------------
  const ruleOf = (k) => S.rules.find((x) => x.key === k) || null;
  const CHANGES = "changes"; // the tree's first row: what changed in the picked days
  const SIDECAR = "sidecar"; // the tree's second row: live sidecar runner and weekly dream status
  const counted = (p) => p.endsWith(".md") && p !== "SPEC.md" && p !== "README.md";
  const isEntry = (l) => /^\s*[-*] /.test(l);
  const entryText = (l) => l.replace(/^\s*[-*] /, "").replace(/^\[[^\]]+\]\s*/, "").replace(/\s*\(for=\w+\)\s*$/, "");
  const isNew = (it) => it.kind === "new" || it.kind === "file";
  function prettyName(path) {
    const base = (path.split("/").pop() || path).replace(/\.md$/, "");
    const words = base.replace(/[-_]+/g, " ").trim();
    return words ? words[0].toUpperCase() + words.slice(1) : base;
  }
  function frontmatter(text) {
    const lines = (text || "").split("\n");
    const out = { front: [], body: lines, fields: {} };
    if (lines[0] === "---") {
      const end = lines.indexOf("---", 1);
      if (end > 0) {
        out.front = lines.slice(1, end);
        out.body = lines.slice(end + 1);
        for (const l of out.front) {
          const k = /^([\w-]+):\s*(.*)$/.exec(l);
          if (k) out.fields[k[1]] = k[2].replace(/^"|"$/g, "");
        }
      }
    }
    return out;
  }
  const fileAt = (path) => (S.files || []).find((f) => f.path === path);
  const libraryBytes = () => (S.files || []).reduce((n, f) => n + utf8(f.content), 0);

  function agoShort(tsSec) {
    if (!tsSec) return "Idle";
    const diff = Math.max(0, Math.round(Date.now() / 1000 - tsSec));
    if (diff < 60) return "Just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }
  function durShort(s) {
    if (s == null) return "";
    if (s < 60) return `${Math.round(s)}s`;
    const m = Math.floor(s / 60), r = Math.round(s % 60);
    return r ? `${m}m ${r}s` : `${m}m`;
  }
  function setStatus(st, err) {
    S.status = st || null;
    S.statusError = err || null;
    clearTimeout(S.statusTimer);
    const active = st && ((st.runner && st.runner.dream && st.runner.dream.running) || st.dream_requested > 0);
    if (active && S.page === "memory") S.statusTimer = setTimeout(refreshStatus, 5000);
  }
  async function refreshStatus() {
    try { setStatus(await get("/v1/memory/status"), null); }
    catch (e) { setStatus(S.status, e.status === 404 ? "Runner update required" : e.message); }
    render();
  }
  async function triggerDream() {
    if (S.dreamTriggering) return;
    S.dreamTriggering = true;
    render();
    try {
      await api("POST", "/v1/memory/dream", {});
      toast("Weekly consolidation requested");
      await refreshStatus();
    } catch (e) {
      toast(e.message);
    } finally {
      S.dreamTriggering = false;
      render();
    }
  }

  async function loadMemory() {
    try {
      const [f, t, g, st] = await Promise.all([
        get("/v1/memory/files"),
        get("/v1/memory/timeline?days=60").catch(() => ({ days: [{ day: todayKey(), size: 0, commits: 0, added: 0, changed: 0 }], items: [], born: {}, pending: 0 })),
        get("/v1/instructions").catch((e) => ({ error: e.message })),
        get("/v1/memory/status").catch((e) => ({ __err: e.message })),
      ]);
      S.files = (f.files || []).filter((x) => counted(x.path)).sort((a, b) => a.path.localeCompare(b.path));
      setInstructions(g);
      setTimeline(t);
      if (st && st.__err) setStatus(null, st.__err); else setStatus(st, null);
      for (const it of rangeItems()) if (it.path.includes("/")) S.open.add(it.path.split("/")[0]);
      S.memError = null;
    } catch (e) { S.memError = e.message; }
    render();
  }
  // The day each line was added, by its text, so a line keeps its day while the file is edited here.
  function setTimeline(t) {
    S.tl = t;
    S.born = {};
    for (const f of S.files || []) {
      const days = t.born[f.path] || [];
      const m = new Map();
      f.content.split("\n").forEach((l, i) => { if (days[i]) m.set(l, days[i]); });
      S.born[f.path] = m;
    }
    const last = t.days.length ? t.days[t.days.length - 1].day : todayKey();
    if (!S.range || !t.days.some((d) => d.day === S.range[1])) S.range = [last, last];
    // The worker replays commits it has not cached yet a few at a time: ask again until it caught up.
    clearTimeout(S.tlTimer);
    if (t.pending > 0) S.tlTimer = setTimeout(reloadTimeline, 2500);
  }
  async function reloadTimeline() {
    try { setTimeline(await get("/v1/memory/timeline?days=60")); } catch (_) { /* keep the old one */ }
    if (editor && editor.view.hasFocus) { renderList(); editor.refresh(); }
    else render();
  }
  const inRange = (k) => !!S.range && k >= S.range[0] && k <= S.range[1];
  const rangeItems = () => (S.tl ? S.tl.items.filter((it) => inRange(it.day)) : []);
  function countsByPath(items) {
    const by = new Map();
    for (const it of items) {
      if (!it.path) continue;
      const c = by.get(it.path) || { n: 0, c: 0 };
      if (isNew(it)) c.n++; else c.c++;
      by.set(it.path, c);
    }
    return by;
  }
  function sizeDelta() {
    const days = S.tl.days;
    const i = days.findIndex((d) => d.day === S.range[0]), j = days.findIndex((d) => d.day === S.range[1]);
    if (i < 0 || j < 0) return 0;
    const end = j === days.length - 1 ? libraryBytes() : days[j].size;
    return end - (i > 0 ? days[i - 1].size : 0);
  }

  function applyFile(path, file) {
    S.files = (S.files || []).filter((f) => f.path !== path);
    if (file) S.files.push(file);
    S.files.sort((a, b) => a.path.localeCompare(b.path));
  }
  async function writeFile(path, content, version) {
    try {
      const r = await api("POST", "/v1/memory/write", { path, content, if_version: version });
      applyFile(path, r && r.file);
      render();
      reloadTimeline();
      return true;
    } catch (e) {
      if (e.status === 409) {
        try { S.files = ((await get("/v1/memory/files")).files || []).filter((x) => counted(x.path)); } catch (_) { /* ignore */ }
        toast("This file changed since it was opened. It has been reloaded.");
      } else toast(e.message);
      render();
      return false;
    }
  }

  const fileSaveTimers = {};
  function fileDraft(path) { return S.drafts[path] || { text: null, state: "" }; }
  function scheduleFileSave(path, text) {
    const f = fileAt(path);
    if (!f) return;
    const d = S.drafts[path] || (S.drafts[path] = { text: null, state: "" });
    d.text = text;
    clearTimeout(fileSaveTimers[path]);
    if (!text.trim()) d.state = "editing";
    else { d.state = "editing"; fileSaveTimers[path] = setTimeout(() => saveFileDraft(path), 700); }
    updateFileFoot(path);
  }
  async function saveFileDraft(path) {
    const f = fileAt(path);
    const d = S.drafts[path];
    if (!f || !d || d.text == null || !d.text.trim()) return;
    const text = d.text;
    if (text === f.content) { d.text = null; d.state = "saved"; updateFileFoot(path); return; }
    d.state = "saving";
    updateFileFoot(path);
    try {
      const r = await api("POST", "/v1/memory/write", { path, content: text, if_version: f.sha });
      applyFile(path, r && r.file);
      if (d.text === text) { d.text = null; d.state = "saved"; } else d.state = "editing";
      updateFileFoot(path);
      reloadTimeline();
    } catch (e) {
      if (e.status === 409) {
        try { S.files = ((await get("/v1/memory/files")).files || []).filter((x) => counted(x.path)); } catch (_) { /* ignore */ }
        if (d.text === text) d.state = "error:Changed elsewhere";
      } else if (d.text === text) {
        d.state = "error:" + e.message;
      }
      updateFileFoot(path);
    }
  }
  function revertFileDraft(path) {
    clearTimeout(fileSaveTimers[path]);
    delete S.drafts[path];
    render();
  }

  // Rules & global instructions: ground-truth deduplicated list from GET /v1/instructions (`list`).
  const MAX = 24000;
  function normalizeRule(raw) {
    const key = raw.key || "";
    const engines = Array.isArray(raw.engines) ? raw.engines : [];
    const max = raw.max === null ? null : (typeof raw.max === "number" ? raw.max : (engines.includes("gemini") ? MAX : null));
    return {
      key,
      title: raw.title || key,
      path: raw.path || key,
      engines,
      mounts: Array.isArray(raw.mounts) ? raw.mounts : [raw.path || key],
      max,
      editable: raw.editable !== false,
      deletable: !!raw.deletable,
      trigger: raw.trigger || "",
    };
  }
  function applyRuleList(list) {
    S.instrError = null;
    const nextRules = [];
    for (const raw of list) {
      const meta = normalizeRule(raw);
      nextRules.push(meta);
      const cur = S.instr[meta.key];
      if (cur && cur.draft != null) {
        S.instr[meta.key] = { ...cur, max: meta.max, editable: meta.editable, deletable: meta.deletable };
        continue;
      }
      S.instr[meta.key] = { text: raw.text || "", max: meta.max, editable: meta.editable, deletable: meta.deletable, draft: null, state: "", error: null };
    }
    S.rules = nextRules;
  }
  function setInstructions(g) {
    if (g && Array.isArray(g.list)) {
      applyRuleList(g.list);
      return;
    }
    S.instrError = (g && g.error) || "Failed to load rules.";
    S.rules = [];
  }
  // Opening one reads it again, so an edit made elsewhere (shared.py, an agent) shows.
  async function refreshInstr(key) {
    const x = S.instr[key];
    if (!x || x.draft != null || x.state === "saving") return;
    try {
      const r = await get(`/v1/instructions?target=${encodeURIComponent(key)}`);
      if (!r || r.key !== key) return;
      const now = S.instr[key];
      if (!now || now.draft != null || now.state === "saving") return;
      const meta = normalizeRule(r);
      const idx = S.rules.findIndex((item) => item.key === key);
      if (idx >= 0) S.rules[idx] = meta;
      const changed = now.text !== (r.text || "") || !!now.error;
      S.instr[key] = { ...now, text: r.text || "", max: meta.max, editable: meta.editable, deletable: meta.deletable, error: null };
      if (changed && S.pick === key) render();
    } catch (_) { /* keep what is shown */ }
  }

  const saveTimers = {};
  function scheduleSave(key, text) {
    const x = S.instr[key];
    if (!x || x.error || x.editable === false) return;
    x.draft = text;
    clearTimeout(saveTimers[key]);
    if (x.max && utf8(text) > x.max) x.state = `error:Longer than ${kfmt(x.max)} bytes`;
    else if (!text.trim()) x.state = "editing"; // emptying a file would delete it: never on its own
    else { x.state = "editing"; saveTimers[key] = setTimeout(() => saveInstr(key), 700); }
    updateFoot();
  }
  async function saveInstr(key) {
    const x = S.instr[key];
    const text = x && x.draft;
    if (!x || text == null || x.editable === false) return;
    x.state = "saving";
    updateFoot();
    try {
      const r = await api("POST", `/v1/instructions?target=${encodeURIComponent(key)}`, { target: key, text });
      if (r && r.key && r.key !== key) throw new Error("Saved to the wrong file");
      x.text = r && typeof r.text === "string" ? r.text : text;
      if (x.draft === text) { x.draft = null; x.state = "saved"; } else x.state = "editing";
    } catch (e) { if (x.draft === text) x.state = "error:" + e.message; }
    updateFoot();
  }
  // After a failed save: back to the file as the runner last returned it.
  function revertInstr(key) {
    const x = S.instr[key];
    if (!x) return;
    clearTimeout(saveTimers[key]);
    x.draft = null; x.state = "";
    render();
    refreshInstr(key);
  }
  async function createRule() {
    const nr = S.newRule;
    const raw = ($("#newrule")?.value || (nr && nr.name) || "").trim();
    if (!raw) return;
    const engines = (nr && nr.engines && nr.engines.length) ? nr.engines : ["claude", "codex", "gemini"];
    try {
      const r = await api("POST", "/v1/instructions", { action: "create", name: raw, engines });
      if (r && Array.isArray(r.list)) applyRuleList(r.list);
      S.newRule = null;
      const createdKey = r && r.item && r.item.key;
      if (createdKey) { pick(createdKey); focusEditor(true); }
      else render();
    } catch (e) {
      toast(e.message);
    }
  }
  async function deleteRuleItem(key) {
    try {
      const r = await api("DELETE", `/v1/instructions?target=${encodeURIComponent(key)}`);
      delete S.instr[key];
      if (r && Array.isArray(r.list)) applyRuleList(r.list);
      else S.rules = S.rules.filter((x) => x.key !== key);
      if (S.pick === key) { S.pick = null; popDetail(); }
      render();
    } catch (e) {
      toast(e.message);
    }
  }

  // ---- Tools model (the agy plugins) -----------------------------------------------------------
  // Every change patches only what it touched (one tile, the detail), never a whole reload: the page
  // lagged while each toggle waited for a full refresh.
  const pluginPath = (name) => "/v1/plugins/" + encodeURIComponent(name);
  const failing = (p) => p.enabled && p.check && !p.check.ok;
  const pluginOf = (name) => (S.plugins || []).find((x) => x.name === name);
  async function loadPlugins() {
    try {
      S.plugins = (await get("/v1/plugins/overview")).plugins || [];
      S.plugError = null;
      applyEnvPlugins();
    } catch (e) { S.plugError = e.message; }
    render();
    if (S.plugin) loadPlugin(S.plugin, true);
  }
  async function loadPlugin(name, quiet) {
    try {
      S.details[name] = await get(`${pluginPath(name)}?days=7`);
    } catch (e) { if (!quiet) toast(e.message); }
    if (S.plugin === name) { if (S.narrow) renderDetail(); else { renderList(); bindIcons(); } }
  }
  function patchPlugin(name) {
    renderList(); bindIcons();
    if (S.plugin === name && S.narrow) renderDetail();
  }
  async function runCheck(name) {
    S.checking.add(name);
    patchPlugin(name);
    try {
      const r = await api("POST", `${pluginPath(name)}/check`, {});
      const p = pluginOf(name);
      if (p && r && r.check) { p.check = r.check; p.recent = [...(p.recent || []), r.check.ok]; }
      const d = S.details[name];
      if (d && r && r.check) { d.check = r.check; d.checks = [...(d.checks || []), r.check]; }
    } catch (e) { toast(e.message); }
    S.checking.delete(name);
    patchPlugin(name);
  }
  // A plugin the environment lists is switched there (`plugins[].enabled`, which the container applies,
  // cloud-move#58); one it does not list stays this machine's own, switched through the runner.
  async function setEnabled(name, on) {
    const p = pluginOf(name);
    if (!p) return;
    p.enabled = on;
    if (S.details[name]) S.details[name].enabled = on;
    patchPlugin(name);
    if (envPlugin(name)) {
      const ok = await saveEnv((b) => {
        b.plugins = (b.plugins || []).map((x) => (pluginName(x) === name ? Object.assign(typeof x === "object" ? x : {}, { name, enabled: on }) : x));
      }, true);
      if (!ok) p.enabled = !on;
      if (S.details[name]) S.details[name].enabled = p.enabled;
      patchPlugin(name);
      return;
    }
    try {
      const r = await api("POST", pluginPath(name), { enabled: on });
      if (r && r.plugin) Object.assign(p, r.plugin);
    } catch (e) {
      p.enabled = !on;
      toast(e.message);
    }
    if (S.details[name]) S.details[name].enabled = p.enabled;
    patchPlugin(name);
  }

  // ---- Small UI helpers -------------------------------------------------------------------------
  let toastTimer = null;
  function toast(text) {
    let t = $(".toast");
    if (!t) { t = document.createElement("div"); t.className = "toast"; t.hidden = true; document.body.appendChild(t); }
    t.textContent = text;
    window.SwarmMotion?.present(t, true, "toast");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { window.SwarmMotion?.present(t, false, "toast"); }, 3200);
  }
  function confirmDlg(title, message, action, danger, go) {
    const el = document.createElement("div");
    el.className = "confirm";
    el.hidden = true;
    el.innerHTML = `<div class="dlg" role="alertdialog"><b>${esc(title)}</b>${message ? `<p>${esc(message)}</p>` : ""}<div class="row"><button data-x>Cancel</button><button class="go${danger ? " danger" : ""}" data-go>${esc(action)}</button></div></div>`;
    const dismiss = () => {
      window.SwarmMotion?.present(el, false, "fade", { remove: true });
    };
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-go]")) { dismiss(); go(); } else if (e.target === el || e.target.closest("[data-x]")) dismiss();
    });
    document.body.appendChild(el);
    window.SwarmMotion?.present(el, true, "fade");
    const dlg = $(".dlg", el);
    if (dlg) window.SwarmMotion?.present(dlg, true, "pop");
    $("[data-go]", el).focus();
  }
  function menu(anchor, items) {
    closeMenu();
    const el = document.createElement("div");
    el.className = "menu";
    el.hidden = true;
    el.innerHTML = items.map((it, i) => (it === "-" ? "<hr>" : `<button data-i="${i}" class="${it.danger ? "danger" : ""}">${it.icon ? ic(it.icon, 14) : ""}${esc(it.label)}</button>`)).join("");
    document.body.appendChild(el);
    el.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    el.style.top = `${r.bottom + 6}px`;
    el.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
    el.hidden = true;
    window.SwarmMotion?.present(el, true, "pop");
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-i]");
      if (!b) return;
      closeMenu();
      items[+b.dataset.i].run();
    });
    setTimeout(() => document.addEventListener("click", closeMenu, { once: true }), 0);
  }
  const closeMenu = () => {
    for (const m of document.querySelectorAll('.menu:not([data-motion-open="0"])')) {
      window.SwarmMotion?.present(m, false, "pop", { remove: true });
    }
  };
  const rbtn = (icon, label, act, on) => `<button class="rbtn${on ? " on" : ""}" aria-label="${esc(label)}" title="${esc(label)}" data-act="${act}">${ic(icon, 16)}</button>`;
  const empty = (title, sub) => `<div class="empty"><span class="big">${esc(title)}</span>${sub ? `<span>${esc(sub)}</span>` : ""}</div>`;
  // Page transitions (DESIGN.md): the spinner shows only after --t-wait, and what replaces it fades in.
  const LOADING = `<div class="empty waits">`;
  const loading = () => `${LOADING}<div class="spinner"></div></div>`;
  function put(el, html) {
    const was = !!el.firstElementChild && el.firstElementChild.classList.contains("waits");
    const is = html.startsWith(LOADING);
    if (was && is) return false; // still loading: the spinner's wait is not started again
    keepFocus(() => { el.innerHTML = html; });
    if (was) {
      window.SwarmMotion?.swap(el);
      return true;
    }
    return false;
  }

  function pushDetail(title) {
    if (!S.narrow) return;
    S.pushed = true;
    document.body.classList.add("pushed");
    detailEl.querySelector(".scroll")?.scrollTo(0, 0);
    post({ op: "detail", title });
  }
  function popDetail() {
    S.pushed = false;
    document.body.classList.remove("pushed");
    post({ op: "detail", title: null });
  }

  // ---- Render: Memory ---------------------------------------------------------------------------
  // Wide windows: the day strip as a card across the top (#top), the tree a card on the left
  // (#list), what is picked a card on the right (#detail). Narrow: strip and tree in one grouped
  // column; a file or the changes push in.
  const MARK = {
    agentix: '<path d="M19 4.5 4.5 9.6l6 2.9 2.9 6Z" fill="#fff" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>',
    gemini: '<path d="M12 3.5 13.8 10 20.5 12l-6.7 2L12 20.5 10.2 14 3.5 12l6.7-2Z" fill="none" stroke="#fff" stroke-width="2.4" stroke-linejoin="round"/>',
    claude: '<path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6 6 18" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/>',
    codex: '<path d="M5.5 8 10.5 12 5.5 16M12.5 16h6" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
  };
  const instrIcon = (k) => `<span class="imark ${k}"><svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24">${MARK[k]}</svg></span>`;
  function ruleIcon(r) {
    const eng = (r && r.engines) || [];
    if (eng.length >= 2) return instrIcon("agentix");
    if (eng.includes("gemini")) return instrIcon("gemini");
    if (eng.includes("claude")) return instrIcon("claude");
    if (eng.includes("codex")) return instrIcon("codex");
    return docIcon();
  }
  function engineChipsHtml(r) {
    const eng = (r && r.engines) || [];
    const pills = [];
    if (eng.includes("claude")) pills.push(`<span class="chip claude">Claude</span>`);
    if (eng.includes("codex")) pills.push(`<span class="chip codex">Codex</span>`);
    if (eng.includes("gemini")) pills.push(`<span class="chip gemini">Gemini</span>`);
    if (r && r.editable === false) pills.push(`<span class="chip grey">Read-only</span>`);
    if (r && r.trigger && r.trigger !== "always_on") pills.push(`<span class="chip grey">${esc(r.trigger)}</span>`);
    return pills.join("");
  }
  const FOLDER_ICON = '<svg aria-hidden="true" class="fold" width="18" height="14" viewBox="0 0 30 24"><path d="M2 5a3 3 0 0 1 3-3h6.5l2.5 3h11a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z" fill="#5ac8fa"/><path d="M2 9h26v11a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z" fill="#32ade6"/></svg>';
  const docIcon = () => ic("doc", S.narrow ? 18 : 15, "var(--ink3)", 1.6);
  const chevRow = () => ic("chev", 13, "var(--chev)", 2.2).replace("<svg", '<svg class="chev"');
  const badge = (c) => (c && c.n + c.c ? `<span class="bdg num">${c.n ? `<b class="add">+${c.n}</b>` : ""}${c.c ? `<b class="chg">~${c.c}</b>` : ""}</span>` : "");
  const tokens = (bytes) => `<span class="v num">${kfmt(tokensOf(bytes))}</span>`;

  function stripHtml() {
    const days = S.tl.days;
    const max = Math.max(1, ...days.map((d) => Math.max(d.added, d.changed)));
    const H = S.narrow ? 24 : 22;
    const bar = (n, cls) => `<i class="${cls}" style="height:${n ? Math.max(3, Math.round((n / max) * H)) : 0}px"></i>`;
    const span = S.range[0] !== S.range[1];
    return days.map((d) => {
      const on = inRange(d.day), a = d.day === S.range[0], b = d.day === S.range[1];
      const dt = keyDate(d.day);
      const wd = dt.getUTCDate() === 1 ? MON[dt.getUTCMonth()] : WD[dt.getUTCDay()];
      const act = d.added + d.changed ? bar(d.added, "n") + bar(d.changed, "c") : '<i class="z"></i>';
      const cap = on && span ? `<span class="cap${a ? " f" : ""}${b ? " l" : ""}"></span>` : "";
      const label = `${dayName(d.day)}, ${d.added} new, ${d.changed} changed`;
      return `<div class="tday${on ? " on" : ""}${a || b ? " end" : ""}" data-day="${d.day}" role="button" aria-label="${esc(label)}"><span class="wd">${wd}</span><span class="num">${cap}<b>${dt.getUTCDate()}</b></span><span class="act">${act}</span></div>`;
    }).join("");
  }
  function timelineCard() {
    const items = rangeItems();
    const n = items.filter(isNew).length, c = items.length - n;
    const delta = tokensOf(sizeDelta());
    const sub = `<span class="add">${n} new</span>, <span class="chg">${c} changed</span>, ${delta < 0 ? "−" : "+"}${kfmt(Math.abs(delta))} tokens`;
    return `<div class="mcard tl"><div class="tl-head"><div class="tl-l"><div class="tl-title">${esc(rangeName(S.range))}</div><div class="tl-sub num">${sub}</div></div><div class="tl-r"><div class="tl-size num">${kfmt(tokensOf(libraryBytes()))} <small>tokens</small></div><div class="tl-sub num">${S.files.length} files</div></div></div><div class="dstrip" id="dstrip">${stripHtml()}</div></div>`;
  }

  function sidecarSummary() {
    const st = S.status;
    if (!st) return { dot: "quiet", label: "", bad: false, dreaming: false };
    const r = st.runner || {};
    const pending = (st.inbox && st.inbox.pending) || 0;
    const failing = (r.failing && r.failing.length) || 0;
    const dreaming = !!(r.dream && r.dream.running) || st.dream_requested > 0;
    if (st.stale) return { dot: "bad", label: pending ? `${pending} queued` : "Offline", bad: true, dreaming: false };
    if (failing || pending >= 20) return { dot: "bad", label: pending ? `${pending} stuck` : "Error", bad: true, dreaming };
    if (dreaming) return { dot: "ok", label: "Dreaming", bad: false, dreaming: true };
    return { dot: "ok", label: agoShort(r.last_pass_at), bad: false, dreaming: false };
  }

  function treeRows() {
    const by = countsByPath(rangeItems());
    const q = S.query.trim().toLowerCase();
    const match = (f) => !q || f.path.toLowerCase().includes(q) || f.content.toLowerCase().includes(q);
    const sel = (v) => (S.pick === v && !S.narrow ? " on" : "");
    const row = (act, v, icon, name, right, lvl, twisty) =>
      `<div class="frow${sel(v)}${lvl ? " kid" : ""}" data-act="${act}" data-v="${esc(v)}">${twisty == null ? '<span class="tw"></span>' : `<span class="tw">${ic(twisty ? "chevd" : "chev", 10, "var(--ink4)", 2.6)}</span>`}${icon}<span class="n">${esc(name)}</span>${right}${act === "folder" ? '<span class="chev-pad"></span>' : chevRow()}</div>`;
    const all = S.tl ? rangeItems() : [];
    const total = { n: all.filter(isNew).length, c: all.length - all.filter(isNew).length };
    let html = q ? "" : row("pick", CHANGES, `<span class="ti">${ic("clock", S.narrow ? 18 : 15, "var(--blue)", 1.8)}</span>`, "Changes", badge(total), 0, null);
    if (!q || "sidecar dream".includes(q)) {
      const sc = sidecarSummary();
      const scIcon = `<span class="imark sidecar${sc.bad ? " bad" : ""}"><span class="dot ${sc.dot}"></span></span>`;
      const scRight = sc.dreaming
        ? `<span class="v"><span class="spinner sm"></span></span>`
        : sc.label ? `<span class="v num${sc.bad ? " bad" : ""}">${esc(sc.label)}</span>` : "";
      html += row("pick", SIDECAR, scIcon, "Sidecar", scRight, 0, null);
    }
    const matchedRules = S.rules.filter((r) => {
      const it = S.instr[r.key] || {};
      const text = it.draft ?? it.text ?? "";
      if (!q) return true;
      return `${r.title} ${r.path} ${(r.mounts || []).join(" ")} ${(r.engines || []).join(" ")} ${text}`.toLowerCase().includes(q);
    });
    if (!q || matchedRules.length || S.newRule || S.instrError) {
      html += `<div class="tree-sec"><span>Rules</span><button class="tree-add" data-act="new-rule" aria-label="New Rule">${ic("plus", 12, "currentColor", 2.2)}</button></div>`;
      if (S.newRule) {
        const eng = S.newRule.engines || ["claude", "codex", "gemini"];
        const mode = eng.length >= 2 ? "all" : eng[0];
        const seg = (id, label) => `<button class="seg${mode === id ? " on" : ""}" data-act="rule-eng" data-v="${id}">${label}</button>`;
        html += `<div class="newrule"><input id="newrule" placeholder="rule-name.md" value="${esc(S.newRule.name || "")}" autocapitalize="off" autocomplete="off" spellcheck="false"><div class="newrule-bar"><div class="newrule-eng">${seg("all", "All")}${seg("gemini", "Gemini")}${seg("claude", "Claude")}${seg("codex", "Codex")}</div><button class="pbtn small primary" data-act="create-rule">Create</button><button class="pbtn small" data-act="cancel-new-rule">Cancel</button></div></div>`;
      }
      if (S.instrError && !matchedRules.length) {
        html += `<div class="frow"><span class="n err">${esc(S.instrError)}</span></div>`;
      }
      for (const r of matchedRules) {
        const it = S.instr[r.key] || {};
        const text = it.draft ?? it.text ?? "";
        html += row("pick", r.key, ruleIcon(r), r.title, it.error ? "" : tokens(utf8(text)), 0, null);
      }
    }
    const fileRow = (f, lvl) => row("pick", f.path, docIcon(), prettyName(f.path), badge(by.get(f.path)) || tokens(utf8(f.content)), lvl, null);
    const top = S.files.filter((f) => !f.path.includes("/") && match(f));
    const first = ["profile.md", "preferences.md"];
    top.sort((a, b) => ((first.indexOf(a.path) + 1 || 9) - (first.indexOf(b.path) + 1 || 9)) || a.path.localeCompare(b.path));
    const folders = new Map();
    for (const f of S.files) if (f.path.includes("/") && match(f)) {
      const k = f.path.slice(0, f.path.indexOf("/"));
      if (!folders.has(k)) folders.set(k, []);
      folders.get(k).push(f);
    }
    if (top.length || folders.size) html += `<div class="tree-sec"><span>Memory</span></div>`;
    html += top.map((f) => fileRow(f, 0)).join("");
    for (const [k, list] of [...folders.entries()].sort()) {
      const open = !!q || S.open.has(k);
      const sum = { n: 0, c: 0 };
      for (const f of list) { const c = by.get(f.path); if (c) { sum.n += c.n; sum.c += c.c; } }
      html += row("folder", k, FOLDER_ICON, prettyName(k), badge(sum) || tokens(list.reduce((n, f) => n + utf8(f.content), 0)), 0, open);
      if (open) html += list.map((f) => fileRow(f, 1)).join("");
    }
    return html || `<div class="empty" style="padding:40px 0">No Files</div>`;
  }
  function treeHtml() {
    const search = S.searching ? `<label class="search">${ic("search", 14)}<input id="q" type="search" placeholder="Search ${S.files.length} files" value="${esc(S.query)}" autocomplete="off" autocapitalize="off" spellcheck="false"></label>` : "";
    const newRow = S.newFile != null ? `<div class="newrow"><input id="newfile" placeholder="topics/name.md" value="${esc(S.newFile)}" autocapitalize="off" autocomplete="off" spellcheck="false"><button class="pbtn small primary" data-act="create-file">Create</button><button class="pbtn small" data-act="cancel-new">Cancel</button></div>` : "";
    return `${search}${newRow}<div class="tree grp">${treeRows()}</div>`;
  }
  function renderMemoryList() {
    if (!S.tl || !S.files) return S.memError ? empty("Wiki Unavailable", S.memError) : loading();
    if (S.narrow) return `<div class="list-inner">${timelineCard()}<div class="group-h">Files</div>${treeHtml()}</div>`;
    return `<div class="list-inner tree-card">${treeHtml()}</div>`;
  }

  // Word-level diff of an edited entry: removed words struck, added ones marked.
  const words = (s) => s.match(/[A-Za-z0-9_.\-\/]+|\s+|./gu) || [];
  function wordDiff(a, b) {
    const A = words(a), B = words(b), n = A.length, m = B.length;
    if (!a || n * m > 250000) return esc(b);
    const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0, out = "", del = "", ins = "";
    const flush = () => {
      if (del.trim()) out += `<del>${esc(del)}</del>`;
      if (ins.trim()) out += `<ins>${esc(ins)}</ins>`; else out += esc(ins);
      del = ""; ins = "";
    };
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) { flush(); out += esc(B[j]); i++; j++; }
      else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) del += A[i++];
      else ins += B[j++];
    }
    flush();
    return out;
  }
  const dtag = (cls, verb, k) => `<span class="dtag ${cls}">${verb ? verb + " " : ""}${esc(dayName(k))}</span>`;
  function itemRow(it) {
    const row = (cls, body, tag) => `<div class="ent ${cls}"><span class="t sel-text">${body}</span>${tag}</div>`;
    switch (it.kind) {
      case "new": return row("new", esc(it.text), dtag("add", "Added", it.day));
      case "edit": return row("chg", wordDiff(it.old || "", it.text), dtag("chg", "Changed", it.day));
      case "gone": return it.text === "File deleted" ? row("chg", "File deleted", dtag("chg", "", it.day)) : row("chg", `<del>${esc(it.text)}</del>`, dtag("chg", "Removed", it.day));
      case "file": return row("new", esc(it.text || "New file"), dtag("add", "Created", it.day));
      case "rewrite": return row("chg", `Rewritten, ${it.add} entries in, ${it.rem} out`, dtag("chg", "", it.day));
      default: return row("chg", `${esc(it.text)} <span class="dim">(${it.files} files)</span>`, dtag("chg", "", it.day));
    }
  }
  function changesHtml() {
    const items = rangeItems();
    const groups = new Map();
    for (const it of items) { if (!groups.has(it.path)) groups.set(it.path, []); groups.get(it.path).push(it); }
    const n = items.filter(isNew).length, c = items.length - n;
    const files = [...groups.keys()].filter(Boolean).length;
    const body = [...groups.entries()].map(([p, list]) => {
      const head = !p ? `<div class="sec-h">Whole library</div>` : fileAt(p)
        ? `<button class="sec-h file" data-act="pick" data-v="${esc(p)}">${docIcon()}<span>${esc(prettyName(p))}</span><span class="dim">${esc(p.includes("/") ? prettyName(p.split("/")[0]) : "")}</span></button>`
        : `<div class="sec-h">${docIcon()}<span>${esc(prettyName(p))}</span></div>`;
      return `${head}<div class="box ents">${list.map(itemRow).join("")}</div>`;
    }).join("");
    return `<div class="scroll"><div class="pane-body"><div class="c-head"><div class="c-title">${esc(rangeName(S.range))}</div><div class="c-sub num">${n} new, ${c} changed in ${files} ${files === 1 ? "file" : "files"}</div></div>${body || `<div class="empty" style="padding:60px 0">No Changes</div>`}</div></div>`;
  }

  // ---- Single-layer CodeMirror 6 Markdown source editor (shared by Wiki files & Instructions) ---
  const CM = window.WikiCM;
  const refreshDecoEffect = CM ? CM.StateEffect.define() : null;
  const lineDecos = new Map();
  const lineDeco = (cls) => {
    let d = lineDecos.get(cls);
    if (!d) { d = CM.Decoration.line({ class: cls }); lineDecos.set(cls, d); }
    return d;
  };
  const MARK_MK = CM ? CM.Decoration.mark({ class: "tok-mk" }) : null;
  const MARK_FMK = CM ? CM.Decoration.mark({ class: "tok-fmk" }) : null;
  const MARK_H = CM ? CM.Decoration.mark({ class: "tok-h" }) : null;
  const MARK_CODE = CM ? CM.Decoration.mark({ class: "tok-code" }) : null;
  const MARK_WLINK = CM ? CM.Decoration.mark({ class: "tok-wlink" }) : null;
  const MARK_STATED = CM ? CM.Decoration.mark({ class: "tok-stated" }) : null;
  const MARK_OBS = CM ? CM.Decoration.mark({ class: "tok-obs" }) : null;
  const MARK_INF = CM ? CM.Decoration.mark({ class: "tok-inf" }) : null;
  const MARK_DATE = CM ? CM.Decoration.mark({ class: "tok-date" }) : null;

  let editor = null; // { kind: "file" | "instr", key, id, view, host, linksSig, refresh }

  function slugOf(path) { return path.replace(/^.*\//, "").replace(/\.md$/, ""); }
  function resolveSlug(slug) {
    const lower = String(slug || "").toLowerCase();
    return (S.files || []).find((f) => slugOf(f.path).toLowerCase() === lower || (frontmatter(f.content).fields.name || "").toLowerCase() === lower) || null;
  }
  function outgoingLinks(text) {
    const out = [], re = /\[\[([^\]]+)\]\]/g;
    let m;
    while ((m = re.exec(text || ""))) if (!out.includes(m[1])) out.push(m[1]);
    return out;
  }
  function backlinksOf(path) {
    const slug = slugOf(path);
    const needle = `[[${slug}]]`;
    return (S.files || []).filter((f) => f.path !== path && f.content.includes(needle));
  }
  function addInlineMarks(ranges, base, str) {
    const codeSpans = [];
    let m;
    const codeRe = /`([^`]+)`/g;
    while ((m = codeRe.exec(str))) {
      const s = m.index, e = s + m[0].length;
      codeSpans.push([s, e]);
      ranges.push(MARK_MK.range(base + s, base + s + 1));
      ranges.push(MARK_CODE.range(base + s + 1, base + e - 1));
      ranges.push(MARK_MK.range(base + e - 1, base + e));
    }
    const inCode = (s, e) => codeSpans.some(([a, b]) => s < b && e > a);
    const linkRe = /\[\[([^\]]+)\]\]/g;
    while ((m = linkRe.exec(str))) {
      const s = m.index, e = s + m[0].length;
      if (inCode(s, e)) continue;
      ranges.push(MARK_MK.range(base + s, base + s + 2));
      ranges.push(MARK_WLINK.range(base + s + 2, base + e - 2));
      ranges.push(MARK_MK.range(base + e - 2, base + e));
    }
    const tagRe = /\[(stated|observed|inferred)\]/g;
    while ((m = tagRe.exec(str))) {
      const s = m.index, e = s + m[0].length;
      if (inCode(s, e)) continue;
      ranges.push((m[1] === "stated" ? MARK_STATED : m[1] === "observed" ? MARK_OBS : MARK_INF).range(base + s, base + e));
    }
    const dateRe = /（20\d{2}[^）]*）|\(20\d{2}[^)]*\)/g;
    while ((m = dateRe.exec(str))) {
      const s = m.index, e = s + m[0].length;
      if (inCode(s, e)) continue;
      ranges.push(MARK_DATE.range(base + s, base + e));
    }
  }
  function buildWikiDecorations(view, opts) {
    const doc = view.state.doc;
    let fmEnd = 0;
    if (opts.frontmatter && doc.lines >= 1 && doc.line(1).text === "---") {
      fmEnd = doc.lines;
      for (let i = 2; i <= doc.lines; i++) {
        if (doc.line(i).text === "---") { fmEnd = i; break; }
      }
    }
    const f = opts.kind === "file" ? fileAt(opts.key) : null;
    const bornMap = f ? S.born[f.path] : null;
    const edited = f ? new Set(rangeItems().filter((it) => it.path === f.path && it.kind === "edit").map((it) => it.text)) : null;
    const ranges = [];
    const seen = new Set();
    for (const { from, to } of view.visibleRanges) {
      let pos = from;
      while (pos <= to) {
        const line = doc.lineAt(pos);
        if (!seen.has(line.number)) {
          seen.add(line.number);
          const text = line.text;
          const isFm = fmEnd > 0 && line.number <= fmEnd;
          let cls = "mline";
          if (f && isEntry(text)) {
            if (edited.has(entryText(text))) cls += " ln-chg";
            else {
              const born = bornMap && bornMap.get(text);
              if (born && inRange(born)) cls += " ln-new";
            }
          }
          if (isFm) cls += " ln-fm";
          ranges.push(lineDeco(cls).range(line.from));
          if (isFm) {
            if (line.number === 1 || (line.number === fmEnd && text === "---")) {
              if (line.from < line.to) ranges.push(MARK_MK.range(line.from, line.to));
            } else {
              const fm = /^([\w-]+:)/.exec(text);
              if (fm) ranges.push(MARK_FMK.range(line.from, line.from + fm[1].length));
            }
          } else {
            const hm = /^(#{1,6}\s+)(.*)$/.exec(text);
            if (hm) {
              ranges.push(MARK_MK.range(line.from, line.from + hm[1].length));
              if (hm[2].length) {
                const start = line.from + hm[1].length;
                ranges.push(MARK_H.range(start, line.to));
                addInlineMarks(ranges, start, hm[2]);
              }
            } else {
              const bm = /^(\s*[-*]\s+)(.*)$/.exec(text);
              if (bm) {
                ranges.push(MARK_MK.range(line.from, line.from + bm[1].length));
                if (bm[2].length) addInlineMarks(ranges, line.from + bm[1].length, bm[2]);
              } else if (text.length) {
                addInlineMarks(ranges, line.from, text);
              }
            }
          }
        }
        if (line.to >= to) break;
        pos = line.to + 1;
      }
    }
    return CM.Decoration.set(ranges, true);
  }
  function wikiHighlighter(opts) {
    return CM.ViewPlugin.fromClass(class {
      constructor(view) { this.decorations = buildWikiDecorations(view, opts); }
      update(u) {
        if (u.docChanged || u.viewportChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshDecoEffect)))) {
          this.decorations = buildWikiDecorations(u.view, opts);
        }
      }
    }, { decorations: (v) => v.decorations });
  }
  function saveEditorNow() {
    if (!editor) return false;
    if (editor.kind === "file") {
      clearTimeout(fileSaveTimers[editor.key]);
      saveFileDraft(editor.key);
      return true;
    }
    clearTimeout(saveTimers[editor.key]);
    saveInstr(editor.key);
    return true;
  }
  function destroyEditor() {
    if (!editor) return;
    editor.view.destroy();
    editor = null;
  }
  function focusEditor(toEnd) {
    if (!editor) return;
    const view = editor.view;
    if (toEnd) view.dispatch({ selection: { anchor: view.state.doc.length } });
    view.focus();
  }
  function currentEditorSpec() {
    if (S.page !== "memory" || !S.tl || !S.files) return null;
    const r = ruleOf(S.pick);
    if (r) {
      const x = S.instr[S.pick];
      if (!x || x.error) return null;
      return { kind: "instr", key: S.pick, id: "instrtext", label: r.title, text: x.draft ?? x.text, frontmatter: true, readOnly: x.editable === false };
    }
    if (S.pick && S.pick !== CHANGES && S.pick !== SIDECAR) {
      const f = fileAt(S.pick);
      if (!f) return null;
      const d = fileDraft(f.path);
      return { kind: "file", key: f.path, id: "mdtext", label: prettyName(f.path), text: d.text ?? f.content, frontmatter: true, readOnly: false };
    }
    return null;
  }
  function mountEditorIfNeeded() {
    const spec = currentEditorSpec();
    if (!spec || !CM) return;
    const host = $("#mdhost");
    if (!host) return;
    const state = CM.EditorState.create({
      doc: spec.text || "",
      extensions: [
        CM.EditorView.lineWrapping,
        ...(spec.readOnly ? [CM.EditorState.readOnly.of(true)] : []),
        CM.EditorView.theme({ "&.cm-focused": { outline: "none" } }),
        CM.EditorView.contentAttributes.of({
          id: spec.id,
          "data-v": spec.key,
          "aria-label": spec.label,
          spellcheck: "false",
          autocapitalize: "off",
          autocorrect: "off",
        }),
        CM.Prec.highest(CM.keymap.of([
          { key: "Mod-s", run: () => saveEditorNow() },
        ])),
        CM.history(),
        CM.keymap.of([...CM.historyKeymap, ...CM.defaultKeymap]),
        wikiHighlighter(spec),
        CM.EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          if (u.transactions.every((tr) => tr.isUserEvent("external.sync"))) return;
          const next = u.state.doc.toString();
          if (spec.kind === "file") {
            scheduleFileSave(spec.key, next);
            const sig = outgoingLinks(next).join("\0");
            if (editor && editor.linksSig !== sig) {
              editor.linksSig = sig;
              const slot = $("#mdlinks-slot");
              if (slot) slot.innerHTML = linksBarHtml(next);
            }
          } else {
            scheduleSave(spec.key, next);
          }
        }),
      ],
    });
    const view = new CM.EditorView({ state, parent: host });
    Object.defineProperty(view.contentDOM, "value", { get: () => view.state.doc.toString(), configurable: true });
    editor = {
      kind: spec.kind,
      key: spec.key,
      id: spec.id,
      view,
      host,
      linksSig: spec.kind === "file" ? outgoingLinks(spec.text).join("\0") : "",
      refresh() { view.dispatch({ effects: refreshDecoEffect.of(null) }); },
    };
  }
  function syncActiveEditor() {
    const spec = currentEditorSpec();
    if (!spec || !editor || editor.kind !== spec.kind || editor.key !== spec.key || !detailEl.contains(editor.host)) return false;
    const view = editor.view;
    const cur = view.state.doc.toString();
    const desired = spec.text || "";
    if (cur !== desired) {
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: desired },
        annotations: [CM.Transaction.userEvent.of("external.sync"), CM.Transaction.addToHistory.of(false)],
      });
    }
    editor.refresh();
    if (spec.kind === "file") {
      const sig = outgoingLinks(desired).join("\0");
      if (editor.linksSig !== sig) {
        editor.linksSig = sig;
        const slot = $("#mdlinks-slot");
        if (slot) slot.innerHTML = linksBarHtml(desired);
      }
      updateFileFoot(spec.key);
    } else {
      updateFoot();
    }
    lastDetailKey = detailKey();
    return true;
  }
  function linksBarHtml(text) {
    const links = outgoingLinks(text);
    if (!links.length) return "";
    return `<div class="md-links"><span class="lbl">Links</span>${links.map((slug) => {
      const target = resolveSlug(slug);
      return target
        ? `<button class="wchip" data-act="pick" data-v="${esc(target.path)}">${esc(slug)}</button>`
        : `<span class="wchip missing">${esc(slug)}</span>`;
    }).join("")}</div>`;
  }
  function fileFootState(path) {
    const f = fileAt(path);
    if (!f) return "";
    const d = fileDraft(path);
    const text = d.text ?? f.content;
    const st = d.state;
    if (st === "editing") return "Edited";
    if (st === "saving") return "Saving…";
    if (st.startsWith("error:")) return `<span class="err">${esc(st.slice(6))}</span><button class="pbtn small" data-act="file-revert">Revert</button>`;
    return `${ic("check", 12, "var(--green)", 2.4)}${st === "saved" ? "Saved" : "Loaded"} ${kfmt(tokensOf(utf8(text)))} tokens`;
  }
  function updateFileFoot(path) { const el = $("#filesavestate"); if (el && S.pick === path) el.innerHTML = fileFootState(path); }
  function fileHtml() {
    const f = fileAt(S.pick);
    if (!f) return empty("File Deleted");
    const d = fileDraft(f.path);
    const text = d.text ?? f.content;
    const btns = `<div class="c-btns">${rbtn("more", "More", "file-more")}</div>`;
    const head = `<div class="c-head instr-head"><div class="c-title">${esc(prettyName(f.path))}</div></div>`;
    const backlinks = backlinksOf(f.path);
    const backBtn = backlinks.length ? `<button class="wchip back num" data-act="backlinks">${backlinks.length} ${backlinks.length === 1 ? "backlink" : "backlinks"}</button>` : "";
    return `<div class="c-top">${btns}</div>${head}
<div class="mdedit" id="mdhost"></div>
<div id="mdlinks-slot">${linksBarHtml(text)}</div>
<div class="pane-foot"><span class="mono">${esc(f.path)}</span><span class="foot-r">${backBtn}<span id="filesavestate" class="num">${fileFootState(f.path)}</span></span></div>`;
  }

  function sidecarHtml() {
    if (!S.status) return S.statusError ? empty("Sidecar Unavailable", S.statusError) : loading();
    const st = S.status;
    const r = st.runner || {};
    const inbox = st.inbox || { pending: 0, oldest_at: null, sessions: [] };
    const dream = r.dream || {};
    const cad = r.cadence || { every_n: 5, idle_s: 120, dream_hours: 168, dream_sessions: 5, auto_dream: true };
    const counts = r.counts_24h || { fed: 0, skipped: 0, writes: 0, errors: 0 };
    const failing = r.failing || [];
    const sc = sidecarSummary();
    const isDreaming = !!dream.running || st.dream_requested > 0 || S.dreamTriggering;
    const stateWord = st.stale ? "Offline" : sc.bad ? `Stuck, ${inbox.pending} queued` : isDreaming ? "Dreaming" : "Running";
    const whenText = st.stale
      ? (st.reported_at ? `Last seen ${agoShort(st.reported_at / 1000)}` : "No heartbeat")
      : (r.last_pass_at ? `Last pass ${agoShort(r.last_pass_at)}` : "Waiting for turns");
    const stripArr = Array.isArray(r.strip) && r.strip.length === 48 ? r.strip : Array(48).fill(0);
    const strip = `<div class="strip" aria-label="Sidecar activity in the last 24 hours">${stripArr.map((v) => `<span class="${v === 2 ? "bad" : v === 1 ? "" : "none"}"></span>`).join("")}</div>`;
    const errText = (r.last_error && r.last_error.detail) ? `${r.last_error.session || "runner"} ${short(r.last_error.at)}: ${r.last_error.detail}` : "";
    const errBox = (sc.bad || counts.errors > 0) && errText ? `<div class="sc-err sel-text">${esc(errText)}</div>` : "";
    const oldestWait = inbox.oldest_at ? `, oldest ${agoShort(inbox.oldest_at / 1000)}` : "";
    const pendingVal = inbox.pending ? `${inbox.pending}${oldestWait}` : "0";
    const h24 = `${counts.fed} fed, ${counts.skipped} skipped, ${counts.writes} writes${counts.errors ? `, ${counts.errors} errors` : ""}`;
    const idleMin = Math.round((cad.idle_s || 120) / 60);
    const dreamDays = Math.round((cad.dream_hours || 168) / 24);
    const dreamLast = dream.last_at ? `${short(dream.last_at)}${dream.last_secs ? `, ${durShort(dream.last_secs)}` : ""}` : "Never";
    const dreamNext = dream.next_due_at ? `${md(toDate(dream.next_due_at))}, ${dream.reviewed_since || 0} of ${cad.dream_sessions || 5} sessions` : `${dream.reviewed_since || 0} of ${cad.dream_sessions || 5} sessions`;
    const recent = (r.recent || []).slice(0, 20);
    const recentRows = recent.length
      ? recent.map((e) => {
        const cls = e.outcome === "wrote" ? "wrote" : e.outcome === "skipped" ? "skip" : e.outcome === "error" ? "err" : "";
        const label = e.detail || (e.outcome === "skipped" ? "Skipped" : "Nothing to save");
        return `<div class="sc-pass"><span class="tm num">${esc(short(e.at))}</span><span class="sid">${esc(e.session || "")}</span><span class="out ${cls} sel-text">${esc(label)}</span></div>`;
      }).join("")
      : `<div class="tnote">No passes recorded yet</div>`;
    const sub = [r.host, r.model].filter(Boolean).join(", ");
    return `<div class="scroll"><div class="sc-body">
      <div class="sc-head">
        <div class="c-head" style="padding-right:0"><div class="c-title">Sidecar</div>${sub ? `<div class="c-sub">${esc(sub)}</div>` : ""}</div>
        <button class="pbtn small" data-act="run-dream" ${isDreaming ? "disabled" : ""}>${isDreaming ? `<span class="spinner sm"></span>Dreaming` : "Run Dream"}</button>
      </div>
      <div class="tcard">
        <div class="st-l1"><span class="dot ${sc.dot}"></span><b class="${sc.bad ? "bad" : ""}">${esc(stateWord)}</b><span class="st-when num">${esc(whenText)}</span></div>
        ${strip}${errBox}
      </div>
      <div class="tcard">
        <div class="tcard-h"><b>Inbox and Cadence</b><span>Every ${cad.every_n || 5} turns or ${idleMin}m idle</span></div>
        <div class="kv"><span class="k">Pending turns</span><span class="v num${sc.bad ? " bad" : ""}">${esc(pendingVal)}</span></div>
        <div class="kv"><span class="k">Last 24 hours</span><span class="v num">${esc(h24)}</span></div>
        ${failing.length ? `<div class="kv"><span class="k">Backing off</span><span class="v num bad">${failing.map((f) => `${esc(f.session)} (${f.failures})`).join(", ")}</span></div>` : ""}
      </div>
      <div class="tcard">
        <div class="tcard-h"><b>Weekly Consolidation</b><span>${cad.auto_dream ? `Auto every ${dreamDays} days` : "Manual"}</span></div>
        <div class="kv"><span class="k">Last run</span><span class="v num">${esc(dreamLast)}</span></div>
        <div class="kv"><span class="k">Next due</span><span class="v num">${esc(dreamNext)}</span></div>
        ${dream.last_status && dream.last_status !== "ok" ? `<div class="sc-err sel-text">${esc(dream.last_status)}</div>` : ""}
        ${dream.last_summary ? `<div class="sc-sum sel-text">${esc(dream.last_summary)}</div>` : ""}
      </div>
      <div class="tcard">
        <div class="tcard-h"><b>Recent Passes</b><span>Last 24 hours</span></div>
        ${recentRows}
      </div>
    </div></div>`;
  }

  function footState() {
    const x = S.instr[S.pick];
    if (!x) return "";
    const bytes = utf8(x.draft ?? x.text);
    const sizeText = x.max ? `${kfmt(tokensOf(bytes))} tokens, ${(bytes / 1000).toFixed(1)} / ${Math.round(x.max / 1000)} KB` : `${kfmt(tokensOf(bytes))} tokens`;
    if (x.editable === false) return `Read-only, ${sizeText}`;
    const st = x.state;
    if (st === "editing") return "Edited";
    if (st === "saving") return "Saving…";
    if (st.startsWith("error:")) return `<span class="err">${esc(st.slice(6))}</span><button class="pbtn small" data-act="instr-revert">Revert</button>`;
    return `${ic("check", 12, "var(--green)", 2.4)}${st === "saved" ? "Saved" : "Loaded"} ${sizeText}`;
  }
  function updateFoot() { const el = $("#savestate"); if (el) el.innerHTML = footState(); }
  function instrHtml(key) {
    const meta = ruleOf(key), x = S.instr[key];
    if (!meta || !x) return loading();
    const btns = `<div class="c-btns">${rbtn("more", "More", "rule-more")}</div>`;
    const head = `<div class="c-head instr-head"><div class="c-title">${esc(meta.title)}</div><div class="rule-meta"><div class="chips">${engineChipsHtml(meta)}</div></div></div>`;
    if (x.error) return `<div class="c-top">${btns}</div>${head}${empty("Rules Unavailable", x.error)}`;
    return `<div class="c-top">${btns}</div>${head}
<div class="mdedit" id="mdhost"></div>
<div class="pane-foot"><span class="mono">${esc(meta.path)}</span><span id="savestate" class="num">${footState()}</span></div>`;
  }
  function renderMemoryDetail() {
    if (!S.tl || !S.files) return S.narrow ? "" : S.memError ? "" : loading();
    if (S.pick === SIDECAR) return sidecarHtml();
    if (ruleOf(S.pick)) return instrHtml(S.pick);
    if (S.pick && S.pick !== CHANGES) return fileHtml();
    return changesHtml();
  }

  // ---- Render: Tools ----------------------------------------------------------------------------
  // Tiles, two across on the phone and as many as fit on wider windows, each with its switch; the
  // detail is a card beside them (wide) or pushed (narrow). the user picked the tiles (C), 2026-12-03.
  const iconSrc = {};
  const iconLoads = {};
  function appIcon(p, size) {
    // Prefer the plugin's MCP server name (e.g. "health", "infra") so plain hyphenated plugins like "ecom-mcp" are not truncated.
    const key = (p.server && /^[a-z0-9_-]+$/i.test(p.server) ? p.server : p.name).toLowerCase();
    const r = Math.round(size * 0.225);
    if (iconSrc[p.name] === "") return `<span class="appicon blank" style="width:${size}px;height:${size}px;border-radius:${r}px">${ic("puzzle", Math.round(size * 0.55), "#fff", 2)}</span>`;
    const src = iconSrc[p.name] || `plugins/${key}.png`;
    return `<img class="appicon" alt="" src="${esc(src)}" data-plugin="${esc(p.name)}" style="width:${size}px;height:${size}px;border-radius:${r}px">`;
  }
  // A plugin without a bundled icon: its own icon.png from the runner, fetched once for every <img>.
  function iconFallback(img) {
    const name = img.dataset.plugin;
    if (!name || img.dataset.tried) return;
    img.dataset.tried = "1";
    const p = pluginOf(name);
    if (!p || !p.icon) { iconSrc[name] = ""; patchPlugin(name); return; }
    iconLoads[name] = iconLoads[name] || api("GET", `${pluginPath(name)}/icon`, { as: "dataURL" });
    iconLoads[name].then((url) => {
      iconSrc[name] = url;
      document.querySelectorAll(`img[data-plugin="${CSS.escape(name)}"]`).forEach((el) => { el.dataset.tried = "1"; el.src = url; });
    }, () => { iconSrc[name] = ""; patchPlugin(name); });
  }
  function bindIcons() {
    for (const img of document.querySelectorAll("img[data-plugin]")) if (!img.onerror) img.onerror = () => iconFallback(img);
  }
  function errorShort(e) {
    if (!e) return "Failed";
    const m = /HTTP (\d{3})/.exec(e) || /\b(\d{3})\b/.exec(e);
    if (m) return `HTTP ${m[1]}`;
    if (/timed? ?out/i.test(e)) return "Timed out";
    return e.length > 24 ? e.slice(0, 22) + "…" : e;
  }
  const sw = (on, act, v) => `<span class="sw${on ? " on" : ""}" role="switch" aria-checked="${on}" aria-label="Enabled" data-act="${act}"${v ? ` data-v="${esc(v)}"` : ""}></span>`;
  // Runtime > Plugins: what each plugin did this week, every plugin in call order so
  // nothing is picked out for him; calls per day, the share that failed as a bar, and the last day's checks.
  // Switches live in Settings. A row opens its check and tools under it (wide) or pushes them (phone).
  const DAYS7 = 7;
  function sparkHtml(daily) {
    const d = (daily || []).slice(-DAYS7);
    if (!d.length) return "";
    const m = Math.max(1, ...d);
    return `<span class="spark" aria-hidden="true">${d.map((x) => `<i style="height:${x ? Math.max(2, Math.round(x / m * 16)) : 1}px"></i>`).join("")}</span>`;
  }
  // A failure share as a bar (doubled, so 50% fills it) and its figure.
  const failBar = (x) => `<span class="fbar"><i style="width:${Math.min(100, x * 200).toFixed(1)}%"></i></span><span class="fpct">${share(x)}</span>`;
  function checkStrip(p, n = 24) {
    const r = (p.recent || []).slice(-n);
    return `<span class="strip mini" aria-label="Checks">${Array.from({ length: n }, (_, i) => { const c = r[i - (n - r.length)]; return `<span class="${c === undefined ? "none" : c ? "" : "bad"}"></span>`; }).join("")}</span>`;
  }
  function pluginState(p) {
    if (!p.enabled) return "Off";
    if (!p.server) return "Local";
    if (S.checking.has(p.name)) return `<span class="spinner sm"></span>`;
    return (p.recent || []).length ? checkStrip(p) : "Not checked";
  }
  function pluginOrder() {
    const q = S.query.trim().toLowerCase();
    const list = (S.plugins || []).filter((p) => !q || `${p.display} ${p.name} ${(p.skills || []).map((s) => s.name).join(" ")}`.toLowerCase().includes(q));
    return [...list.filter((p) => p.enabled && p.server).sort((a, b) => (b.calls || 0) - (a.calls || 0)),
      ...list.filter((p) => p.enabled && !p.server), ...list.filter((p) => !p.enabled)];
  }
  function pluginRowWide(p) {
    const open = S.plugin === p.name;
    const calls = p.server ? (p.calls || 0) : null;
    const row = `<tr class="prow${open ? " open" : ""}${p.enabled ? "" : " off"}" data-act="plugin" data-v="${esc(p.name)}"><td><span class="pcell">${appIcon(p, 20)}<span class="pn">${esc(p.display)}</span></span></td><td>${calls != null ? `${sparkHtml(p.daily)}<span class="pcalls">${calls.toLocaleString("en")}</span>` : ""}</td><td>${calls ? failBar((p.fails || 0) / calls) : ""}</td><td class="pstate">${pluginState(p)}</td></tr>`;
    if (!open) return row;
    const d = Object.assign({}, p, S.details[p.name] || {});
    const body = S.details[p.name] ? `${statusCard(p, d)}${p.server ? toolsCard(d) : ""}${contentsCard(p)}` : `<div class="tnote waits"><span class="spinner sm"></span></div>`;
    return `${row}<tr class="pexp"><td colspan="4"><div class="pexp-in">${body}</div></td></tr>`;
  }
  function pluginRowNarrow(p) {
    const calls = p.server ? (p.calls || 0) : null;
    const sub = !p.enabled ? "Off" : calls == null ? "Local" : calls ? `${calls.toLocaleString("en")} ${calls === 1 ? "call" : "calls"}` : "No calls";
    return `<div class="erow tap" data-act="plugin" data-v="${esc(p.name)}">${appIcon(p, 29)}<div class="eb"><span class="en">${esc(p.display)}</span><span class="es">${sub}</span></div>${calls ? `<span class="pfail">${failBar((p.fails || 0) / calls)}</span>` : ""}${ic("chev", 13, "var(--ink4)", 2.4)}</div>`;
  }
  function renderPlugins() {
    if (!S.plugins) return S.plugError ? empty("Plugins Unavailable", S.plugError) : loading();
    const order = pluginOrder();
    const search = S.searching ? `<label class="search">${ic("search", 14)}<input id="q" type="search" placeholder="Search plugins" value="${esc(S.query)}" autocomplete="off" autocapitalize="off" spellcheck="false"></label>` : "";
    if (S.narrow) return `<div class="elist plugins">${search}${group("This Week", order.map(pluginRowNarrow).join(""))}</div>`;
    const table = `<table class="ptab"><thead><tr><th>Plugin</th><th>Calls this week</th><th>Failed</th><th>Checks</th></tr></thead><tbody>${order.map(pluginRowWide).join("")}</tbody></table>`;
    return `<div class="elist plugins">${search}<div class="ecard">${table}</div></div>`;
  }
  function commonPrefix(names) {
    if (names.length < 2) return "";
    let p = names[0];
    for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
    const cut = p.lastIndexOf("_");
    return cut > 0 ? p.slice(0, cut + 1) : "";
  }
  function toolsCard(d) {
    const tools = d.tools || [];
    const head = `<div class="tcard-h"><b>MCP Tools</b><span>Last 7 days</span></div>`;
    if (!tools.length) return `<div class="tcard">${head}<div class="tnote">No tools listed yet</div></div>`;
    const prefix = commonPrefix(tools.map((t) => t.name));
    if (S.narrow) {
      const rows = tools.map((t) => {
        const ok = t.calls ? Math.round(((t.calls - t.fails) / t.calls) * 100) : null;
        const sub = t.calls
          ? `${esc(`${ok}% OK`)}, p95 ${esc(secs(t.p95))}, ${esc(kfmt(t.tokens))} tokens`
          : (t.last ? "Not called in 7 days" : "Never called");
        return `<div class="trow${t.calls ? "" : " unused"}"><div class="tb"><span class="mono tn">${esc(t.name.slice(prefix.length))}</span><span class="ts num">${sub}</span></div><span class="tv num">${t.calls || ""}</span></div>`;
      }).join("");
      return `<div class="tcard flush">${head}${rows}</div>`;
    }
    const rows = tools.map((t) => {
      const nm = esc(t.name.slice(prefix.length));
      if (!t.calls) return `<tr class="unused"><td>${nm}</td><td colspan="5">${t.last ? "Not called in 7 days" : "Never called"}</td></tr>`;
      const ok = Math.round(((t.calls - t.fails) / t.calls) * 100);
      return `<tr><td>${nm}</td><td>${t.calls}</td><td>${esc(ok + "%")}</td><td>${esc(secs(t.p50))}</td><td>${esc(secs(t.p95))}</td><td>${esc(kfmt(t.tokens))}</td></tr>`;
    }).join("");
    return `<div class="tcard">${head}<table class="tools"><thead><tr><th>Tool</th><th>Calls</th><th>OK</th><th>p50</th><th>p95</th><th>Tokens</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  function statusCard(p, d) {
    if (!p.server || !p.checkable) {
      return `<div class="tcard"><div class="st-l1"><span class="dot quiet"></span><b>Local</b></div><div class="st-text">Runs on the Mac as a command; checks call remote servers only.</div></div>`;
    }
    const ck = d.check;
    const running = S.checking.has(p.name);
    const word = !p.enabled ? "Off" : !ck ? "Not Checked" : ck.ok ? "Working" : errorShort(ck.error);
    const dot = !p.enabled || !ck ? "quiet" : ck.ok ? "ok" : "bad";
    const when = ck ? `${hm(toDate(ck.ts))}${ck.secs != null ? ", " + secs(ck.secs) : ""}` : "";
    // The day's checks: the detail's, or the overview's pass/fail list until the detail arrives.
    const n = 48, checks = (d.checks || (p.recent || []).map((ok) => ({ ok }))).slice(-n);
    const strip = `<div class="strip" aria-label="Checks in the last 24 hours">${Array.from({ length: n }, (_, i) => {
      const c = checks[i - (n - checks.length)];
      return `<span class="${!c ? "none" : c.ok ? "" : "bad"}"></span>`;
    }).join("")}</div>`;
    const text = ck ? (ck.ok ? ck.text : ck.error) || "" : "";
    return `<div class="tcard"><div class="st-l1"><span class="dot ${dot}"></span><b class="${dot === "bad" ? "bad" : ""}">${esc(word)}</b><span class="st-when num">${esc(when)}</span><button class="pbtn small" data-act="run-check" ${running ? "disabled" : ""}>${running ? `<span class="spinner sm"></span>` : ic("redo", 11, "currentColor", 2.2)}Run Check</button></div>${strip}${text ? `<div class="st-text sel-text"><span class="mono">${esc(ck.tool)}</span> ${esc(text.split("\n").slice(0, 3).join(" "))}</div>` : ""}</div>`;
  }
  function contentsCard(p) {
    const rows = [];
    if (p.server) rows.push(`<div class="crow"><span class="k">MCP</span><div class="v"><span class="nm">${esc(p.server)}</span></div></div>`);
    if (p.skills && p.skills.length) rows.push(`<div class="crow"><span class="k">Skills</span><div class="v">${p.skills.map((s) => `<div><div class="nm">${esc(s.name)}</div>${s.description ? `<div class="ds">${esc(s.description)}</div>` : ""}</div>`).join("")}</div></div>`);
    if (p.clis && p.clis.length) rows.push(`<div class="crow"><span class="k">CLI</span><div class="v"><span class="nm">${esc(p.clis.join(", "))}</span></div></div>`);
    if (p.hooks && p.hooks.length) rows.push(`<div class="crow"><span class="k">Hooks</span><div class="v"><span class="nm">${esc(p.hooks.join(", "))}</span></div></div>`);
    return rows.length ? `<div class="tcard contents"><div class="tcard-h"><b>Contents</b></div>${rows.join("")}</div>` : "";
  }
  function renderPlugin() {
    const p = S.plugin && pluginOf(S.plugin);
    if (!p) return empty("No Tool Selected");
    const d = Object.assign({}, p, S.details[p.name] || {}, { enabled: p.enabled });
    const loaded = !!S.details[p.name];
    return `<div class="scroll"><div class="tdetail">
<div class="thead">${appIcon(p, S.narrow ? 56 : 44)}<div class="tb"><div class="tt">${esc(p.display)}</div><div class="tsub">${esc(p.name)} ${esc(p.version)}</div></div></div>
${statusCard(p, d)}
${p.server ? (loaded ? toolsCard(d) : `<div class="tcard"><div class="tcard-h"><b>MCP Tools</b></div><div class="tnote waits"><span class="spinner sm"></span></div></div>`) : ""}
${contentsCard(p)}
</div></div>`;
  }

  // ---- Environment model (Repositories, Settings) -----------------------------------------------
  // swarmd's `environment` config file (GET/PUT /v1/configs/environment, written whole over the version
  // read: an edit made on an older copy is refused, then read again) and what the container last reported
  // having applied (`/status`: each repository's clone by path, each exit's latency). cloud-move, 2026-12-03.
  const ENV = "/v1/configs/environment";
  const envBody = () => (S.env && S.env.body) || {};
  // A repository is {name, url, branch?}, cloned into ~/Projects/<name> (cloud-move#25); the container
  // reports each by name.
  const repoName = (r) => r.name || String(r.url || "").replace(/\/+$/, "").split("/").pop().replace(/\.git$/, "");
  const repoPath = (r) => `~/projects/${repoName(r)}`;
  const repoOf = (name) => (envBody().repos || []).find((r) => repoName(r) === name);
  const cloneOf = (r) => { const all = (S.envStatus && S.envStatus.repos) || {}; return all[repoName(r)] || null; };
  const failedClone = (r) => (cloneOf(r) || {}).state === "error";
  const pluginName = (x) => x && x.name;
  const envPlugin = (name) => (S.env && S.env.version && Array.isArray(envBody().plugins) ? envBody().plugins.find((x) => pluginName(x) === name) : null);
  // The tiles show the environment's switch for the plugins it lists.
  function applyEnvPlugins() {
    for (const p of S.plugins || []) {
      const e = envPlugin(p.name);
      if (e && typeof e === "object" && "enabled" in e) p.enabled = e.enabled !== false;
    }
  }
  async function loadEnv() {
    try { S.env = await get(ENV); S.envError = null; } catch (e) {
      if (e.status === 404) { S.env = { version: 0, body: {} }; S.envError = null; } else if (!S.env) S.envError = e.message;
    }
    // `/status` is each machine's last report: the one named in the file, else the newest.
    try {
      const all = (await get(`${ENV}/status`)) || {};
      const named = envBody().machine;
      const key = all[named] ? named : Object.keys(all).sort((a, b) => (all[b].reported_at || 0) - (all[a].reported_at || 0))[0];
      S.envStatus = key ? Object.assign({ machine: key }, all[key]) : null;
    } catch (_) { /* no container has reported yet */ }
    applyEnvPlugins();
    if (S.tab !== "plugins") render();
    else if (S.plugins) { renderList(); bindIcons(); }
  }
  // Changes are shown at once and written whole; a refusal (another edit came first) reads the file again.
  // `quiet`: the caller patches what changed itself (a plugin's tile), nothing is drawn again.
  async function saveEnv(change, quiet) {
    if (!S.env) return false;
    const before = S.env;
    const body = JSON.parse(JSON.stringify(envBody()));
    change(body);
    S.env = Object.assign({}, before, { body });
    if (!quiet) render();
    try {
      const r = await api("PUT", ENV, { body, version: before.version });
      if (r && r.version != null) S.env = r;
    } catch (e) {
      S.env = before;
      toast(e.message);
      await loadEnv();
      return false;
    }
    if (!quiet) render();
    return true;
  }
  // "github.com/example/repo", "example/repo", "git@github.com:example/repo.git" or a full URL.
  function repoFromInput(text) {
    let t = String(text || "").trim().replace(/\/+$/, "");
    if (!t) return null;
    const ssh = /^git@([^:]+):(.+)$/.exec(t);
    if (ssh) t = `https://${ssh[1]}/${ssh[2]}`;
    else if (/^[\w.-]+\/[\w.-]+$/.test(t)) t = `https://github.com/${t}`;
    else if (!/^[a-z]+:\/\//i.test(t)) t = `https://${t}`;
    const name = t.split("/").pop().replace(/\.git$/, "");
    if (!name) return null;
    return { name, url: t.replace(/\.git$/, "") };
  }
  async function addRepo(text) {
    const r = repoFromInput(text);
    if (!r) return;
    if (repoOf(r.name)) { toast(`${r.name} is already listed`); return; }
    S.adding = null;
    await saveEnv((b) => { b.repos = [...(b.repos || []), r]; });
  }
  function removeRepo(name) {
    const r = repoOf(name);
    if (!r) return;
    confirmDlg(`Remove ${name}?`, `${repoPath(r)} stays on the machine.`, "Remove", true, () => {
      saveEnv((b) => { b.repos = (b.repos || []).filter((x) => repoName(x) !== name); });
    });
  }
  // A Settings field by its key ("machine", "git.name", "runtime.claude_code").
  function fieldGet(key) {
    const [a, b] = key.split(".");
    const v = envBody()[a];
    return b ? (v && v[b]) ?? "" : v ?? "";
  }
  function fieldSet(key, value) {
    if (String(fieldGet(key)) === value) { S.field = null; render(); return; }
    S.field = null;
    saveEnv((body) => {
      const [a, b] = key.split(".");
      if (!b) { if (value) body[a] = value; else delete body[a]; return; }
      body[a] = Object.assign({}, body[a] || {});
      if (value) body[a][b] = value; else delete body[a][b];
    });
  }

  // ---- Render: Environment ----------------------------------------------------------------------
  const sqIcon = (name, bg, size) => `<span class="sqic" style="width:${size}px;height:${size}px;border-radius:${Math.round(size * 0.225)}px;background:${bg}">${ic(name, Math.round(size * 0.6), "#fff", 2)}</span>`;
  const rowSize = () => (S.narrow ? 29 : 20);
  // What the container last applied, at the top of Repositories and Settings.
  function envLine() {
    const st = S.envStatus, v = S.env ? S.env.version : 0;
    if (st && st.machine) {
      const applied = st.applied_version ?? 0;
      if (applied >= v) return `<div class="envline"><span class="dot"></span>Up to date on ${esc(st.machine)}</div>`;
      return `<div class="envline"><span class="spinner sm"></span>Applying version ${v} on ${esc(st.machine)}</div>`;
    }
    return v ? `<div class="envline"><span class="dot quiet"></span>Version ${v}</div>` : "";
  }
  // git's own words for why a clone failed ("Repository not found"), not the command it ran.
  function cloneError(e) {
    const lines = String(e || "").split("\n").map((l) => l.trim()).filter(Boolean);
    const said = lines.find((l) => /^remote: /.test(l)) || lines.find((l) => /^(fatal|error): /.test(l));
    return said ? said.replace(/^(remote|fatal|error): /, "").replace(/\.$/, "") : errorShort(e);
  }
  function cloneWords(r) {
    const c = cloneOf(r);
    if (!c) return { sub: r.branch || "", trail: "" };
    if (c.state === "cloning") return { sub: c.progress != null ? `Cloning, ${Math.round(c.progress * 100)}%` : "Cloning", trail: `<span class="spinner sm"></span>`, bar: c.progress };
    if (c.state === "error") return { sub: `<span class="bad">${esc(cloneError(c.error))}</span>`, trail: "" };
    if (c.state === "missing") return { sub: "Not cloned yet", trail: "" };
    const wt = (c.worktrees || []).length;
    return { sub: `${esc(r.branch || c.branch || "main")}${wt ? `, ${wt} ${wt === 1 ? "worktree" : "worktrees"}` : ""}`, trail: c.head ? `<span class="mono sha">${esc(String(c.head).slice(0, 7))}</span>` : "" };
  }
  // Settings > Repositories: each clone as the container reported it, removed in Edit, added in place.
  function repoRow(r) {
    const w = cloneWords(r);
    const bar = w.bar != null ? `<span class="ebar"><i style="width:${Math.round(w.bar * 100)}%"></i></span>` : "";
    const del = S.reposEdit ? `<button class="edel" data-act="del-repo" data-v="${esc(repoName(r))}" aria-label="Remove ${esc(repoName(r))}">${ic("minusc", S.narrow ? 22 : 16, "var(--red-icon)", 1.8)}</button>` : "";
    return `<div class="erow">${del}${sqIcon("branch", failedClone(r) ? "var(--red-icon)" : "#3a3a3c", rowSize())}<div class="eb"><span class="en">${esc(repoName(r))}</span><span class="es">${w.sub}</span>${bar}</div>${w.trail}</div>`;
  }
  function reposGroup() {
    const repos = envBody().repos || [];
    const add = S.adding != null
      ? `<div class="erow">${sqIcon("plus", "var(--blue)", rowSize())}<input id="repoin" class="ein" type="url" placeholder="github.com/owner/repo" value="${esc(S.adding)}" autocomplete="off" autocapitalize="off" spellcheck="false"></div>`
      : `<div class="erow tap" data-act="add-repo">${sqIcon("plus", "var(--blue)", rowSize())}<span class="en grow blue">Add Repository</span></div>`;
    const edit = repos.length ? `<button class="link" data-act="repos-edit">${S.reposEdit ? "Done" : "Edit"}</button>` : "";
    return group("Repositories", repos.map(repoRow).join("") + add, edit, "Cloned into ~/projects when the environment starts.");
  }
  // Settings > Plugins: the switches (the environment's for the plugins it lists, the runner's for the rest).
  function pluginsGroup() {
    if (!S.plugins) return "";
    const rows = [...S.plugins].sort((a, b) => a.display.localeCompare(b.display)).map((p) => `<div class="erow">${appIcon(p, rowSize())}<span class="en grow">${esc(p.display)}</span>${sw(p.enabled, "toggle-tile", p.name)}</div>`).join("");
    return group("Plugins", `<div class="egrid">${rows}</div>`);
  }
  const RUNTIME = { claude_code: "Claude Code", agy: "Antigravity", codex: "Codex", node: "Node" };
  function fieldRow(key, label, icon, bg) {
    const v = fieldGet(key);
    const editing = S.field === key;
    const val = editing
      ? `<input id="fieldin" class="ein right" data-key="${esc(key)}" value="${esc(v)}" autocomplete="off" autocapitalize="off" spellcheck="false">`
      : `<span class="ev${v ? "" : " none"}">${esc(v || "Not set")}</span>`;
    return `<div class="erow${editing ? "" : " tap"}" ${editing ? "" : `data-act="field" data-v="${esc(key)}"`}>${sqIcon(icon, bg, rowSize())}<span class="en grow">${esc(label)}</span>${val}</div>`;
  }
  function group(title, rows, extra = "", foot = "") {
    return `<div class="egroup"><div class="ehead"><span>${esc(title)}</span>${extra}</div><div class="ecard">${rows}</div>${foot ? `<div class="efoot">${foot}</div>` : ""}</div>`;
  }
  // A 1Password read that failed, in a few words: op's message quotes the whole op:// reference.
  function secretError(e) {
    const t = String(e || "");
    if (/could not find|isn't an item|not found|no item/i.test(t)) return "Not in 1Password";
    if (/unauthori|forbidden|token/i.test(t) && /service account|auth/i.test(t)) return "1Password refused";
    const last = t.split(/:\s+/).pop().trim();
    return last ? errorShort(last[0].toUpperCase() + last.slice(1)) : "Failed";
  }
  function renderSettings() {
    if (!S.env) return S.envError ? empty("Environment Unavailable", S.envError) : loading();
    const b = envBody();
    const rt = Object.assign({ claude_code: "", agy: "", codex: "", node: "" }, b.runtime || {});
    const runtime = Object.keys(rt).map((k) => fieldRow(`runtime.${k}`, RUNTIME[k] || k, "box", "#8e8e93")).join("");
    // Exits are 1Password items ("Agentix Egress exit-a"), the first preferred.
    const outs = (b.egress && b.egress.outbounds) || [];
    const exits = outs.map((name, i) => {
      const e = S.envStatus && S.envStatus.egress && S.envStatus.egress[name];
      const active = e ? !!e.active : i === 0;
      return `<div class="erow">${sqIcon("globe", "var(--blue)", rowSize())}<div class="eb"><span class="en">${esc(name)}</span><span class="es">${active ? "In use" : "Standby"}</span></div>${e && e.ms != null ? `<span class="ev num">${Math.round(e.ms)} ms</span>` : ""}</div>`;
    }).join("") || `<div class="erow"><span class="ev none">Direct</span></div>`;
    const secrets = (b.secrets || []).map((sc, i) => {
      const to = sc.file ? sc.file : typeof sc.env === "string" ? sc.env : sc.env ? "Environment variables" : "";
      const got = ((S.envStatus && S.envStatus.secrets) || {})[typeof sc.env === "string" ? sc.env : sc.file || sc.item];
      const bad = got && got.state === "error";
      const del = S.secretsEdit ? `<button class="edel" data-act="del-secret" data-v="${i}" aria-label="Remove ${esc(sc.item)}">${ic("minusc", S.narrow ? 22 : 16, "var(--red-icon)", 1.8)}</button>` : "";
      return `<div class="erow">${del}${sqIcon("key", "#f5b400", rowSize())}<div class="eb"><span class="en">${esc(sc.item)}</span>${bad ? `<span class="es"><span class="bad">${esc(secretError(got.error))}</span></span>` : to ? `<span class="es${sc.file || typeof sc.env === "string" ? " mono" : ""}">${esc(to)}</span>` : ""}</div></div>`;
    }).join("");
    const addSecret = S.secretsEdit ? `<div class="erow">${sqIcon("plus", "var(--blue)", rowSize())}<input id="secretin" class="ein" placeholder="1Password item" autocomplete="off" autocapitalize="off" spellcheck="false"></div>` : "";
    const rawAccounts = Array.isArray(b.accounts) ? b.accounts : [];
    const accounts = rawAccounts.map((a) => {
      const isAgy = a.engine === "antigravity" || a.engine === "agy";
      const isCodex = a.engine === "codex" || a.engine === "openai";
      const slot = a.slot || a.id;
      const prefix = isAgy ? "agy" : (isCodex ? "codex" : "claude");
      const got = ((S.envStatus && S.envStatus.secrets) || {})[`${prefix}:${slot}`];
      const item = (a.auth && a.auth.op_item) || a.item || "";
      const sub = got && got.state === "error"
        ? `<span class="bad">${esc(secretError(got.error))}</span>`
        : esc(a.email || item || "");
      const color = isAgy ? "var(--blue)" : (isCodex ? "#10a37f" : "#d97757");
      return `<div class="erow">${sqIcon("spark", color, rowSize())}<div class="eb"><span class="en">${esc(a.ui_name || a.name || a.label || slot)}</span>${sub ? `<span class="es">${sub}</span>` : ""}</div></div>`;
    }).join("");
    const edit = `<button class="link" data-act="secrets-edit">${S.secretsEdit ? "Done" : "Edit"}</button>`;
    const when = S.env.updated ? `Version ${S.env.version}, edited ${esc(short(S.env.updated / 1000))}${S.env.by ? ` by ${esc(S.env.by)}` : ""}` : "";
    return `<div class="elist settings">${envLine()}
${group("General", fieldRow("machine", "Machine Name", "cpu", "#5856d6") + fieldRow("timezone", "Time Zone", "clock", "#ff9500"))}
${accounts ? group("Accounts", accounts) : ""}
${reposGroup()}
${pluginsGroup()}
${group("Git", fieldRow("git.name", "Name", "person", "#34c759") + fieldRow("git.email", "Email", "chat", "#34c759"))}
${group("Runtime", runtime)}
${group("Network", exits)}
${group("Secrets", (secrets || (S.secretsEdit ? "" : `<div class="erow"><span class="ev none">None</span></div>`)) + addSecret, edit, "Read from 1Password when the environment starts.")}
${when ? `<div class="efoot center">${when}</div>` : ""}
</div>`;
  }


  // ---- Render: Usage ----------------------------------------------------------------------------
  // Runtime > Usage: each account's limit as a tile, and what each agent used over a day
  // or a week, split by engine, with the plugins it called. The numbers are drawn, nothing is picked out.
  // An agent's share is what its model calls would cost on the metered API, so a long conversation's cache
  // reads do not outweigh everything else and the three engines add up.
  const ENGINES = { claude: ["Claude", "#d97757"], codex: ["Codex", "#10a37f"], antigravity: ["Antigravity", "var(--blue)"] };
  const engineOf = (e) => ENGINES[e] || [e || "Other", "var(--ink4)"];
  const share = (x) => (x >= 0.995 ? "100%" : x > 0 && x < 0.01 ? "<1%" : `${Math.round(x * 100)}%`);
  const quotaTint = (r) => (r < 0.15 ? "var(--red-icon)" : r < 0.4 ? "var(--orange)" : "var(--blue)");
  const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const resetWords = (t) => { if (!t) return ""; const d = toDate(t); return `Resets ${daysAgo(d) === 0 ? "today" : WEEKDAY[d.getDay()]} ${hm(d)}`; };
  const AGENT_ROWS = 12;
  async function loadUsage() {
    const days = S.usageDays;
    const accounts = get("/v1/usage").then((u) => { S.usage = u; S.usageError = null; }, (e) => { if (!S.usage) S.usageError = e.message; });
    const agents = get(`/v1/usage/agents?days=${days}`).then((u) => { S.agentUse[days] = u; S.agentUseError = null; }, (e) => { if (!S.agentUse[days]) S.agentUseError = e.message; });
    await Promise.all([accounts.then(() => S.tab === "usage" && render()), agents.then(() => S.tab === "usage" && render())]);
  }
  // One tile per account: the limit with the least left, large, and the others in a line under it.
  function accountTile(a) {
    const lims = (a.limits || []).filter((l) => l.key && !l.disabled);
    if (a.error || !lims.length) return `<div class="atile"><div class="an"><span class="en">${esc(a.name)}</span></div><div class="ae">${esc(a.error || "No limits")}</div></div>`;
    const low = lims.reduce((m, l) => (l.remaining < m.remaining ? l : m));
    const left = Math.max(0, Math.min(1, low.remaining));
    const others = lims.filter((l) => l !== low).map((l) => `${esc(l.title)} ${share(Math.max(0, l.remaining))}`).join(", ");
    return `<div class="atile${a.stale ? " stale" : ""}"><div class="an"><span class="en">${esc(a.name)}</span><span class="al">${esc(low.title)}</span></div><div class="av">${share(left)}<small>left</small></div><span class="ebar"><i style="width:${(left * 100).toFixed(1)}%;background:${quotaTint(left)}"></i></span><div class="as">${esc(resetWords(low.reset) || a.plan || "")}</div>${others ? `<div class="as">${others}</div>` : ""}</div>`;
  }
  function usageAccounts() {
    const u = S.usage;
    const body = u ? ((u.accounts || []).map(accountTile).join("") || `<div class="atile"><div class="ae">No accounts</div></div>`)
      : `<div class="atile">${S.usageError ? `<div class="ae">${esc(S.usageError)}</div>` : `<span class="spinner sm"></span>`}</div>`;
    return `<div class="egroup"><div class="ehead"><span>Accounts</span></div><div class="atiles">${body}</div></div>`;
  }
  function agentPlugins(a) {
    const pl = (a.plugins || []).slice(0, 3);
    return pl.length ? `<span class="apl">${pl.map(([name]) => appIcon(pluginOf(name) || { name }, S.narrow ? 18 : 16)).join("")}</span>` : "";
  }
  function usageAgents() {
    const seg = (d, label) => `<button class="seg${S.usageDays === d ? " on" : ""}" data-act="usage-days" data-v="${d}">${label}</button>`;
    const period = `<span class="useg">${seg(1, "Today")}${seg(7, "7 Days")}</span>`;
    const u = S.agentUse[S.usageDays];
    const head = `<div class="ehead"><span>Agents</span>${period}</div>`;
    if (!u) return `<div class="egroup">${head}<div class="ecard"><div class="erow">${S.agentUseError ? `<span class="ev bad">${esc(S.agentUseError)}</span>` : `<span class="spinner sm"></span>`}</div></div></div>`;
    const list = (u.agents || []).filter((a) => a.cost > 0).sort((a, b) => b.cost - a.cost);
    const total = list.reduce((t, a) => t + a.cost, 0);
    if (!total) return `<div class="egroup">${head}<div class="ecard"><div class="erow"><span class="ev none">No usage</span></div></div></div>`;
    const byEngine = {};
    for (const a of list) byEngine[a.engine] = (byEngine[a.engine] || 0) + a.cost;
    const engines = Object.entries(byEngine).sort((a, b) => b[1] - a[1]);
    const split = `<div class="ecard usplit"><div class="ustack">${engines.map(([e, c]) => `<i style="flex:${c};background:${engineOf(e)[1]}"></i>`).join("")}</div><div class="ulegend">${engines.map(([e, c]) => `<span><i style="background:${engineOf(e)[1]}"></i>${esc(engineOf(e)[0])} ${share(c / total)}</span>`).join("")}</div></div>`;
    // The long tail folds into one row that opens in place; its share is not a peer of the bars above.
    const top = S.agentsAll ? list : list.slice(0, AGENT_ROWS), rest = S.agentsAll ? [] : list.slice(AGENT_ROWS);
    const max = top[0].cost;
    const bar = (a) => `<span class="ebar"><i style="width:${Math.max(1, a.cost / max * 100).toFixed(1)}%;background:${engineOf(a.engine)[1]}"></i></span>`;
    const restCost = rest.reduce((t, a) => t + a.cost, 0);
    const restLabel = `${rest.length} other ${rest.length === 1 ? "agent" : "agents"}`;
    let rows;
    if (S.narrow) {
      rows = top.map((a) => `<div class="uq agent"><span class="k">${esc(a.name || a.id)}</span><span class="p">${share(a.cost / total)}</span>${bar(a)}</div>`).join("")
        + (rest.length ? `<div class="uq agent rest tap" data-act="usage-all"><span class="k">${restLabel}</span><span class="p">${share(restCost / total)}</span></div>` : "");
      return `<div class="egroup">${head}${split}<div class="ecard ulist">${rows}</div></div>`;
    }
    rows = top.map((a) => `<tr><td><span class="pcell"><i class="edot" style="background:${engineOf(a.engine)[1]}"></i><span class="pn">${esc(a.name || a.id)}</span></span></td><td class="ushare">${bar(a)}<span class="fpct">${share(a.cost / total)}</span></td><td>${agentPlugins(a)}<span class="pcalls">${a.calls ? a.calls.toLocaleString("en") : ""}</span></td></tr>`).join("")
      + (rest.length ? `<tr class="rest" data-act="usage-all"><td>${restLabel}</td><td class="ushare"><span class="ebar gap"></span><span class="fpct">${share(restCost / total)}</span></td><td></td></tr>` : "");
    return `<div class="egroup">${head}${split}<div class="ecard"><table class="ptab utab"><thead><tr><th>Agent</th><th>Share</th><th>Plugin calls</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }
  function renderUsage() {
    return `<div class="elist usage">${usageAccounts()}${usageAgents()}</div>`;
  }

  // ---- Render: Processes ------------------------------------------------------------------------
  // Runtime > Processes: what runs on each machine and what it
  // holds. The machine's memory, swap, load and disk as tiles; memory split by kind of process (the runner,
  // each engine's hosts, the plugin servers they start, the commands agents run, the environment's services);
  // a kind opens to its processes. Drawn as measured, nothing marked.
  const PROC_KINDS = {
    runner: ["Agentix runner", "var(--ink3)"], antigravity: ["Antigravity", "var(--blue)"], claude: ["Claude Code", "#d97757"],
    codex: ["Codex", "#10a37f"], mcp: ["Plugin servers", "var(--purple)"], task: ["Agent commands", "var(--orange)"],
    service: ["Services", "var(--green)"], drive: ["Drive", "#5ac8fa"], other: ["Other", "var(--ink4)"],
  };
  const procKind = (k) => PROC_KINDS[k] || [k, "var(--ink4)"];
  const gb = (b) => (b >= 100 * (1 << 30) ? `${Math.round(b / (1 << 30))} GB` : b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : `${Math.max(0, Math.round(b / (1 << 20)))} MB`);
  const ago = (s) => (s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`);
  async function loadProcs() {
    try { S.procs = await get("/v1/processes"); S.procsError = null; } catch (e) { if (!S.procs) S.procsError = e.message; }
    if (S.tab === "processes") render();
  }
  function machineTile(name, big, small, frac, sub) {
    return `<div class="atile"><div class="an"><span class="en">${esc(name)}</span></div><div class="av">${esc(big)}<small>${esc(small)}</small></div>${frac != null ? `<span class="ebar"><i style="width:${(Math.max(0, Math.min(1, frac)) * 100).toFixed(1)}%"></i></span>` : ""}${sub ? `<div class="as">${esc(sub)}</div>` : ""}</div>`;
  }
  function procItems(g) {
    return g.items.map((i) => `<div class="pitem"><span class="pn">${esc(i.name)}${i.count > 1 ? ` <span class="pcount">×${i.count}</span>` : ""}</span><span class="pd">${esc(i.detail || "")}</span><span class="pm">${gb(i.rss)}</span><span class="pc">${i.cpu ? `${Math.round(i.cpu)}%` : ""}</span><span class="pa">${ago(i.age)}</span></div>`).join("");
  }
  function renderProcesses() {
    if (!S.procs) return S.procsError ? empty("Processes Unavailable", S.procsError) : loading();
    const ms = S.procs.machines || [];
    if (!ms.length) return empty("No Machines");
    const m = ms.find((x) => x.machine === S.procMachine) || ms[0];
    const pick = ms.length > 1 ? `<span class="useg">${ms.map((x) => `<button class="seg${x === m ? " on" : ""}" data-act="proc-machine" data-v="${esc(x.machine)}">${esc(x.machine)}</button>`).join("")}</span>` : "";
    const mem = m.memory || {}, used = (mem.total || 0) - (mem.available || 0), swapUsed = (mem.swap_total || 0) - (mem.swap_free || 0);
    const tiles = [
      machineTile("Memory", gb(used).split(" ")[0], ` ${gb(used).split(" ")[1]} of ${gb(mem.total || 0)}`, mem.total ? used / mem.total : null, ""),
      mem.swap_total ? machineTile("Swap", gb(swapUsed).split(" ")[0], ` ${gb(swapUsed).split(" ")[1]} of ${gb(mem.swap_total)}`, swapUsed / mem.swap_total, "") : "",
      machineTile("Load", (m.load || [0])[0].toFixed(1), ` on ${m.cpus} cores`, m.cpus ? (m.load || [0])[0] / m.cpus : null, m.load && !S.narrow ? `${m.load[1].toFixed(1)} over 5 min, ${m.load[2].toFixed(1)} over 15` : ""),
      m.disk ? machineTile("Disk", gb(m.disk.used).split(" ")[0], ` ${gb(m.disk.used).split(" ")[1]} of ${gb(m.disk.total)}`, m.disk.used / m.disk.total, "") : "",
    ].join("");
    const groups = (m.groups || []).filter((g) => g.rss > 0).sort((a, b) => b.rss - a.rss);
    const total = groups.reduce((t, g) => t + g.rss, 0) || 1;
    const max = groups.length ? groups[0].rss : 1;
    const split = `<div class="ecard usplit"><div class="ustack">${groups.map((g) => `<i style="flex:${g.rss};background:${procKind(g.kind)[1]}"></i>`).join("")}</div><div class="ulegend">${groups.map((g) => `<span><i style="background:${procKind(g.kind)[1]}"></i>${esc(procKind(g.kind)[0])} ${gb(g.rss)}</span>`).join("")}</div></div>`;
    const bar = (g) => `<span class="ebar"><i style="width:${Math.max(1, g.rss / max * 100).toFixed(1)}%;background:${procKind(g.kind)[1]}"></i></span>`;
    let list;
    if (S.narrow) {
      list = `<div class="ecard ulist">${groups.map((g) => { const open = S.procOpen.has(g.kind); return `<div class="uq agent tap" data-act="proc-group" data-v="${esc(g.kind)}"><span class="k">${esc(procKind(g.kind)[0])} <span class="pcount">×${g.count}</span></span><span class="p">${gb(g.rss)}</span>${bar(g)}</div>${open ? `<div class="pitems">${procItems(g)}</div>` : ""}`; }).join("")}</div>`;
    } else {
      list = `<div class="ecard"><table class="ptab utab"><thead><tr><th>Kind</th><th>Memory</th><th>CPU</th><th>Processes</th></tr></thead><tbody>${groups.map((g) => {
        const open = S.procOpen.has(g.kind);
        const row = `<tr class="prow${open ? " open" : ""}" data-act="proc-group" data-v="${esc(g.kind)}"><td><span class="pcell"><i class="edot" style="background:${procKind(g.kind)[1]}"></i><span class="pn">${esc(procKind(g.kind)[0])}</span></span></td><td class="ushare">${bar(g)}<span class="fpct wide">${gb(g.rss)}</span></td><td>${g.cpu ? `${Math.round(g.cpu)}%` : ""}</td><td>${g.count}</td></tr>`;
        return open ? `${row}<tr class="pexp"><td colspan="4"><div class="pitems">${procItems(g)}</div></td></tr>` : row;
      }).join("")}</tbody></table></div>`;
    }
    return `<div class="elist usage">
<div class="egroup"><div class="ehead"><span>${esc(m.machine)}</span>${pick}</div><div class="atiles">${tiles}</div></div>
<div class="egroup"><div class="ehead"><span>Memory by Kind</span></div>${split}${list}</div>
</div>`;
  }

  // ---- Render orchestration ---------------------------------------------------------------------
  const topEl = $("#top");
  function listHtml() {
    if (S.page !== "plugins") return renderMemoryList();
    return S.tab === "settings" ? renderSettings() : S.tab === "usage" ? renderUsage() : S.tab === "processes" ? renderProcesses() : renderPlugins();
  }
  function detailHtml() {
    if (S.page !== "plugins") return renderMemoryDetail();
    return S.tab === "plugins" && S.narrow ? renderPlugin() : "";
  }
  // Re-rendering keeps focus and caret in the field being typed into.
  function keepFocus(fn) {
    const a = document.activeElement;
    const id = a && a.id;
    const start = a && a.selectionStart, end = a && a.selectionEnd;
    fn();
    if (id) {
      const el = document.getElementById(id);
      if (el && el !== document.activeElement) {
        el.focus({ preventScroll: true });
        try { el.setSelectionRange(start, end); } catch (_) { /* not a text field */ }
      }
    }
  }
  // The day strip keeps its scroll position across renders and starts at the newest day.
  let stripLeft = null;
  function renderList() {
    const top = listEl.scrollTop;
    const strip = $("#dstrip");
    if (strip) stripLeft = strip.scrollLeft;
    const wide = S.page === "memory" && !S.narrow;
    put(topEl, wide && S.tl && S.files ? timelineCard() : "");
    put(listEl, listHtml());
    listEl.scrollTop = top;
    const s2 = $("#dstrip");
    if (s2) s2.scrollLeft = stripLeft == null ? s2.scrollWidth : stripLeft;
  }
  function renderDetail() {
    if (syncActiveEditor()) return;
    const sc = detailEl.querySelector(".scroll");
    const top = sc ? sc.scrollTop : 0;
    const key = detailKey();
    const changed = Boolean(lastDetailKey && key !== lastDetailKey);
    destroyEditor();
    const arrived = put(detailEl, detailHtml());
    if (changed && !arrived && !S.narrow) window.SwarmMotion?.swap(detailEl);
    mountEditorIfNeeded();
    const sc2 = detailEl.querySelector(".scroll");
    if (sc2 && key === lastDetailKey) sc2.scrollTop = top;
    lastDetailKey = key;
  }
  let lastDetailKey = "";
  const detailKey = () => `${S.page}/${S.tab}/${S.pick}/${S.plugin}`;
  function render() {
    document.body.classList.toggle("narrow", S.narrow);
    document.body.classList.toggle("tools", S.page === "plugins");
    document.body.classList.toggle("mem", S.page === "memory");
    // Runtime is one column; only the phone's Plugins pushes a detail.
    document.body.classList.toggle("env-settings", S.page === "plugins" && !(S.tab === "plugins" && S.narrow));
    listEl.style.width = S.narrow || S.page === "plugins" ? "" : "clamp(260px, 32%, 320px)";
    renderList();
    renderDetail();
    bindIcons();
  }

  // ---- Events -----------------------------------------------------------------------------------
  function pick(v) {
    S.pick = v;
    const rule = ruleOf(v);
    if (rule && S.instr[v] && S.instr[v].state === "saved") S.instr[v].state = "";
    if (S.drafts[v] && S.drafts[v].state === "saved") S.drafts[v].state = "";
    render();
    pushDetail(rule ? rule.title : v === SIDECAR ? "Sidecar" : v === CHANGES ? rangeName(S.range) : prettyName(v));
    if (rule) refreshInstr(v);
    else if (v === SIDECAR) refreshStatus();
  }
  function setRange(a, b) {
    const r = a <= b ? [a, b] : [b, a];
    if (S.range && r[0] === S.range[0] && r[1] === S.range[1]) return;
    S.range = r;
    render();
  }

  // The day strip: tap a day, or drag across days for a range. Dragging past an edge scrolls it.
  let drag = null;
  document.addEventListener("pointerdown", (e) => {
    const cell = e.target.closest(".tday .num");
    if (!cell || e.button > 0) return;
    e.preventDefault();
    const k = cell.parentElement.dataset.day;
    drag = { a: k, x: e.clientX, timer: 0 };
    setRange(k, k);
  });
  document.addEventListener("pointermove", (e) => {
    if (!drag) return;
    drag.x = e.clientX;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const cell = el && el.closest(".tday");
    if (cell) setRange(drag.a, cell.dataset.day);
    const strip = $("#dstrip");
    if (strip && !drag.timer) {
      const r = strip.getBoundingClientRect();
      const edge = e.clientX < r.left + 24 ? -1 : e.clientX > r.right - 24 ? 1 : 0;
      if (edge && strip.scrollWidth > strip.clientWidth) {
        drag.timer = setInterval(() => {
          const s = $("#dstrip");
          if (!drag || !s) return;
          const rr = s.getBoundingClientRect();
          const dir = drag.x < rr.left + 24 ? -1 : drag.x > rr.right - 24 ? 1 : 0;
          if (!dir) { clearInterval(drag.timer); drag.timer = 0; return; }
          s.scrollLeft += dir * 12;
          const c = document.elementFromPoint(dir < 0 ? rr.left + 4 : rr.right - 4, rr.top + rr.height / 2);
          const day = c && c.closest(".tday");
          if (day) setRange(drag.a, day.dataset.day);
        }, 40);
      }
    }
  });
  const endDrag = () => { if (drag) { clearInterval(drag.timer); drag = null; } };
  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", endDrag);

  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-act]");
    if (!t) return;
    const act = t.dataset.act, v = t.dataset.v;
    switch (act) {
      case "pick": pick(v); break;
      case "instr-revert": revertInstr(S.pick); break;
      case "file-revert": revertFileDraft(S.pick); break;
      case "run-dream": triggerDream(); break;
      case "backlinks": {
        const items = backlinksOf(S.pick);
        if (items.length) menu(t, items.map((f) => ({ label: prettyName(f.path), icon: "doc", run: () => pick(f.path) })));
        break;
      }
      case "folder": {
        const opening = !S.open.has(v);
        opening ? S.open.add(v) : S.open.delete(v);
        render();
        if (opening && window.SwarmMotion) {
          const kids = [...listEl.querySelectorAll(`.frow.kid[data-v^="${CSS.escape(v)}/"]`)].slice(0, 12);
          for (const k of kids) window.SwarmMotion.reveal(k, 0, { duration: 180 });
        }
        break;
      }
      case "file-more": {
        const f = fileAt(S.pick);
        menu(t, [
          { label: "Copy Path", icon: "copy", run: () => post({ op: "copy", text: f.path }) },
          "-",
          { label: "Delete File…", icon: "trash", danger: true, run: () => confirmDlg(`Delete ${f.path}?`, "", "Delete File", true, () => { writeFile(f.path, null, f.sha); S.pick = null; popDetail(); render(); }) },
        ]);
        break;
      }
      case "rule-more": {
        const r = ruleOf(S.pick);
        if (!r) break;
        const items = [{ label: "Copy Path", icon: "copy", run: () => post({ op: "copy", text: r.path }) }];
        if (r.deletable) {
          items.push("-", { label: "Delete Rule…", icon: "trash", danger: true, run: () => confirmDlg(`Delete ${r.title}?`, r.path, "Delete Rule", true, () => deleteRuleItem(r.key)) });
        }
        menu(t, items);
        break;
      }
      case "new-rule":
        S.newRule = S.newRule || { name: "", engines: ["claude", "codex", "gemini"] };
        render();
        $("#newrule")?.focus();
        break;
      case "usage-days":
        S.usageDays = Number(v) || 7;
        render();
        loadUsage();
        break;
      case "proc-group": {
        const opening = !S.procOpen.has(v);
        if (opening) S.procOpen.add(v); else S.procOpen.delete(v);
        render();
        if (opening && window.SwarmMotion) {
          const row = listEl.querySelector(`tr[data-act="proc-group"][data-v="${CSS.escape(v)}"]`);
          const panel = row && row.nextElementSibling && row.nextElementSibling.querySelector(".pitems");
          if (panel) window.SwarmMotion.reveal(panel, 0, { duration: 220 });
        }
        break;
      }
      case "proc-machine": S.procMachine = v; render(); break;
      case "usage-all":
        S.agentsAll = true;
        render();
        break;
      case "rule-eng":
        if (S.newRule) {
          S.newRule.engines = v === "all" ? ["claude", "codex", "gemini"] : [v];
          render();
          $("#newrule")?.focus();
        }
        break;
      case "create-rule": createRule(); break;
      case "cancel-new-rule": S.newRule = null; render(); break;
      case "create-file": createFile(); break;
      case "cancel-new": S.newFile = null; render(); break;
      case "plugin": {
        if (!S.narrow) {
          const opening = S.plugin !== v;
          S.plugin = opening ? v : null;
          renderList(); bindIcons();
          if (opening && window.SwarmMotion) {
            const panel = listEl.querySelector(".pexp .pexp-in");
            if (panel) window.SwarmMotion.reveal(panel, 0, { duration: 220 });
          }
          if (S.plugin) loadPlugin(v);
          break;
        }
        S.plugin = v;
        renderDetail(); bindIcons();
        pushDetail((pluginOf(v) || {}).display || v);
        loadPlugin(v);
        break;
      }
      case "toggle-tile": { e.stopPropagation(); const p = pluginOf(v); if (p) setEnabled(p.name, !p.enabled); break; }
      case "run-check": runCheck(S.plugin); break;
      case "add-repo": S.adding = ""; render(); $("#repoin")?.focus(); break;
      case "repos-edit": S.reposEdit = !S.reposEdit; render(); break;
      case "del-repo": removeRepo(v); break;
      case "field":
        S.field = v; render();
        { const el = $("#fieldin"); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }
        break;
      case "secrets-edit": S.secretsEdit = !S.secretsEdit; render(); if (S.secretsEdit) $("#secretin")?.focus(); break;
      case "del-secret": {
        const i = +v;
        saveEnv((b) => { b.secrets = (b.secrets || []).filter((_, j) => j !== i); });
        break;
      }
    }
  });
  // A Settings field is kept when it loses focus, as a native text field in a form is.
  document.addEventListener("focusout", (e) => {
    const t = e.target;
    if (t.id === "fieldin" && S.field === t.dataset.key) fieldSet(t.dataset.key, t.value.trim());
  });

  let searchTimer = 0;
  document.addEventListener("input", (e) => {
    const t = e.target;
    if (t.id === "q") {
      S.query = t.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { searchTimer = 0; renderList(); }, 100);
    }
    else if (t.id === "newfile") S.newFile = t.value;
    else if (t.id === "newrule" && S.newRule) S.newRule.name = t.value;
    else if (t.id === "repoin") S.adding = t.value;
  });
  document.addEventListener("keydown", (e) => {
    const t = e.target;
    if (e.key === "Escape") {
      if (S.newRule != null) { S.newRule = null; render(); }
      else if (S.newFile != null) { S.newFile = null; render(); }
      else if (t.id === "repoin") { S.adding = null; render(); }
      else if (t.id === "fieldin") { S.field = null; render(); }
      else if (t.id === "secretin") { t.value = ""; t.blur(); }
      else if (S.searching && t.id === "q") { clearTimeout(searchTimer); searchTimer = 0; S.searching = false; S.query = ""; render(); }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      if (t.id === "newrule") createRule();
      else if (t.id === "newfile") createFile();
      else if (t.id === "repoin") { e.preventDefault(); addRepo(t.value); }
      else if (t.id === "fieldin") { e.preventDefault(); fieldSet(t.dataset.key, t.value.trim()); }
      else if (t.id === "secretin" && t.value.trim()) {
        e.preventDefault();
        const item = t.value.trim();
        saveEnv((b) => { b.secrets = [...(b.secrets || []), { item, env: true }]; }).then(() => $("#secretin")?.focus());
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "s") {
      if (editor && editor.view.hasFocus) { e.preventDefault(); saveEditorNow(); }
    }
  });

  function createFile() {
    let path = ($("#newfile")?.value || "").trim().replace(/^\/+|\/+$/g, "");
    if (!path) return;
    if (!path.endsWith(".md")) path += ".md";
    const name = path.split("/").pop().replace(/\.md$/, "");
    const text = `---\nname: ${name}\ndescription: \nsources: [agentix]\naliases: []\n---\n\n`;
    S.newFile = null;
    writeFile(path, text, "new").then((ok) => {
      if (!ok) return;
      if (path.includes("/")) S.open.add(path.split("/")[0]);
      pick(path);
      focusEditor(true);
    });
  }

  // ---- Native entry points ----------------------------------------------------------------------
  function applyTheme(theme) { document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light"; }
  function measure() {
    const narrow = window.innerWidth < 640;
    if (narrow !== S.narrow) {
      S.narrow = narrow;
      if (!narrow && S.pushed) { S.pushed = false; document.body.classList.remove("pushed"); post({ op: "detail", title: null }); }
      render();
    }
  }
  window.addEventListener("resize", measure);

  window.Page = {
    reply,
    init(o) {
      S.page = o.page || "memory";
      if (S.page === "plugins" && ["plugins", "usage", "processes", "settings"].includes(o.tab)) S.tab = o.tab;
      S.platform = o.platform || "ios";
      S.launch = o.launch || {};
      document.documentElement.dataset.platform = S.platform;
      applyTheme(o.theme);
      S.narrow = window.innerWidth < 640;
      render();
      const l = S.launch;
      if (S.page === "plugins") {
        if (S.tab === "usage") loadUsage();
        if (S.tab === "processes") loadProcs();
        loadEnv();
        loadPlugins().then(() => {
          if (l.plugin) { const p = S.plugins && S.plugins.find((x) => x.name === l.plugin || x.name.endsWith("-" + l.plugin)); if (p) $(`[data-act="plugin"][data-v="${CSS.escape(p.name)}"]`)?.click(); }
        });
      } else {
        loadMemory().then(() => {
          // Screenshots: -pageFile <path, or agentix, gemini or claude> opens it, -pageDays <n> picks the last n days.
          const days = S.tl ? S.tl.days : [];
          if (l.days > 1 && days.length) setRange(days[Math.max(0, days.length - l.days)].day, days[days.length - 1].day);
          if (l.file) pick(l.file === "first" ? "preferences.md" : l.file);
        });
      }
    },
    setTheme: applyTheme,
    // Environment's sections (the native segmented control); the Wiki page has no tabs.
    setTab(v) {
      if (S.page !== "plugins" || S.tab === v) return;
      if (S.pushed) popDetail();
      S.tab = v; S.searching = false; S.query = ""; S.adding = null; S.field = null; S.secretsEdit = false; S.reposEdit = false;
      render();
      if (v === "usage") loadUsage();
      else if (v === "processes") loadProcs();
      else if (v !== "plugins") loadEnv();
    },
    command(name) {
      switch (name) {
        case "back": popDetail(); render(); break;
        case "search":
          if (S.narrow && S.pushed) { popDetail(); }
          S.searching = !S.searching;
          if (!S.searching) S.query = "";
          render();
          if (S.searching) $("#q")?.focus();
          break;
        case "new":
          if (S.page === "plugins" && S.tab === "settings") {
            S.adding = S.adding ?? ""; render(); $("#repoin")?.focus();
          } else if (S.page === "memory") {
            S.newFile = "topics/"; render();
            const el = $("#newfile"); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
          }
          break;
        case "refresh":
          if (S.tab === "usage") loadUsage();
          else if (S.tab === "processes") loadProcs();
          break;
        case "checkAll":
          for (const p of S.plugins || []) if (p.enabled && p.checkable) runCheck(p.name);
          break;
      }
    },
  };
  post({ op: "ready" });
})();
