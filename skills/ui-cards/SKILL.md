---
name: ui-cards
description: >-
  Load when replying with a structured visual card (metrics over time, budget or time splits, goal progress, status timelines, schedules, routes, head-to-head comparisons, ranked lists, or quick copyable codes) via `post_widget` (`type: "ui-card"`). Agentix styles every tag automatically in light and dark mode.
---

# Declarative UI Cards (`ui-card`)

Use `post_widget` with `widget: { type: "ui-card", widget_code: "<ui-card ...>...</ui-card>" }` and a concise one-line `text` fallback whenever the user will scan figures, track progress, compare items, or refer back to a structured summary. Keep ordinary replies as plain text.

Because Agentix owns the stylesheet, typography, spacing, and light/dark adaptation, never write CSS, `style` attributes, inline HTML, event handlers, or URLs inside `<ui-card>`. Any unknown tag or disallowed attribute is stripped.

## Core Design Principles

1. **One card, one answer.** Serve a single question per card. Leave caveats, multi-paragraph explanation, or secondary topics in your chat message outside the widget.
2. **Headline delivers the verdict.** Put the answer in the top title or topline (under ~32 characters): "No rain until Thursday" rather than "Weather forecast". The card must stand on its own when revisited later.
3. **Lead with a drawn figure when possible.** Prefer a chart, goal bar, score ring, split meter, route, timeline, or day strip over bare text rows.
4. **Keep it scannable in five seconds.** Target 25–45 words total. Do not repeat the same figure in both the headline and a supporting block.
5. **Single accent, sparse semantic tones.** Pick one card accent (`d1`–`d8`) on `<ui-card accent="...">`. Reserve `tone="positive"` (green) and `tone="negative"` (red) strictly for genuine verdicts on values, deltas, or status badges—never on calm neutral cards.
6. **Consistent numbers.** Rows must add up to their `<ui-total>`, and deltas must match the figures shown.
7. **Standing fallback text.** Set both `post_widget.text` and `<ui-card fallback="...">` to one plain standalone sentence (used in previews, notifications, and non-widget clients).

## Accent Palette

Set `accent` on `<ui-card>`:
- `d1` (blue): finance, work, mail, travel, weather, system status, general engineering
- `d2` (teal): infrastructure, telemetry, deployments, schedules
- `d3` (green): savings, targets, health milestones, passing checks
- `d4` (amber): alerts, deadlines, capacity, pending reviews
- `d5` (pink): food, events, media, shopping, personal plans
- `d6` (coral): urgent reminders, alerts, matchups
- `d7` (violet): learning, sleep, workouts, reading, research
- `d8` (slate): neutral records, invoices, codes

## Strict XML Syntax Rules

- Root tag must be `<ui-card accent="d1" fallback="...">...</ui-card>`.
- Every tag starts with `ui-` and must use an explicit closing tag (`<ui-divider></ui-divider>`, never `<ui-divider/>`).
- Quote every attribute value (`"..."` or `'...'`); write boolean flags as `now="true"`, `selected="true"`, `disabled="true"`, `off="true"`, `names="true"`.
- No `style`, `on*`, `href`, `src`, or external URLs anywhere inside `<ui-card>`. Place clickable external links in Markdown or `attached_outputs`.
- Inline text supports `**bold**`, literal `\n` for line breaks, and `\\` for a literal backslash.
- Supported `action` values on `<ui-button>`, `<ui-item>`, `<ui-group>`, and `<ui-checklist>` (lowercase prefix only, no URLs/schemes/HTML entities/control characters):
  - `copy: <exact value>` — copies a code, address, or short literal value shown on the card.
  - `prompt: <message>` — prompts the user to confirm before sending a follow-up message to the chat (supports `$groupName` substitution from `<ui-group>` or `<ui-checklist>`; substituted output must remain plain text without URLs or schemes).
  - `press: <action_id>` — reports a fixed identifier (`[A-Za-z0-9_-]{1,40}`, no `$groupName` variables) back to the agent and collapses the actions into a receipt.

