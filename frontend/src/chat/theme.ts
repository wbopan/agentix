// Theme tokens, sandboxed generative UI (<agent-embed>) iframe host, carousel navigation, and rich hydration.
import { stateBoot } from "./artifact-state";
import { sameOriginFetchUrl } from "./format";
import { setDocumentTheme, watchSystemThemeTransitions } from "../shared/theme-switch";
import type { ToolArtifact } from "./types";
import { widgetThemeVars } from "./widget-sandbox";

interface CarouselElement extends HTMLElement {
  carouselTarget?: number | null;
}

export interface ThemeHostDeps {
  getTheme: () => string;
  setThemeState: (next: "auto" | "light" | "dark") => void;
  getPlatform: () => string;
  getScreen: () => string;
  getInsetTop: () => number;
  getInsetBottom: () => number;
  getRoot: () => HTMLElement;
  isReduceMotion: () => boolean;
  isLoopActive: () => boolean;
  pinBlock: () => void;
  stabilize: () => void;
  followBottom: (ms: number) => void;
  findSessionArtifact: (relPath: string) => ToolArtifact | null;
}

const EMBED_CSP =
  "default-src 'none'; script-src 'unsafe-inline' https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js; " +
  "style-src 'unsafe-inline'; img-src data: swarm: blob:; font-src data:; connect-src 'none'; " +
  "media-src data: blob:; frame-src 'none'; form-action 'none'; base-uri 'none';";

export function semanticThemeVars(theme: string, platform: string): Record<string, string> {
  const dark = theme === "dark";
  const mac = platform === "mac";
  if (dark) {
    return {
      "--background": mac ? "#1e1e1e" : "#000000",
      "--content": mac ? "#1e1e1e" : "#0c0c0e",
      "--card": mac ? "#262629" : "#1c1c1e",
      "--sidebar": mac ? "#222225" : "#141416",
      "--card-border": "rgba(255, 255, 255, 0.12)",
      "--border": "rgba(84, 84, 88, 0.65)",
      "--foreground": "#ffffff",
      "--muted-foreground": "rgba(235, 235, 245, 0.62)",
      "--placeholder": "rgba(235, 235, 245, 0.36)",
      "--code-foreground": "#f2f2f7",
      "--primary": "#0a84ff",
      "--primary-foreground": "#ffffff",
      "--secondary": "#2c2c2e",
      "--secondary-foreground": "#ffffff",
      "--accent": "#0a84ff",
      "--link": "#0a84ff",
      "--success": "#30d158",
      "--warning": "#ff9f0a",
      "--error": "#ff453a",
      "--chart-1": "#0a84ff",
      "--chart-2": "#30d158",
      "--chart-3": "#ff9f0a",
      "--chart-4": "#bf5af2",
      "--chart-5": "#ff375f",
      "--chart-6": "#64d2ff",
    };
  }
  return {
    "--background": "#ffffff",
    "--content": "#ffffff",
    "--card": "#f2f2f7",
    "--sidebar": "#f5f5f7",
    "--card-border": "rgba(60, 60, 67, 0.14)",
    "--border": "rgba(60, 60, 67, 0.18)",
    "--foreground": "#000000",
    "--muted-foreground": "rgba(60, 60, 67, 0.62)",
    "--placeholder": "rgba(60, 60, 67, 0.36)",
    "--code-foreground": "#1c1c1e",
    "--primary": "#007aff",
    "--primary-foreground": "#ffffff",
    "--secondary": "#e5e5ea",
    "--secondary-foreground": "#000000",
    "--accent": "#007aff",
    "--link": "#007aff",
    "--success": "#34c759",
    "--warning": "#ff9500",
    "--error": "#ff3b30",
    "--chart-1": "#007aff",
    "--chart-2": "#34c759",
    "--chart-3": "#ff9500",
    "--chart-4": "#af52de",
    "--chart-5": "#ff2d55",
    "--chart-6": "#5ac8fa",
  };
}

