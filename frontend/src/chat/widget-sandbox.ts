// Sandboxed HTML/SVG document builder for inline `post_widget` (`visualize`) widgets.
// Injects Agentix light/dark semantic CSS variables, pre-built SVG diagram/color-ramp classes,
// auto-height measurement, and trusted-gesture-gated `sendPrompt(text)` / `openLink(url)` messaging.
// Note: in the browser Web shell (without native WKNavigationDelegate), CSP blocks external fetches,
// images, and subframes, and `<meta http-equiv="refresh">` is stripped below; browser sandboxed
// iframes without `allow-top-navigation` still permit self-frame `location` navigation.

const WIDGET_CSP =
  "default-src 'none'; " +
  "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com; " +
  "style-src 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src data: https://fonts.gstatic.com; " +
  "img-src data: blob:; " +
  "connect-src 'none'; " +
  "media-src 'none'; " +
  "frame-src 'none'; " +
  "form-action 'none'; " +
  "base-uri 'none';";

export function widgetThemeVars(theme: string, platform: string): Record<string, string> {
  const dark = theme === "dark";
  const mac = platform === "mac";
  if (dark) {
    return {
      "--surface-0": mac ? "#1a1a1c" : "#000000",
      "--surface-1": mac ? "#242427" : "#161618",
      "--surface-2": mac ? "#2c2c30" : "#1c1c1e",
      "--surface-3": mac ? "#343439" : "#242427",
      "--bg-neutral": "rgba(255, 255, 255, 0.07)",
      "--bg-accent": "rgba(10, 132, 255, 0.18)",
      "--bg-success": "rgba(48, 209, 88, 0.18)",
      "--bg-warning": "rgba(255, 159, 10, 0.18)",
      "--bg-danger": "rgba(255, 69, 58, 0.18)",
      "--text-primary": "#f5f5f7",
      "--text-secondary": "rgba(235, 235, 245, 0.68)",
      "--text-muted": "rgba(235, 235, 245, 0.46)",
      "--text-accent": "#5aa9ff",
      "--text-success": "#4ade80",
      "--text-warning": "#ffb340",
      "--text-danger": "#ff6961",
      "--border": "rgba(255, 255, 255, 0.12)",
      "--border-strong": "rgba(255, 255, 255, 0.22)",
      "--border-stronger": "rgba(255, 255, 255, 0.34)",
      "--border-accent": "rgba(10, 132, 255, 0.45)",
      "--border-success": "rgba(48, 209, 88, 0.42)",
      "--border-warning": "rgba(255, 159, 10, 0.45)",
      "--border-danger": "rgba(255, 69, 58, 0.45)",
      "--accent": "#0a84ff",
      "--fill-ghost-hover": "rgba(255, 255, 255, 0.08)",
      "--font-sans": "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', system-ui, sans-serif",
      "--font-mono": "ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
      "--font-voice": "ui-serif, Georgia, 'Times New Roman', serif",
      "--radius": "8px",
      "--pad-sm": "6px",
      "--pad-md": "10px",
      "--pad-lg": "14px",
      "--pad-xl": "20px",
      "--gap-xs": "4px",
      "--gap-sm": "8px",
      "--gap-md": "12px",
      "--gap-lg": "16px",
      "--gap-xl": "24px",
      "--p": "#f5f5f7",
      "--s": "rgba(235, 235, 245, 0.68)",
      "--t": "rgba(235, 235, 245, 0.48)",
      "--bg2": mac ? "#242427" : "#1c1c1e",
      "--b": "rgba(255, 255, 255, 0.16)",
    };
  }
  return {
    "--surface-0": "#f5f5f7",
    "--surface-1": "#f7f7fa",
    "--surface-2": "#ffffff",
    "--surface-3": "#ffffff",
    "--bg-neutral": "rgba(60, 60, 67, 0.06)",
    "--bg-accent": "rgba(0, 122, 255, 0.12)",
    "--bg-success": "rgba(52, 199, 89, 0.13)",
    "--bg-warning": "rgba(255, 149, 0, 0.14)",
    "--bg-danger": "rgba(255, 59, 48, 0.11)",
    "--text-primary": "#111827",
    "--text-secondary": "rgba(60, 60, 67, 0.68)",
    "--text-muted": "rgba(60, 60, 67, 0.46)",
    "--text-accent": "#0066d6",
    "--text-success": "#1b7f36",
    "--text-warning": "#b25c00",
    "--text-danger": "#d70015",
    "--border": "rgba(60, 60, 67, 0.14)",
    "--border-strong": "rgba(60, 60, 67, 0.24)",
    "--border-stronger": "rgba(60, 60, 67, 0.36)",
    "--border-accent": "rgba(0, 122, 255, 0.38)",
    "--border-success": "rgba(52, 199, 89, 0.38)",
    "--border-warning": "rgba(255, 149, 0, 0.4)",
    "--border-danger": "rgba(255, 59, 48, 0.38)",
    "--accent": "#007aff",
    "--fill-ghost-hover": "rgba(60, 60, 67, 0.06)",
    "--font-sans": "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', system-ui, sans-serif",
    "--font-mono": "ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
    "--font-voice": "ui-serif, Georgia, 'Times New Roman', serif",
    "--radius": "8px",
    "--pad-sm": "6px",
    "--pad-md": "10px",
    "--pad-lg": "14px",
    "--pad-xl": "20px",
    "--gap-xs": "4px",
    "--gap-sm": "8px",
    "--gap-md": "12px",
    "--gap-lg": "16px",
    "--gap-xl": "24px",
    "--p": "#111827",
    "--s": "rgba(60, 60, 67, 0.68)",
    "--t": "rgba(60, 60, 67, 0.46)",
    "--bg2": "#f7f7fa",
    "--b": "rgba(60, 60, 67, 0.18)",
  };
}