## Tag & Attribute Reference

### Layout & Containers
- `<ui-card accent="d1..d8" fallback="...">` — root container.
- `<ui-section title="...">` — titled subsection grouping rows or metrics.
- `<ui-list divider="line|none">` — stacked list of rows (`ui-kv`, `ui-item`, `ui-legend`, `ui-bar`, `ui-track`).
- `<ui-grid cols="2|3">` — 2- or 3-column grid for facts or metric tiles.
- `<ui-columns>` — 2 to 3 side-by-side `<ui-fact>` items.
- `<ui-panel>` — quiet tinted callout box for a reason, quote, or short warning.
- `<ui-divider>` — hairline horizontal separator.
- `<ui-tear>` — dashed ticket-style perforation separator.

### Headers & Text
- `<ui-header title="..." sub="..." icon="..." initials="..." badge="..." tone="neutral|accent|positive|negative">` — card heading with at most one leading visual (`icon` or `initials`) and an optional trailing badge.
- `<ui-date top="OCT" n="16" title="..." sub="...">` — calendar-leaf header for a dated event or deadline (use instead of `ui-header`).
- `<ui-topline value="..." over="..." label="..." delta="..." tone="positive|negative|accent" tint="accent">` — hero display figure that acts as the card's own headline.
- `<ui-text role="jumbo|display|title|heading|body|label|caption|micro" tone="...">...</ui-text>` — styled prose slot.
- `<ui-badge tone="neutral|accent|positive|negative">...</ui-badge>` — standalone status pill.
- `<ui-context text="...">` — quiet single-sentence footnote.
- `<ui-nudge title="..." sub="..." icon="...">` — compact single-purpose prompt containing 1–2 `<ui-button size="sm">` children.

### Rows, People & Metrics
- `<ui-fact label="..." value="..." tone="...">` — small caption over a tabular value (used inside `ui-columns` or `ui-grid`).
- `<ui-kv label="..." value="..." tone="...">` — key-value ledger row.
- `<ui-total label="..." value="..." tone="...">` — bold summary line directly after a list of `ui-kv` rows.
- `<ui-item title="..." sub="..." value="..." icon="..." initials="..." n="1" tone="..." action="...">` — list row with optional rank `n`, monogram `initials`, or `icon`.
- `<ui-legend label="..." value="..." share="..." tone="accent|faint|positive|negative|d1..d8">` — color-dot key row paired with a split `<ui-meter>`.
- `<ui-track title="..." n="1" by="..." length="..." now="true">` — queue or sequence row.
- `<ui-faces names="...">` containing `<ui-face name="..." tone="d1..d8">` — overlapping monogram avatars with participant names.

### Managed Data Figures
- `<ui-chart kind="bars|line" size="sm|md|lg" max="100" mark="75" markLabel="Target" caption="..." summary="...">` containing `<ui-point value="42" label="Mon" show="42" now="true">` — bar or line trend without raw SVG; charts containing negative values automatically render as a line.
- `<ui-meter kind="bar|ring" size="sm|md|lg" value="68" max="100" mark="80" center="68%" tone="..." label="..." caption="...">` — progress ring, single bar with optional limit tick, or segmented split bar containing `<ui-seg value="30" tone="accent|faint|d1..d8" label="..." off="true">`.
- `<ui-bar label="..." value="58%" amount="58" max="100" mark="70" tone="...">` — labeled horizontal bar against a scale or target mark.
- `<ui-score value="86" max="100" caption="..." tone="accent|positive|negative">` — prominent circular score gauge.
- `<ui-goal value="18 of 25 km" amount="18" max="25" mark="20" sub="7 km left" tone="...">` — headline progress figure over a wide progress bar.

