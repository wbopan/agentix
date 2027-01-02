// The Wiki and Runtime pages (pages.html / pages.js), hosted by PagesWeb.swift or the browser shell.
// Talks to the host through `window.Page` (init, setTheme, setTab, command, reply) and the `page`
// message handler (`post`).
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { post, reply } from "../shared/page-bridge";
import { setDocumentTheme, watchSystemThemeTransitions } from "../shared/theme-switch";
import { editor } from "./editor";
import { popDetail } from "./nav";
import { loadEnv, loadPlugins, loadProcs, loadUsage, runCheck } from "./runtime-data";
import { PluginDetail, RuntimeList } from "./Runtime";
import { getVersion, render, S, subscribe, whileDrawing, type Any } from "./state";
import { motion } from "./ui";
import { flushPendingSaves, loadMemory, pick, saveEditorNow, setRange } from "./wiki-data";
import { MemoryDetail, MemoryList, TimelineCard } from "./Wiki";
import { setLang } from "../shared/i18n";

const topEl = document.getElementById("top")!;
const listEl = document.getElementById("list")!;
const detailEl = document.getElementById("detail")!;

function PagesApp() {
  useSyncExternalStore(subscribe, getVersion);
  const lastKey = useRef("");
  const key = `${S.page}/${S.tab}/${S.pick}/${S.plugin}`;

  useLayoutEffect(() => {
    document.body.classList.toggle("narrow", S.narrow);
    document.body.classList.toggle("tools", S.page === "plugins");
    document.body.classList.toggle("mem", S.page === "memory");
    // Runtime is one column; only the phone's Plugins pushes a detail.
    document.body.classList.toggle("env-settings", S.page === "plugins" && !(S.tab === "plugins" && S.narrow));
    listEl.style.width = S.narrow || S.page === "plugins" ? "" : "clamp(260px, 32%, 320px)";
    if (lastKey.current && key !== lastKey.current) {
      if (!S.narrow) motion()?.swap(detailEl);
      detailEl.querySelector(".scroll")?.scrollTo(0, 0);
    }
    lastKey.current = key;
  });

  return whileDrawing(() => (
    <>
      {createPortal(S.page === "memory" && !S.narrow && S.tl && S.files ? <TimelineCard /> : null, topEl)}
      {createPortal(S.page !== "plugins" ? <MemoryList /> : <RuntimeList />, listEl)}
      {createPortal(
        S.page !== "plugins" ? <MemoryDetail /> : S.tab === "plugins" && S.narrow ? <PluginDetail /> : null,
        detailEl,
      )}
    </>
  ));
}

// Mount onto a detached host element so the portals own #top, #list, and #detail directly.
const mount = document.createElement("div");
mount.hidden = true;
document.body.appendChild(mount);
createRoot(mount).render(<PagesApp />);

// ---- Day strip drag selection -----------------------------------------------------------------
let drag: { a: string; x: number; timer: number } | null = null;
document.addEventListener("pointerdown", (e) => {
  const cell = (e.target as Element | null)?.closest(".tday .num");
  if (!cell || e.button > 0) return;
  e.preventDefault();
  const k = cell.parentElement?.dataset.day;
  if (!k) return;
  drag = { a: k, x: e.clientX, timer: 0 };
  setRange(k, k);
});
document.addEventListener("pointermove", (e) => {
  if (!drag) return;
  drag.x = e.clientX;
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const cell = el?.closest<HTMLElement>(".tday");
  if (cell?.dataset.day) setRange(drag.a, cell.dataset.day);
  const strip = document.getElementById("dstrip");
  if (strip && !drag.timer) {
    const r = strip.getBoundingClientRect();
    const edge = e.clientX < r.left + 24 ? -1 : e.clientX > r.right - 24 ? 1 : 0;
    if (edge && strip.scrollWidth > strip.clientWidth) {
      drag.timer = window.setInterval(() => {
        const s = document.getElementById("dstrip");
        if (!drag || !s) return;
        const rr = s.getBoundingClientRect();
        const dir = drag.x < rr.left + 24 ? -1 : drag.x > rr.right - 24 ? 1 : 0;
        if (!dir) { clearInterval(drag.timer); drag.timer = 0; return; }
        s.scrollLeft += dir * 12;
        const c = document.elementFromPoint(dir < 0 ? rr.left + 4 : rr.right - 4, rr.top + rr.height / 2);
        const day = c?.closest<HTMLElement>(".tday");
        if (day?.dataset.day) setRange(drag.a, day.dataset.day);
      }, 40);
    }
  }
});
const endDrag = () => { if (drag) { clearInterval(drag.timer); drag = null; } };
document.addEventListener("pointerup", endDrag);
document.addEventListener("pointercancel", endDrag);

