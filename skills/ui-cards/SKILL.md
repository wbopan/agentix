---
name: ui-cards
description: >-
  Load when authoring declarative `<ui-card>` visuals (metrics, charts, progress, timelines, schedules, routes, comparisons, copyable codes, multi-slot pickers, or multi-select checklists) via `post_widget` (`type: "ui-card"`). Agentix styles every tag automatically in light and dark mode. Call `post_widget({})` for a compact inline cheat sheet.
---

# Declarative UI Cards (`ui-card`)

Use `post_widget` with `widget: { type: "ui-card", widget_code: "<ui-card ...>...</ui-card>" }` and a concise one-line `text` fallback whenever the user will scan figures, track progress, compare items, fill a multi-slot picker/checklist, or revisit a structured summary. Pass `last_message: true` when the card finishes your reply. Call `post_widget({})` (empty object) anytime to privately retrieve a compact tag/attribute cheat sheet without posting to the user.

Keep ordinary replies in plain text. Use `request_decision` for formal 2–4 option choices or approvals, and `post_widget` with `type: "visualize"` (load `{{prefix}}visualize-widgets`) for custom SVG diagrams or interactive HTML/Chart.js/D3/Mermaid views.

Agentix owns the stylesheet, typography, spacing, and light/dark adaptation. Never write CSS, `style` attributes, inline HTML, event handlers, or URLs inside `<ui-card>`. Any unknown tag or disallowed attribute is rejected.

## Design Principles

1. **One card, one answer.** Serve a single question per card. Put caveats, code blocks, URLs, and multi-paragraph prose in `send_message` outside the card.
2. **Headline delivers the verdict.** State the takeaway in the top title or topline (under ~32 characters), e.g., a concrete status or outcome rather than a generic topic label, so the card still makes sense when revisited later.
3. **Prefer drawn figures over bare text.** When the data is quantitative, sequential, or comparative, lead with a chart, meter, goal bar, score ring, timeline, day strip, route, or versus block rather than flat key-value rows.
4. **Scannable in five seconds.** Target roughly 25–45 words total with clear hierarchy. Do not repeat the same headline figure in a supporting row.
5. **Single accent, sparse semantic tones.** Pick one card accent (`d1`–`d8`) on `<ui-card>`. Reserve `tone="positive"` (green) and `tone="negative"` (red) strictly for genuine verdicts on values, deltas, or status badges—never on calm neutral cards.
6. **Consistent, real numbers.** Rows must add up to their `<ui-total>`, deltas must match the displayed figures, and unused slots should be omitted rather than filled with placeholders.
7. **Standalone fallback text.** Set both `post_widget.text` and `<ui-card fallback="...">` to one plain sentence that stands on its own in previews, notifications, and non-widget clients.

## Accent Palette (`accent` on `<ui-card>`)

- `d1` (blue): finance, work, mail, travel, weather, system status, general engineering
- `d2` (teal): infrastructure, telemetry, deployments, schedules
- `d3` (green): savings, targets, health milestones, passing checks
- `d4` (amber): alerts, deadlines, capacity, pending reviews
- `d5` (pink): food, events, media, shopping, personal plans
- `d6` (coral): urgent reminders, alerts, matchups
- `d7` (violet): learning, sleep, workouts, reading, research
- `d8` (slate): neutral records, invoices, codes

## Strict Syntax & Action Rules

- Root tag must be `<ui-card accent="d1..d8" fallback="...">...</ui-card>` (<=32768 UTF-16 units, <=250 elements, max nesting depth 16).
- Every tag starts with `ui-`. Both explicit closing tags (`<ui-divider></ui-divider>`) and self-closing empty tags (`<ui-divider/>`) are accepted.
- Quote every attribute value (`"..."` or `'...'`); write booleans as `"true"` / `"false"`.
- No CSS, `style`, `on*`, `href`, `src`, HTML entities, control characters, or URLs anywhere inside `<ui-card>`. Put clickable external links in Markdown or `attached_outputs`.
- Inline text supports `**bold**`, literal `\n` for line breaks, and `\\` for a literal backslash.
- Supported `action` values on `<ui-button>`, `<ui-item>`, `<ui-group>`, and `<ui-checklist>` (lowercase prefix only, no URLs or schemes):
  - `copy: <exact value>` — copies a code, address, or short literal value shown on the card.
  - `prompt: <message>` — asks the user to confirm before sending a follow-up message to the chat (substitutes `$name` from `<ui-group name="...">` or comma-joined checked values from `<ui-checklist name="...">`; substituted text must remain plain text with no URLs/schemes).
  - `press: <action_id>` — reports a fixed identifier (`[A-Za-z0-9_-]{1,40}`, no `$vars`) back to the agent and collapses the actions into a receipt.

## Tag & Attribute Reference

### Layout & Containers
- `<ui-card accent="d1..d8" fallback="...">` — root container.
- `<ui-section title="...">` — titled subsection grouping rows or metrics.
- `<ui-list divider="line|none">` — stacked rows (`ui-kv`, `ui-item`, `ui-legend`, `ui-bar`, `ui-track`).
- `<ui-grid cols="2|3">` — 2- or 3-column grid for facts or metric tiles.
- `<ui-columns>` — 2–3 side-by-side `<ui-fact>` items.
- `<ui-panel>` — quiet tinted callout box for a reason, quote, or short warning.
- `<ui-divider>` — hairline horizontal separator.
- `<ui-tear>` — dashed ticket-style perforation separator.

