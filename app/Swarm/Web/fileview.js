// Unified document & file viewer rendered inside index.html?mode=artifact (setFile / fileCommand).
// Shares SwarmMarkdown (GFM, KaTeX, Mermaid, Alerts, Carousel, tables, lightbox) and tokens.css.
"use strict";

(function () {
  const root = document.getElementById("root");
  if (!root) return;

  const esc = (v) => (window.SwarmMarkdown ? window.SwarmMarkdown.escapeHtml(v) : String(v ?? ""));
  const postToSwift = (msg) => {
    const kit = window.SwarmChat && window.SwarmChat.kit;
    if (kit && kit.postToSwift) kit.postToSwift(msg);
    else if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.swarm) {
      window.webkit.messageHandlers.swarm.postMessage(msg);
    }
  };
  const hydrateRich = (el) => {
    const kit = window.SwarmChat && window.SwarmChat.kit;
    if (kit && kit.hydrateRichContent) kit.hydrateRichContent(el);
  };

  const state = {
    active: false,
    msg: null,
    viewKind: "code", // markdown | csv | json | jsonl | diff | code | directory | archive
    mode: "preview",  // preview | source
    wrap: true,
    findOpen: false,
    findQuery: "",
    findMatches: [],
    findIndex: -1,
    tocOpen: false,
    headings: [],
    csv: null,
    csvFilter: "",
    csvSortCol: null,
    csvSortDir: 1,
    csvShown: 400,
    jsonData: null,
    jsonError: null,
    jsonFilter: "",
    jsonCollapsed: new Set(),
    jsonlRows: [],
    jsonlFilter: "",
    jsonlOpen: new Set(),
    jsonlShown: 200,
    dirFilter: "",
    markedStart: null,
    markedEnd: null,
    inspector: null,
  };

  const LANG_MAP = {
    js: "js", mjs: "js", cjs: "js", jsx: "jsx",
    ts: "ts", tsx: "tsx", py: "python", swift: "swift",
    rs: "rust", go: "go", c: "c", h: "c", cpp: "cpp", hpp: "cpp", cc: "cpp",
    java: "java", kt: "kotlin", rb: "ruby", php: "php", r: "r",
    sh: "bash", bash: "bash", zsh: "zsh", fish: "bash",
    json: "json", jsonc: "jsonc", jsonl: "jsonl", ndjson: "jsonl",
    yaml: "yaml", yml: "yaml", toml: "toml", ini: "ini", env: "bash",
    css: "css", scss: "css", less: "css",
    html: "html", htm: "html", xml: "xml", svg: "svg", plist: "xml",
    diff: "diff", patch: "diff", sql: "sql",
    md: "markdown", markdown: "markdown", mdx: "markdown",
    csv: "csv", tsv: "tsv", txt: "text", rst: "text", log: "log",
  };

  function extOf(name) {
    const base = String(name || "").split("/").pop() || "";
    const low = base.toLowerCase();
    if (low === "dockerfile" || low.startsWith("dockerfile.")) return "dockerfile";
    if (low === "makefile") return "sh";
    const dot = low.lastIndexOf(".");
    return dot > 0 ? low.slice(dot + 1) : "";
  }

  function detectLang(name) {
    const ext = extOf(name);
    if (ext === "dockerfile") return "dockerfile";
    return LANG_MAP[ext] || "text";
  }

  function detectViewKind(msg) {
    if (msg.isDir) return "directory";
    if (msg.archive && Array.isArray(msg.entries)) return "archive";
    const ext = extOf(msg.name || msg.path);
    if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
    if (ext === "csv" || ext === "tsv") return "csv";
    if (ext === "json" || ext === "jsonc") return "json";
    if (ext === "jsonl" || ext === "ndjson") return "jsonl";
    if (ext === "diff" || ext === "patch") return "diff";
    return "code";
  }

  function canToggleMode(kind) {
    return kind === "markdown" || kind === "csv" || kind === "json" || kind === "jsonl" || kind === "diff";
  }

  function shortPath(p) {
    return String(p || "").replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
  }

  function dirOf(p) {
    const s = String(p || "");
    const idx = s.lastIndexOf("/");
    return idx > 0 ? s.slice(0, idx) : "/";
  }

  function fmtBytes(n) {
    const num = Number(n) || 0;
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(num < 10 * 1024 ? 1 : 0)} KB`;
    if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
    return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function fmtDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    if (sameDay) return `${hh}:${mm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }

  // Strip ANSI escape sequences from log files so logs stay clean and selectable.
  function stripAnsi(text) {
    return String(text || "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
  }

  // RFC 4180 CSV/TSV parser supporting quoted fields, escaped quotes, and embedded newlines.
  function parseDelimited(text, delimiter) {
    const src = String(text || "").replace(/^\uFEFF/, "");
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    const n = src.length;
    for (let i = 0; i < n; i += 1) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') { field += '"'; i += 1; }
          else inQuotes = false;
        } else {
          field += ch;
        }
      } else if (ch === '"' && !field) {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(field);
        field = "";
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && src[i + 1] === "\n") i += 1;
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
    if (field !== "" || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === "") {
      rows.pop();
    }
    if (!rows.length) return { headers: [], rows: [], numCols: new Set() };
    const headers = rows[0];
    const body = rows.slice(1).map((r, idx) => ({ idx: idx + 1, cells: r }));
    const colCount = Math.max(headers.length, ...body.slice(0, 100).map((r) => r.cells.length));
    while (headers.length < colCount) headers.push(`Col ${headers.length + 1}`);
    const numCols = new Set();
    for (let c = 0; c < colCount; c += 1) {
      let seen = 0;
      let numeric = 0;
      for (let i = 0; i < Math.min(body.length, 60); i += 1) {
        const raw = String(body[i].cells[c] ?? "").trim();
        if (!raw) continue;
        seen += 1;
        if (/^-?\d[\d,]*(?:\.\d+)?%?$/.test(raw)) numeric += 1;
      }
      if (seen > 0 && numeric / seen >= 0.75) numCols.add(c);
    }
    return { headers, rows: body, numCols };
  }

  function stripJsonc(text) {
    let out = "";
    let i = 0;
    const n = text.length;
    let inStr = false;
    while (i < n) {
      const ch = text[i];
      if (inStr) {
        out += ch;
        if (ch === "\\" && i + 1 < n) { out += text[i + 1]; i += 2; continue; }
        if (ch === '"') inStr = false;
        i += 1;
        continue;
      }
      if (ch === '"') { inStr = true; out += ch; i += 1; continue; }
      if (ch === "/" && text[i + 1] === "/") {
        while (i < n && text[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        i = end === -1 ? n : end + 2;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  }

  function parseJsonl(text) {
    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i].trim();
      if (!raw) continue;
      try {
        out.push({ line: i + 1, raw, data: JSON.parse(raw), valid: true });
      } catch (_) {
        out.push({ line: i + 1, raw, data: null, valid: false });
      }
    }
    return out;
  }

  function parseUnifiedDiff(text) {
    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    const files = [];
    let cur = null;
    let oldLn = 0;
    let newLn = 0;

    const ensureFile = (name) => {
      if (!cur) {
        cur = { name: name || "patch", adds: 0, dels: 0, rows: [] };
        files.push(cur);
      }
    };

    for (const line of lines) {
      if (line.startsWith("diff --git ")) {
        const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
        cur = { name: m ? m[2] : line.slice(11), adds: 0, dels: 0, rows: [] };
        files.push(cur);
        continue;
      }
      if (line.startsWith("+++ ")) {
        const f = line.slice(4).replace(/^b\//, "").trim();
        if (!cur) {
          cur = { name: f || "patch", adds: 0, dels: 0, rows: [] };
          files.push(cur);
        } else if (f && f !== "/dev/null") {
          cur.name = f;
        }
        continue;
      }
      if (line.startsWith("--- ") || line.startsWith("index ") || line.startsWith("new file") || line.startsWith("deleted file")) {
        continue;
      }
      const hm = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hm) {
        ensureFile("patch");
        oldLn = Number(hm[1]);
        newLn = Number(hm[2]);
        cur.rows.push({ kind: "hunk", text: line });
        continue;
      }
      if (!cur) {
        if (!line.trim()) continue;
        ensureFile("patch");
      }
      if (line.startsWith("+")) {
        cur.adds += 1;
        cur.rows.push({ kind: "add", o: "", n: newLn++, sign: "+", text: line.slice(1) });
      } else if (line.startsWith("-")) {
        cur.dels += 1;
        cur.rows.push({ kind: "del", o: oldLn++, n: "", sign: "-", text: line.slice(1) });
      } else {
        cur.rows.push({ kind: "ctx", o: oldLn ? oldLn++ : "", n: newLn ? newLn++ : "", sign: " ", text: line.startsWith(" ") ? line.slice(1) : line });
      }
    }
    return files;
  }

  function emitState() {
    postToSwift({
      action: "fileState",
      viewKind: state.viewKind,
      mode: state.mode,
      canToggleMode: canToggleMode(state.viewKind),
      wrap: state.wrap,
      headingCount: state.headings.length,
      source: (state.msg && state.msg.source) || "",
    });
  }

  let pathResizeObs = null;
  function syncPathClip() {
    const el = root && root.querySelector(".fv-path-text");
    if (!el) return;
    const inner = el.querySelector(".fv-path-inner");
    const clipped = Boolean(inner && inner.offsetWidth > el.clientWidth + 1);
    el.classList.toggle("clipped", clipped);
  }
  function watchPathStrip() {
    if (pathResizeObs) {
      pathResizeObs.disconnect();
      pathResizeObs = null;
    }
    const el = root && root.querySelector(".fv-path-text");
    if (!el) return;
    syncPathClip();
    if (typeof ResizeObserver === "function") {
      pathResizeObs = new ResizeObserver(syncPathClip);
      pathResizeObs.observe(el);
    }
  }

  function renderPathStrip(msg) {
    const p = shortPath(msg.path || msg.name || "");
    const idx = p.lastIndexOf("/");
    const dir = idx >= 0 ? p.slice(0, idx + 1) : "";
    const name = idx >= 0 ? p.slice(idx + 1) : p;
    const pathInner = dir
      ? `<span class="fv-path-dir">${esc(dir)}</span><span class="fv-path-name">${esc(name)}</span>`
      : `<span class="fv-path-name">${esc(name)}</span>`;
    const badges = [];
    if (msg.source === "r2") badges.push(`<span class="fv-tag fv-tag-accent">Offline R2</span>`);
    if (msg.archive && msg.member) badges.push(`<span class="fv-tag">Archive</span>`);
    if (msg.size > 0 && !msg.isDir) badges.push(`<span class="fv-tag">${esc(fmtBytes(msg.size))}</span>`);
    return `<div class="fv-path-strip"><span class="fv-path-text" title="${esc(p)}"><span class="fv-path-inner">${pathInner}</span></span><span class="fv-tags">${badges.join("")}</span></div>`;
  }

  function renderChunkBanner(msg, position) {
    if (position === "top" && !msg.hasPrev) return "";
    if (position === "bottom" && !msg.hasMore) return "";
    if (position === "top") {
      return `<div class="fv-chunk-bar"><span>Showing from byte ${esc(fmtBytes(msg.offset || 0))}</span>` +
        `<div class="fv-chunk-actions"><button type="button" class="fv-pill" data-fv-chunk="prev">Load earlier</button>` +
        `<button type="button" class="fv-pill" data-fv-chunk="start">Start</button></div></div>`;
    }
    return `<div class="fv-chunk-bar"><span>Showing up to ${esc(fmtBytes(msg.nextOffset || 0))} of ${esc(fmtBytes(msg.size || 0))}</span>` +
      `<div class="fv-chunk-actions"><button type="button" class="fv-pill" data-fv-chunk="next">Load more</button>` +
      `<button type="button" class="fv-pill fv-pill-accent" data-fv-chunk="tail">Jump to end</button></div></div>`;
  }

  function renderCodeBody(text, lang, msg) {
    const cleanText = lang === "log" ? stripAnsi(text) : String(text || "");
    const normalized = cleanText.replace(/\r\n?/g, "\n");
    const lines = window.SwarmMarkdown.highlightLines(normalized, lang);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const baseLine = Number(msg.lineStartOffset) > 0 ? Number(msg.lineStartOffset) : 1;
    const rowsHtml = lines.map((html, idx) => {
      const ln = baseLine + idx;
      const marked = state.markedStart && ln >= state.markedStart && ln <= (state.markedEnd || state.markedStart);
      return `<tr class="fv-row${marked ? " marked" : ""}" id="fv-L${ln}">` +
        `<td class="fv-ln" data-fv-line="${ln}">${ln}</td>` +
        `<td class="fv-code">${html || " "}</td></tr>`;
    }).join("");
    const topBar = renderChunkBanner(msg, "top");
    const bottomBar = renderChunkBanner(msg, "bottom");
    const warn = state.jsonError ? `<div class="fv-notice">Invalid JSON (${esc(state.jsonError)})</div>` : "";
    return `${warn}${topBar}<div class="fv-code-surface${state.wrap ? "" : " nowrap"}">` +
      `<div class="fv-code-scroll"><table class="fv-code-table"><tbody>${rowsHtml}</tbody></table></div></div>${bottomBar}`;
  }

  function renderMarkdownPreview(msg) {
    const md = window.SwarmMarkdown;
    const prevBase = md.fileBaseDir;
    const prevMachine = md.fileMachine;
    md.fileBaseDir = msg.path ? dirOf(msg.path) : "";
    md.fileMachine = msg.machine || "";
    const html = md.render(msg.text || "");
    md.fileBaseDir = prevBase;
    md.fileMachine = prevMachine;
    return `<article class="artifact-doc md fv-md-article">${html}</article>`;
  }

  function collectHeadings(container) {
    const list = [];
    const nodes = container.querySelectorAll("h1, h2, h3");
    nodes.forEach((el, idx) => {
      const id = `fv-h-${idx}`;
      el.id = id;
      const level = Number(el.tagName.slice(1)) || 2;
      const text = (el.textContent || "").trim();
      if (text) list.push({ id, level, text });
    });
    state.headings = list;
  }

  function renderCsvView() {
    const csv = state.csv;
    if (!csv || !csv.headers.length) return `<div class="empty-state"><div class="empty-title">Empty table</div></div>`;
    const q = state.csvFilter.trim().toLowerCase();
    let rows = csv.rows;
    if (q) rows = rows.filter((r) => r.cells.some((c) => String(c ?? "").toLowerCase().includes(q)));
    if (state.csvSortCol !== null) {
      const col = state.csvSortCol;
      const dir = state.csvSortDir;
      const isNum = csv.numCols.has(col);
      rows = rows.slice().sort((a, b) => {
        const va = String(a.cells[col] ?? "").trim();
        const vb = String(b.cells[col] ?? "").trim();
        if (isNum) {
          const na = parseFloat(va.replace(/[,%]/g, ""));
          const nb = parseFloat(vb.replace(/[,%]/g, ""));
          if (!Number.isNaN(na) && !Number.isNaN(nb)) return (na - nb) * dir;
        }
        return va.localeCompare(vb) * dir;
      });
    }
    const visible = rows.slice(0, state.csvShown);
    const headCells = csv.headers.map((h, i) => {
      const arrow = state.csvSortCol === i ? `<span class="fv-sort-arrow">${state.csvSortDir > 0 ? "↑" : "↓"}</span>` : "";
      return `<th class="${csv.numCols.has(i) ? "num" : ""}" data-fv-sort="${i}">${esc(h)}${arrow}</th>`;
    }).join("");
    const bodyRows = visible.map((r) => {
      const tds = csv.headers.map((h, i) => {
        const val = String(r.cells[i] ?? "");
        return `<td class="${csv.numCols.has(i) ? "num" : ""}" data-fv-cell-label="${esc(`${h} #${r.idx}`)}" data-fv-cell-val="${esc(val)}">${esc(val)}</td>`;
      }).join("");
      return `<tr><td class="fv-row-idx">${r.idx}</td>${tds}</tr>`;
    }).join("");
    const moreBtn = rows.length > visible.length
      ? `<div class="fv-more-wrap"><button type="button" class="fv-pill" data-fv-csv-more="1">Show more (${rows.length - visible.length} remaining)</button></div>`
      : "";
    return `<div class="fv-subbar"><div class="fv-search-pill">` +
      `<span class="sym" style="--sym-size:15px" aria-hidden="true">search</span>` +
      `<input type="search" class="fv-filter-input" data-fv-filter="csv" value="${esc(state.csvFilter)}" placeholder="Filter rows"></div>` +
      `<span class="fv-stat">${rows.length} rows</span></div>` +
      `<div class="fv-table-card"><div class="fv-table-scroll"><table class="fv-data-table">` +
      `<thead><tr><th class="fv-row-idx">#</th>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table></div></div>${moreBtn}`;
  }

  function renderJsonNode(label, val, path, isRoot, depth) {
    const q = state.jsonFilter.trim().toLowerCase();
    const isObj = val !== null && typeof val === "object";
    const isArr = Array.isArray(val);
    const keyHtml = isRoot ? "" : `<span class="tok-prop">"${esc(label)}"</span><span>: </span>`;

    if (!isObj) {
      let valHtml = "";
      if (typeof val === "string") valHtml = `<span class="tok-str">"${esc(val)}"</span>`;
      else if (typeof val === "number") valHtml = `<span class="tok-num">${val}</span>`;
      else if (typeof val === "boolean") valHtml = `<span class="tok-kw">${val}</span>`;
      else valHtml = `<span class="fv-null">null</span>`;
      const hit = q && (String(label).toLowerCase().includes(q) || String(val).toLowerCase().includes(q));
      const copyVal = typeof val === "string" ? val : JSON.stringify(val);
      return `<div class="fv-jnode${isRoot ? " root" : ""}"><div class="fv-jrow${hit ? " hit" : ""}" data-fv-cell-label="${esc(path)}" data-fv-cell-val="${esc(copyVal)}">` +
        `<span class="fv-jcaret"></span>${keyHtml}${valHtml}</div></div>`;
    }

    const keys = isArr ? val.map((_, i) => i) : Object.keys(val);
    const collapsed = !q && (state.jsonCollapsed.has(path) || (depth >= 3 && !state.jsonCollapsed.has(`!${path}`) && keys.length > 12));
    const openTok = isArr ? "[" : "{";
    const closeTok = isArr ? "]" : "}";
    const meta = isArr ? `${keys.length} items` : `${keys.length} keys`;
    let children = "";
    if (!collapsed) {
      const cap = Math.min(keys.length, 300);
      for (let i = 0; i < cap; i += 1) {
        const k = keys[i];
        const childPath = isArr ? `${path}[${k}]` : `${path}.${k}`;
        children += renderJsonNode(String(k), val[k], childPath, false, depth + 1);
      }
      if (keys.length > cap) {
        children += `<div class="fv-jnode"><div class="fv-jrow"><span class="fv-jcaret"></span><span class="fv-jmeta">${keys.length - cap} more omitted</span></div></div>`;
      }
    }
    return `<div class="fv-jnode${isRoot ? " root" : ""}">` +
      `<div class="fv-jrow" data-fv-jtoggle="${esc(path)}">` +
      `<span class="fv-jcaret">${collapsed ? "▸" : "▾"}</span>${keyHtml}<span>${openTok}</span>` +
      `<span class="fv-jmeta">${meta}</span>${collapsed ? `<span>${closeTok}</span>` : ""}</div>` +
      `${children}${collapsed ? "" : `<div class="fv-jrow"><span class="fv-jcaret"></span><span>${closeTok}</span></div>`}</div>`;
  }

  function renderJsonView() {
    if (state.jsonError) return renderCodeBody(state.msg.text || "", "json", state.msg);
    return `<div class="fv-subbar"><div class="fv-search-pill">` +
      `<span class="sym" style="--sym-size:15px" aria-hidden="true">search</span>` +
      `<input type="search" class="fv-filter-input" data-fv-filter="json" value="${esc(state.jsonFilter)}" placeholder="Search keys or values"></div>` +
      `<button type="button" class="fv-pill" data-fv-json-all="expand">Expand</button>` +
      `<button type="button" class="fv-pill" data-fv-json-all="collapse">Collapse</button></div>` +
      `<div class="fv-tree-card">${renderJsonNode("root", state.jsonData, "$", true, 0)}</div>`;
  }

  function summarizeJsonlRow(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { badge: "", badgeCls: "", title: JSON.stringify(data), metric: "" };
    }
    const statusKey = ["status", "level", "severity", "state", "type", "event"].find((k) => typeof data[k] === "string");
    const badge = statusKey ? String(data[statusKey]) : "";
    const low = badge.toLowerCase();
    let badgeCls = "fv-st-neutral";
    if (/^(ok|pass|passed|success|done|completed|info)$/.test(low)) badgeCls = "fv-st-ok";
    else if (/^(warn|warning|pending|retry|slow)$/.test(low)) badgeCls = "fv-st-warn";
    else if (/^(err|error|fail|failed|fatal|critical)$/.test(low)) badgeCls = "fv-st-err";

    const msgKey = ["message", "msg", "note", "summary", "text", "error", "title", "tool", "name", "action"].find((k) => typeof data[k] === "string" && data[k]);
    const parts = [];
    if (msgKey) parts.push(String(data[msgKey]));
    for (const [k, v] of Object.entries(data)) {
      if (k === statusKey || k === msgKey) continue;
      if (v === null || typeof v === "object") continue;
      if (parts.length >= 3) break;
      parts.push(`${k}=${v}`);
    }
    const metricKey = ["reward", "score", "loss", "latency_ms", "duration_ms", "ms", "tokens"].find((k) => typeof data[k] === "number");
    const metric = metricKey ? `${metricKey === "latency_ms" || metricKey === "duration_ms" ? `${data[metricKey]}ms` : data[metricKey]}` : "";
    return { badge, badgeCls, title: parts.join(" ") || JSON.stringify(data), metric };
  }

  function renderJsonlView() {
    const q = state.jsonlFilter.trim().toLowerCase();
    const filtered = q ? state.jsonlRows.filter((r) => r.raw.toLowerCase().includes(q)) : state.jsonlRows;
    const visible = filtered.slice(0, state.jsonlShown);
    const items = visible.map((r) => {
      const open = state.jsonlOpen.has(r.line);
      const sum = r.valid ? summarizeJsonlRow(r.data) : { badge: "raw", badgeCls: "fv-st-warn", title: r.raw, metric: "" };
      const detail = open
        ? `<div class="fv-jsonl-detail">${r.valid ? renderJsonNode("root", r.data, `$[${r.line}]`, true, 0) : `<pre>${esc(r.raw)}</pre>`}</div>`
        : "";
      return `<div class="fv-jsonl-item${open ? " open" : ""}">` +
        `<div class="fv-jsonl-head" data-fv-jsonl-toggle="${r.line}">` +
        `<span class="fv-jsonl-ln">L${r.line}</span>` +
        `${sum.badge ? `<span class="fv-st ${sum.badgeCls}">${esc(sum.badge)}</span>` : ""}` +
        `<span class="fv-jsonl-sum">${esc(sum.title)}</span>` +
        `${sum.metric ? `<span class="fv-jsonl-metric">${esc(sum.metric)}</span>` : ""}</div>${detail}</div>`;
    }).join("");
    const moreBtn = filtered.length > visible.length
      ? `<div class="fv-more-wrap"><button type="button" class="fv-pill" data-fv-jsonl-more="1">Show more (${filtered.length - visible.length} remaining)</button></div>`
      : "";
    return `<div class="fv-subbar"><div class="fv-search-pill">` +
      `<span class="sym" style="--sym-size:15px" aria-hidden="true">search</span>` +
      `<input type="search" class="fv-filter-input" data-fv-filter="jsonl" value="${esc(state.jsonlFilter)}" placeholder="Filter records"></div>` +
      `<span class="fv-stat">${filtered.length} records</span></div>` +
      `<div class="fv-jsonl-list">${items}</div>${moreBtn}`;
  }

  function renderDiffView(text) {
    const files = parseUnifiedDiff(text);
    if (!files.length) return renderCodeBody(text, "diff", state.msg);
    return files.map((f) => {
      const rows = f.rows.map((r) => {
        if (r.kind === "hunk") return `<tr class="fv-d-hunk"><td colspan="4">${esc(r.text)}</td></tr>`;
        const cls = r.kind === "add" ? "fv-d-add" : r.kind === "del" ? "fv-d-del" : "";
        return `<tr class="${cls}"><td class="fv-d-ln">${r.o}</td><td class="fv-d-ln">${r.n}</td><td class="fv-d-sign">${r.sign}</td><td class="fv-d-code">${esc(r.text || " ")}</td></tr>`;
      }).join("");
      return `<div class="fv-diff-card"><div class="fv-diff-head">` +
        `<span class="fv-diff-name">${esc(f.name)}</span>` +
        `<span class="fv-diff-stats"><span class="tok-add">+${f.adds}</span> <span class="tok-del">-${f.dels}</span></span></div>` +
        `<div class="fv-code-scroll"><table class="fv-diff-table"><tbody>${rows}</tbody></table></div></div>`;
    }).join("");
  }

  function fileBadgeInfo(entry) {
    if (entry.is_dir) return { cls: "ico-dir", glyph: "folder" };
    const ext = extOf(entry.name);
    if (ext === "md" || ext === "markdown" || ext === "mdx") return { cls: "ico-md", glyph: "description" };
    if (ext === "html" || ext === "htm" || ext === "svg") return { cls: "ico-html", glyph: "public" };
    if (ext === "csv" || ext === "tsv" || ext === "json" || ext === "jsonl") return { cls: "ico-data", glyph: "table_chart" };
    if (["png", "jpg", "jpeg", "gif", "webp", "heic", "avif"].includes(ext)) return { cls: "ico-img", glyph: "image" };
    if (["mp4", "mov", "m4v", "webm", "mp3", "m4a", "wav"].includes(ext)) return { cls: "ico-media", glyph: "play_circle" };
    if (["zip", "tar", "gz", "tgz"].includes(ext)) return { cls: "ico-arch", glyph: "folder_zip" };
    return { cls: "ico-file", glyph: "code" };
  }

  function renderDirectoryOrArchiveView(msg) {
    const entries = Array.isArray(msg.entries) ? msg.entries : [];
    const q = state.dirFilter.trim().toLowerCase();
    const filtered = q ? entries.filter((e) => String(e.path || e.name || "").toLowerCase().includes(q)) : entries;
    const isArchive = Boolean(msg.archive);

    let crumbsHtml = "";
    if (!isArchive && msg.path) {
      const parts = String(msg.path).split("/").filter(Boolean);
      const crumbs = [{ label: "/", path: "/" }];
      let acc = "";
      for (const seg of parts) {
        acc += `/${seg}`;
        crumbs.push({ label: seg, path: acc });
      }
      crumbsHtml = `<div class="fv-crumbs">${crumbs.map((c, idx) =>
        `${idx > 0 ? `<span class="fv-crumb-sep">/</span>` : ""}` +
        `<button type="button" class="fv-crumb${idx === crumbs.length - 1 ? " cur" : ""}" data-fv-open-path="${esc(c.path)}">${esc(c.label)}</button>`
      ).join("")}</div>`;
    }

    const listHtml = filtered.length
      ? `<div class="fv-dir-card">${filtered.map((e) => {
          const ico = fileBadgeInfo(e);
          const meta = e.is_dir ? "" : fmtBytes(e.size);
          const sub = e.modified ? fmtDate(e.modified) : (isArchive && e.path !== e.name ? e.path : "");
          const attr = isArchive
            ? (e.is_dir ? "" : `data-fv-archive-member="${esc(e.path)}"`)
            : `data-fv-open-path="${esc(e.path)}"`;
          return `<button type="button" class="fv-dir-row" ${attr}>` +
            `<span class="fv-dir-ico ${ico.cls}"><span class="sym" style="--sym-size:17px" aria-hidden="true">${ico.glyph}</span></span>` +
            `<span class="fv-dir-main"><span class="fv-dir-name">${esc(e.name)}</span>` +
            `${sub ? `<span class="fv-dir-sub">${esc(sub)}</span>` : ""}</span>` +
            `${meta ? `<span class="fv-dir-meta">${esc(meta)}</span>` : ""}` +
            `<span class="sym fv-dir-chev" style="--sym-size:16px" aria-hidden="true">chevron_right</span></button>`;
        }).join("")}</div>`
      : `<div class="empty-state"><div class="empty-title">No matching items</div></div>`;

    const truncNote = msg.entriesTruncated ? `<div class="fv-notice">Showing first ${entries.length} items</div>` : "";
    return `${crumbsHtml}<div class="fv-subbar"><div class="fv-search-pill">` +
      `<span class="sym" style="--sym-size:15px" aria-hidden="true">search</span>` +
      `<input type="search" class="fv-filter-input" data-fv-filter="dir" value="${esc(state.dirFilter)}" placeholder="Filter items"></div>` +
      `<span class="fv-stat">${filtered.length} items</span></div>${listHtml}${truncNote}`;
  }

  function renderOverlays() {
    const findHtml = state.findOpen
      ? `<div class="fv-find-bar" id="fv-find-bar">` +
        `<span class="sym" style="--sym-size:15px" aria-hidden="true">search</span>` +
        `<input id="fv-find-input" type="search" value="${esc(state.findQuery)}" placeholder="Find in file">` +
        `<span class="fv-find-count" id="fv-find-count">${state.findMatches.length ? `${state.findIndex + 1}/${state.findMatches.length}` : (state.findQuery ? "0" : "")}</span>` +
        `<button type="button" class="fv-icon-btn" data-fv-find-step="-1" aria-label="Previous match"><span class="sym" style="--sym-size:16px">keyboard_arrow_up</span></button>` +
        `<button type="button" class="fv-icon-btn" data-fv-find-step="1" aria-label="Next match"><span class="sym" style="--sym-size:16px">keyboard_arrow_down</span></button>` +
        `<button type="button" class="fv-icon-btn" data-fv-find-close="1" aria-label="Close"><span class="sym" style="--sym-size:16px">close</span></button></div>`
      : "";
    const tocHtml = state.tocOpen && state.headings.length
      ? `<div class="fv-toc-card" id="fv-toc-card"><div class="fv-toc-head"><span>Outline</span>` +
        `<button type="button" class="fv-icon-btn" data-fv-toc-close="1" aria-label="Close"><span class="sym" style="--sym-size:16px">close</span></button></div>` +
        `${state.headings.map((h) => `<button type="button" class="fv-toc-item lvl-${h.level}" data-fv-jump="${esc(h.id)}">${esc(h.text)}</button>`).join("")}</div>`
      : "";
    const inspectorHtml = state.inspector
      ? `<div class="fv-inspector" id="fv-inspector"><div class="fv-insp-head"><span>${esc(state.inspector.label)}</span>` +
        `<div class="fv-insp-actions"><button type="button" class="fv-pill fv-pill-accent" data-fv-copy-insp="1">Copy</button>` +
        `<button type="button" class="fv-pill" data-fv-close-insp="1">Close</button></div></div>` +
        `<div class="fv-insp-val">${esc(state.inspector.value)}</div></div>`
      : "";
    return `${findHtml}${tocHtml}${inspectorHtml}`;
  }

  function paint() {
    if (!state.active || !state.msg) return;
    const msg = state.msg;
    const isWide = state.viewKind !== "markdown" || state.mode === "source";
    root.classList.toggle("fv-wide", isWide);

    let bodyHtml = "";
    if (state.viewKind === "directory" || state.viewKind === "archive") {
      bodyHtml = renderDirectoryOrArchiveView(msg);
    } else if (state.mode === "source" || state.viewKind === "code") {
      const lang = state.viewKind === "json" ? "json" : detectLang(msg.name || msg.path);
      let src = msg.text || "";
      if (state.viewKind === "json" && !state.jsonError && state.jsonData !== null) {
        try { src = JSON.stringify(state.jsonData, null, 2); } catch (_) {}
      }
      bodyHtml = renderCodeBody(src, lang, msg);
    } else if (state.viewKind === "markdown") {
      bodyHtml = renderMarkdownPreview(msg);
    } else if (state.viewKind === "csv") {
      bodyHtml = renderCsvView();
    } else if (state.viewKind === "json") {
      bodyHtml = renderJsonView();
    } else if (state.viewKind === "jsonl") {
      bodyHtml = renderJsonlView();
    } else if (state.viewKind === "diff") {
      bodyHtml = renderDiffView(msg.text || "");
    }

    const showStrip = state.viewKind !== "directory";
    root.innerHTML = `<div class="fv-shell arrive">${renderOverlays()}${showStrip ? renderPathStrip(msg) : ""}<div class="fv-content" id="fv-content">${bodyHtml}</div></div>`;
    if (showStrip) watchPathStrip();

    const contentEl = document.getElementById("fv-content");
    if (state.viewKind === "markdown" && state.mode === "preview" && contentEl) {
      collectHeadings(contentEl);
      hydrateRich(contentEl);
    } else {
      state.headings = [];
    }

    if (state.findOpen && state.findQuery) {
      applyFindHighlights(false);
    }

    if (state.mode === "source" || state.viewKind === "code") {
      if (state.markedStart) {
        const target = document.getElementById(`fv-L${state.markedStart}`);
        if (target) {
          requestAnimationFrame(() => target.scrollIntoView({ block: "center" }));
        }
      }
    }
    emitState();
  }

  function clearFindMarks() {
    const contentEl = document.getElementById("fv-content");
    if (!contentEl) return;
    contentEl.querySelectorAll("mark.fv-find-hit").forEach((m) => {
      m.replaceWith(document.createTextNode(m.textContent || ""));
    });
    contentEl.normalize();
    state.findMatches = [];
    state.findIndex = -1;
  }

  function applyFindHighlights(scrollToFirst) {
    clearFindMarks();
    const contentEl = document.getElementById("fv-content");
    const countEl = document.getElementById("fv-find-count");
    const q = state.findQuery.trim();
    if (!contentEl || !q) {
      if (countEl) countEl.textContent = "";
      return;
    }
    const walker = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.classList.contains("fv-ln") || parent.classList.contains("fv-row-idx") || parent.closest("script, style")) continue;
      if ((node.nodeValue || "").toLowerCase().includes(q.toLowerCase())) nodes.push(node);
    }
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    for (const n of nodes) {
      const frag = document.createDocumentFragment();
      let last = 0;
      const text = n.nodeValue || "";
      text.replace(re, (m, offset) => {
        if (offset > last) frag.appendChild(document.createTextNode(text.slice(last, offset)));
        const mk = document.createElement("mark");
        mk.className = "fv-find-hit";
        mk.textContent = m;
        frag.appendChild(mk);
        state.findMatches.push(mk);
        last = offset + m.length;
      });
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      n.replaceWith(frag);
    }
    if (state.findMatches.length) {
      state.findIndex = 0;
      focusMatch(scrollToFirst !== false);
    } else if (countEl) {
      countEl.textContent = "0";
    }
  }

  function focusMatch(doScroll) {
    const countEl = document.getElementById("fv-find-count");
    state.findMatches.forEach((m, i) => m.classList.toggle("cur", i === state.findIndex));
    if (doScroll && state.findMatches[state.findIndex]) {
      state.findMatches[state.findIndex].scrollIntoView({ behavior: "smooth", block: "center" });
    }
    if (countEl) countEl.textContent = `${state.findIndex + 1}/${state.findMatches.length}`;
  }

  function stepFind(dir) {
    if (!state.findMatches.length) return;
    state.findIndex = (state.findIndex + dir + state.findMatches.length) % state.findMatches.length;
    focusMatch(true);
  }

  function set(msg) {
    state.active = true;
    state.msg = msg;
    state.viewKind = detectViewKind(msg);
    state.markedStart = msg.lineStart || null;
    state.markedEnd = msg.lineEnd || msg.lineStart || null;
    state.findOpen = false;
    state.findQuery = "";
    state.findMatches = [];
    state.findIndex = -1;
    state.tocOpen = false;
    state.inspector = null;
    state.csvFilter = "";
    state.csvSortCol = null;
    state.csvSortDir = 1;
    state.csvShown = 400;
    state.jsonFilter = "";
    state.jsonCollapsed = new Set();
    state.jsonError = null;
    state.jsonData = null;
    state.jsonlFilter = "";
    state.jsonlOpen = new Set();
    state.jsonlShown = 200;
    state.dirFilter = "";

    const preferSource = Boolean(msg.preferSource || (msg.lineStart && msg.lineStart > 0));
    state.mode = (!canToggleMode(state.viewKind) || preferSource) ? "source" : "preview";

    if (state.viewKind === "csv") {
      const ext = extOf(msg.name || msg.path);
      state.csv = parseDelimited(msg.text || "", ext === "tsv" ? "\t" : ",");
    } else if (state.viewKind === "json") {
      try {
        const ext = extOf(msg.name || msg.path);
        const raw = ext === "jsonc" ? stripJsonc(msg.text || "") : (msg.text || "");
        state.jsonData = JSON.parse(raw);
      } catch (e) {
        state.jsonError = e && e.message ? e.message : "Parse error";
        state.mode = "source";
      }
    } else if (state.viewKind === "jsonl") {
      state.jsonlRows = parseJsonl(msg.text || "");
    }

    paint();
    if (!state.markedStart) window.scrollTo(0, 0);
  }

  function command(msg) {
    if (!state.active) return;
    const cmd = msg.command || "";
    if (cmd === "toggleMode") {
      if (!canToggleMode(state.viewKind)) return;
      state.mode = state.mode === "preview" ? "source" : "preview";
      state.tocOpen = false;
      state.inspector = null;
      paint();
    } else if (cmd === "toggleWrap") {
      state.wrap = !state.wrap;
      const surf = root.querySelector(".fv-code-surface");
      if (surf) surf.classList.toggle("nowrap", !state.wrap);
      emitState();
    } else if (cmd === "find") {
      state.findOpen = true;
      state.tocOpen = false;
      paint();
      const inp = document.getElementById("fv-find-input");
      if (inp) { inp.focus(); inp.select(); }
    } else if (cmd === "closeFind") {
      state.findOpen = false;
      state.findQuery = "";
      clearFindMarks();
      paint();
    } else if (cmd === "toc") {
      if (state.viewKind === "markdown" && state.mode !== "preview") {
        state.mode = "preview";
        state.tocOpen = true;
        paint();
      } else {
        state.tocOpen = !state.tocOpen;
        paint();
      }
    } else if (cmd === "jumpLines") {
      state.markedStart = msg.lineStart || null;
      state.markedEnd = msg.lineEnd || msg.lineStart || null;
      if (state.markedStart && canToggleMode(state.viewKind)) state.mode = "source";
      paint();
    }
  }

  // Event delegation on #root while file viewer is active.
  root.addEventListener("click", (e) => {
    if (!state.active) return;
    const el = e.target.closest("[data-fv-line], [data-fv-sort], [data-fv-cell-val], [data-fv-jtoggle], [data-fv-json-all], [data-fv-jsonl-toggle], [data-fv-open-path], [data-fv-archive-member], [data-fv-chunk], [data-fv-find-step], [data-fv-find-close], [data-fv-toc-close], [data-fv-jump], [data-fv-copy-insp], [data-fv-close-insp], [data-fv-csv-more], [data-fv-jsonl-more]");
    if (!el) return;

    if (el.dataset.fvLine) {
      const ln = Number(el.dataset.fvLine);
      state.markedStart = ln;
      state.markedEnd = ln;
      const base = (state.msg && state.msg.path) || (state.msg && state.msg.name) || "";
      postToSwift({ action: "copyText", text: `${base}:${ln}` });
      root.querySelectorAll(".fv-row.marked").forEach((r) => r.classList.remove("marked"));
      const row = document.getElementById(`fv-L${ln}`);
      if (row) row.classList.add("marked");
      return;
    }
    if (el.dataset.fvSort !== undefined) {
      const col = Number(el.dataset.fvSort);
      if (state.csvSortCol === col) state.csvSortDir = -state.csvSortDir;
      else { state.csvSortCol = col; state.csvSortDir = (state.csv && state.csv.numCols.has(col)) ? -1 : 1; }
      paint();
      return;
    }
    if (el.dataset.fvCellVal !== undefined) {
      state.inspector = { label: el.dataset.fvCellLabel || "Value", value: el.dataset.fvCellVal };
      paint();
      return;
    }
    if (el.dataset.fvJtoggle) {
      const p = el.dataset.fvJtoggle;
      if (state.jsonCollapsed.has(p)) {
        state.jsonCollapsed.delete(p);
        state.jsonCollapsed.add(`!${p}`);
      } else {
        state.jsonCollapsed.delete(`!${p}`);
        state.jsonCollapsed.add(p);
      }
      paint();
      return;
    }
    if (el.dataset.fvJsonAll) {
      state.jsonCollapsed.clear();
      if (el.dataset.fvJsonAll === "collapse") {
        const walk = (v, p) => {
          if (v && typeof v === "object") {
            if (p !== "$") state.jsonCollapsed.add(p);
            if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`));
            else Object.keys(v).forEach((k) => walk(v[k], `${p}.${k}`));
          }
        };
        walk(state.jsonData, "$");
      } else {
        const walk = (v, p) => {
          if (v && typeof v === "object") {
            state.jsonCollapsed.add(`!${p}`);
            if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`));
            else Object.keys(v).forEach((k) => walk(v[k], `${p}.${k}`));
          }
        };
        walk(state.jsonData, "$");
      }
      paint();
      return;
    }
    if (el.dataset.fvJsonlToggle) {
      const ln = Number(el.dataset.fvJsonlToggle);
      if (state.jsonlOpen.has(ln)) state.jsonlOpen.delete(ln);
      else state.jsonlOpen.add(ln);
      paint();
      return;
    }
    if (el.dataset.fvOpenPath) {
      const target = el.dataset.fvOpenPath;
      const withMachine = state.msg && state.msg.machine ? `${state.msg.machine}:${target}` : target;
      postToSwift({ action: "openFileLink", path: withMachine });
      return;
    }
    if (el.dataset.fvArchiveMember) {
      postToSwift({
        action: "openArchiveMember",
        archivePath: (state.msg && state.msg.path) || "",
        member: el.dataset.fvArchiveMember,
      });
      return;
    }
    if (el.dataset.fvChunk) {
      postToSwift({
        action: "loadFileChunk",
        kind: el.dataset.fvChunk,
        offset: (state.msg && state.msg.offset) || 0,
        nextOffset: (state.msg && state.msg.nextOffset) || 0,
      });
      return;
    }
    if (el.dataset.fvFindStep) { stepFind(Number(el.dataset.fvFindStep)); return; }
    if (el.dataset.fvFindClose) { command({ command: "closeFind" }); return; }
    if (el.dataset.fvTocClose) { state.tocOpen = false; paint(); return; }
    if (el.dataset.fvJump) {
      const target = document.getElementById(el.dataset.fvJump);
      state.tocOpen = false;
      paint();
      const after = document.getElementById(el.dataset.fvJump);
      if (after || target) (after || target).scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (el.dataset.fvCopyInsp && state.inspector) {
      postToSwift({ action: "copyText", text: state.inspector.value });
      state.inspector = null;
      paint();
      return;
    }
    if (el.dataset.fvCloseInsp) { state.inspector = null; paint(); return; }
    if (el.dataset.fvCsvMore) { state.csvShown += 500; paint(); return; }
    if (el.dataset.fvJsonlMore) { state.jsonlShown += 200; paint(); return; }
  });

  root.addEventListener("input", (e) => {
    if (!state.active) return;
    if (e.target.id === "fv-find-input") {
      state.findQuery = e.target.value || "";
      applyFindHighlights(true);
      return;
    }
    const kind = e.target.dataset && e.target.dataset.fvFilter;
    if (!kind) return;
    const val = e.target.value || "";
    const pos = e.target.selectionStart;
    if (kind === "csv") state.csvFilter = val;
    else if (kind === "json") state.jsonFilter = val;
    else if (kind === "jsonl") state.jsonlFilter = val;
    else if (kind === "dir") state.dirFilter = val;
    paint();
    const again = root.querySelector(`[data-fv-filter="${kind}"]`);
    if (again) {
      again.focus();
      try { again.setSelectionRange(pos, pos); } catch (_) {}
    }
  });

  document.addEventListener("keydown", (e) => {
    if (!state.active) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      command({ command: "find" });
    } else if (e.key === "Escape") {
      if (state.findOpen) command({ command: "closeFind" });
      else if (state.tocOpen || state.inspector) { state.tocOpen = false; state.inspector = null; paint(); }
    } else if (e.key === "Enter" && document.activeElement && document.activeElement.id === "fv-find-input") {
      e.preventDefault();
      stepFind(e.shiftKey ? -1 : 1);
    }
  });

  window.SwarmFileView = {
    set,
    command,
    clear: () => { state.active = false; root.classList.remove("fv-wide"); },
    getState: () => ({
      active: state.active,
      viewKind: state.viewKind,
      mode: state.mode,
      wrap: state.wrap,
      headings: state.headings.length,
      findMatches: state.findMatches.length,
    }),
  };
})();
