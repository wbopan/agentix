---
name: ui-cards
description: >-
  Load when authoring declarative `<ui-card>` visuals (metrics, charts, progress, timelines, schedules, routes, comparisons, copyable codes, multi-slot pickers, or multi-select checklists) via `post_widget` (`type: "ui-card"`). Agentix styles every tag automatically in light and dark mode. Call `post_widget({})` for a compact inline cheat sheet.
---

# Declarative UI Cards (`ui-card`)

Use `post_widget` with `widget: { type: "ui-card", widget_code: "<ui-card ...>...</ui-card>" }` and a standalone one-line plain-text `text` verdict when structured layout genuinely communicates faster than prose. Pass `last_message: true` when the card finishes your reply. Call `post_widget({})` anytime to privately fetch the live tag/attribute cheat sheet without posting to the user.

Agentix owns styling, typography, spacing, and light/dark adaptation. Never put CSS, `style`, inline HTML, event handlers, or URLs inside `<ui-card>`—unknown tags or disallowed attributes are rejected.

## When to use which surface (and when not to)

Emit at most **one** primary card or widget per turn unless the user explicitly asks for more.

- **Stay in plain text (`send_message`)—do NOT force a card when:**
  - answering a direct factual question, quick confirmation, status update, explanation, or short prose reply that already reads clearly in 1–3 sentences or simple bullets;
  - showing a single bare number with no comparison, trend, or target;
  - delivering code blocks, raw logs/tracebacks, long Markdown prose, or clickable links (use `send_message` + `attached_outputs`);
  - the underlying data is unverified, incomplete, or mostly empty placeholders.
- **Use `post_widget` (`widget: { type: "ui-card", widget_code }`) when:**
  - visual hierarchy beats prose at a five-second scan: quantitative trends/splits/comparisons, progress against a goal/quota, schedules/timelines/routes/weather strips, ranked lists, copyable codes/addresses (`copy:`), multi-slot pickers (`<ui-group>`), or multi-select checklists (`<ui-checklist>`).
