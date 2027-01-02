// Mermaid diagrams, drawn once the page shows them: the bundled vendor/mermaid.min.js loads on first
// use (offline), themed to match the page, one render at a time.
import type { MermaidGlobal } from "../chat/globals";

const MERMAID_SUPPORTED = /^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram|xychart-beta)\b/i;
let mermaidLoadPromise: Promise<MermaidGlobal> | null = null;
let mermaidInitializedTheme: string | null = null;
let mermaidSeq = 0;

function loadMermaid(): Promise<MermaidGlobal> {
  if (window.mermaid && typeof window.mermaid.render === "function") return Promise.resolve(window.mermaid);
  if (mermaidLoadPromise) return mermaidLoadPromise;
  mermaidLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "vendor/mermaid.min.js";
    s.async = true;
    s.onload = () => (window.mermaid ? resolve(window.mermaid) : reject(new Error("mermaid global missing")));
    s.onerror = () => {
      mermaidLoadPromise = null;
      reject(new Error("failed to load vendor/mermaid.min.js"));
    };
    document.head.appendChild(s);
  });
  return mermaidLoadPromise;
}

function mermaidThemeVars(dark: boolean) {
  const font = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
  if (dark) {
    return {
      fontFamily: font,
      fontSize: "13px",
      darkMode: true,
      background: "transparent",
      primaryColor: "#26262b",
      primaryTextColor: "#f5f5f7",
      primaryBorderColor: "#48484e",
      secondaryColor: "#1f2530",
      secondaryTextColor: "#f5f5f7",
      secondaryBorderColor: "#3a4556",
      tertiaryColor: "#2c2420",
      tertiaryTextColor: "#f5f5f7",
      tertiaryBorderColor: "#504138",
      lineColor: "#8e8e93",
      textColor: "#f5f5f7",
      mainBkg: "#26262b",
      nodeBorder: "#48484e",
      clusterBkg: "#1c1c20",
      clusterBorder: "#3a3a40",
      edgeLabelBackground: "#1c1c20",
      actorBkg: "#26262b",
      actorBorder: "#48484e",
      actorTextColor: "#f5f5f7",
      actorLineColor: "#636366",
      signalColor: "#d1d1d6",
      signalTextColor: "#f5f5f7",
      labelBoxBkgColor: "#26262b",
      labelBoxBorderColor: "#48484e",
      labelTextColor: "#f5f5f7",
      noteBkgColor: "#2c291f",
      noteBorderColor: "#5c5338",
      noteTextColor: "#f5f5f7",
      xyChart: {
        backgroundColor: "transparent",
        titleColor: "#f5f5f7",
        xAxisLabelColor: "#aeaeb2",
        xAxisTitleColor: "#d1d1d6",
        xAxisTickColor: "#48484e",
        xAxisLineColor: "#48484e",
        yAxisLabelColor: "#aeaeb2",
        yAxisTitleColor: "#d1d1d6",
        yAxisTickColor: "#48484e",
        yAxisLineColor: "#48484e",
        plotColorPalette: "#0a84ff,#30d158,#ff9f0a,#bf5af2,#ff375f,#64d2ff",
      },
    };
  }
  return {
    fontFamily: font,
    fontSize: "13px",
    darkMode: false,
    background: "transparent",
    primaryColor: "#f5f5f7",
    primaryTextColor: "#1d1d1f",
    primaryBorderColor: "#d1d1d6",
    secondaryColor: "#edf4ff",
    secondaryTextColor: "#1d1d1f",
    secondaryBorderColor: "#b8d4fe",
    tertiaryColor: "#f2f8f4",
    tertiaryTextColor: "#1d1d1f",
    tertiaryBorderColor: "#b7e1c4",
    lineColor: "#8e8e93",
    textColor: "#1d1d1f",
    mainBkg: "#f5f5f7",
    nodeBorder: "#d1d1d6",
    clusterBkg: "#fafafa",
    clusterBorder: "#e5e5ea",
    edgeLabelBackground: "#ffffff",
    actorBkg: "#f5f5f7",
    actorBorder: "#d1d1d6",
    actorTextColor: "#1d1d1f",
    actorLineColor: "#c7c7cc",
    signalColor: "#3a3a3c",
    signalTextColor: "#1d1d1f",
    labelBoxBkgColor: "#f5f5f7",
    labelBoxBorderColor: "#d1d1d6",
    labelTextColor: "#1d1d1f",
    noteBkgColor: "#fff9e6",
    noteBorderColor: "#f0d78c",
    noteTextColor: "#1d1d1f",
    xyChart: {
      backgroundColor: "transparent",
      titleColor: "#1d1d1f",
      xAxisLabelColor: "#636366",
      xAxisTitleColor: "#3a3a3c",
      xAxisTickColor: "#d1d1d6",
      xAxisLineColor: "#d1d1d6",
      yAxisLabelColor: "#636366",
      yAxisTitleColor: "#3a3a3c",
      yAxisTickColor: "#d1d1d6",
      yAxisLineColor: "#d1d1d6",
      plotColorPalette: "#007aff,#34c759,#ff9500,#af52de,#ff2d55,#5ac8fa",
    },
  };
}

