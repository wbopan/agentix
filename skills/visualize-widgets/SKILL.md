---
name: visualize-widgets
description: >-
  Load when creating custom inline SVG diagrams (architecture, flowcharts, mechanisms) or interactive HTML widgets (sliders, live calculators, Chart.js/D3 charts, Mermaid ERDs, visual mockups) via `post_widget` (`type: "visualize"`). Provides Agentix's light/dark CSS tokens, SVG color ramps, viewBox safety rules, and `sendPrompt` bridge.
---

# Sandboxed Visual Widgets (`visualize`)

Use `post_widget` with `widget: { type: "visualize", widget_code: "..." }` and a plain one-line `text` fallback when a custom diagram, chart, or interactive control communicates faster than prose or a declarative `<ui-card>`.

Choose the right layer first:
- **Choices / approvals** → `request_decision` (or `send_message` with `card` + `card_design`).
- **Standard figures, goals, timelines, routes, schedules, lists** → `post_widget` with `type: "ui-card"` (load `{{prefix}}ui-cards`).
- **Custom SVG diagrams, interactive explorers, Chart.js/D3 plots, Mermaid schemas** → `post_widget` with `type: "visualize"`.

## Sandbox & Runtime Environment

Your `widget_code` renders inside an isolated `<iframe sandbox="allow-scripts">` hosted directly in the conversation stream:
- Provide ONLY an `<svg ...>...</svg>` element OR an HTML fragment (no `<!DOCTYPE>`, `<html>`, `<head>`, or `<body>`).
- Keep outer backgrounds transparent; the Agentix card frame supplies the elevated paper surface.
- The iframe auto-resizes to fit your content height (up to 1,200 px) via `ResizeObserver`. Never use `position: fixed`, nested scroll containers, or `requestFullscreen()`.
- **Strict CSP allowlist:** external scripts load only from `cdnjs.cloudflare.com`, `esm.sh`, `cdn.jsdelivr.net`, or `unpkg.com`. `connect-src 'none'` blocks `fetch`/`XHR` exfiltration; pass data inline inside the widget.
- Put library `<script src="...">` tags BEFORE any inline `<script>` that reads their globals.
- Keep prose explanations in `send_message` outside the widget—the widget should hold only the diagram, chart, or interactive UI.

## Interactive Bridge

- **`window.sendPrompt(text)`**: Call inside a user click handler (`onclick="sendPrompt('Explain step 2 in detail')"`) to let the user drill into a node or trigger a follow-up turn. Agentix displays an inline confirmation strip showing the exact message before sending it as a regular user message, and ignores unsolicited calls outside a real user click/keypress.
  - Handle local filtering, sorting, sliders, and toggles in plain JS without calling `sendPrompt`.
- **`window.openLink(url)` / `<a href="https://...">`**: Safe `https:`, `http:`, `mailto:`, and `tel:` links open through the host's link handler.

## Unified Light & Dark CSS Variables

Agentix injects these semantic CSS custom properties on `:root` and updates `[data-mode="light"|"dark"]` live whenever the user switches theme. Always use these variables instead of hardcoded light-only hex colors:

| Category | Variables |
| --- | --- |
| Surfaces | `--surface-0`, `--surface-1`, `--surface-2`, `--surface-3`, `--bg-neutral` |
| Role Tints | `--bg-accent`, `--bg-success`, `--bg-warning`, `--bg-danger` |
| Text | `--text-primary`, `--text-secondary`, `--text-muted` |
| Role Text | `--text-accent`, `--text-success`, `--text-warning`, `--text-danger` |
| Borders | `--border` (hairline), `--border-strong`, `--border-stronger`, `--border-accent`, `--border-success`, `--border-warning`, `--border-danger` |
| Typography | `--font-sans`, `--font-mono`, `--font-voice` |
| Layout | `--radius` (8px), `--pad-sm`, `--pad-md`, `--pad-lg`, `--pad-xl`, `--gap-xs`, `--gap-sm`, `--gap-md`, `--gap-lg`, `--gap-xl` |
| SVG Aliases | `--p` (primary), `--s` (secondary), `--t` (muted), `--bg2` (surface), `--b` (border) |

Base HTML controls (`button`, `input`, `select`, `textarea`, `input[type="range"]`) and `.sr-only` are pre-styled to match Agentix's native surfaces.

## SVG Diagram Standards

1. **Fixed 680 coordinate width**: Always start with `<svg width="100%" viewBox="0 0 680 H" role="img"><title>...</title><desc>...</desc>...` and compute `H = max_bottom_y + 32`. Never shrink `680` or coordinates scale unpredictably.
2. **Pre-built SVG classes** (auto-adapt to light and dark mode):
   - Text: `class="t"` (14px regular primary), `class="th"` (14px medium primary), `class="ts"` (12px regular secondary). Assign a class to every `<text>` element.
   - Shapes & lines: `class="box"` (neutral panel), `class="arr"` (connector line), `class="leader"` (dashed callout line), `class="node"` (hoverable interactive group).
   - Color ramps (apply directly to a shape or to its immediate parent `<g>`—never nest another `<g>` between `c-*` and its shapes): `c-blue`, `c-teal`, `c-green`, `c-amber`, `c-coral`, `c-red`, `c-pink`, `c-purple`, `c-gray`.
3. **Arrowhead marker**: Include once in `<defs>`:
   ```xml
   <defs>
     <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
       <path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
     </marker>
   </defs>
   ```