### Headers & Text
- `<ui-header title="..." sub="..." icon="..." initials="..." badge="..." tone="neutral|accent|positive|negative">` — card heading with at most one leading visual (`icon` or `initials`) and an optional trailing badge.
- `<ui-date top="NOV" n="04" title="..." sub="...">` — calendar-leaf header for a dated event or deadline (use instead of `ui-header`).
- `<ui-topline value="..." over="..." label="..." delta="..." tone="positive|negative|accent" tint="accent">` — hero display figure acting as the card's headline.
- `<ui-text role="jumbo|display|title|heading|body|label|caption|micro" tone="...">...</ui-text>` — styled prose slot.
- `<ui-badge tone="neutral|accent|positive|negative">...</ui-badge>` — standalone status pill.
- `<ui-context text="...">` — quiet single-sentence footnote.
- `<ui-nudge title="..." sub="..." icon="...">` — compact single-purpose prompt containing 1–2 `<ui-button size="sm">` children.

### Rows, People & Metrics
- `<ui-fact label="..." value="..." tone="...">` — small caption over a tabular value (inside `ui-columns` or `ui-grid`).
- `<ui-kv label="..." value="..." tone="...">` — key-value ledger row.
- `<ui-total label="..." value="..." tone="...">` — bold summary line directly after `ui-kv` rows.
- `<ui-item title="..." sub="..." value="..." icon="..." initials="..." n="1" tone="..." action="...">` — list row with optional rank `n`, monogram `initials`, or `icon`.
- `<ui-legend label="..." value="..." share="..." tone="accent|faint|positive|negative|d1..d8">` — color-dot key row paired with a split `<ui-meter>`.
- `<ui-track title="..." n="1" by="..." length="..." now="true">` — queue or sequence row.
- `<ui-faces names="...">` containing `<ui-face name="..." tone="d1..d8">` — overlapping monogram avatars with participant names.

### Managed Data Figures
- `<ui-chart kind="bars|line" size="sm|md|lg" max="100" mark="75" markLabel="Target" caption="..." summary="...">` containing `<ui-point value="42" label="Mon" show="42" now="true">` — bar or line trend without raw SVG (charts with negative values render as a line).
- `<ui-meter kind="bar|ring" size="sm|md|lg" value="68" max="100" mark="80" center="68%" tone="..." label="..." caption="...">` — progress ring, single bar with optional limit tick, or segmented split bar containing `<ui-seg value="30" tone="accent|faint|d1..d8" label="..." off="true">`.
- `<ui-bar label="..." value="64%" amount="64" max="100" mark="80" tone="...">` — labeled horizontal bar against a scale or target mark.
- `<ui-score value="92" max="100" caption="..." tone="accent|positive|negative">` — prominent circular score gauge.
- `<ui-goal value="14 of 20" amount="14" max="20" mark="16" sub="6 left" tone="...">` — headline progress figure over a wide progress bar.

### Schedules, Routes & Comparisons
- `<ui-timeline>` containing `<ui-event title="..." sub="..." at="8:30 AM" time="Mon" state="done|now|next|plan" n="1">` — vertical progress rail or schedule (use `at` for leading clock times OR `time` for trailing timestamps, not both).
- `<ui-days>` containing 2–7 `<ui-day label="Fri" icon="sun" dot="fill|outline|off" value="22°" sub="15°" now="true">` — compact day/hour strip.
- `<ui-daybar label="..." from="8 AM" mid="12 PM" to="4 PM">` containing `<ui-seg value="60" tone="accent">` and `<ui-seg value="30" off="true">` — proportional busy/free timeline.
- `<ui-route from="BOS" to="NYP" fromSub="10:15 AM" toSub="1:45 PM" note="3 hr 30 min" icon="train" names="false">` — point-to-point transit or flight block.
- `<ui-versus home="Side A" away="Side B" score="3-1" note="Final" homeSub="..." awaySub="..." homeTone="accent" awayTone="...">` — head-to-head comparison of two named sides.

### Interactive Controls
- `<ui-group label="..." name="slot" action="...">` containing `<ui-option value="a" selected="true" disabled="false">Label</ui-option>` — selectable pill chips whose chosen value substitutes via `$slot`.
- `<ui-checklist title="..." name="items" action="...">` containing `<ui-option value="id" selected="true">Task</ui-option>` — multi-select checklist whose checked values join as comma-separated `$items`.
- `<ui-actions>` containing 1–2 `<ui-button kind="primary|secondary|plain|danger" size="md|sm" action="...">Label</ui-button>` — card footer buttons (start labels with an imperative verb, 1–3 words).

### Built-in Icon Names
`bank`, `bell`, `bolt`, `calendar`, `card`, `chart`, `check`, `cloud`, `code`, `doc`, `dollar`, `food`, `globe`, `heart`, `home`, `info`, `mail`, `moon`, `person`, `phone`, `pin`, `plane`, `rain`, `shield`, `snow`, `star`, `storm`, `sun`, `tasks`, `train`, `warning`, `x`.

## Guardrails

- Emit at most one primary card per turn unless the user explicitly asks for multiple cards.
- Never cram code blocks or long explanations onto a card; put code in fenced Markdown blocks in `send_message`.
- Never fabricate metrics, URLs, or dates; omit any slot without verified data.