// ---- Keyboard shortcuts -----------------------------------------------------------------------
document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement | null;
  if (e.key === "Escape") {
    if (S.newRule != null) { S.newRule = null; render(); }
    else if (S.newFile != null) { S.newFile = null; render(); }
    else if (t?.id === "repoin") { S.adding = null; render(); }
    else if (t?.id === "fieldin") { S.field = null; render(); }
    else if (t?.id === "secretin") { (t as HTMLInputElement).value = ""; t.blur(); }
    else if (S.searching && t?.id === "q") { S.searching = false; S.query = ""; render(); }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key === "s") {
    if (editor.current && editor.current.view.hasFocus) { e.preventDefault(); saveEditorNow(); }
  }
});

// ---- Native entry points ----------------------------------------------------------------------
function applyTheme(theme?: string) {
  setDocumentTheme(theme === "dark" ? "dark" : "light");
}
watchSystemThemeTransitions();
function measure() {
  const narrow = window.innerWidth < 640;
  if (narrow !== S.narrow) {
    S.narrow = narrow;
    if (!narrow && S.pushed) { S.pushed = false; document.body.classList.remove("pushed"); post({ op: "detail", title: null }); }
    render();
  }
}
window.addEventListener("resize", measure);

(window as Any).Page = {
  reply,
  init(o: { page?: string; tab?: string; platform?: string; lang?: string; theme?: string; windowActive?: boolean; launch?: Any }) {
    S.page = o.page || "memory";
    if (S.page === "plugins" && o.tab && ["plugins", "usage", "processes", "settings"].includes(o.tab)) S.tab = o.tab;
    S.platform = o.platform || "ios";
    setLang(o.lang);
    S.launch = o.launch || {};
    document.documentElement.dataset.platform = S.platform;
    applyTheme(o.theme);
    if (typeof o.windowActive === "boolean") {
      document.documentElement.classList.toggle("window-blurred", !o.windowActive);
    }
    S.narrow = window.innerWidth < 640;
    render();
    const l = S.launch;
    if (S.page === "plugins") {
      if (S.tab === "usage") loadUsage();
      if (S.tab === "processes") loadProcs();
      loadEnv();
      loadPlugins().then(() => {
        if (l.plugin) {
          const p = S.plugins && S.plugins.find((x) => x.name === l.plugin || x.name.endsWith("-" + l.plugin));
          if (p) document.querySelector<HTMLElement>(`[data-act="plugin"][data-v="${CSS.escape(p.name)}"]`)?.click();
        }
      });
    } else {
      loadMemory().then(() => {
        const days = S.tl ? S.tl.days : [];
        if (l.days > 1 && days.length) setRange(days[Math.max(0, days.length - l.days)].day, days[days.length - 1].day);
        if (l.file) pick(l.file === "first" ? "preferences.md" : l.file);
      });
    }
  },
  setLang(tag: string) { setLang(tag); render(); },
  setTheme: applyTheme,
  setWindowActive(active: boolean) {
    document.documentElement.classList.toggle("window-blurred", !active);
  },
  flushPendingSaves,
  setTab(v: string) {
    if (S.page !== "plugins" || S.tab === v) return;
    if (S.pushed) popDetail();
    S.tab = v; S.searching = false; S.query = ""; S.adding = null; S.field = null; S.secretsEdit = false; S.reposEdit = false;
    render();
    if (v === "usage") loadUsage();
    else if (v === "processes") loadProcs();
    else if (v !== "plugins") loadEnv();
  },
  command(name: string) {
    switch (name) {
      case "back": popDetail(); render(); break;
      case "search":
        if (S.narrow && S.pushed) popDetail();
        S.searching = !S.searching;
        if (!S.searching) S.query = "";
        render();
        if (S.searching) document.querySelector<HTMLElement>("#q")?.focus();
        break;
      case "new":
        if (S.page === "plugins" && S.tab === "settings") {
          S.adding = S.adding ?? ""; render(); document.querySelector<HTMLElement>("#repoin")?.focus();
        } else if (S.page === "memory") {
          S.newFile = "topics/"; render();
          const el = document.querySelector<HTMLInputElement>("#newfile");
          if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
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