function stripMermaidHeader(src: string): string {
  return String(src || "")
    .replace(/^\s*%%\{[\s\S]*?\}%%\s*/, "")
    .replace(/^\s*---[\s\S]*?---\s*/, "")
    .replace(/^(?:\s*%%[^\n]*\n)+/, "")
    .trim();
}

let mermaidQueue: Promise<void> = Promise.resolve();

// Draws every not-yet-drawn diagram in `container` for `theme`; a source Mermaid cannot read keeps its code.
export function renderMermaid(container: Element | null, theme: string, onRendered?: () => void): Promise<void> {
  if (!container) return Promise.resolve();
  const targets = Array.from(container.querySelectorAll<HTMLElement>(".md-mermaid")).filter(
    (el) => el.dataset.mermaidTheme !== theme && el.dataset.mermaidBusy !== theme,
  );
  if (!targets.length) return Promise.resolve();
  const dark = theme === "dark";
  for (const el of targets) el.dataset.mermaidBusy = theme;

  mermaidQueue = mermaidQueue.then(async () => {
    let mermaid: MermaidGlobal;
    try {
      mermaid = await loadMermaid();
    } catch (_) {
      for (const el of targets) delete el.dataset.mermaidBusy;
      return;
    }
    if (mermaidInitializedTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        theme: "base",
        themeVariables: mermaidThemeVars(dark),
        flowchart: { htmlLabels: false, curve: "basis" },
      });
      mermaidInitializedTheme = theme;
    }
    let renderedAny = false;
    for (const el of targets) {
      if (!el.isConnected) { delete el.dataset.mermaidBusy; continue; }
      const raw = el.dataset.mermaidSrc || "";
      const head = stripMermaidHeader(raw);
      if (!head || !MERMAID_SUPPORTED.test(head)) {
        delete el.dataset.mermaidBusy;
        continue;
      }
      const id = `swarm-mmd-${++mermaidSeq}`;
      try {
        const result = await mermaid.render(id, raw);
        if (!el.isConnected) continue;
        const svg = el.querySelector<HTMLElement>(":scope > .md-mermaid-svg") || document.createElement("div");
        svg.className = "md-mermaid-svg";
        svg.innerHTML = result.svg;
        if (!svg.parentElement) el.append(svg);
        el.dataset.mermaidTheme = theme;
        el.classList.add("is-rendered");
        renderedAny = true;
      } catch (_) {
        // Mermaid leaves its scratch container behind on a failed parse; the code stays as the fallback.
        const stray = document.getElementById(`d${id}`) || document.getElementById(id);
        if (stray && stray.parentNode === document.body) stray.remove();
      } finally {
        delete el.dataset.mermaidBusy;
      }
    }
    if (renderedAny && typeof onRendered === "function") onRendered();
  });
  return mermaidQueue;
}