### Schedules, Routes & Comparisons
- `<ui-timeline>` containing `<ui-event title="..." sub="..." at="9:30 AM" time="Mon" state="done|now|next|plan" n="1">` — vertical progress rail or chronological schedule (use `at` for leading clock times OR `time` for trailing timestamps, not both).
- `<ui-days>` containing 2–7 `<ui-day label="Fri" icon="sun" dot="fill|outline|off" value="22°" sub="15°" now="true">` — compact day/hour strip.
- `<ui-daybar label="..." from="9 AM" mid="1 PM" to="5 PM">` containing `<ui-seg value="60" tone="accent">` and `<ui-seg value="30" off="true">` — proportional busy/free day timeline.
- `<ui-route from="SFO" to="NRT" fromSub="11:20 AM" toSub="3:05 PM" note="10 hr 45 min" icon="plane" names="false">` — point-to-point transit or flight block.
- `<ui-versus home="Team A" away="Team B" score="3-1" note="Final" homeSub="..." awaySub="..." homeTone="accent" awayTone="...">` — head-to-head comparison of two named sides.

### Interactive Controls
- `<ui-group label="..." name="slot" action="...">` containing `<ui-option value="a" selected="true" disabled="false">Label</ui-option>` — selectable pill chips whose chosen value is substituted via `$slot`.
- `<ui-checklist title="..." name="items" action="...">` containing `<ui-option value="id" selected="true">Task</ui-option>` — interactive checklist items whose checked values join as comma-separated `$items`.
- `<ui-actions>` containing 1–2 `<ui-button kind="primary|secondary|plain|danger" size="md|sm" action="...">Label</ui-button>` — card footer buttons (start labels with an imperative verb, 1–3 words).

### Built-in Icon Names
`check`, `x`, `info`, `warning`, `clock`, `calendar`, `pin`, `star`, `heart`, `card`, `bank`, `dollar`, `home`, `food`, `phone`, `mail`, `person`, `doc`, `chart`, `tasks`, `cloud`, `rain`, `snow`, `storm`, `moon`, `bell`, `sun`, `plane`, `train`, `code`, `bolt`, `shield`, `globe`.

---

## 22 Ready-to-Use Recipes

Adapt the closest pattern and omit unused slots. Replace sample figures with verified data only.

### 1. Spend or Metric Total Over Daily Bars
```xml
<ui-card accent="d1" fallback="$248 spent across 5 days, $32 less than last week.">
  <ui-topline value="$248" label="This week, Mon to Fri" delta="$32 less than last week" tone="positive"></ui-topline>
  <ui-chart kind="bars" size="md" summary="Daily spending Monday through Friday">
    <ui-point value="62" label="Mon"></ui-point>
    <ui-point value="44" label="Tue"></ui-point>
    <ui-point value="18" label="Wed"></ui-point>
    <ui-point value="76" label="Thu"></ui-point>
    <ui-point value="48" label="Fri" show="$48" now="true"></ui-point>
  </ui-chart>
  <ui-list divider="none">
    <ui-kv label="Groceries" value="$112"></ui-kv>
    <ui-kv label="Dining" value="$84"></ui-kv>
    <ui-kv label="Transit" value="$52"></ui-kv>
  </ui-list>
</ui-card>
```

### 2. Total Breakdown With Split Meter & Legend
```xml
<ui-card accent="d1" fallback="Leave in 12 minutes for a 42-minute commute.">
  <ui-topline value="12 min" over="Leave in" label="Depart 8:15 AM, arrive 8:57 AM"></ui-topline>
  <ui-meter kind="bar" size="lg" label="Commute segments">
    <ui-seg value="8" tone="faint"></ui-seg>
    <ui-seg value="28" tone="accent"></ui-seg>
    <ui-seg value="6" tone="faint"></ui-seg>
  </ui-meter>
  <ui-list divider="none">
    <ui-legend label="Walk to Central Station" value="8 min" tone="faint"></ui-legend>
    <ui-legend label="Express Line, 5 stops" value="28 min" tone="accent"></ui-legend>
    <ui-legend label="Walk to campus" value="6 min" tone="faint"></ui-legend>
  </ui-list>
</ui-card>
```