export function buildSandboxedHtml(
  rawHtml: string,
  opts: { mode?: string; theme?: string; platform?: string; embedId?: string; insetTop?: number; insetBottom?: number },
): string {
  const mode = opts.mode === "standalone" ? "standalone" : "inline";
  const theme = opts.theme === "dark" ? "dark" : "light";
  const platform = opts.platform || "ios";
  const embedId = String(opts.embedId || "");
  const vars = semanticThemeVars(theme, platform);
  const varsCss = Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(";");
  const topInset = mode === "standalone" ? Math.max(0, Number(opts.insetTop) || 0) : 0;
  const bottomInset = mode === "standalone" ? Math.max(0, Number(opts.insetBottom) || 0) : 0;

  const headInject =
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta http-equiv="Content-Security-Policy" content="${EMBED_CSP}">` +
    `<style data-swarm-embed-base="1">` +
    `:root{${varsCss};color-scheme:${theme};--swarm-inset-top:${topInset}px;--swarm-inset-bottom:${bottomInset}px;}` +
    `:root.theme-switching,:root.theme-switching *,:root.theme-switching *::before,:root.theme-switching *::after{transition:none!important;}` +
    `html,body{margin:0;padding:0;color:var(--foreground);font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;font-optical-sizing:auto;font-synthesis:none;font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;}` +
    `html.light,html.light body{-webkit-font-smoothing:auto;}` +
    (mode === "inline"
      ? `html,body{background:transparent;overflow-x:hidden;height:auto!important;min-height:0!important;}`
      : `html,body{background:var(--background);min-height:100%;}`) +
    `</style>` +
    `<script data-swarm-embed-boot="1">(function(){` +
    `var id=${JSON.stringify(embedId)};var mode=${JSON.stringify(mode)};` +
    `var root=document.documentElement;root.classList.toggle("light",${theme === "light" ? "true" : "false"});` +
    `window.addEventListener("message",function(e){` +
    `var d=e&&e.data;if(!d||typeof d!=="object")return;` +
    `if(d.type==="swarm-theme"){` +
    `var isLight=d.theme==="light";root.classList.add("theme-switching");` +
    `root.classList.toggle("light",isLight);root.style.colorScheme=isLight?"light":"dark";` +
    `if(d.vars){for(var k in d.vars){if(Object.prototype.hasOwnProperty.call(d.vars,k))root.style.setProperty(k,d.vars[k]);}}` +
    `void root.offsetHeight;root.classList.remove("theme-switching");` +
    `window.dispatchEvent(new CustomEvent("themechange",{detail:{theme:d.theme}}));` +
    `}else if(d.type==="swarm-inset"){` +
    `if(typeof d.top==="number")root.style.setProperty("--swarm-inset-top",Math.max(0,d.top)+"px");` +
    `if(typeof d.bottom==="number")root.style.setProperty("--swarm-inset-bottom",Math.max(0,d.bottom)+"px");` +
    `}});` +
    (mode === "inline"
      ? `var lastH=0,raf=0;` +
        `function measure(){raf=0;if(!document.body)return;` +
        `var h=Math.ceil(Math.max(document.body.scrollHeight,document.body.offsetHeight));` +
        `if(h>0&&Math.abs(h-lastH)>=1){lastH=h;try{window.parent.postMessage({type:"swarm-embed-height",embedId:id,height:h},"*");}catch(_){}}}` +
        `var pt=0;function ping(){if(!raf)raf=requestAnimationFrame(measure);clearTimeout(pt);pt=setTimeout(function(){raf=0;measure();},100);}` +
        `document.addEventListener("DOMContentLoaded",function(){` +
        `if(window.ResizeObserver&&document.body){new ResizeObserver(ping).observe(document.body);}` +
        `if(window.MutationObserver&&document.body){new MutationObserver(ping).observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});}` +
        `ping();setTimeout(ping,120);setTimeout(ping,400);});` +
        `window.addEventListener("load",function(){ping();setTimeout(ping,120);});`
      : stateBoot) +
    `})();<` + `/script>`;

  const src = String(rawHtml || "");
  if (/<head\b[^>]*>/i.test(src)) return src.replace(/<head\b([^>]*)>/i, `<head$1>${headInject}`);
  if (/<html\b[^>]*>/i.test(src)) return src.replace(/<html\b([^>]*)>/i, `<html$1><head>${headInject}</head>`);
  return `<!DOCTYPE html><html class="${theme === "light" ? "light" : ""}"><head>${headInject}</head><body>${src}</body></html>`;
}

interface LiveEmbedEntry {
  iframe: HTMLIFrameElement;
  mode: string;
  url: string;
  lastHeight: number;
  isWidget?: boolean;
  onPrompt?: (text: string) => void;
  onOpenLink?: (url: string) => void;
}

export function createThemeAndRichHost(deps: ThemeHostDeps) {
  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
  const liveEmbeds = new Map<string, LiveEmbedEntry>();
  let embedSeq = 0;

  function effectiveTheme(): "light" | "dark" {
    const t = deps.getTheme();
    if (t === "light" || t === "dark") return t;
    return darkMedia.matches ? "dark" : "light";
  }

  function pruneDisconnectedEmbeds() {
    for (const [id, entry] of liveEmbeds.entries()) {
      if (!entry.iframe || !entry.iframe.isConnected) liveEmbeds.delete(id);
    }
  }

  function registerEmbed(iframe: HTMLIFrameElement, mode: "inline" | "standalone", url: string): string {
    pruneDisconnectedEmbeds();
    const id = `${mode === "standalone" ? "art-emb" : "emb"}-${++embedSeq}`;
    liveEmbeds.set(id, { iframe, mode, url, lastHeight: 0 });
    return id;
  }

  function registerWidgetFrame(
    iframe: HTMLIFrameElement,
    callbacks: { onPrompt: (text: string) => void; onOpenLink: (url: string) => void },
  ): string {
    pruneDisconnectedEmbeds();
    const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${++embedSeq}-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
    const id = `wid-${rand}`;
    liveEmbeds.set(id, {
      iframe,
      mode: "inline",
      url: "",
      lastHeight: 0,
      isWidget: true,
      onPrompt: callbacks.onPrompt,
      onOpenLink: callbacks.onOpenLink,
    });
    return id;
  }

  function unregisterWidgetFrame(embedId: string): void {
    liveEmbeds.delete(embedId);
  }

  function broadcastThemeToEmbeds() {
    pruneDisconnectedEmbeds();
    const theme = effectiveTheme();
    const vars = semanticThemeVars(theme, deps.getPlatform());
    const widgetVars = widgetThemeVars(theme, deps.getPlatform());
    for (const entry of liveEmbeds.values()) {
      try { entry.iframe.contentWindow?.postMessage({ type: "swarm-theme", theme, vars, widgetVars }, "*"); } catch (_) {}
    }
  }

  function broadcastInsetToEmbeds() {
    pruneDisconnectedEmbeds();
    for (const entry of liveEmbeds.values()) {
      if (entry.mode !== "standalone") continue;
      try {
        entry.iframe.contentWindow?.postMessage({
          type: "swarm-inset",
          top: deps.getInsetTop(),
          bottom: deps.getInsetBottom(),
        }, "*");
      } catch (_) {}
    }
  }

  function syncThemeDependents() {
    broadcastThemeToEmbeds();
    void window.SwarmMarkdown.renderMermaid(document.querySelector(".md-viewer[open]"), effectiveTheme());
    window.SwarmMarkdown.renderMermaid(deps.getRoot(), effectiveTheme(), () => {
      if (deps.getScreen() === "chat") {
        deps.stabilize();
        deps.followBottom(120);
      }
    });
  }

  function applyTheme(theme: unknown) {
    const next = theme === "light" || theme === "dark" ? theme : "auto";
    deps.setThemeState(next);
    setDocumentTheme(next);
    syncThemeDependents();
  }

  watchSystemThemeTransitions(() => {
    if (deps.getTheme() === "auto") syncThemeDependents();
  });

  window.addEventListener("message", (e) => {
    const d = e && e.data;
    if (!d || typeof d !== "object" || !d.embedId) return;
    const entry = liveEmbeds.get(String(d.embedId));
    if (!entry || !entry.iframe || !entry.iframe.isConnected) return;
    if (!entry.iframe.contentWindow || e.source !== entry.iframe.contentWindow) return;
    if (d.type === "swarm-widget-prompt" && entry.isWidget && entry.onPrompt) {
      const text = typeof d.text === "string" ? d.text.trim().slice(0, 2000) : "";
      if (text) entry.onPrompt(text);
      return;
    }
    if (d.type === "swarm-widget-link" && entry.isWidget && entry.onOpenLink) {
      const url = typeof d.url === "string" ? d.url.trim().slice(0, 2048) : "";
      if (/^(?:https?:|mailto:|tel:)/i.test(url)) entry.onOpenLink(url);
      return;
    }
    if (d.type !== "swarm-embed-height") return;
    const rawH = Math.ceil(Number(d.height) || 0);
    if (rawH <= 0) return;
    const maxH = entry.isWidget ? 1200 : 800;
    const clamped = Math.min(maxH, Math.max(48, rawH));
    if (entry.lastHeight === clamped) return;
    entry.lastHeight = clamped;
    if (deps.getScreen() === "chat" && !deps.isLoopActive()) deps.pinBlock();
    entry.iframe.style.height = `${clamped}px`;
    entry.iframe.setAttribute("scrolling", rawH > maxH ? "auto" : "no");
    if (deps.getScreen() === "chat") {
      deps.stabilize();
      deps.followBottom(120);
    }
  });

  function resolveEmbedFetchUrl(baseUrl: string, relPath: string): string {
    if (!baseUrl) return "";
    let out = baseUrl;
    const art = deps.findSessionArtifact(relPath);
    const stamp = art && (art.updatedAt || art.mtime);
    if (stamp && /^swarm:\/\/api\//i.test(out) && !out.includes("?")) {
      out = `${out}?v=${encodeURIComponent(String(stamp))}`;
    }
    return sameOriginFetchUrl(out);
  }

  function hydrateEmbeds(container: Element | null) {
    if (!container) return;
    pruneDisconnectedEmbeds();
    const nodes = container.querySelectorAll<HTMLElement>(".agent-embed");
    for (const wrap of nodes) {
      if (wrap.dataset.embedBound) continue;
      const frame = wrap.querySelector<HTMLIFrameElement>("iframe.agent-embed-frame");
      const rawUrl = wrap.dataset.embedUrl || "";
      const relPath = wrap.dataset.embedPath || "";
      if (!frame || !rawUrl) continue;
      const embedId = registerEmbed(frame, "inline", rawUrl);
      wrap.dataset.embedBound = embedId;

      const overrideMap = window.__swarmEmbedContent;
      const inlineOverride = overrideMap && (overrideMap[relPath] || overrideMap[rawUrl]);
      const loadPromise = typeof inlineOverride === "string"
        ? Promise.resolve(inlineOverride)
        : fetch(resolveEmbedFetchUrl(rawUrl, relPath)).then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.text();
          });

      loadPromise.then((html) => {
        if (!frame.isConnected) { liveEmbeds.delete(embedId); return; }
        frame.srcdoc = buildSandboxedHtml(html, {
          mode: "inline",
          theme: effectiveTheme(),
          platform: deps.getPlatform(),
          embedId,
        });
      }).catch(() => {
        if (!wrap.isConnected) return;
        liveEmbeds.delete(embedId);
        const stage = wrap.querySelector(".agent-embed-stage");
        if (stage) stage.innerHTML = `<div class="agent-embed-error">Unable to load widget</div>`;
      });
    }
  }

  function applyCarouselNavState(carousel: CarouselElement, idx: number, count: number) {
    carousel.dataset.carouselIdx = String(idx);
    const prev = carousel.querySelector<HTMLButtonElement>('[data-carousel-dir="-1"]');
    const next = carousel.querySelector<HTMLButtonElement>('[data-carousel-dir="1"]');
    if (prev) prev.disabled = idx <= 0;
    if (next) next.disabled = idx >= count - 1;
    carousel.querySelectorAll(".md-carousel-dot").forEach((dot: Element, i: number) => {
      const active = i === idx;
      dot.classList.toggle("active", active);
      dot.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  function goToSlide(carousel: CarouselElement, track: HTMLElement, idx: number, count: number) {
    applyCarouselNavState(carousel, idx, count);
    carousel.carouselTarget = idx;
    track.scrollTo({ left: idx * track.clientWidth, behavior: deps.isReduceMotion() ? "auto" : "smooth" });
  }

  function syncCarouselNav(carousel: CarouselElement) {
    const track = carousel.querySelector(".md-carousel-track") as HTMLElement | null;
    if (!track) return;
    const width = track.clientWidth || 1;
    if (carousel.carouselTarget != null) {
      const goal = Math.min(carousel.carouselTarget * width, track.scrollWidth - track.clientWidth);
      if (Math.abs(track.scrollLeft - goal) >= 1) return;
      carousel.carouselTarget = null;
    }
    const count = track.querySelectorAll(".md-carousel-slide").length;
    const idx = Math.max(0, Math.min(count - 1, Math.round(track.scrollLeft / width)));
    applyCarouselNavState(carousel, idx, count);
  }

  function hydrateCarousels(container: Element | null) {
    if (!container) return;
    for (const carousel of container.querySelectorAll<CarouselElement>(".md-carousel")) {
      const track = carousel.querySelector<HTMLElement>(".md-carousel-track");
      if (!track || track.dataset.carouselBound) continue;
      track.dataset.carouselBound = "1";
      let raf = 0;
      track.addEventListener("scroll", () => {
        if (raf) return;
        raf = requestAnimationFrame(() => { raf = 0; syncCarouselNav(carousel); });
      }, { passive: true });
      const handBack = () => { carousel.carouselTarget = null; };
      track.addEventListener("pointerdown", handBack, { passive: true });
      track.addEventListener("wheel", handBack, { passive: true });
      syncCarouselNav(carousel);
    }
  }

  function hydrateRichContent(container: Element | null) {
    if (!container) return;
    if (container.querySelector(".md-carousel")) hydrateCarousels(container);
    if (container.querySelector(".agent-embed:not([data-embed-bound])")) hydrateEmbeds(container);
    if (container.querySelector(".md-mermaid:not(.is-rendered)")) {
      window.SwarmMarkdown.renderMermaid(container, effectiveTheme(), () => {
        if (deps.getScreen() === "chat") {
          deps.stabilize();
          deps.followBottom(120);
        }
      });
    }
  }

  return {
    liveEmbeds,
    effectiveTheme,
    pruneDisconnectedEmbeds,
    registerEmbed,
    registerWidgetFrame,
    unregisterWidgetFrame,
    broadcastThemeToEmbeds,
    broadcastInsetToEmbeds,
    syncThemeDependents,
    applyTheme,
    hydrateEmbeds,
    goToSlide,
    syncCarouselNav,
    hydrateCarousels,
    hydrateRichContent,
  };
}