interface RampSpec {
  name: string;
  lFill: string;
  lStroke: string;
  lTitle: string;
  lSub: string;
  dFill: string;
  dStroke: string;
  dTitle: string;
  dSub: string;
}

const SVG_RAMPS: RampSpec[] = [
  { name: "blue",   lFill: "#E8F2FC", lStroke: "#1C62B5", lTitle: "#0F3D75", lSub: "#1C62B5", dFill: "#132D4F", dStroke: "#80B9F4", dTitle: "#DCEEFF", dSub: "#9EC8F5" },
  { name: "teal",   lFill: "#E3F5EE", lStroke: "#0F745B", lTitle: "#0A4F3E", lSub: "#0F745B", dFill: "#0E3B31", dStroke: "#68D1B1", dTitle: "#D3F7EB", dSub: "#8CE0C5" },
  { name: "green",  lFill: "#EAF4DF", lStroke: "#3B7012", lTitle: "#264D0A", lSub: "#3B7012", dFill: "#1E3C0E", dStroke: "#94C960", dTitle: "#DEF2C8", dSub: "#B0DA84" },
  { name: "amber",  lFill: "#FBF0DC", lStroke: "#8F540B", lTitle: "#633806", lSub: "#8F540B", dFill: "#472B08", dStroke: "#F3B654", dTitle: "#FDE7BE", dSub: "#F6CA7D" },
  { name: "coral",  lFill: "#FAEDE7", lStroke: "#9E3E1E", lTitle: "#702A12", lSub: "#9E3E1E", dFill: "#4B1E11", dStroke: "#F09B7E", dTitle: "#FBE0D6", dSub: "#F4B49D" },
  { name: "red",    lFill: "#FCEBEB", lStroke: "#A82E2E", lTitle: "#781E1E", lSub: "#A82E2E", dFill: "#4D1717", dStroke: "#F19595", dTitle: "#FCDADA", dSub: "#F5B0B0" },
  { name: "pink",   lFill: "#FBEBF1", lStroke: "#9D3559", lTitle: "#71223E", lSub: "#9D3559", dFill: "#49172A", dStroke: "#EE94B3", dTitle: "#FBDCE7", dSub: "#F3B0C8" },
  { name: "purple", lFill: "#EFEDFE", lStroke: "#564CBA", lTitle: "#3B3389", lSub: "#564CBA", dFill: "#2A245D", dStroke: "#B0A9EE", dTitle: "#E5E2FD", dSub: "#C6C1F5" },
  { name: "gray",   lFill: "#F0F0F3", lStroke: "#5E5E66", lTitle: "#3A3A40", lSub: "#5E5E66", dFill: "#2A2A2E", dStroke: "#AEAAB6", dTitle: "#EBEBF0", dSub: "#C7C7CE" },
];