### 3. Goal Progress With Weekly Habit Strip
```xml
<ui-card accent="d7" fallback="18 of 25 km logged this week, 7 km remaining.">
  <ui-header title="On track this week" sub="Half-marathon block, week 4 of 10" icon="bolt"></ui-header>
  <ui-goal value="18 of 25 km" amount="18" max="25" sub="7 km left before Sunday"></ui-goal>
  <ui-days>
    <ui-day label="Mon" dot="fill" value="5 km"></ui-day>
    <ui-day label="Tue" dot="fill" value="6 km"></ui-day>
    <ui-day label="Wed" dot="off" value="0 km"></ui-day>
    <ui-day label="Thu" dot="fill" value="7 km"></ui-day>
    <ui-day label="Fri" dot="outline" value="4 km" now="true"></ui-day>
  </ui-days>
</ui-card>
```

### 4. Status Timeline (Shipment, Release, or Review)
```xml
<ui-card accent="d2" fallback="Release 2.4 is running staging smoke checks.">
  <ui-header title="Staging smoke checks" sub="Release v2.4.0" icon="shield" badge="In progress" tone="accent"></ui-header>
  <ui-timeline>
    <ui-event title="Branch cut" state="done" time="10:05 AM"></ui-event>
    <ui-event title="Unit and integration suite" state="done" time="10:22 AM"></ui-event>
    <ui-event title="Staging canary" state="now" sub="48 of 50 checks green" time="10:34 AM"></ui-event>
    <ui-event title="Production rollout" state="next" time="Pending"></ui-event>
  </ui-timeline>
</ui-card>
```

### 5. Weather or Multi-Day Forecast Strip
```xml
<ui-card accent="d1" fallback="Clear through Monday; rain arrives Tuesday at 16°C.">
  <ui-header title="No umbrella until Tuesday" sub="Harbor District, 5-day outlook"></ui-header>
  <ui-days>
    <ui-day label="Fri" icon="sun" value="23°" sub="17°" now="true"></ui-day>
    <ui-day label="Sat" icon="sun" value="24°" sub="18°"></ui-day>
    <ui-day label="Sun" icon="cloud" value="21°" sub="16°"></ui-day>
    <ui-day label="Mon" icon="cloud" value="20°" sub="15°"></ui-day>
    <ui-day label="Tue" icon="rain" value="16°" sub="13°"></ui-day>
  </ui-days>
</ui-card>
```

### 6. Flight or Transit Pass
```xml
<ui-card accent="d1" fallback="Flight AC 418 SFO to YVR is on time, departing 2:40 PM from Gate B27.">
  <ui-header title="San Francisco to Vancouver" sub="Flight AC 418, Oct 12" badge="On time" tone="positive"></ui-header>
  <ui-route from="SFO" to="YVR" fromSub="2:40 PM" toSub="5:05 PM" note="2 hr 25 min" icon="plane"></ui-route>
  <ui-tear></ui-tear>
  <ui-columns>
    <ui-fact label="Gate" value="B27"></ui-fact>
    <ui-fact label="Seat" value="14A"></ui-fact>
    <ui-fact label="Boards" value="2:05 PM"></ui-fact>
  </ui-columns>
  <ui-item title="Leave by 12:15 PM" icon="clock" sub="Drive is 35 min with current traffic"></ui-item>
</ui-card>
```

### 7. Score Ring With Supporting Facts
```xml
<ui-card accent="d7" fallback="Sleep score 86 out of 100 with 7 hr 42 min total sleep.">
  <ui-header title="Solid recovery overnight" sub="Last night, 11:18 PM to 7:00 AM"></ui-header>
  <ui-score value="86" max="100" caption="Sleep score"></ui-score>
  <ui-columns>
    <ui-fact label="Duration" value="7h 42m"></ui-fact>
    <ui-fact label="Deep" value="1h 38m"></ui-fact>
    <ui-fact label="Resting HR" value="54 bpm" tone="positive"></ui-fact>
  </ui-columns>
</ui-card>
```

