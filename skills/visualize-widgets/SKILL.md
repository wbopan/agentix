---
name: visualize-widgets
description: >-
  Load when creating custom inline SVG diagrams (architecture, flowcharts, mechanisms) or interactive HTML widgets (sliders, live calculators, Chart.js/D3 charts, Mermaid ERDs, visual mockups) via `post_widget` (`type: "visualize"`). Provides Agentix's light/dark CSS tokens, SVG color ramps, viewBox safety rules, and `sendPrompt` bridge.
---

# Sandboxed Visual Widgets (`visualize`)

Use `post_widget` with `widget: { type: "visualize", widget_code: "..." }` and a standalone one-line plain-text `text` verdict (concrete outcome, plus required user action if any; no filler openers) when a custom diagram, chart, or interactive control communicates faster than prose or `<ui-card>`. Pass `last_message: true` when the widget finishes your reply.

Choose the right surface: `request_decision` for formal choices; `post_widget` with `widget: { type: "draft", channel, recipient, subject?, body }` for editable outbound messages, `widget: { type: "ui-card", widget_code }` (`{{prefix}}ui-cards` or `post_widget({})`) for standard figures, goals, timelines, routes, schedules, and lists, or `widget: { type: "visualize", widget_code }` for custom SVG diagrams or interactive HTML/Chart.js/D3/Mermaid views (always paired with top-level `text`).

## Sandbox & Runtime Environment

`widget_code` renders inside an isolated `<iframe sandbox="allow-scripts">` in the chat stream:
- Emit ONLY an `<svg ...>...</svg>` element OR an HTML fragment (no `<!DOCTYPE>`, `<html>`, `<head>`, or `<body>`).
- Keep outer backgrounds transparent; the card frame provides the surface.
- Height auto-fits up to 1,200 px via `ResizeObserver`. Never use `position: fixed`, nested scroll containers, or `requestFullscreen()`.
- **Strict CSP:** external scripts load only from `cdnjs.cloudflare.com`, `esm.sh`, `cdn.jsdelivr.net`, or `unpkg.com`. `connect-src 'none'` blocks `fetch`/`XHR`; inline all data, and place external `<script src="...">` before inline `<script>`.
- Keep prose explanations in `send_message` outside the widget without repeating what the visual already shows.

## Interactive Bridge

- **`window.sendPrompt(text)`**: invoke inside a real user click/key handler (`onclick="sendPrompt('...')"`) to offer a confirmed chat follow-up; handle local filtering, sorting, sliders, and toggles in plain JS without calling `sendPrompt`.
- **`window.openLink(url)` / `<a href="https://...">`**: safe `https:`, `http:`, `mailto:`, and `tel:` links open via the host handler.

## Unified Light & Dark CSS Variables

Agentix injects semantic tokens on `:root` and updates `[data-mode="light"|"dark"]` live. Always use tokens—never hardcode light-only hex text or backgrounds:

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

Base HTML controls (`button`, `input`, `select`, `textarea`, `input[type="range"]`) and `.sr-only` are pre-styled for both themes.

## SVG Diagram Standards

1. **Fixed 680 coordinate width**: start with `<svg width="100%" viewBox="0 0 680 H" role="img"><title>...</title><desc>...</desc>...` and set `H = max_bottom_y + 32`. Never change `680`.
2. **Pre-built SVG classes** (auto-adapt to light/dark):
   - Text: `class="t"` (14px regular primary), `class="th"` (14px medium primary), `class="ts"` (12px regular secondary). Put a class on every `<text>`.
   - Shapes & connectors: `class="box"` (neutral panel), `class="arr"` (connector), `class="leader"` (dashed callout), `class="node"` (interactive hover group).
   - Color ramps (apply to a shape or its immediate `<g>` parent—never nest another `<g>` in between): `c-blue`, `c-teal`, `c-green`, `c-amber`, `c-coral`, `c-red`, `c-pink`, `c-purple`, `c-gray`. Use 2–3 ramps plus `c-gray`; avoid rainbow palettes.
3. **Arrowhead marker** (define once in `<defs>`):
   ```xml
   <defs>
     <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
       <path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
     </marker>
   </defs>
   ```
4. **Layout, CJK headroom, and cycles**:
   - Keep all coordinates inside `x: 24..656`, `y: 20..(H-24)` and center box labels with `text-anchor="middle" dominant-baseline="central"`.
   - Size box widths generously: `width >= max(titleChars * 8.5, subtitleChars * 7.2) + 28` for Latin, reserving **~1.8× Latin em width** for CJK labels so characters never clip or crowd box borders.
   - Always put `fill="none"` on `<path>`/`<polyline>` connectors and route orthogonal bends around boxes instead of crossing shapes or text.
   - **Feedback loops & cycles:** render iterative loops as a **horizontal HTML stepper** (flex/grid cards with a return-to-step badge or concise loop note) instead of a circular SVG ring—circular SVG loops routinely clip arrows and labels.

## Interactive HTML & Chart.js Conventions

- **Interactive explorers / calculators:** pair clean `tabular-nums` metric tiles with native inputs/sliders inside flex/grid layouts using `--bg-neutral`, `--radius`, and `--gap-*`, updating the DOM locally on `input` and offering optional `sendPrompt(...)` drill-down buttons.
- **Chart.js:** load `https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js` before your `<script>`, read `--text-secondary`, `--border`, and `--accent` via `getComputedStyle(document.documentElement)` inside a `renderChart()` helper, re-run on `window.addEventListener('themechange', renderChart)`, and round all displayed labels (`Math.round`, `.toFixed(1)`, `Intl.NumberFormat`).

## Guardrails

- Emit at most one visual widget per turn unless building a multi-step walkthrough with prose between widgets.
- Never include HTML/CSS/JS comments (`<!-- ... -->`, `/* ... */`) or placeholder filler data in final widgets.