- **Use `request_decision` instead when:**
  - the user must pick one of 2–4 concrete options or approve/reject an action with trade-offs or irreversible stakes (never put formal approvals on `suggested_replies`, and never repeat the card's question/options in prose).
- **Use `post_widget` (`widget: { type: "draft", channel, recipient, subject?, body }`) instead when:**
  - preparing an editable outbound email, chat message, or external post for the user to review and submit before sending (do not wrap editable outbound drafts in plain Markdown blockquotes; when a send tool exists, wait for their submitted text before calling it once).
- **Use `post_widget` (`widget: { type: "visualize", widget_code }`, load `{{prefix}}visualize-widgets`) instead when:**
  - the answer needs a custom inline SVG diagram (architecture, flowchart, mechanism) or interactive HTML/Chart.js/D3/Mermaid view.

## Design Principles

1. **One card, one answer.** Serve one focused question per card. Put caveats, code blocks, URLs (`attached_outputs` or Markdown), and longer prose in `send_message`, without repeating numbers, rows, or options already on the card.
2. **Headline & preview deliver the verdict.** Put the concrete takeaway in the top title/topline (~32 chars) and set both `post_widget.text` and `<ui-card fallback="...">` to one standalone plain-text lock-screen sentence (concrete outcome, plus required user action if any; no filler openers).
3. **Prefer drawn figures over bare key-value rows.** Lead quantitative, sequential, or comparative data with a chart, meter, goal bar, score ring, timeline, day strip, route, or versus block.
4. **Scannable in five seconds.** Aim for ~25–45 words with clear hierarchy; never repeat the headline metric in a row below.
5. **Single accent, sparse semantic tones.** Pick one `<ui-card accent="d1..d8">`. Use `tone="positive"` / `tone="negative"` only for genuine verdicts on values, deltas, or badges—never on calm neutral cards.
6. **Verified, consistent numbers.** Rows must sum to `<ui-total>`, deltas must match figures, and missing slots should be omitted rather than filled with placeholders.

## Accent Palette (`accent` on `<ui-card>`)

- `d1` (blue): finance, work, mail, travel, weather, system status, general engineering
- `d2` (teal): infrastructure, telemetry, deployments, schedules
- `d3` (green): savings, targets, health milestones, passing checks
- `d4` (amber): alerts, deadlines, capacity, pending reviews
- `d5` (pink): food, events, media, shopping, personal plans
- `d6` (coral): urgent reminders, alerts, matchups
- `d7` (violet): learning, sleep, workouts, reading, research
- `d8` (slate): neutral records, invoices, codes

## Strict Syntax & Actions

- Root must be `<ui-card accent="d1..d8" fallback="...">...</ui-card>` (<=32768 UTF-16 units, <=250 elements, max depth 16).
- Every tag starts with `ui-`; explicit closing (`<ui-divider></ui-divider>`) and self-closing (`<ui-divider/>`) tags both work.
- Quote every attribute value (`"..."` or `'...'`) and write booleans explicitly as `"true"` / `"false"`.
- No CSS, `style`, `on*`, `href`, `src`, HTML entities, control characters, or URLs inside `<ui-card>`. Inline text supports `**bold**`, `\n`, and `\\`.
- Supported `action` prefixes on `<ui-button>`, `<ui-item>`, `<ui-group>`, and `<ui-checklist>` (lowercase prefix, no URLs/schemes):
  - `copy: <exact value>` — copies a shown code or literal value.
  - `prompt: <message>` — confirms then sends a chat follow-up (`$name` substitutes `<ui-group>` selection or comma-joined `<ui-checklist>` values; plain text only).
  - `press: <action_id>` — reports a fixed ID (`[A-Za-z0-9_-]{1,40}`, no `$vars`) and collapses actions into a receipt.

## Tag & Attribute Reference

### Layout & Containers
- `<ui-card accent="d1..d8" fallback="...">` — root container.
- `<ui-section title="...">` — titled subsection.
- `<ui-list divider="line|none">` — stacked rows (`ui-kv`, `ui-item`, `ui-legend`, `ui-bar`, `ui-track`).
- `<ui-grid cols="2|3">` / `<ui-columns>` — 2–3 column grid or side-by-side `<ui-fact>` items.
- `<ui-panel>` — quiet tinted callout box; `<ui-divider>` hairline; `<ui-tear>` dashed ticket separator.

### Headers & Text
- `<ui-header title="..." sub="..." icon="..." initials="..." badge="..." tone="neutral|accent|positive|negative">` — heading with at most one leading visual (`icon` or `initials`) and optional trailing badge.
- `<ui-date top="NOV" n="04" title="..." sub="...">` — calendar-leaf header (replaces `ui-header`).
- `<ui-topline value="..." over="..." label="..." delta="..." tone="positive|negative|accent" tint="accent">` — hero display figure.
- `<ui-text role="jumbo|display|title|heading|body|label|caption|micro" tone="...">` — styled prose slot.
- `<ui-badge tone="neutral|accent|positive|negative">` — status pill; `<ui-context text="...">` — quiet single-line footnote.
- `<ui-nudge title="..." sub="..." icon="...">` — compact prompt with 1–2 `<ui-button size="sm">`.

### Rows, People & Metrics
- `<ui-fact label="..." value="..." tone="...">` — caption over tabular value (`ui-columns`/`ui-grid`).
- `<ui-kv label="..." value="..." tone="...">` & `<ui-total label="..." value="..." tone="...">` — ledger rows + bold sum.
- `<ui-item title="..." sub="..." value="..." icon="..." initials="..." n="1" tone="..." action="...">` — list row.
- `<ui-legend label="..." value="..." share="..." tone="accent|faint|positive|negative|d1..d8">` — color-dot key for split `<ui-meter>`.
- `<ui-track title="..." n="1" by="..." length="..." now="true">` — queue/sequence row.
- `<ui-faces names="...">` with `<ui-face name="..." tone="d1..d8">` — monogram avatars.

### Data Figures, Schedules & Comparisons
- `<ui-chart kind="bars|line" size="sm|md|lg" max="100" mark="75" markLabel="Target" caption="..." summary="...">` with `<ui-point value="42" label="Mon" show="42" now="true">` (negative values render as line).
- `<ui-meter kind="bar|ring" size="sm|md|lg" value="68" max="100" mark="80" center="68%" tone="..." label="..." caption="...">` — single bar/ring, or split bar with `<ui-seg value="30" tone="accent|faint|d1..d8" label="..." off="true">`.
- `<ui-bar label="..." value="64%" amount="64" max="100" mark="80" tone="...">` — labeled bar against target mark.
- `<ui-score value="92" max="100" caption="..." tone="accent|positive|negative">` — circular score gauge.
- `<ui-goal value="14 of 20" amount="14" max="20" mark="16" sub="6 left" tone="...">` — headline progress over wide bar.
- `<ui-timeline>` with `<ui-event title="..." sub="..." at="8:30 AM" time="Mon" state="done|now|next|plan" n="1">` (use `at` OR `time`, not both).
- `<ui-days>` with 2–7 `<ui-day label="Fri" icon="sun" dot="fill|outline|off" value="22°" sub="15°" now="true">`.
- `<ui-daybar label="..." from="8 AM" mid="12 PM" to="4 PM">` with `<ui-seg value="60" tone="accent">` / `off="true"`.
- `<ui-route from="BOS" to="NYP" fromSub="10:15 AM" toSub="1:45 PM" note="3 hr 30 min" icon="train" names="false">`.
- `<ui-versus home="Side A" away="Side B" score="3-1" note="Final" homeSub="..." awaySub="..." homeTone="accent" awayTone="...">`.

### Interactive Controls & Icons
- `<ui-group label="..." name="slot" action="...">` with `<ui-option value="a" selected="true" disabled="false">Label</ui-option>` (substitutes `$slot`).
- `<ui-checklist title="..." name="items" action="...">` with `<ui-option value="id" selected="true">Task</ui-option>` (comma-joined `$items`).
- `<ui-actions>` with 1–2 `<ui-button kind="primary|secondary|plain|danger" size="md|sm" action="...">Label</ui-button>` (imperative verb, 1–3 words).
- **Icons:** `bank`, `bell`, `bolt`, `calendar`, `card`, `chart`, `check`, `cloud`, `code`, `doc`, `dollar`, `food`, `globe`, `heart`, `home`, `info`, `mail`, `moon`, `person`, `phone`, `pin`, `plane`, `rain`, `shield`, `snow`, `star`, `storm`, `sun`, `tasks`, `train`, `warning`, `x`.