### 8. Benchmark Levels Against a Threshold
```xml
<ui-card accent="d2" fallback="Test coverage is 84% overall; parser module is below the 75% target at 62%.">
  <ui-header title="Parser module below target" sub="Line coverage by package"></ui-header>
  <ui-list divider="none">
    <ui-bar label="Core runtime" value="91%" amount="91" max="100" mark="75"></ui-bar>
    <ui-bar label="Protocol" value="88%" amount="88" max="100" mark="75"></ui-bar>
    <ui-bar label="Parser" value="62%" amount="62" max="100" mark="75" tone="negative"></ui-bar>
  </ui-list>
  <ui-context text="Vertical tick marks the 75% release threshold."></ui-context>
</ui-card>
```

### 9. Day Availability Bar + Schedule Plan
```xml
<ui-card accent="d1" fallback="Free after 2:00 PM today with three morning meetings.">
  <ui-header title="Free after 2:00 PM" sub="Thursday, Oct 15" icon="calendar"></ui-header>
  <ui-daybar label="Workday blocks" from="9 AM" mid="1 PM" to="5 PM">
    <ui-seg value="30" off="true"></ui-seg>
    <ui-seg value="60" tone="accent"></ui-seg>
    <ui-seg value="60" off="true"></ui-seg>
    <ui-seg value="90" tone="accent"></ui-seg>
    <ui-seg value="60" off="true"></ui-seg>
    <ui-seg value="180" off="true"></ui-seg>
  </ui-daybar>
  <ui-timeline>
    <ui-event title="Design sync" at="9:30 AM" state="plan"></ui-event>
    <ui-event title="Architecture review" at="11:30 AM" sub="Room 4B" state="plan"></ui-event>
    <ui-event title="Focus window" at="2:00 PM" sub="3 hours clear" state="now"></ui-event>
  </ui-timeline>
</ui-card>
```

### 10. Dated Event Stub With Itemized Total
```xml
<ui-card accent="d5" fallback="Chamber Concert on Oct 18, 2 tickets totaling $108.">
  <ui-date top="OCT" n="18" title="Autumn Chamber Concert" sub="Civic Hall, doors 7:00 PM"></ui-date>
  <ui-tear></ui-tear>
  <ui-list divider="none">
    <ui-kv label="2 Balcony seats" value="$96"></ui-kv>
    <ui-kv label="Service fees" value="$12"></ui-kv>
    <ui-total label="Total paid" value="$108"></ui-total>
  </ui-list>
</ui-card>
```

### 11. Interactive Time or Slot Picker With Participants
```xml
<ui-card accent="d1" fallback="Tuesday 11:00 AM works best for Alex, Maya, and Sam.">
  <ui-header title="Tuesday 11:00 AM works best" sub="30-minute video call"></ui-header>
  <ui-faces names="Alex, Maya, and Sam">
    <ui-face name="Alex Chen" tone="d1"></ui-face>
    <ui-face name="Maya Patel" tone="d3"></ui-face>
    <ui-face name="Sam Ortiz" tone="d5"></ui-face>
  </ui-faces>
  <ui-group label="Tuesday, Oct 20" name="slot">
    <ui-option value="10:00 AM">10:00 AM</ui-option>
    <ui-option value="11:00 AM" selected="true">11:00 AM</ui-option>
    <ui-option value="2:30 PM">2:30 PM</ui-option>
  </ui-group>
  <ui-actions>
    <ui-button kind="primary" action="prompt: Schedule the video call for Tuesday at $slot">Confirm slot</ui-button>
  </ui-actions>
</ui-card>
```