const SVG_RAMP_CSS = SVG_RAMPS.map((r) => (
  `.c-${r.name}>rect,.c-${r.name}>circle,.c-${r.name}>ellipse,.c-${r.name}>polygon,` +
  `rect.c-${r.name},circle.c-${r.name},ellipse.c-${r.name},polygon.c-${r.name}{fill:${r.lFill};stroke:${r.lStroke};}` +
  `.c-${r.name}>text.t,.c-${r.name}>text.th{fill:${r.lTitle};}` +
  `.c-${r.name}>text.ts{fill:${r.lSub};}` +
  `[data-mode="dark"] .c-${r.name}>rect,[data-mode="dark"] .c-${r.name}>circle,[data-mode="dark"] .c-${r.name}>ellipse,[data-mode="dark"] .c-${r.name}>polygon,` +
  `[data-mode="dark"] rect.c-${r.name},[data-mode="dark"] circle.c-${r.name},[data-mode="dark"] ellipse.c-${r.name},[data-mode="dark"] polygon.c-${r.name}{fill:${r.dFill};stroke:${r.dStroke};}` +
  `[data-mode="dark"] .c-${r.name}>text.t,[data-mode="dark"] .c-${r.name}>text.th{fill:${r.dTitle};}` +
  `[data-mode="dark"] .c-${r.name}>text.ts{fill:${r.dSub};}`
)).join("");

const WIDGET_BASE_CSS =
  `*,*::before,*::after{box-sizing:border-box;}` +
  `:root.theme-switching,:root.theme-switching *,:root.theme-switching *::before,:root.theme-switching *::after{transition:none!important;}` +
  `html,body{margin:0;padding:0;background:transparent;color:var(--text-primary);font-family:var(--font-sans);font-size:14px;line-height:1.55;overflow-x:hidden;height:auto!important;min-height:0!important;-webkit-font-smoothing:antialiased;}` +
  `body{padding:2px 0;}` +
  `h1,h2,h3{margin:0 0 8px;color:var(--text-primary);font-weight:500;line-height:1.3;}` +
  `h1{font-size:20px;}h2{font-size:17px;}h3{font-size:15px;}` +
  `p{margin:0 0 8px;}p:last-child{margin-bottom:0;}` +
  `svg{display:block;max-width:100%;height:auto;}` +
  `svg text{font-family:var(--font-sans);}` +
  `svg text.t{font-size:14px;font-weight:400;fill:var(--text-primary);}` +
  `svg text.th{font-size:14px;font-weight:500;fill:var(--text-primary);}` +
  `svg text.ts{font-size:12px;font-weight:400;fill:var(--text-secondary);}` +
  `svg .box{fill:var(--surface-1);stroke:var(--border-strong);stroke-width:0.5;}` +
  `svg .arr{stroke:var(--text-muted);stroke-width:1.4;fill:none;}` +
  `svg .leader{stroke:var(--text-muted);stroke-width:0.75;stroke-dasharray:3 3;fill:none;}` +
  `svg .node{cursor:pointer;transition:opacity 0.15s ease;}` +
  `svg .node:hover{opacity:0.84;}` +
  `button{font:inherit;font-size:13px;font-weight:500;color:var(--text-primary);background:transparent;border:0.5px solid var(--border-strong);border-radius:var(--radius);padding:6px 12px;cursor:pointer;transition:background-color 0.15s ease,transform 0.12s ease;}` +
  `button:hover{background:var(--fill-ghost-hover);}` +
  `button:active{transform:scale(0.98);}` +
  `input[type="text"],input[type="number"],input[type="search"],select,textarea{font:inherit;font-size:13.5px;color:var(--text-primary);background:var(--surface-2);border:0.5px solid var(--border-strong);border-radius:var(--radius);padding:6px 10px;outline:none;}` +
  `input[type="text"]:focus,input[type="number"]:focus,input[type="search"]:focus,select:focus,textarea:focus{border-color:var(--border-accent);box-shadow:0 0 0 2px var(--bg-accent);}` +
  `input[type="range"]{accent-color:var(--accent);cursor:pointer;}` +
  `a{color:var(--text-accent);text-decoration:none;}a:hover{text-decoration:underline;}` +
  `.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;}` +
  SVG_RAMP_CSS;

