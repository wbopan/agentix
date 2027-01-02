// Entry point for the unified document & file viewer (`window.SwarmFileView`, bundled into app.js).
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { FileViewApp, type FileViewActions, type FileViewState, type Heading } from "./FileView";
import { canToggleMode, detectViewKind, extOf, parseDelimited, parseJsonl, stripJsonc, type FileMessage } from "./parsers";
import { t } from "../shared/i18n";

const rootEl = document.getElementById("root");
if (rootEl) {
  let reactRoot: Root | null = null;
  let findMatches: HTMLElement[] = [];
  let lastHydratedKey = "";
  let scrollMarkedOnPaint = false;

  const postToSwift = (msg: Record<string, unknown>) => {
    const kit = window.SwarmChat?.kit;
    if (kit?.postToSwift) kit.postToSwift(msg);
    else window.webkit?.messageHandlers?.swarm?.postMessage(msg);
  };
  const hydrateRich = (el: HTMLElement) => {
    const kit = window.SwarmChat?.kit;
    if (kit?.hydrateRichContent) kit.hydrateRichContent(el);
  };

  const state: FileViewState = {
    active: false,
    msg: null,
    viewKind: "code",
    mode: "preview",
    wrap: true,
    findOpen: false,
    findQuery: "",
    findCount: 0,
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

  function emitState() {
    postToSwift({
      action: "fileState",
      viewKind: state.viewKind,
      mode: state.mode,
      canToggleMode: canToggleMode(state.viewKind),
      wrap: state.wrap,
      headingCount: state.headings.length,
      source: state.msg?.source || "",
    });
  }

  function clearFindMarks() {
    const contentEl = document.getElementById("fv-content");
    if (!contentEl) return;
    contentEl.querySelectorAll("mark.fv-find-hit").forEach((m) => {
      m.replaceWith(document.createTextNode(m.textContent || ""));
    });
    contentEl.normalize();
    findMatches = [];
    state.findCount = 0;
    state.findIndex = -1;
  }

  function focusMatch(doScroll: boolean) {
    const countEl = document.getElementById("fv-find-count");
    findMatches.forEach((m, i) => m.classList.toggle("cur", i === state.findIndex));
    if (doScroll && findMatches[state.findIndex]) {
      findMatches[state.findIndex].scrollIntoView({ behavior: "smooth", block: "center" });
    }
    if (countEl) countEl.textContent = findMatches.length ? `${state.findIndex + 1}/${findMatches.length}` : (state.findQuery ? "0" : "");
  }

  function applyFindHighlights(scrollToFirst: boolean) {
    clearFindMarks();
    const contentEl = document.getElementById("fv-content");
    const countEl = document.getElementById("fv-find-count");
    const q = state.findQuery.trim();
    if (!contentEl || !q) {
      if (countEl) countEl.textContent = "";
      return;
    }
    const walker = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.classList.contains("fv-ln") || parent.classList.contains("fv-row-idx") || parent.closest("script, style")) continue;
      if ((node.nodeValue || "").toLowerCase().includes(q.toLowerCase())) nodes.push(node as Text);
    }
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    for (const n of nodes) {
      const frag = document.createDocumentFragment();
      let last = 0;
      const text = n.nodeValue || "";
      text.replace(re, (m, offset: number) => {
        if (offset > last) frag.appendChild(document.createTextNode(text.slice(last, offset)));
        const mk = document.createElement("mark");
        mk.className = "fv-find-hit";
        mk.textContent = m;
        frag.appendChild(mk);
        findMatches.push(mk);
        last = offset + m.length;
        return m;
      });
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      n.replaceWith(frag);
    }
    state.findCount = findMatches.length;
    if (findMatches.length) {
      state.findIndex = 0;
      focusMatch(scrollToFirst);
    } else if (countEl) {
      countEl.textContent = "0";
    }
  }

  function stepFind(dir: number) {
    if (!findMatches.length) return;
    state.findIndex = (state.findIndex + dir + findMatches.length) % findMatches.length;
    focusMatch(true);
  }

  function collectHeadings(container: HTMLElement): Heading[] {
    const list: Heading[] = [];
    container.querySelectorAll("h1, h2, h3").forEach((el, idx) => {
      const id = `fv-h-${idx}`;
      el.id = id;
      const level = Number(el.tagName.slice(1)) || 2;
      const text = (el.textContent || "").trim();
      if (text) list.push({ id, level, text });
    });
    return list;
  }

  const actions: FileViewActions = {
    postToSwift,
    onMarkLine(ln) {
      state.markedStart = ln;
      state.markedEnd = ln;
      const base = state.msg?.path || state.msg?.name || "";
      postToSwift({ action: "copyText", text: `${base}:${ln}` });
      paint();
    },
    onSortCsv(col) {
      if (state.csvSortCol === col) state.csvSortDir = -state.csvSortDir;
      else { state.csvSortCol = col; state.csvSortDir = state.csv?.numCols.has(col) ? -1 : 1; }
      paint();
    },
    onFilter(kind, value) {
      if (kind === "csv") state.csvFilter = value;
      else if (kind === "json") state.jsonFilter = value;
      else if (kind === "jsonl") state.jsonlFilter = value;
      else if (kind === "dir") state.dirFilter = value;
      paint();
    },
    onShowMoreCsv() { state.csvShown += 500; paint(); },
    onShowMoreJsonl() { state.jsonlShown += 200; paint(); },
    onInspect(label, value) { state.inspector = { label, value }; paint(); },
    onCloseInspector() { state.inspector = null; paint(); },
    onCopyInspector() {
      if (state.inspector) postToSwift({ action: "copyText", text: state.inspector.value });
      state.inspector = null;
      paint();
    },
    onToggleJson(p) {
      if (state.jsonCollapsed.has(p)) {
        state.jsonCollapsed.delete(p);
        state.jsonCollapsed.add(`!${p}`);
      } else {
        state.jsonCollapsed.delete(`!${p}`);
        state.jsonCollapsed.add(p);
      }
      paint();
    },
    onJsonAll(mode) {
      state.jsonCollapsed.clear();
      const walk = (v: unknown, p: string) => {
        if (v && typeof v === "object") {
          if (mode === "collapse") { if (p !== "$") state.jsonCollapsed.add(p); }
          else state.jsonCollapsed.add(`!${p}`);
          if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`));
          else Object.keys(v as Record<string, unknown>).forEach((k) => walk((v as Record<string, unknown>)[k], `${p}.${k}`));
        }
      };
      walk(state.jsonData, "$");
      paint();
    },
    onToggleJsonl(ln) {
      if (state.jsonlOpen.has(ln)) state.jsonlOpen.delete(ln);
      else state.jsonlOpen.add(ln);
      paint();
    },
    onFindQuery(q) {
      state.findQuery = q;
      paint();
      applyFindHighlights(true);
    },
    onFindStep: stepFind,
    onFindClose() { command({ command: "closeFind" }); },
    onTocClose() { state.tocOpen = false; paint(); },
    onTocJump(id) {
      state.tocOpen = false;
      paint();
      document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    onContentReady(contentEl) {
      if (!state.active || !contentEl) return;
      if (state.viewKind === "markdown" && state.mode === "preview") {
        const key = `${state.msg?.path || ""}:${(state.msg?.text || "").length}:${state.msg?.text?.slice(0, 64) || ""}`;
        state.headings = collectHeadings(contentEl);
        if (key !== lastHydratedKey) {
          lastHydratedKey = key;
          hydrateRich(contentEl);
        }
      } else {
        state.headings = [];
        lastHydratedKey = "";
      }
      if (state.findOpen && state.findQuery && !findMatches.length) {
        applyFindHighlights(false);
      }
      if (scrollMarkedOnPaint && (state.mode === "source" || state.viewKind === "code") && state.markedStart) {
        scrollMarkedOnPaint = false;
        const target = document.getElementById(`fv-L${state.markedStart}`);
        if (target) requestAnimationFrame(() => target.scrollIntoView({ block: "center" }));
      }
    },
  };

  function paint() {
    if (!state.active || !state.msg) return;
    const isWide = state.viewKind !== "markdown" || state.mode === "source";
    rootEl!.classList.toggle("fv-wide", isWide);
    if (!reactRoot) reactRoot = createRoot(rootEl!);
    flushSync(() => {
      reactRoot!.render(<FileViewApp s={{ ...state }} actions={actions} />);
    });
    emitState();
  }

  function set(msg: FileMessage) {
    state.active = true;
    state.msg = msg;
    state.viewKind = detectViewKind(msg);
    state.markedStart = msg.lineStart || null;
    state.markedEnd = msg.lineEnd || msg.lineStart || null;
    state.findOpen = false;
    state.findQuery = "";
    findMatches = [];
    state.findCount = 0;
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
    lastHydratedKey = "";
    scrollMarkedOnPaint = Boolean(state.markedStart);

    const preferSource = Boolean(msg.preferSource || (msg.lineStart && msg.lineStart > 0));
    state.mode = !canToggleMode(state.viewKind) || preferSource ? "source" : "preview";

    if (state.viewKind === "csv") {
      const ext = extOf(msg.name || msg.path);
      state.csv = parseDelimited(msg.text || "", ext === "tsv" ? "\t" : ",");
    } else if (state.viewKind === "json") {
      try {
        const ext = extOf(msg.name || msg.path);
        const raw = ext === "jsonc" ? stripJsonc(msg.text || "") : (msg.text || "");
        state.jsonData = JSON.parse(raw);
      } catch (e: unknown) {
        state.jsonError = (e instanceof Error ? e.message : String(e)) || t("Parse error");
        state.mode = "source";
      }
    } else if (state.viewKind === "jsonl") {
      state.jsonlRows = parseJsonl(msg.text || "");
    }

    paint();
    if (!state.markedStart) window.scrollTo(0, 0);
  }

  function command(msg: { command?: string; lineStart?: number; lineEnd?: number }) {
    if (!state.active) return;
    const cmd = msg.command || "";
    if (cmd === "toggleMode") {
      if (!canToggleMode(state.viewKind)) return;
      clearFindMarks();
      state.mode = state.mode === "preview" ? "source" : "preview";
      state.tocOpen = false;
      state.inspector = null;
      lastHydratedKey = "";
      paint();
    } else if (cmd === "toggleWrap") {
      state.wrap = !state.wrap;
      paint();
    } else if (cmd === "find") {
      state.findOpen = true;
      state.tocOpen = false;
      paint();
      const inp = document.getElementById("fv-find-input") as HTMLInputElement | null;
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
        lastHydratedKey = "";
        paint();
      } else {
        state.tocOpen = !state.tocOpen;
        paint();
      }
    } else if (cmd === "jumpLines") {
      state.markedStart = msg.lineStart || null;
      state.markedEnd = msg.lineEnd || msg.lineStart || null;
      scrollMarkedOnPaint = Boolean(state.markedStart);
      if (state.markedStart && canToggleMode(state.viewKind)) state.mode = "source";
      paint();
    }
  }

  function clear() {
    if (!state.active) return;
    state.active = false;
    lastHydratedKey = "";
    findMatches = [];
    rootEl!.classList.remove("fv-wide");
    if (reactRoot) {
      flushSync(() => reactRoot!.unmount());
      reactRoot = null;
    }
  }

  document.addEventListener("keydown", (e) => {
    if (!state.active) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      command({ command: "find" });
    } else if (e.key === "Escape") {
      if (state.findOpen) command({ command: "closeFind" });
      else if (state.tocOpen || state.inspector) { state.tocOpen = false; state.inspector = null; paint(); }
    } else if (e.key === "Enter" && document.activeElement?.id === "fv-find-input") {
      e.preventDefault();
      stepFind(e.shiftKey ? -1 : 1);
    }
  });

  window.SwarmFileView = {
    set,
    command,
    clear,
    getState: () => ({
      active: state.active,
      viewKind: state.viewKind,
      mode: state.mode,
      wrap: state.wrap,
      headings: state.headings.length,
      findMatches: findMatches.length,
      path: state.msg?.path || "",
      name: state.msg?.name || "",
    }),
  };
}