### 12. Ranked Comparison List
```xml
<ui-card accent="d1" fallback="Fastest build runner is c7g.4xlarge at 4m 12s ($0.14/run).">
  <ui-header title="c7g.4xlarge finishes fastest" sub="Clean CI build, median of 5 runs"></ui-header>
  <ui-list>
    <ui-item n="1" title="c7g.4xlarge" sub="$0.14 per run, ARM64" value="4m 12s" tone="positive"></ui-item>
    <ui-item n="2" title="c7i.4xlarge" sub="$0.19 per run, x86_64" value="4m 38s"></ui-item>
    <ui-item n="3" title="m7i.2xlarge" sub="$0.16 per run, x86_64" value="7m 05s"></ui-item>
  </ui-list>
</ui-card>
```

### 13. Compact Action Nudge
```xml
<ui-card accent="d4" fallback="SSL certificate for api.example.com expires in 5 days.">
  <ui-nudge title="TLS certificate expires in 5 days" sub="api.example.com renews via DNS challenge" icon="warning">
    <ui-button kind="secondary" size="sm" action="press: snooze_tls">Remind tomorrow</ui-button>
    <ui-button kind="primary" size="sm" action="prompt: Renew the TLS certificate for api.example.com now">Renew now</ui-button>
  </ui-nudge>
</ui-card>
```

### 14. Itemized Savings or Recurring Charges
```xml
<ui-card accent="d3" fallback="Canceling 3 unused subscriptions saves $42 per month ($504 per year).">
  <ui-topline value="$504" over="Annual savings" label="3 subscriptions unused for 90+ days" tone="positive"></ui-topline>
  <ui-list>
    <ui-item title="Cloud Drive Plus" sub="Last synced 4 months ago" value="$12/mo"></ui-item>
    <ui-item title="Design Kit Pro" sub="Last opened in June" value="$18/mo"></ui-item>
    <ui-item title="News Digest" sub="0 articles read this quarter" value="$12/mo"></ui-item>
    <ui-total label="Monthly total" value="$42/mo"></ui-total>
  </ui-list>
</ui-card>
```

### 15. Interactive Checklist With Goal Bar
```xml
<ui-card accent="d3" fallback="2 of 4 pre-release checks complete.">
  <ui-header title="Release checklist" sub="v1.8 desktop and mobile"></ui-header>
  <ui-goal value="2 of 4 done" amount="2" max="4"></ui-goal>
  <ui-checklist name="release_items">
    <ui-option value="changelog" selected="true">Update changelog notes</ui-option>
    <ui-option value="migrations" selected="true">Verify SQLite migrations</ui-option>
    <ui-option value="smoke">Run staging smoke suite</ui-option>
    <ui-option value="tag">Create signed release tag</ui-option>
  </ui-checklist>
  <ui-actions>
    <ui-button kind="primary" action="prompt: Run the remaining release checks ($release_items)">Run remaining</ui-button>
  </ui-actions>
</ui-card>
```

### 16. Head-to-Head Comparison (Versus)
```xml
<ui-card accent="d6" fallback="Model A leads Model B 74.2% to 69.8% on the held-out suite.">
  <ui-header title="Model A leads by 4.4 points" sub="Held-out benchmark, 200 tasks"></ui-header>
  <ui-versus home="Model A" away="Model B" score="74.2 vs 69.8" note="Pass rate %" homeTone="accent" homeSub="148 / 200 passed" awaySub="140 / 200 passed"></ui-versus>
  <ui-divider></ui-divider>
  <ui-item title="Latency delta" icon="clock" sub="Model A is 180 ms faster at p50" value="-180 ms" tone="positive"></ui-item>
</ui-card>
```

### 17. Single Copyable Value or Access Code
```xml
<ui-card accent="d8" fallback="Building entry code is 4417#, valid until 10:00 PM.">
  <ui-topline value="4417#" over="Entry code, North Lab" label="Active until 10:00 PM today"></ui-topline>
  <ui-actions>
    <ui-button kind="primary" action="copy: 4417#">Copy code</ui-button>
  </ui-actions>
</ui-card>
```