export function buildWidgetSandboxedHtml(
  rawCode: string,
  opts: { theme: "light" | "dark"; platform: string; embedId: string },
): string {
  const theme = opts.theme === "dark" ? "dark" : "light";
  const vars = widgetThemeVars(theme, opts.platform);
  const varsCss = Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(";");
  const embedId = String(opts.embedId || "");

  const bootScript =
    `(function(){` +
    `var cs=document.currentScript;if(cs&&cs.parentNode)cs.parentNode.removeChild(cs);` +
    `var id=${JSON.stringify(embedId)};` +
    `var root=document.documentElement;` +
    `root.dataset.mode=${JSON.stringify(theme)};` +
    `root.classList.toggle("light",${theme === "light" ? "true" : "false"});` +
    `var lastGesture=0;` +
    `function markGesture(e){if(e&&e.isTrusted)lastGesture=Date.now();}` +
    `document.addEventListener("pointerdown",markGesture,true);` +
    `document.addEventListener("click",markGesture,true);` +
    `document.addEventListener("keydown",markGesture,true);` +
    `function hasGesture(){return (Date.now()-lastGesture)<2000||Boolean(navigator.userActivation&&navigator.userActivation.isActive);}` +
    `window.sendPrompt=function(text){` +
    `if(!hasGesture())return false;` +
    `var s=typeof text==="string"?text.trim():String(text==null?"":text).trim();` +
    `if(!s)return false;` +
    `try{window.parent.postMessage({type:"swarm-widget-prompt",embedId:id,text:s.slice(0,2000)},"*");return true;}catch(_){return false;}` +
    `};` +
    `window.openLink=function(url){` +
    `if(!hasGesture())return false;` +
    `var u=typeof url==="string"?url.trim():"";` +
    `if(!/^(?:https?:|mailto:|tel:)/i.test(u))return false;` +
    `try{window.parent.postMessage({type:"swarm-widget-link",embedId:id,url:u.slice(0,2048)},"*");return true;}catch(_){return false;}` +
    `};` +
    `document.addEventListener("click",function(e){` +
    `var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;` +
    `if(!a)return;` +
    `var href=a.getAttribute("href")||"";` +
    `if(/^(?:https?:|mailto:|tel:)/i.test(href)){e.preventDefault();if(e.isTrusted){lastGesture=Date.now();window.openLink(href);}}` +
    `else if(!href.startsWith("#")){e.preventDefault();}` +
    `},true);` +
    `window.addEventListener("message",function(e){` +
    `var d=e&&e.data;if(!d||typeof d!=="object")return;` +
    `if(d.type==="swarm-theme"){` +
    `var mode=d.theme==="dark"?"dark":"light";` +
    `root.classList.add("theme-switching");` +
    `root.dataset.mode=mode;` +
    `root.classList.toggle("light",mode==="light");` +
    `root.style.colorScheme=mode;` +
    `var nextVars=d.widgetVars||d.vars;` +
    `if(nextVars){for(var k in nextVars){if(Object.prototype.hasOwnProperty.call(nextVars,k))root.style.setProperty(k,nextVars[k]);}}` +
    `void root.offsetHeight;root.classList.remove("theme-switching");` +
    `window.dispatchEvent(new CustomEvent("themechange",{detail:{theme:mode}}));` +
    `}});` +
    `var lastH=0,raf=0,pt=0;` +
    `function measure(){raf=0;if(!document.body)return;` +
    `var h=Math.ceil(Math.max(document.body.scrollHeight,document.body.offsetHeight));` +
    `var kids=document.body.children;` +
    `for(var i=0;i<kids.length;i++){var r=kids[i].getBoundingClientRect();if(r.bottom>h)h=Math.ceil(r.bottom+4);}` +
    `if(h>0&&Math.abs(h-lastH)>=1){lastH=h;try{window.parent.postMessage({type:"swarm-embed-height",embedId:id,height:h},"*");}catch(_){}}}` +
    `function ping(){if(!raf)raf=requestAnimationFrame(measure);clearTimeout(pt);pt=setTimeout(function(){raf=0;measure();},100);}` +
    `document.addEventListener("DOMContentLoaded",function(){` +
    `if(window.ResizeObserver&&document.body){new ResizeObserver(ping).observe(document.body);}` +
    `if(window.MutationObserver&&document.body){new MutationObserver(ping).observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});}` +
    `ping();setTimeout(ping,120);setTimeout(ping,400);});` +
    `window.addEventListener("load",function(){ping();setTimeout(ping,120);});` +
    `})();`;

  const head =
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">` +
    `<style data-agentix-widget-base="1">:root{${varsCss};color-scheme:${theme};}${WIDGET_BASE_CSS}</style>` +
    `<script data-agentix-widget-boot="1">${bootScript}<` + `/script>`;

  // Defense in depth: strip `<meta http-equiv="refresh">` tags before embedding in srcdoc.
  const body = String(rawCode || "").replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"refresh"|'refresh'|refresh)[^>]*>/gi, "").trim();
  return `<!DOCTYPE html><html data-mode="${theme}" class="${theme === "light" ? "light" : ""}"><head>${head}</head><body>${body}</body></html>`;
}