4. **Prevent clipping and overlap**:
   - Keep all coordinates inside `x: 24..656`, `y: 20..(H-24)`.
   - Size box widths generously: `width >= max(titleChars * 8.5, subtitleChars * 7.2) + 28` (add 40% for CJK or math symbols).
   - Center text inside boxes with `text-anchor="middle" dominant-baseline="central"`.
   - Always put `fill="none"` on connector `<path>` and `<polyline>` elements.
   - Route connectors around intermediate boxes with orthogonal `<path>` bends rather than crossing through shapes or labels.
   - Use 2–3 semantic color ramps per diagram plus `c-gray` for neutral steps; avoid rainbow palettes.

## Starter Patterns

### A. Interactive Architecture / Flow SVG
```xml
<svg width="100%" viewBox="0 0 680 156" role="img">
  <title>Request routing pipeline</title>
  <desc>Three-stage pipeline from client request through edge router to worker pool.</desc>
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
    </marker>
  </defs>
  <g class="node c-gray" onclick="sendPrompt('Explain how client requests are authenticated')">
    <rect x="30" y="48" width="164" height="60" rx="8" stroke-width="0.5"/>
    <text class="th" x="112" y="70" text-anchor="middle" dominant-baseline="central">Client request</text>
    <text class="ts" x="112" y="90" text-anchor="middle" dominant-baseline="central">HTTPS + bearer token</text>
  </g>
  <line x1="194" y1="78" x2="254" y2="78" class="arr" marker-end="url(#arrow)"/>
  <g class="node c-blue" onclick="sendPrompt('Show edge router rate-limit rules')">
    <rect x="258" y="48" width="164" height="60" rx="8" stroke-width="0.5"/>
    <text class="th" x="340" y="70" text-anchor="middle" dominant-baseline="central">Edge router</text>
    <text class="ts" x="340" y="90" text-anchor="middle" dominant-baseline="central">Auth + rate limit</text>
  </g>
  <line x1="422" y1="78" x2="482" y2="78" class="arr" marker-end="url(#arrow)"/>
  <g class="node c-teal" onclick="sendPrompt('How does the worker pool autoscale?')">
    <rect x="486" y="48" width="164" height="60" rx="8" stroke-width="0.5"/>
    <text class="th" x="568" y="70" text-anchor="middle" dominant-baseline="central">Worker pool</text>
    <text class="ts" x="568" y="90" text-anchor="middle" dominant-baseline="central">Isolated execution</text>
  </g>
</svg>
```

### B. Interactive HTML Calculator / Explainer
```html
<h2 class="sr-only">Interactive compound growth calculator</h2>
<div style="display:flex;flex-direction:column;gap:12px;">
  <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;">
    <div style="background:var(--bg-neutral);border-radius:var(--radius);padding:10px 12px;">
      <div style="font-size:12px;color:var(--text-secondary);">Projected value</div>
      <div id="out-total" style="font-size:22px;font-weight:500;font-variant-numeric:tabular-nums;">$16,289</div>
    </div>
    <div style="background:var(--bg-neutral);border-radius:var(--radius);padding:10px 12px;">
      <div style="font-size:12px;color:var(--text-secondary);">Total gain</div>
      <div id="out-gain" style="font-size:22px;font-weight:500;color:var(--text-success);font-variant-numeric:tabular-nums;">+$6,289</div>
    </div>
  </div>
  <div style="display:flex;align-items:center;gap:10px;">
    <label for="rate" style="font-size:13px;color:var(--text-secondary);min-width:72px;">Annual rate</label>
    <input id="rate" type="range" min="1" max="15" step="0.5" value="5" style="flex:1;">
    <span id="rate-val" style="font-size:13px;font-weight:500;min-width:42px;text-align:right;font-variant-numeric:tabular-nums;">5.0%</span>
  </div>
  <div style="display:flex;justify-content:flex-end;">
    <button type="button" onclick="sendPrompt('Compare this ' + document.getElementById('rate').value + '% scenario against inflation')">Compare with inflation</button>
  </div>
</div>
<script>
const rateEl = document.getElementById('rate');
const fmt = (n) => '$' + Math.round(n).toLocaleString();
function update() {
  const r = Number(rateEl.value);
  const total = 10000 * Math.pow(1 + r / 100, 10);
  document.getElementById('rate-val').textContent = r.toFixed(1) + '%';
  document.getElementById('out-total').textContent = fmt(total);
  document.getElementById('out-gain').textContent = '+' + fmt(total - 10000);
}
rateEl.addEventListener('input', update);
update();
</script>
```

### C. Chart.js Data Visualization
- Load `https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js` before your `<script>`.
- Read `getComputedStyle(document.documentElement)` for `--text-secondary`, `--border`, and `--accent` inside a `renderChart()` helper and re-run on `window.addEventListener('themechange', renderChart)` so dark mode updates live.
- Round every formatted label (`Math.round`, `.toFixed(1)`, `Intl.NumberFormat`) so floating-point artifacts never appear.

## Guardrails

- Emit at most one visual widget per turn unless building a multi-step visual walkthrough with explanatory prose between widgets.
- Never hardcode dark-on-light hex text colors (like `#333`) in HTML; verify mentally that every element remains legible on a near-black background.
- Never include comments (`<!-- ... -->` or `/* ... */`) or placeholder filler data in final widgets.