### 18. Quoted Clause or Verdict Callout
```xml
<ui-card accent="d1" fallback="Recommend Option B for lower memory overhead and zero schema migrations.">
  <ui-header title="Recommend Option B" sub="Cache layer refactor" badge="Lower risk" tone="positive"></ui-header>
  <ui-panel>
    <ui-text role="body">**Why it wins:** Reuses the existing SQLite connection pool and cuts peak memory by 35% with no migration downtime.</ui-text>
  </ui-panel>
  <ui-columns>
    <ui-fact label="Peak RAM" value="-35%" tone="positive"></ui-fact>
    <ui-fact label="Diff size" value="~180 LOC"></ui-fact>
    <ui-fact label="Rollback" value="Instant"></ui-fact>
  </ui-columns>
</ui-card>
```

### 19. Line Trend With Target Reference
```xml
<ui-card accent="d2" fallback="P95 API latency dropped from 310 ms to 142 ms, below the 180 ms SLO.">
  <ui-topline value="142 ms" over="P95 API latency" label="7-day trend" delta="-54% since index rollout" tone="positive"></ui-topline>
  <ui-chart kind="line" size="md" mark="180" markLabel="180 ms SLO" summary="P95 latency over 7 days">
    <ui-point value="310" label="Mon"></ui-point>
    <ui-point value="295" label="Tue"></ui-point>
    <ui-point value="220" label="Wed"></ui-point>
    <ui-point value="165" label="Thu"></ui-point>
    <ui-point value="148" label="Fri"></ui-point>
    <ui-point value="142" label="Sat" show="142 ms" now="true"></ui-point>
  </ui-chart>
</ui-card>
```

### 20. Multi-Metric Grid Snapshot
```xml
<ui-card accent="d2" fallback="Cluster healthy: 99.98% uptime, 1.4k req/s, 0.04% error rate, 42% CPU.">
  <ui-header title="Production gateway healthy" sub="Last 24 hours" icon="globe" badge="Nominal" tone="positive"></ui-header>
  <ui-grid cols="2">
    <ui-fact label="Uptime" value="99.98%" tone="positive"></ui-fact>
    <ui-fact label="Throughput" value="1,420 req/s"></ui-fact>
    <ui-fact label="5xx rate" value="0.04%"></ui-fact>
    <ui-fact label="CPU avg" value="42%"></ui-fact>
  </ui-grid>
</ui-card>
```

### 21. Numbered Procedure or Queue
```xml
<ui-card accent="d7" fallback="3 onboarding tasks queued; database seeding is running now.">
  <ui-header title="Workspace setup queue" sub="Estimated 2 minutes remaining"></ui-header>
  <ui-list>
    <ui-track n="1" title="Clone starter repository" by="Completed" length="14s"></ui-track>
    <ui-track n="2" title="Seed local SQLite fixtures" by="Running now" length="45s" now="true"></ui-track>
    <ui-track n="3" title="Verify health endpoints" by="Queued" length="10s"></ui-track>
  </ui-list>
</ui-card>
```

### 22. Quick Study Card or Poll
```xml
<ui-card accent="d7" fallback="Flashcard: Idempotency key — unique token ensuring retried requests execute once.">
  <ui-topline value="Idempotency key" over="Distributed systems" label="Client-generated token preventing duplicate side effects on retry" tint="accent"></ui-topline>
  <ui-panel>
    <ui-text role="body">Attach **Idempotency-Key** on POST payment calls so network retries return the original receipt instead of charging twice.</ui-text>
  </ui-panel>
  <ui-group label="Did you recall this?" name="recall" action="prompt: Flashcard recall result is $recall">
    <ui-option value="again">Again</ui-option>
    <ui-option value="good">Good</ui-option>
    <ui-option value="easy">Easy</ui-option>
  </ui-group>
</ui-card>
```

## Guardrails

- Emit at most one primary card per turn unless the user explicitly asks for multiple cards.
- Never cram code blocks or long explanations onto a card; put code in fenced Markdown blocks in `send_message`.
- Never fabricate metrics, URLs, or dates; leave out any slot you do not have real data for.
