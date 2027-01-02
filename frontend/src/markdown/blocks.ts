// The HTML of the app's own blocks: code (with its header and Copy), diagrams, carousels and alerts.
import { highlight, highlightDiffBlock } from "./highlight";
import { escapeHtml, sym } from "./settings";
import { t } from "../shared/i18n";

export function renderCodeBlock(code: string, lang: string): string {
  const cleanLang = String(lang || "").trim().split(/\s+/)[0] || "";
  const low = cleanLang.toLowerCase();
  if (low === "mermaid") {
    return `<div class="md-mermaid" data-mermaid-src="${escapeHtml(code)}">` +
      `<pre class="md-mermaid-fallback"><code>${escapeHtml(code)}</code></pre></div>`;
  }
  const diffMatch = low.match(/^(?:diff|patch)(?:[-:](.+))?$/);
  const highlighted = diffMatch ? highlightDiffBlock(code, diffMatch[1] || "") : highlight(code, cleanLang);
  return `<div class="md-code">` +
    `<div class="md-code-head">` +
    `<span class="md-code-lang">${escapeHtml(cleanLang || "code")}</span>` +
    `<button class="md-copy-btn" type="button" data-copy-code="1">${sym("content_copy", 13)}<span>${escapeHtml(t("Copy"))}</span></button></div>` +
    `<pre><code>${highlighted}</code></pre></div>`;
}

// ````carousel: slides of Markdown split by <!-- slide --> lines (outside code fences).
function splitCarouselSlides(codeLines: string[]): string[] {
  const slides: string[] = [];
  let cur: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (const line of codeLines) {
    const t = line.trim();
    const fm = t.match(/^(`{3,}|~{3,})/);
    if (fm) {
      if (!fenceChar) {
        fenceChar = fm[1][0];
        fenceLen = fm[1].length;
      } else if (fm[1][0] === fenceChar && fm[1].length >= fenceLen && t.split(fenceChar).join("").trim() === "") {
        fenceChar = null;
        fenceLen = 0;
      }
      cur.push(line);
      continue;
    }
    if (!fenceChar && /^<!--\s*slide\s*-->$/i.test(t)) {
      slides.push(cur.join("\n").trim());
      cur = [];
      continue;
    }
    cur.push(line);
  }
  slides.push(cur.join("\n").trim());
  return slides.filter((s) => s.length > 0);
}

export function renderCarousel(code: string, render: (md: string) => string): string {
  const slides = splitCarouselSlides(code.split("\n"));
  if (!slides.length) return "";
  const slideHtml = slides.map((slideMd, idx) => `<div class="md-carousel-slide" data-slide-idx="${idx}">${render(slideMd)}</div>`).join("");
  const dots = slides.map((_, idx) =>
    `<button class="md-carousel-dot${idx === 0 ? " active" : ""}" type="button" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" aria-label="${escapeHtml(t("Slide {n}", { n: idx + 1 }))}" data-carousel-to="${idx}"></button>`
  ).join("");
  const navHtml = slides.length > 1
    ? `<div class="md-carousel-nav">` +
      `<button class="md-carousel-btn" type="button" data-carousel-dir="-1" aria-label="${escapeHtml(t("Previous slide"))}" disabled>${sym("chevron_left", 18)}</button>` +
      `<div class="md-carousel-dots" role="tablist">${dots}</div>` +
      `<button class="md-carousel-btn" type="button" data-carousel-dir="1" aria-label="${escapeHtml(t("Next slide"))}">${sym("chevron_right", 18)}</button>` +
      `</div>`
    : "";
  return `<div class="md-carousel" data-carousel-count="${slides.length}"><div class="md-carousel-track">${slideHtml}</div>${navHtml}</div>`;
}

// GitHub alerts: > [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION].
export const ALERTS: Record<string, { icon: string; label: string }> = {
  note: { icon: "info", label: "Note" },
  tip: { icon: "lightbulb", label: "Tip" },
  important: { icon: "priority_high", label: "Important" },
  warning: { icon: "warning", label: "Warning" },
  caution: { icon: "report", label: "Caution" },
};

export const alertOpen = (kind: string, hasBody: boolean) => {
  const meta = ALERTS[kind] || ALERTS.note;
  return `<div class="md-alert md-alert-${kind}" role="note">` +
    `<div class="md-alert-title">${sym(meta.icon, 15)}<span>${escapeHtml(t(meta.label))}</span></div>` +
    (hasBody ? `<div class="md-alert-body">` : "");
};
export const alertClose = (hasBody: boolean) => (hasBody ? "</div></div>" : "</div>");
