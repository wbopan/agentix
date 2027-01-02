# Agentix design system

Read this before changing anything Agentix shows, and check every rule in "Before you ship" before
handing the work over. These are decisions the user already made; several were lost before because a
new change rebuilt something from scratch. When a change needs to break a rule, ask him first, then
update this file in the same PR. General preferences for all of the user's apps are in
[docs/design-preferences.md](../../../docs/design-preferences.md); history and pitfalls in
[docs/notes/swarm.md](../../../docs/notes/swarm.md).

## Principles

- **Native first.** System controls, system colors, system menus, real Liquid Glass. A web control
 that stands in for a native one must look and press like it. When referencing Claude Duet, adopt
 its typography proportions, spacing rhythm, card hierarchy, and crisp two-layer elevation shadows,
 while keeping Apple native neutral colors and system fonts—never adopt Duet's warm-white ivory
 cast or hand-drawn illustration style.
- **One of each.** One token per value, one implementation per component. A new feature uses the
 ones below; if none fits, extend the shared one, never add a second copy.
- **Nothing moves without a reason.** No layout jump, nothing that grows and shrinks back; content
 only ever gets added below. A large area that changes its content fades (see "Page
 transitions"); nothing else about it moves.
- **the user's words are the only blue** (his direct messages, plus any board message forwarding his words via `cite`, and legacy historical briefs). Everything else an agent says is one layer in one format.
- **No instructional copy.** No "tap to…", no summary counts nobody asked for (AGENTS.md "UI copy").

## Tokens

The web views and the native views share one set, in two files that must agree:
`Swarm/Web/tokens.css` (CSS variables) and `Swarm/Theme.swift` (`Corner`, `Motion`, `Space`).
`scripts/design-lint.js` fails on a literal radius or duration anywhere else and on any drift
between the two files.

| Role | Web | Native | Value |
| --- | --- | --- | --- |
| Card spanning a column (live area, checklist, question card, Overview cards, sheets) | `--r-card` | `Corner.card` | 24 |
| Blue bubble, agent gray bubble, queued message, send-flight pill | `--r-bubble` | `Corner.bubble` | 22 |
| Photo grid in a bubble | `--r-media` | | 18 |
| Floating menu / its rows | `--r-menu` / `--r-menu-item` | | 16 / 11 |
| Block in a reply (code, table, image, embed, artifact card, attachment) | `--r-block` | `Corner.block` | 14 |
| Control or thumbnail inside a card, 12 in from its edge | `--r-tile` | `Corner.tile` | 12 |
| List row, small field | `--r-row` | `Corner.row` | 10 |
| Recessed well / Overview group container | | `Corner.well` | 22 |
| Small button in a block, file link | `--r-small` | | 8 |
| Inline mark (inline code, tiny icon) | `--r-mark` | `Corner.mark` | 5 |
| Pill, chip, capsule button | `--r-capsule` (or `999px`) | `Capsule` | |
| Round button | `50%` | `Circle` | |
| App-style icon square | | `Corner.icon(size)` | size × 0.25 |
| Shape that slides off a screen corner | | `Corner.screen` | device's own |
| Side margin on the phone (conversation, Overview) | `--pad-x` | `Space.side` | 16 (Mac page floor 32) |
| Responsive stage side margin (conversation, queued messages, composer) | `--stage-pad-x` | `ComposerMetrics.sidePadding(for:)` (`ComposerColumnLayout`) | iPhone `16`; iPad `clamp(16px, calc(12vw - 32px), 48px)`; Mac/desktop Web `clamp(32px, 8vw, 80px)` |
| Centered conversation stage width (messages, queued messages, composer) | `--read-w` / `--read-w-mac` | `ComposerMetrics.readWidth` | 640 (iOS/iPadOS), 960 (Mac/desktop Web) |
| Individual bubble max width | `--agent-bubble-max` / `--user-bubble-max` | | iOS/iPadOS: AI `100%` (no stagger) / user `calc(100% - max(52px, 24%))`; Mac: AI `clamp(min(100%, 470px), calc(100% - 64px), 640px)` / user `min(540px, …)` |
| Edge strip where a sideways swipe opens a drawer | `--edge-swipe` | `Space.edgeSwipe` | 56 |
| Edge of a surface sliding over another (iPhone drawers) | | `Depth.edge`, `.depthShadow` | 0.5 hairline (black 11% / white 20% in dark); shadows 6% r 1.5 and 8% r 9 cast 3 toward what lies under |
| Fades, toggles, hover, press release | `--t-quick` | `Motion.quick` | 0.15 s |
| A control changing state, a menu appearing | `--t-standard` | `Motion.standard` | 0.2 s |
| Height and layout, panes, drawers, rolling figures | `--t-slow` | `Motion.slow` | 0.3 s |
| A state mark popping | | `Motion.pop` | spring |
| Tactile button and row press/release | `--ease-spring-soft` | `Motion.press` (`Motion.pressScale`) | spring (0.22 s, damping 0.72) |
| Floating surfaces (Command Center, popovers, composer height, chrome pop-in/out) | `--ease-spring` / `--ease-spring-soft` | `Motion.surface` (`Motion.springAnimate`, `Motion.setVisible`); `--ease-surface` over 0.42 s is the same spring for what hangs above the composer | spring (0.32 s, damping 0.84) |
| Page transition, old content out (ease-in) | `--t-leave` | `Motion.leave` (`leaveTime`) | 0.15 s |
| Page transition, new content in (ease-out) | `--t-arrive` | `Motion.arrive` (`arriveTime`) | 0.2 s |
| Wait before a placeholder (spinner) shows | `--t-wait` | `Motion.wait` | 1 s |

- **Concentric, unified corners (non-negotiable).** Corner radii are a fixed, non-negotiable part
 of the design system and must stay unified across iOS, iPadOS, and macOS (never shrunk or split
 for macOS; guarded by `design-lint.js`). A shape inset by d inside another takes the outer radius
 minus d (card 24, 12 in, tile 12; bubble 22, 4 in, media 18; menu 16, 5 in, item 11). The iPhone
 composer resting at the bottom is concentric with the screen corners (`Corner.screen`,
 `--screen-radius`). Softer radii across cards, bubbles, blocks, tiles, rows, and Overview group
 wells (`Corner.well`) were adopted 2026-12-18 following the Claude Duet study and restored
 uniformly on macOS on 2027-01-02.
- **Continuous corners.** Native shapes use `.rect(cornerRadius:)` (continuous). Web rectangles
 always use the UIKit `K = 1.52866` 9-slice SVG curve in `Web/corners.css` + `corners.js` (45°
 corner depth `0.2950r`, matching circular `0.2929r`); never use CSS `corner-shape: squircle`
 (`superellipse(2)` stays inside the `r×r` corner box with 45° depth `0.1591r`, cutting perceived
 roundness nearly in half; blocked by `design-lint.js`). Keep each `--sq-<r>` mask equal to the
 element's `border-radius`. Capsules, circles, glass, and shadowed cards/menus (`.question-card`,
 `.icard`, `.uic-card`, `.widget-vis`, `.live-card`, `.pending-card`, `.msg-context-menu`) stay
 unmasked with full standard `border-radius` so outer shadows are never clipped and corners never
 shrink.
- **Colors** are the system's: `Color(.systemBackground)` and friends in `Theme.swift`, paired with
 native WebKit `-apple-system-*` semantic colors (`@supports (color: -apple-system-label)`) and
 explicit light/dark/Mac elevation fallbacks in `app.css` (plus `prefers-contrast: more` and
 `prefers-reduced-transparency: reduce` overrides). The added colors are `IconPalette` (avatars), the syntax colors
 (`tok*`, `--tok-*`, Xcode's), and the **user bubble palette** (`--user-bg`, `--user-ink`,
 `--user-link`, `--user-quote`, `--user-code-bg`, `--user-selection` in `app.css`; `--user-span-fill`
 in `tokens.css`), which the user chose on 2026-12-06 (Option A, Soft Mist Blue, replacing default
 system blue `#007AFF`/`#0A84FF` + white text): Light `#E5EFFB` with `#111827` ink and `#1759B8`
 links; Dark iOS OLED `#182D47` and Dark Mac `#1F3654` with `#F2F6FC` ink and `#7AB8FF`/`#84BFFF`
 links (all body, link, quote, and agent-span pairs >= WCAG AA 4.5:1; guarded by the `user bubble` spec
 in `frontend/tests/`). Global `--accent` stays system blue for small controls and links.
 The Wiki page (`pages.css`) keeps the palette of its approved design canvas; the Runtime page
 uses the system's grouped colors (`--t-*`, `Color.toolsCanvas`).
- On dark Mac paper, use `--quote-ink` for Markdown block quotes and detached reply quotes.
 Keep the small reply text at 7:1 contrast or higher against its bubble.
- **Type** keeps Apple's native system fonts everywhere (SF Pro / PingFang for prose and UI, SF
 Mono / `ui-monospace` for code — never bundling third-party fonts). iPhone uses
 16 pt body / 15 pt UI / 13 pt sub / 13.5 pt code (`--line-code: 1.5`); on the Mac, the user replaced
 the old blanket 0.8× scale on 2026-12-18 (Option A) with a comfortable Claude Duet-aligned desktop
 scale: Web `15 pt` body (`--line-prose: 1.54`, `--line-user: 1.48`), `13.5 pt` UI, `12 pt` sub,
 `13 pt` code (`--line-code: 1.5`), `13 pt` table, and native `Font.ui(size:)` / `ui(_:)` at
 `0.9×` (with `ComposerMetrics` matching Web `15 / 13.5 / 12 pt`). `design-lint.js` enforces the
 Mac web scale and Composer/Theme parity.
- A literal that has to stay (a duration paired with a JavaScript timer, a frame-by-frame level)
 carries `design-lint: allow (reason)` on its line.
- **Native SwiftUI unified motion helpers (`PageTransition.swift`):** state/content swaps (loading → ready, tab/pane switches, inline errors, status badges) use `.animatedSwap(_:animation:)` (default `Motion.arrive`), and stable-identity list mutations (sidebar pins, folds, search hits) use `.animatedList(_:animation:)` (default `Motion.standard`). Both automatically honor `accessibilityReduceMotion`, as do `PageTransition.leave` and `PageTransition.arrive`. `design-lint.js` rejects bare `withAnimation { ... }` without a `Motion.*` token and unstable `UUID()` inside `.id(...)`.

## Components

Use these; do not draw another version. Names are where the one implementation lives.

**Chrome (native)**
- Top-bar buttons: `RoundIcon` (SF Symbol, native toolbar glass platter, all the same circle).
- **Bar glyphs**: the
 two buttons that frame the top bar are drawn (`BarGlyph`, through `RoundIcon(glyph:)`), not SF
 Symbols, so they stay as light as an ellipsis. Chats (top left): two left-aligned lines with round
 ends, the lower one shorter. The right pane (top right, the iPhone toolbar and the pane's own
 toggle on iPad and Mac): four small dots in a square. One line weight, one share of the circle
 (22 in 44, `BarGlyph.barSize`, `PaneSafariBar.glyphSize`), the surrounding foreground color.
 Menus and empty states keep their SF Symbols. A new bar button that needs a glyph of its own gets
 a case in `BarGlyph`, never a second drawing.
- Everything is the first sidebar row above Wiki, Runtime and Channels. It opens on launch.
  It stays outside the drag tree and has no archive, unpin or move actions.
  The foot keeps Settings and the iPhone search field. On iPad and Mac, search
 stays at the top, and the rows fade out behind the foot like the chat behind the composer, never
 the system's hard-edged blur band. No command
 center button on iPhone/iPad: it opens only from ⌘P.
- **Pure 2-level manual Pin tree sidebar (`ThreadsView.swift`, `SidebarFolds.swift`, flat-agent-model RFC)**:
 the sidebar shows only the 3 fixed pages (Wiki, Runtime, Channels) and manually ordered pinned
 agents in at most 2 levels (`pin` = `"toplevel"` or `"<host_agent_name>"`; unpinned agents do not
 appear in the sidebar and are reached via Search, `⌘P`/`⌘O`, or Overview). There are no `Pinned`,
 `Recent`, `Section`, or `Archived` sections, and no automatic floating rows. Sibling order within
 each level is strictly manual. Mac drags directly. iOS and iPadOS show grips in Reorder mode
 (toolbar or agent menu). The middle 60% of a top-level row highlights the host and appends a
 child. Pause there to open a folded group temporarily. A line marks an insertion between rows.
 Move right to indent under the preceding host or left to return to the top level after its group.
 Only a committed drop can save a move or open its destination. Siblings use `/v1/pins/reorder`,
 moves between groups send `pin` and `pin_order` together. Demoting a host promotes its children
 in order to the top-level tail. Agent menus offer Pin, Move to Top Level and Unpin as applicable.
 Pin from the menu or keyboard appends under a pinned creator. If the creator is itself
 a child, insert immediately after it in the same group. Without a visible pinned creator,
 insert first at the top level. Keep folded groups folded and wait for the hub's placement
 before showing the new row. This only decides initial placement, never subsequent moves.
 Pin Under remains available from the command palette for keyboard access.
 Folding is synced on the server (`pin_folded`, SSE `pins`): a
 top-level host with pinned children folds them from `FoldControl` (`FoldChevron`) at the row's
 trailing edge. When folded, children are hidden completely (no avatar indicator, no badge, no
 floating rows); a selected hidden child highlights its host row. Search opens everything and shows
 matching server hits under `Messages`.
- **Platform-native sidebar spacing (`RowMetrics` in `ThreadsView.swift`):** macOS and iOS/iPadOS
 use separate native-aligned metrics rather than one shared compromise.
  - **macOS (AppKit Source List / Liquid Glass sidebar ergonomics):** `30 pt` top-level rows (`28 pt`
    children), `1 pt` vertical row inset (`2 pt` inter-row gap), `20 pt` / `18 pt` badges (`14 pt`
    medium SF Symbols for fixed pages), `13 pt` row labels, `11 pt` semibold search section headers,
    `8 pt` leading/gap/trailing pill padding, `28 pt` child leading indent (`lead + icon`), `24 pt`
    fold hit width, continuous `RoundedRectangle` (`Corner.row`, `10 pt`) neutral gray selection
    highlights (`systemFill` active, `tertiarySystemFill` when the window is inactive) keeping
    primary text and full-color jewel badges, and `12 pt` bottom foot inset.
  - **iOS / iPadOS (touch-friendly sidebar & drawer ergonomics):** `46 pt` top-level rows and `44 pt`
    children (`>= 44 pt` minimum touch target, with a `44 pt` fold hit width), `1.5 pt` vertical row
    inset (`3 pt` inter-row gap), `28 pt` / `24 pt` badges (`19 pt` regular SF Symbols for fixed pages),
    `17 pt` / `16 pt` row labels, `13 pt` semibold search section headers, `10 pt` leading/trailing pill
    padding, `12 pt` icon-to-label gap, `38 pt` child leading indent (`lead + icon`), `12 pt` outer
    horizontal inset on the iPhone drawer (`0 pt` on iPadOS `.listStyle(.sidebar)`), `16 pt` iPadOS /
    `14 pt` iPhone section gap between fixed pages and pinned chats, `Corner.tile` (`12 pt`) selection
    pills, and `10 pt` iPadOS bottom foot inset. Hovering a row reserves trailing label clearance for
    the `More` ellipsis button (plus fold control when present) so long titles truncate cleanly instead
    of overlapping trailing controls.
- **The right-pane button (four dots) carries the peers' asking dot** wherever it shows: closed pane,
 iPhone toolbar, and the open pane's bar while it shows a subpage and another interacted peer waits
 on a question (orange; no green dot for working).
- **Title label (`ChatHeader`) and header Liquid Glass controls (`ChatHeaderMoreButton`, `PaneSafariBar`):**
 the agent's avatar (`AgentIcon`) placed immediately to the left of the title label in normal
 primary ink (`.semibold` weight, `.primary`, matching standard inline navigation titles and
 `PaneTitle`, with no chevron and no context progress indicator). Tapping opens Agent Detail
 (`AgentCardSheet`). The avatar and title sit in one Liquid Glass capsule (`glassCapsule`), like the
 controls beside them. On Mac the capsule fills light gray under the pointer, since the header bar is
 white. On Mac the capsule is centered in the chat column (`CenteredChatTitleLayout`), and moves aside
 only where the controls on either side need the room. On Mac and wide iPad split views, the
 trailing edge of the main chat header carries one circular Liquid Glass `…` button (`ChatHeaderMoreButton` opening `AgentMenu`), and the right pane keeps
 grouped trailing Liquid Glass capsules (`[ + | Right Pane ]` on Overview and
 `[ Open in Main | Right Pane ]` on peer chats in `PaneSafariBar`), with the worker title in the
 same capsule between them. On iPhone, the narrow 3-item
 navigation bar keeps `[ Chats ]`, a centered floating Liquid Glass `ChatHeader` capsule showing
 only the agent avatar and title (tap opens Agent Detail; long-press opens `AgentMenu`), and
 `[ Right Pane ]`. The iPhone drawer (`MembersView`) reuses `ChatHeader` in plain mode.
- **Overview tabs on Mac:** `Threads / Files / Scheduled` are centered in the right pane, not in the
 window. In a narrow pane they move left only as far as the trailing controls need
 (`OverviewToolbarLayout`).
- **Native macOS `.principal` toolbar items:** Native macOS supports `ToolbarItem(placement:.principal)`
 inside `NavigationSplitView`'s detail column directly, so chat titles, Channels switcher, and
 Runtime section pickers use native toolbar items on both iOS/iPadOS and macOS (zero Catalyst
 titlebar overlays or private AppKit reflection, enforced by `agent-state-check.js`).
- Put the Mac pane controls and closed toggle in native toolbar items alongside a flexible spacer.
 AppKit receives clicks in the title bar even when a button is visible underneath it.
 Keep the content clear of the toolbar without adding another row. On Mac both the main chat and
 the right pane (`SwarmPane`, all non-desktop states) share a 52 pt header row with no bottom line
 (`MacChatHeaderBar`): the page color fades out downwards and ends where content starts at rest, so
 scrolled messages, Overview cards, Artifacts, and document/PDF files dissolve under the Liquid Glass
 controls. The web `.top-fade` gradient stays disabled (`suppressTopFade = true`), so the two never
 stack. On iOS/iPadOS, main chat also disables `.top-fade` and replaces `TopEdgeBlur` with the
 native iOS 27 `.hard` scroll-edge blur so scrolled content frosts cleanly behind the navigation bar
 without an opaque paper veil or dark-mode OLED fog: iPhone hides the scroll-edge effect at rest
 (`contentOffset.y <= 6`, keeping top-aligned and empty chats completely borderless over pure OLED
 black/white) and enables `.hard` once messages scroll behind the navigation bar so the plain title
 stays legible; iPad split mode pairs both the main chat column and the right pane (`SwarmPane` via
 `.safeAreaBar(edge: .top, spacing: 0)` and `PaneSafariBar` across all non-desktop states) with
 always-on `.hard` scroll-edge glass and an aligned 0.5 pt `Color.cardHairline` bottom separator.
 In narrow web panes, keep the address editable and move history navigation into the page menu.
- Pane page title: `PaneTitle` (Overview), the same in the iPad/Mac pane bar and the iPhone drawer.
- Custom glass control: `.glassControl(shape)` (`.glassEffect(.regular.interactive)`), which
 gives native press feedback (brightens and grows). Never hand-roll glass or its press. Over a
 remote desktop pass `tint:.darkGlassTint`. The lint fails on `.glassEffect`, `*Material` and
 `Color(white:)` literals outside `Theme.swift`.
- **Unified Floating Liquid Glass Modal Chrome (`ModalChrome.swift`, Proposal A, 2026-12-25):**
 every standalone native modal sheet on macOS 27 and iOS/iPadOS 27 (`BugReportSheet`,
 `UnifiedTraceStudioView`, `AgentCardSheet`, `IconPicker`, `MediaPreviewSheet`,
 `MarkdownSourceView`, `BoardMessageDetail`, `StepDetail`) shares one borderless floating Liquid
 Glass header via `.safeAreaBar(edge: .top, spacing: 0)` (letting SwiftUI provide native top
 safe-area insets and soft scroll-edge transitions instead of hardcoded header padding or legacy
 macOS `Form` dialogs):
  - **Form modals** (`ModalFormHeader`, e.g. `BugReportSheet`): leading circular Liquid Glass close
    (`ModalGlassCloseButton`, `Esc`), centered title, trailing prominent System Blue Liquid Glass
    confirmation capsule (`ModalGlassPrimaryButton`, `.buttonStyle(.glassProminent)` with `⌘↩` on
    Mac), over a clean grouped surface (`Color.bubble`) with elevated `Color.paper` `Corner.block`
    cards.
  - **Inspector modals** (`ModalInspectorHeader`, e.g. Agent Detail, Media Preview, Markdown,
    Icon Picker, Board/Step details): leading identity or title, trailing paired secondary controls
    inside `ModalGlassCluster` (every sub-button inside a cluster uses `.hitArea(...)` so clicks on
    transparent pixels register on Mac) plus a separate circular `ModalGlassCloseButton`.
  - **NavigationStack push sheets** (`ReasoningView`, which pushes `StepDetail`, and iOS `Settings`):
    retain native `NavigationStack` toolbars with `CloseButton` hiding double toolbar glass on Mac
    via `.sharedBackgroundVisibility(.hidden)`. Guarded by `agent-state-check.js`.
- Hit area: `.hitArea(shape)` (keeps clicks reliable on transparent regions of custom controls).
- Menus & Agent Card: system menus everywhere for list rows (`AgentMenu`, a single source of items
  in `AgentMenu.items` shared by chat list rows, Overview card context menu and interacted-agent
  rows; add items in `AgentMenu.items`, never a per-place variant). Web pages ask for a native menu
  through `NativeMenu`. `.modifier(QuietMenu())` for a menu that looks like its label.
- **On-Demand Agent Detail & Unified Trace Studio (`AgentCardSheet`, `UnifiedTraceStudioView`, `TrajectoryTimelineView`, `TraceExplorerView`, `TraceItemReader`, 2026-12-19 Proposal A):**
  strictly on-demand debug/runtime inspector occupying zero permanent space in Main Chat or Overview
  (removed from `PaneOverviewView` so Overview stays purely work/deliverables/sub-threads):
  - **Mac & regular iPad (Unified Trace Studio, Proposal A):** window-proportional large
    desktop sheet (~90% of the presenting Mac window via `LargeSheetSizing()`, `.page` on iPad).
    Presents one cohesive trace studio without splitting telemetry and steps across tabs:
    - **Header:** tappable `AgentIcon` (Change Avatar), tappable name (Rename), `@id`, model, and
      live ticking running-step status (`TimelineView`); trailing circular Liquid Glass
      **Context Progress Ring** (`ContextRingButton`, warming to amber at `>= 85%` when a context
      limit is declared; tapping opens the dedicated **Context & Usage** popover showing segmented
      context breakdown, 24h/72h spend, cache hit rate, and token totals), a decoupled **Triggers**
      bell (`TriggersPanel`, `Active & Upcoming` background tasks, scheduled check-ins, and
      foldable channel subscriptions — shown inside `ModalGlassCluster` with its count only when
      active triggers exist, and tucked into `…` when zero), overflow menu (`Pin`/`Unpin`,
      `Recycle`, `Copy ID`, `Archive`), and circular `×`.
    - **Context & Activity Timeline (`TrajectoryTimelineView`, `TimelineTrackGeometry`):**
      clean `1h / 6h / 24h / 72h` window switcher with adaptive `1m / 5m / 15m / 1h` activity
      bars (horizontally scrollable across 72h anchored at `Now`), arranged in a 70/30 two-track
      hierarchy behind a dedicated non-scrolling left axis rail (`max` and `0K` only, with no
      dollar figures or peak callout noise): a recessed bounded `[0K .. max]` Context corridor on
      top with explicit ceiling and floor hairlines (warming the ceiling rule, `max` axis label,
      and terminal point to subtle amber at `>= 85%` utilization, and carrying quiet held-context
      tails to `Now`), an explicit `12–13 pt` gutter separating `0K` from the uniform muted
      activity rhythm bars below (normalized to the active window peak with full trailing-bucket
      width reservation; tapping any slot highlights that bar in accent blue, shows its inline
      time/spend readout on demand, and jumps the Turn list below to that timestamp), and a
      dedicated top crown lane for `R` (Recycle) / `C` (Compaction) micro-badges with vertical
      cuts running across both tracks without touching the `max` ceiling line.
    - **Turn Pager & Master-Detail Split:** quiet `< Turn N / M >` pager (clickable menu for
      direct turn jumps) above grouped Turn cards on the left and full untruncated
      `TraceItemReader` on the right.
  - **iPhone & compact iPad:** shares the exact same decluttered header (`ContextRingButton`,
    on-demand `Context & Usage` and `Triggers` sheets via `.safeAreaBar(edge: .top)`), unlabeled
    `1h / 6h / 24h / 72h` context + activity timeline, `< Turn N / M >` pager, and push-to-detail
    `TraceItemReader` inside one native `.large` bottom sheet.
  - **Web shell parity (`web/shell.js` + `web/shell.css`):** desktop (`>= 900px`) mirrors the large
    `1260 × 824 px` Unified Trace Studio (collapsible 15m/5m SVG timeline + call dots, Triggers
    drawer, search, multi-select filters, collapsible turns, and full-content reader); mobile keeps
    the two-tab bottom sheet.
- Avatars: `AgentIcon` / `BadgeMark`. A badge is a bare jewel-colored vector glyph
  that says what the agent does (63 glyphs in four groups: build, research, team, life), no face and
  no opaque pastel disc (except Channels graph nodes, where lines run underneath and `disc: true`
  preserves the circular edge-gap halo, and push notification avatars cropped by the OS).
  The glyph is drawn with a subtle translucent interior tint (16% light / 22% dark) under round-capped
  Xcode-calibrated jewel strokes on a 24 grid. Ten swatches (rose, peach, amber, olive,
  green, teal, sky, indigo, violet, slate); a look stores the legacy swatch ink hex, and any other hex
  lands on the swatch nearest in hue, gray ones on slate. The glyph scales cleanly to 0.84 (0.88 at 20 pt and under) when idle, and tightens to
  0.72 (0.68 at 20 pt and under) while working so all 63 glyphs clear the spinning rim arc without
  overlap. The glyph never moves: working (and speaking) has a short arc running
  round the rim (in the badge's jewel stroke, one even turn per 2.4 s while its length breathes
  between 12% and 40% of the rim every 1.8 s, both on the wall clock so every copy moves in step;
  `BadgeRing`, `.badge-ring`), `asking` an orange dot at the top right, unread a blue dot. A hollow
  subagent is a dashed ring around the bare line art, no interior fill and no corner. Tables:
  `Web/badge-data.js`, built by `scripts/badge_tables.js` with `hub/src/badges.ts`; drawing:
  `Badge` in `Marks.swift` and `Web/badge.js`, the same math. The `badge render` spec in
  `frontend/tests/agents.spec.ts` (in the gate) checks it.
- **A mark's state belongs to its agent, never to its look**. Automatic looks
  share a glyph and color often (agents that do the same kind of work get the same glyph). In pages,
  `Badge` keys the corner by the agent's identity (`conversation`, else `id` / `name`; the page's own
  `look` by its session). Every
  `Badge.svg` / `setMembers` caller passes the member object (or its identity); a mark without one (a
  design page) falls back to its look. `setMembers` gets the page's whole set, and an agent that leaves
  it rests. The `badge collision` spec in `frontend/tests/agents.spec.ts` (in the gate) checks two same-look agents.
- **Loading spinners: one system style everywhere**. Every native loading indicator
  (`StepGlyph`, `WaitSpinner`, sheets and rows) uses Apple's native radial spinner
  (`NativeSpinner` / `ProgressView`). Every web loading indicator (`statusGlyph`,
  composer buttons, loading placeholders, Wiki and Runtime pages) shares one `.spinner` in `tokens.css`
  matched 1:1 to macOS/iOS's 8-spoke `UIActivityIndicatorView` (`0.8s`, `steps(8)`). Never add a custom
  ring or 12-spoke spinner. The one exception is a working badge, whose state is its rim arc (Avatars).
  Use a 32 px spinner for an empty chat while it loads and a large native indicator on the main
  chat's split-view cover. Keep earlier-message loading at 16 px.
- **Agent marks: one per agent.** An agent's glyph and color come only from
 `AppModel.look(of: conversationID)` (or `looks(of: swarm)` for a whole swarm). The hub picks every
 agent's glyph from its id, name and brief (`autoGlyph` / `rankGlyphs`: 93 glyphs with 92 weighted
 rules, hits in the id or name count 2x and in the brief 1.2x, capped at 2 per field), stores it and
 dresses the conversation with it. `spawn` accepts optional `shape` and `color` (falling back to
 automatic when omitted); `update` or the picker can change them, and Automatic hands back the hub's
 pick. Automatic glyphs re-evaluate when an agent's name or brief changes without overwriting a
 manually picked glyph. When an agent is pinned at top level or under a host, the hub picks the
 least-used palette color (and a close runner-up glyph when the top choice is already taken) among
 its pinned siblings and persists it in `agents.look`, so every client renders the exact same mark
 across restarts while keeping each pinned group visually distinct. Unpinned agents fall back to
 deterministic `autoColor(id)`. Where the app has no glyph yet, it applies the same rules to the id
 alone (`Badge.auto`). Hand picks move with the agent to a new conversation (the runner's
 `_carry_looks_locked`). Only a chat that is no agent draws from its conversation id.
 Everything has a board identity and a badge before its first message. Keep both when the runner
 supplies the session id. A new surface asks there, native or
 web: pages draw the shape/color the app sent (`members`, `agentLooks` from `Mentions.labels`,
 the `@` menu's rows) and never hash a name into a mark. `design-lint.js` fails on mark code
 elsewhere; The `agent mark` spec (`frontend/tests/agents.spec.ts`) checks the `@` menu, @/conversation links and chips agree.
- **Notifications come from the agent**. An agent's push is a communication
 notification: the sender is the agent that spoke (a worker's question is from the worker, still in
 its coordinator's thread), shown with its name as the title and its mark on a pale disc of its own
 color (15%) as the picture, the app icon small in the corner. No subtitle repeats who it is from.
 `NotificationService/` draws it from the runner's `sender` fields with `Look.sender` (Marks.swift),
 the same picks as `Looks`.
- **Only visible pinned agents notify and count toward badge.** Top-level pinned agents always
 notify; children pinned under a host notify only while their host is expanded (`!pin_folded`).
 Unpinned agents and children hidden under a folded host never push and do not increment the app
 icon badge (`AppModel.isNotifiable`). Every notification routes directly to `session_id` in the
 main column.
- **Agents named in text: mark and name, never the raw id**. An `@id`, a board
 id, a conversation id or a display name resolves in one place: `AppModel.agentRef` natively,
 `agentRef` in `app.js` on pages (fed by `/v1/agent-labels`). Pages draw it as the `.member-ref`
 chip (`agentChipHtml`; plain text goes through `agentTextHtml`, Markdown through
 `SwarmMarkdown.mention`), native text through `model.agentText(text, size:)` (the mark inline,
 then the name; `agentNames` where only a string fits, a menu subtitle). A chip is one unbreakable
 token: mark and name never split across lines. Tool rows (including board tools `read_conversation`,
 `post_message`, `send_message`, `swarm`) only turn genuinely known agent ids into chips; unknown
 `@words`, failed calls, and coincidental display-name prefixes (e.g. `@Codex review` when another
 agent's label happens to be `Codex`) stay plain text instead of fabricating ghost
 chips. Inline code whose whole content is a known agent's @id (`` `@lead` ``) is
 that agent's chip too, since agents put mentions in backticks; other inline code
 and code blocks stay literal (`` `@types/node` ``, an unknown id). Posts drop their raw `#seq` in previews.
 `design-lint.js` fails on raw paths (`Text(… activity/post.text/preview …)`, `esc(detail)` and
 the like); The `agent id` spec (`frontend/tests/agents.spec.ts`) checks a group member, another group's agent,
 a deleted one, tool rows, inline code and that no chip wraps; `markdown-cases.js` (run by
 `testflight.sh`) checks the backticked @id.
- **A mention stays an @id in the text**. Nothing upstream rewrites an
 `@id` into the conversation that agent has at the time: the app resolves it when it draws, so a
 mention follows its agent through a new engine, a rename and a new mark. One pattern reads it
 everywhere (`AGENT_ID_RE` in `app.js`, `MENTION` in `frontend/src/markdown/render.ts`, `AppModel.agentIDPattern`), kept in step by
 `design-lint.js`: an id may start with a digit or be one character, and what makes an `@id`
 something else is ASCII, since ICU counts the Chinese character before a mention as a word.
 A `conversation://<id>` an older message still carries resolves through the conversations each
 agent has left behind (swarmd's `retired`, by way of `/v1/agent-labels`): the agent's own mark,
 opening the conversation it has now.
- **Agent span: one span everywhere** (inline icon + clickable name with no background fill). Every agent named on
 screen (running text, a tool row, a turn's source line, a brief's sender, a blue bubble, the live
 status, a progress step, the board, Channels, the command center's target, and an agent named in a
 brief's bubble, as `@id` or `[name](conversation://id)`) is the same span: the agent's mark inline,
 then its name in the link color (`--accent`; `--user-link` inside a user bubble; the quiet ink of a
 turn's source line, `.member-ref.quiet`), regular weight, no fill and no capsule. A link-styled name
 underlines on hover. Pages draw it with `agentChipHtml` (`.member-ref` in `tokens.css`); native
 standalone spans are `AgentSpan(look:, name:, size:, height:)` (`AgentSpan.swift`), native text
 `model.agentText(...)` plus `.agentSpans` on the view. A place sets only the span's size, never its
 fill, weight or ink. `design-lint.js` fails on a `.member-ref` restyled outside `tokens.css`, a page
 drawing a mark and a name without `agentChipHtml`, a Swift `AgentIcon` plus name in a container of
 its own, and `agentText` without `.agentSpans`; the Playwright gate (`frontend/tests/`) checks every span in the
 reply, source line, live status and board has no fill. A graph node (mark with its name under it) is
 not a span.
- Step state mark: `StepGlyph` (native) and `statusGlyph` (web) draw the same shapes.

**Conversation (web, `Web/app.js` + `app.css`)**
- **The agent's message: a matte gray bubble** (the user chose A, 2026-12-17, with Claude's iPhone app as
 the reference, keeping the mirrored bubble tail). `.agent-body` in `.transcript-blocks` sits on
 `--agent-bubble` (the paper with 10% `#767680` in light; 14% white in dark, 9% on the Mac's gray dark
 paper), opaque, no border or shadow, `--r-bubble` (22 pt) continuous corners (`corners.css`),
 padding 10×14 pt (Mac 10×15 pt, raised with the 15 pt Mac type on 2026-12-18). Its left edge is the reading column's, the composer's. A short reply
 hugs its words; one with headings, lists, a quote, code or a table takes the column. Code blocks,
 tables and diagrams run to the bubble's side edges as a slightly darker band (`--agent-band`), no
 frame or radius of their own, so nothing is framed twice and code keeps the full width. On iOS/iPadOS,
 the tail is the user's bubble's tail mirrored to the bottom left (the block's `::after`), under the
 last bubble of a run of replies only; macOS omits both agent and user message tails for cleaner
 desktop alignment.
- the user's message: the soft mist-blue `.user-text` bubble (`--user-bg` / `--user-ink`, Option A,
 the user 2026-12-06; never raw `--accent`), Markdown rendered as typed
 (`SwarmMarkdown.renderSource`, markers kept and dimmed), a reply's `> ` quote too (no quote
 box). Wrapped in `.user-bubble` → `.user-card` (which holds `--r-bubble` / `--sq-22` continuous
 corners on both iOS and Mac) so an
 iOS 26 Messages-style bottom-right tail (`.user-tail`, dropping ~6.5 pt tucked strictly inside
 the right margin with 0 px right overhang) sits outside the squircle mask without clipping on
 iOS/iPadOS; shown
 on standalone messages and the final bubble of a consecutive burst, including clamped ones, and
 omitted on macOS. Long messages clamp `.user-text` at `32%` of the viewport height
 and render `Show More` / `Show Less` **inside**
 `.user-card`'s bottom edge in `--user-link`, keeping consecutive bubbles 4 px
 apart without outside controls breaking the cluster and keeping `.user-text` height measurement,
 copying, and swipe-to-quote clean. Multi-line `> ` quote runs inside `.user-text` (4+ visual
 lines) fold independently first to 3 crisp lines via `-webkit-line-clamp` (`.user-quote-fold`,
 plain source-styled text with no quote box, compact `Show Quote` / `Hide Quote` via CSS
 pseudo-content so `textContent` stays bit-for-bit source, and trailing blank lines collapsed by
 `.user-quote-gap` so no dead space opens above the reply/`#232`); tapping the
 collapsed quote (or its toggle when open) expands/collapses it without clamping the parent bubble
 while open. Newly sent user messages enter with `.user-in` (rising bloom from
 bottom-right, `--t-slow`, `translateY(14px) scale(.94) → none`, never replaying on switch,
 prepend or local→server id remap; disabled under reduced motion). Only the user's own words get it:
 direct messages and any board message (initial `spawn` or follow-up `post`) carrying a `cite` of
 the user's words (plus historical `brief` items from before `cite`, the user 2026-12-12). A cited bubble
 names the forwarding agent and clock time above the bubble's right edge (`.user-from`: the sender's
 chip at `--font-ui` like the turn source line's, its clock time at `.user-time`'s quiet `--font-sub`
 tabular-nums), with no source line; inside `.user-card`, the user's cited words sit on top in primary
 `--user-ink` (`.user-cited`), and any supplementary context from the forwarding agent sits below a
 subtle hairline in `--user-quote` at `--font-sub` (`.user-relay-note`, with `@id` rendered as the
 shared `--user-span-fill` capsule). Un-cited agent posts (including un-cited background spawns)
 stay on the unified received-row / `.turn-source` path.
- Everything an agent says (replies, board posts, inbox messages, coordinator posts) is a received
  row in one format, and all of it follows Settings > Display > Show Agent Messages. No exceptions
  for the coordinator.
- **Live area (`.live-area`, Unified Fixed-Height Working Capsule)**:
  - **Zero inline expansion in the chat stream:** `.working-card` and `.live-status-plain` are retired so the transcript never grows or shrinks mid-conversation.
  - **Working Capsule (`.live-area.working-capsule .live-shell`):** active working turns render inside one **fluid-width, fixed 36 px height** capsule matching the Assistant message bubble surface (`background: var(--agent-bubble)`, no glass blur, border, or shadow, `--r-capsule`, `width: fit-content; max-width: 100%`, Mac `max-width: min(100%, 540px)`) so it blends naturally with the transcript stream, with **no avatar inside the capsule** (the agent's avatar sits in the title bar). Inside `.live-capsule-body.running`, the 15 px icon and concise single-line phrase shimmer together continuously via `live-capsule-shimmer` (stopping on terminal stopped/error/quiet states and honoring `prefers-reduced-motion`).
    - **Concise verb + concrete object capsule phrases (`capsulePhrase`):** keeps meaningful, short objects (`Reading ChatHeader.swift`, `Editing app.css`, `Writing capsule.ts`, `Reading github.com`, `Messaging @reviewer`, `Messaging #release`, `Reading Team chat`, plus Codex JS code-mode `exec` edits and MCP calls) while keeping shell commands conservative (`Running git`, `Running tests`, `Building`, `Running eval.py` for single-category commands or named scripts; `Running command` for inline Python, arbitrary commands, and mixed compound chains) and stripping paths, line ranges, UUIDs, search regexes, raw command arguments, and thought headings (`Thinking`, `Starting`, `Loading context`, `Sending reply`, `Retrying`, `Stopping`, `Stopped`, `Connection error`, `Failed`).
    - **Tap routing:** tapping the working capsule opens Agent Detail directly on the `Steps` tab (`agentMenu` with `tab: "steps"`); tapping the agent's avatar/title in the title bar opens Agent Detail on `Status`.
  - **Idle state (including idle with running background tasks):** `.live-shell` hides cleanly with zero height (no resting avatar at the bottom of the transcript). Factual background task listings remain inside Agent Detail (`Status` / `Active & Upcoming`), and unfinished checklists or recent steps stay available from the Composer's progress button.
  1. **Manual progress overlay**. Start closed. The composer’s `.progress-btn` toggles one Liquid Glass card (`.live-card`) 8 pt above the dock for quick access to checklists and last-turn Steps (especially while resting). Match the composer width on phones and align to its right edge on larger screens. Move the card and rows together on open and close. The button shows the number of completed top-level steps over the total excluding cancelled steps when Progress is available. Opening, closing and updates preserve message positions, scroll offset and the composer’s frame. Keep the user's choice through progress updates, Steer, replies and the end of a turn. An outside tap, Escape or starting dictation dismisses the overlay. An empty list shows `No steps yet`.
  2. **Progress card**. The session checklist is the engine's own latest list (agy `update_steps`, Claude Code `TodoWrite`, Codex `update_plan`), read by the runner from the transcript. Use it as soon as it exists, including across turns and after completion. Show every step in order, one flat list. Keep scrolling inside the card. End the card after the last progress row. Recent Steps are shown only when the session has no checklist.
  3. **Steps card**: shown in the composer popover when the session has no Progress, including thought-only turns, holding up to **5** recent steps (`LIVE_ROWS`, newest on top), with Thinking rows carrying the `lightbulb` icon, running tool calls replacing their left 16 pt icon slot with `.spinner.sm`, and **no shimmer** on Step rows. The same button retrieves the most recent finished steps after the turn ends, including a silent turn. Tapping a Step row in the composer popover opens that turn’s Reasoning sheet (`openReasoning`) without collapsing the card.
 - The working capsule summarizes engine-reported notices (such as Codex retry backoff sent via `live_summary`) as `Retrying` / `Working`.
- Progress in Composer and Overview uses the same layout: a 16 pt status mark and the step's title. No owners, counts, ETAs, groups or sub-steps. An `@id` in a title is an agent chip that opens that agent. Exclude cancelled steps from the count. Use 36 pt rows with 16 pt type, 30/14 on Mac. Completed rows show a green check and cancelled rows are struck through. The design lint compares the Composer metrics to Overview.
- Agent named in a reply: the agent span (see "Agent span").
- **Consecutive errors collapse into one**: consecutive `error` items within a turn (including retries separated only by folded `thought`/`tool` process steps) merge into a single `.block-failure` (or a single red row in the live card for a failed latest turn), showing the final error message and a quiet `×N` capsule count badge when `N > 1`. Single errors stay plain with no badge, and separate turns keep their own source line and timestamp. The `failure` and `collapse errors` specs (`frontend/tests/send-phases.spec.ts`) check transcript collapse, live-card collapse and `live`→saved DOM stability.
- **Not connected is not an error**: an `error` whose model call never got through (EOF, TLS handshake timeout, connection reset/refused, ECONNRESET, token refresh EOF; `isConnectionError` in app.js) and agy's canned `⚠ There was a network issue connecting to the server` reply both count as one connection failure. It renders as `.block-failure.conn` (or the live card's `.live-quiet` row): a `cloud_off` glyph and `Cannot reach model service` in `--ink2` with the same `×N` count, never the raw Go HTTP chain and never red. Quotas, refusals and other 4xx/5xx answers stay red with their own text. A failed latest turn still offers `Continue`. the `connection` spec in `frontend/tests/send-phases.spec.ts` (in the gate) checks it.
- **Missing transcript events**. When the latest state implies a missing reply
 or checklist, keep the conversation on screen while fetching a fresh page. An offscreen
 conversation refreshes when opened. A matching reply followed by idle or unread needs no fetch.
- **Working source (retired beside working card/capsule 2026-12-18):** uncommitted wake trigger chips are omitted beside the working status card and collapsed capsule so the capsule keeps fluid width without trigger clutter. A silent wake never takes a transcript row. A visible reply gets the normal source line with its day boundary.
- **Explicit messaging protocol & 1:1 Claude Duet interactive Block-kit cards:**
 - **Retiring token-by-token text streaming, sequential entrance & unified `morphBox`:** live in-flight `agent`/`commentary` tokens stay hidden behind the working status capsule/card; completed explicit `user_message` bubbles (`tool.status === "done"`) and their sibling `ref-source` / `outputs` / `card` / `quick-replies` blocks count as one logical entering turn (including newly appended tail bubbles on same-session `setSession` refreshes) and unfold smoothly top-to-bottom (`.bubble-pop` with `--ease-spring-soft` anchored top-left so `growHeight` never clips the bloom, `85 ms` stagger capped at `425 ms`, synchronized 280 ms spring-eased `growHeight`, and stable `blockKey` remapping so DB persistence never replays animations). Newly sent user bubbles always unfold via `growHeight` (even when the resting avatar `liveNext.rest` sits below) and clear `snapUntil` so `scrollFrame` glides smoothly frame-by-frame (never single-frame `grew` teleporting) and composer-only height resizes (`clearDraft(animated: true)`) never stall the follower. Web containers that change geometry in place (working capsule ↔ expanded paper card, interactive card button → receipt collapse, radio option callout updates) share the `morphBox` WAAPI primitive (interpolating real width/height/border-radius with `floorEl` coordination and inner content fade, never transform-squashing text).
 - **`referenced_agent_ids` source hairline arc:** on new-protocol `send_message` bubbles, `.turn-source` is controlled **exclusively** by `referenced_agent_ids` (0–3 clickable `.member-ref.quiet` spans via `agentChipHtml`). When `referenced_agent_ids` is empty or omitted, no hairline arc is drawn—timer (alarm), background task (terminal), System, peer inbox, and 5-minute pause arcs are dropped on explicit-protocol turns and kept only for read-only pre-cutover history.
 - **Multi-bubble stacking, inline image `attached_outputs`, elevated file cards, and `suggested_replies`:** consecutive bubbles sharing `head_id` stack 4 px apart (`data-cluster-cont="1"`) with touching spine-side corners tightened to `--r-small` (8 px, mirrored on consecutive user bubbles) and the bottom-left tail under the final bubble only; on iOS/iPadOS agent bubbles fill `100%` of the centered `640 px` reading column (no horizontal stagger, matching Claude Duet on iPad), while on Mac/desktop Web they cap at `--agent-bubble-max` (`min(640px, 76%)` on wide stages, `min(600px, 84%)` on `<820 px`, `100%` on `<560 px`) inside the `960 px` conversation stage so left AI and right user bubbles stagger cleanly. Image `attached_outputs` (`.png`, `.jpg`, `.webp`, `.gif`, `.heic` or `kind: "image"`) render inline in `.att-media-group` (pre-reserved locked 4:3 frame for 1 image—or exact fitted ratio when `w`/`h` or cached dimensions are known—never resizing after load, 2-column 4:3 grid for 2+, tapping opens native `previewImage` lightbox); non-image `attached_outputs` render as two-line elevated paper document/link cards (`.att-output-row`, 32 px icon tile + title + muted type/path subtitle + `--icard-shadow`, routing `file` via `openFileLink` and `link` via `<a href>`); `suggested_replies` render 1–3 light paper hairline capsules (`.qr-chip`, `--card` fill, `--icard-line` border, soft blur-scale entrance) under the latest bubble only and dismiss immediately on tap or subsequent input. On Mac hover, agent bubbles reveal a 34 px Liquid Glass `.msg-hover-pill.glass` inside `.msg-hover-bar` (28 px circular Reply / Copy / More buttons with 16 px icons, Option A chosen 2026-12-31) positioned 10 px to the right of the bubble and vertically aligned with the hovered Markdown block unit (paragraph, list item, heading, code block, blockquote, or table row, sharing unit resolution with swipe-to-quote); multi-block bubbles apply a subtle zero-shift `.hover-unit-active` tint to the targeted unit, Reply/Copy act on that unit (More exposes whole-message Copy/View Markdown/Steps), and narrow panes (`rightRoom < 116 px`) switch to a compact vertical 26 px `.is-rail` pill in the right margin (`left: calc(100% + 4px)`) so controls never overlap links or end-of-line text selection while staying aligned to the hovered unit (including viewport-clamped visible-slice anchoring on tall code blocks), and read-only chats omit the Reply button. Hovering an agent bubble also fades in a quiet, delayed built-in `.msg-hover-ts` timestamp pill (`Today HH:MM` / locale equivalent, rendered via CSS `::before` so `textContent` stays pure) inset at the bubble's bottom-right corner, automatically relocating into the open right corridor, below, above, or a compact 18 px padding seam between clustered bubbles (or hiding if every side is blocked) so it never overlaps adjacent text, controls, or viewport edges. User bubbles mirror this on Mac with a left-side Reply / Copy `.user-hover-bar` and an outside bottom-right `.msg-hover-ts`. Dragging or selecting transcript text immediately suppresses `.msg-hover-bar`, `.msg-hover-ts`, and `.hover-unit-active` (`html.is-selecting` / `html.has-selection`) and, on release, anchors the inline Reply capsule so at most one reply control appears. Prose links (`.md a`) carry a 38% underline darkening on hover, and a 26 px `.top-fade` softens scrolled content under the header bar. Quoted user replies (leading `> ` lines + reply body) detach the quote into a quiet gray `.user-quote-pill` above the blue `.user-card` while keeping independent 3-line fold/expand.
 - **Interactive Block-kit cards (`.icard`, 1:1 Claude Duet Editorial Paper Sheet) & elevation shadows:** clean `--card` paper surface (`max-width: 460px`), `--hairline solid var(--icard-line)` border, crisp two-layer elevation `--icard-shadow` (Light `0 2px 4px 6%` contact + `0 6px 16px 8%` ambient lift matching Claude Duet, upgraded 2026-12-18; shared by `.icard`, `.question-card`, `.att-media-tile`, and `.att-output-row`, while `.qr-chip` and `.msg-hover-bar` use `--chip-shadow` `6% + 5%`), `--r-menu` (16 px) corners (unmasked in `corners.css` alongside `.question-card` so the drop shadow is never clipped), and **zero nested boxes inside the card**—`fields`, `columns` (label on top, large tabular number below), `table`, `progress` (5 px green pill track), and `route` (Duet horizontal flight/transit rail with hollow stop markers and centered duration) all sit directly on the card surface. Action buttons split secondary/danger left (`--icard-btn` fill, danger uses red ink without loud fill) and single `primary` pushed right (`order: 99; margin-left: auto`, `--icard-btn-primary` tonal fill). Supports `card_design.options` native radio choice rows with live callout note. Pressing a button sends `Pressed the button "<label>" (action_id: <id>) on card <message_id>.`, transitions the card in place to its calm `.icard-receipt` bar (`done_label` + clock time), and hides the raw machine-formatted user bubble on reload; `update_message` patches text and cards silently in place. Regression gate: the `explicit messaging` spec in `frontend/tests/messaging.spec.ts`.
- **Unified centered timeline events & time separators (the user picked Option B, 2026-12-18, `chat-events`):**
 - **Centered time separators (`.time-sep`):** cross-day boundaries display date + clock (`Yesterday 21:14`, `Today 09:12`, `Tue 18:05`, `Dec 15 09:30`), and same-day gaps of **15+ minutes** (`TIME_SEP_GAP = 15 * 60`) display centered `HH:MM` (`11:20`) in tabular-nums `--ink-quiet` across both the user's messages and agent replies/cards/events. Scattered right-aligned `.user-time` and bare `.turn-source.turn-time` arcs are retired (`.turn-source` stays left-aligned strictly for agent/system attribution).
 - **Unified `kind: "event"` timeline rows (`.chat-event`, Option B fading-hairline hierarchy):**
 - Context-reset boundaries (`compacted` across all 3 engines, `recycled` across idle/manual recycle boundaries, `moved` across engine/model switches) render centered with subtle symmetric fading hairlines (`.ev-rule`) flanking a semantic 13 px outline icon (`--ev-compact-icon` amber, `--ev-recycle-icon` teal, `--ev-move-icon` indigo) and quiet `--ink2` label (`Context compacted`, `Context recycled`, `Switched to <Model>`). Raw `/compact` and bare `/recycle` slash commands never render as blue user bubbles.
 - Inline interaction events (`card_action` from `.icard` button presses: `Selected "<label>"`) render centered with a subtle green check icon (`--ev-action-icon`) and **no hairlines**, alongside the card's own settled `.icard-receipt`.
 - Errors/connection notices (`.block-failure`), answered `ask_question` cards (`.question-card.answered`), transient stop states, forwarded blue bubbles (`.user-from`), and hidden internal notes (`Show events` off) stay out of the centered event stream.
 - Regression gate: the `chat events` spec in `frontend/tests/messaging.spec.ts`.
- **Turn source line** (the user picked A, 2026-12-02, unified with timestamps as A, 2026-12-03; `renderSourceHtml`, `.turn-source`): a turn the user did
 not start opens with one quiet gray line (`--ink-quiet`, 13 pt / Mac 12.5 pt) while its clock time stays at `--font-sub`: a hairline arc (1.5 pt, `--ink3`) rising from 4 pt above the bubble, 14 pt in from its left edge (Mac 12), and turning right at the height of the sender's mark, so the arc's right end and the mark's center are level and the arc never touches the bubble; then only what started it,
 then its `HH:MM` clock time. Another agent's post (a spawn brief
 too): that agent's span (the same capsule as in the text), no title; a tap opens that agent's conversation, like a chip in the text. A wake-up it set itself (`at` post to itself)
 or its own timer/cron: an alarm glyph. Its own background job reporting: a terminal glyph. Any post of swarmd's own (a failed turn, a reported bug, any notice): the Agentix mark (the app icon's pointer) and System, never told apart, not a link. A sender the app cannot name shows nothing, never a gray dot with a raw id: the line keeps only its time. No words beyond names, System and the time. With Show Agent
 Messages on, the post's own card opens the turn instead (glyph sources still show their line).
- Press feedback for web controls: `Web/press.js` assigns it by selector (liquid for glass
 buttons, row, dim). A new web control joins one of its lists.
- **Shared in-app web motion layer (`Web/motion.js`, loaded by `index.html`, `pages.html`, and `channels.html`):**
 all in-app web surfaces share `window.SwarmMotion` (`present` for floating overlays/menus/dialogs/toasts/banners with non-interactive exit ghosts, `morph` / `morphFrom` for WAAPI real-geometry width/height/radius morphing with WebKit start-time lag compensation, `reveal` for smooth height/opacity expansion of newly inserted blocks/rows/cards, and `swap` for quiet `.arrive` panel transitions). Every primitive automatically honors `prefers-reduced-motion: reduce` and `document.hidden`. High-frequency SVG diagrams (`#seqsvg`), cached first paints, and active finger drags stay un-animated. Guarded statically by `design-lint.js` (no raw `.hidden =` snaps on managed overlays; every HTML shell loads `motion.js`) and dynamically by the `unified motion` spec in `frontend/tests/messaging.spec.ts`.
- **Composer (the user chose C, 2026-12-13)**. Chats use one two-row Liquid Glass panel.
 - **Native**: the panel is a UIKit view (`Composer.swift`, `ComposerView`) laid over the page by `HostContainerView` and moved above the keyboard in the keyboard's own animation (its notifications: `keyboardLayoutGuide` reports no keyboard in this app's windows). WebKit is kept out of that keyboard (`SwarmWebView._shouldUpdateKeyboardWithInfo:`), so the page's visual viewport never shrinks or scrolls for it. The page never resizes for the keyboard and never draws the composer: it hears how much of its foot the composer covers (`dock`: `--dock-height` pads the transcript at once, `--dock-float` carries the queued messages, the jump button and the progress card in the keyboard's time) and keeps clear of it. A pinned chat's end rides up and down with the keyboard in the keyboard's own animation (`ChatWebHost.keyboardMoved`); a reader in the history stays put. A drag on the transcript pulls the keyboard down under the finger, and the composer follows it touch by touch (`ChatWebHost.trackKeyboard`, the keyboard's placeholder view), not only once the finger lifts. The page tells the composer what it shows of the chat (`composerState`: Continue, Stopping, the progress button, the prompt history) and hands it quotes (`composerQuote`), keys while the page has the focus (`composerKey`) and files dropped on the transcript (`composerFiles`).
 - The empty panel is 112 pt on iOS and iPadOS, with a full-width 48 pt field, 4 pt gap, 44 pt toolbar and 8 pt padding. On Mac the panel is 88 pt, with two 36 pt rows, a 4 pt gap and 6 pt padding. The field grows to eight lines.
 - **The panel presses like Liquid Glass**: its `UIGlassEffect` is interactive, so a finger on it lights it up and swells it, as the web composer's box did (`press.js` "field") before the native rewrite (#1967) dropped it. Only while the text has no focus (a change of geometry under the caret drops the edit menu), and touch only (no bounce on a Mac click). It does not delay or capture the touch: taps, the 305 ms voice hold and draft scrolling work as before.
 - **The input shares the glass panel background** while typing and recording in both light and dark mode. On Mac the toolbar starts with a single `+` for Photos, Files and Model, without a pull-down bezel or chevron. Command Center (`⌘K`) can also switch models.
 - **Neutral grays**. Use `ComposerFill.control` (5% black in light mode, 10% white in dark mode) for the round controls, waveform button, Stop, Cancel and progress capsule. Avoid system fills on the composer.
 - **Single embedded reply quote pill (`ComposerQuote.swift`, `ComposerQuotePill`, the user 2026-12-19)**: quoting a message passage (swipe-to-quote, text selection Quote, hover Reply) stores a single optional `pendingQuote` instead of appending raw `> ` lines into the draft text. It renders inside the top of `field` as one concentric rounded pill (`[↩] <single-line truncated excerpt> [×]`, `quoteRadius = (radius - pad) - quoteInset`: 19 pt iOS / 14 pt Mac; dark `white 9.5%`, light `#FFFFFF` with hairline and subtle contact shadow). Quoting another passage replaces the current quote cleanly without touching typed draft text; `×` dismisses it; `holdRecognizer` ignores touches on the pill. Persisted drafts and sent messages serialize as standard leading `> ` Markdown (`ComposerQuote.compose` / `splitDraft`), rendering above sent blue bubbles via `.user-quote-pill` with zero backend protocol changes.
 - Keep the native editor scrollable as its height caps. Scrolling a draft leaves the transcript and keyboard in place. Typing reveals the caret again. Only a change in text height needs to resize the panel.
 - On Mac, Return sends or accepts a highlighted completion, Shift-Return inserts a line break and ⌘Return queues. An input method composing text keeps Return for choosing candidates. Which one is decided by the modifier keys held on the press itself (`ReturnPress`), never by the keys held when the command runs: a quick Shift-Return sometimes sent the draft.
 - **Model chip and picker:** the chip (`.model-chip`, `--font-ui`) sits beside `+` in chats. It shows the monochrome engine logo, the short model family with generation, its effort in `--ink2`, and a `--warn` dot when the plan it runs on ran out. Fit the effort to the available space, abbreviating then hiding it before sacrificing the brand or shrinking the model name. Keep the generation visible. The app computes what it shows (`ModelChip`, sent as `chip`); a read-only chat has none. A tap (or `+ > Model`) posts `modelPicker` with the composer’s rect and native presents `ModelPickerPanel` (`ModelPicker.swift`) as a popover there on every device, the iPhone included (never a sheet). Set the size before presentation. Keep it stable across usage updates, model changes and handoff. Accounts temporarily occupy the five-row model list, and single-effort models retain the effort row. One surface, no drill-in: the engine as a system segmented control (Claude / Antigravity / Codex), the account row (its email's name, plan, and what is left as a battery and a figure, or the time it comes back when out; Antigravity counts Gemini and Claude/GPT as two pools and the row shows the selected model's), the model families with a check, and the effort as a segmented control (more than five scroll sideways). Every pick applies at once and the popover stays open. A plan that ran out shows an orange account row with a one-tap switch to the account that has the most. In a chat, another account of the same engine switches in place and keeps the conversation (`POST /v1/sessions/<id>/engine`, through the board for an agent); another engine becomes a `Hand off to <engine>` button that moves the agent to a new conversation carrying its record, and the app follows it there; while a turn runs the other engines are disabled. The Playwright gate (`frontend/tests/`) checks the chip and its two entry points.
 - In chats with a live status row the progress button precedes the single trailing action. Keep both inside the panel. Progress and recent Steps share one fixed gray capsule, 68×38 pt on iOS and 56×28 pt on Mac (the user chose B, 2026-12-14). Keep the 18 pt checklist and the existing UI font size. Keep it the same size when expanded and when the tally changes. Use the count alone for double-digit totals. The checklist and the tally are centred side by side with a 4 pt gap. A list with no countable rows still opens Progress.
 - On iPhone the resting inset follows the screen radius minus the panel radius (32 pt), clamped between `--pad-x` and 26 pt (`ComposerMetrics.restInset`). When the keyboard opens, leave 10 pt at each side and above the keyboard; the panel's width and padding change inside the keyboard's animation. `KeyboardMotionUITests` checks that the composer never jumps while the keyboard moves and that the transcript's end (or the reading position) holds.
 - **Toolbar actions**
 - The bottom right holds one action. Show Send or Steer for a sendable draft, Stop while working without one, and the gray waveform when no other action is available. Sending and stopping keep their spinner in the same slot.
 - The waveform, Send and Stop share one frame and a 38 pt circular fill inside a 54×44 hit area (Mac 28 pt inside 42×32). Keep the separate in-recording controls at their original sizes. Switching actions keeps progress and the model chip in place.
 - Tap the waveform for hands-free dictation or hold the panel for 280 ms. When the waveform is replaced, hands-free dictation remains available in the + menu and via ⌘D.
 - Failed latest turn + empty + idle (Chat): right-end action swaps in place to the blue `play.fill` + `Continue` capsule sending `"Continue"` on one tap; typing immediately switches back to `arrow.up` Send.
 - **Multi-turn history recall (`Composer.swift`, the user 2026-12-07):** `↑` in an empty composer steps backward through previous non-empty user prompts (deduplicating consecutive repeats) and `↓` steps forward back to an empty field; editing text exits recall mode immediately.
 - **Voice recording** uses the same panel. The transcript preview occupies the field from the first moment, and recording controls replace the toolbar. Keep the three-way magnetic hold described below. The preview draws with the field's own text style (`bodyAttributes`: font, weight, line height, color), words still being recognized included, and a Text Size change restyles both together, so dictating never changes how the draft looks. Streaming voice updates, finalization, and cancellation animate softly across both composers and inline `Reply` capsules (`VoiceTextTransition` + `VoiceTextFadeAnimator`): only newly arrived or revised characters fade in (`Motion.arriveTime`) and pure removals fade out (`Motion.leaveTime`) while settled prefix/suffix text stays solid without flickering, empty recording fields softly transition a `Listening…` placeholder, and Reduce Motion disables all fades immediately.
- **Back to bottom:**
 - The working capsule stays under the last message and scrolls away with it. Nothing on the page floats.
 - The way back is a circular Liquid Glass down-arrow button, native: `ComposerDownButton` (36 pt on iOS/iPadOS via `UIGlassEffect`) and `MacComposerDownView` (32 pt on Mac via `.glassControl(.circle)`), 10 pt above the composer and flush with its right edge. It shows while the reader is more than 120 pt from the end (`composerState.below`, sent by `syncBackBottom`) and a tap sends the page `scrollToBottom`. It keeps a top-right status dot when something waits below, in this priority order: an orange dot when the agent asks or a question waits (`waiting`), and a blue dot for an unread reply (`unread`) (no green dot while working).
 - **No turn rail:** the wide-screen column of per-turn tick marks beside the chat was removed. Do not bring back a turn scrubber or tick rail.
- **Markdown, File Viewer path, spinners & pending-discard polish (the user 2026-12-07):**
 - **Markdown (`frontend/src/markdown/`, built into `Web/markdown.js`; `app.js`):** markdown-it (CommonMark + GFM) with the app's rules, highlight.js for code; partial or full selections inside `.katex` copy back to `$...$` / `$$...$$` TeX source; bare URLs stop before Chinese typographic quotes/dashes (`“”‘’—…`) in addition to CJK full-width punctuation; `diff`/`patch` code blocks (and `diff-<lang>` fences) infer source language from `diff --git` / `+++` / `---` headers and overlay syntax highlighting while preserving add/delete tint lines and copy newlines; clickable prose links carry a 13 px monochrome `currentColor` leading glyph via CSS `::before` mask (`data-link-ico`, zero copy-text pollution; site icons for GitHub, arXiv, Wikipedia, YouTube, X plus code/doc/image/folder/web glyphs; omitted on `#anchor` and image-only links).
 - **File Viewer path (`frontend/src/fileview/`, built into `Web/app.js`):** narrow `.fv-path-text` subdues directory segments (`--ink3`), emphasizes filename (`--ink`, weight 500), and fades/clips at the left edge when overflowing so the filename and extension always remain readable.
 - **Phase-locked spinners (`Web/tokens.css`, `app.js`):** newly mounted `.spinner` elements receive a shared negative `--spin-delay` against an 800 ms clock so simultaneous spinners rotate in lockstep.
 - **Two-press pending discard (`.pending-discard.armed`):** discarding a failed queued message arms inline to a red `Delete` pill for 3 s before posting `discard` on the second tap (the main composer Stop button remains immediate).
- **Sidebar full-text hybrid search (`swarmd` `GET /v1/search`, `ThreadsView.swift`, the user 2026-12-07):**
 - Typing in the sidebar search field filters local titles/previews/folders immediately and, for queries `>= 2` chars, runs a 250 ms debounced `GET /v1/search` against `swarmd`'s SQLite `Mirror` (`items` + `sessions`, non-worker chats across all machines including offline ones). Non-duplicate hits appear in a `Messages` section below local matches with `AgentIcon`, title, timestamp, and query-highlighted 2-line snippets.

## Dividers

The new macOS plays the header down and rarely draws lines.

- **Areas are cards.** Set one area apart from another with a card: a rounded block (`--r-card`,
 `Corner.card`) a step off the background (`systemGroupedBackground`-like `--card-bg`), 12 in from the
 window's edges, never with a line.
- **A vertical divider, if one is unavoidable, runs the window's full height,** from the very top
 through the toolbar to the bottom. It never stops under the header: the header is part of the
 content, not a band of its own.
- `design-lint.js` fails on a hairline `border-left`/`border-right` in a style sheet; a line that does
 run the full height carries `design-lint: allow (full height)`.

## Channels page

The third page above the chats (Wiki, Runtime, Channels), `ChannelsView` over `Web/channels.html`,
data from swarmd's `GET /api/agents`, `/api/channels` (with each channel's `recent` posts) and
`/api/posts` (with `to`; `before=<seq>` pages back). Redesigned in three panels with the user on a live
three-pane layout:

- **Top: the channel list, then the sequence diagram.** The list holds All Channels and every channel
 with posts in the selected time range (`Last 24 Hours`, `Last 3 Days`, `Last 7 Days`, `Last 30 Days`),
 the busiest first, ordered by activity with no times; a channel quiet all that time is not listed. The diagram runs left to right like a sequence diagram: one lane
 per agent, each post a dot on its sender's lane with an arrow to each addressee's. **An agent keeps
 its lane**, but the lanes reorder to the window in view, the agents
 posting and written to most there on top, with a short slide. About seven rows show (five on the
 iPhone) and the lanes never scroll up or down; the names and marks sit at the right edge, the newest
 moment in view.
- **Bottom left: the graph.** A live force-directed graph (drag marks, pan, pinch or ⌘-scroll to
 zoom, a tap on a mark opens its conversation) in metro lines: straight and 45° links, one rounded
 bend, the channel's in its agents' colors, the rest thin grey track. The gap around a mark follows
 the badge's disc (16:29). The graph draws the full badges like every other surface. **Only a bounded set of names
 shows at any zoom**: after every view change (`pickNames`, one per frame), the names are picked among the
 channel's agents whose mark is in view, the hovered or dragged agent first, then the lit ones, then
 by posts and links; a name that would touch one already picked is left out, and so is one that would
 cover another mark unless its agent is lit (a lit node draws above its neighbours). At most one name
 per 10000 px² of graph, 12 to 28 (12 on an iPhone, 28 on a Mac). Zooming in brings out the names of
 the agents in view; a hidden name fades (`.nm-hide`), never moves the layout. A settings card at its
 lower left, like Obsidian's
 graph settings: which agents show (Top Level, Cross-Team, All), agents without posts on or off,
 Show Me on or off (default off; passes `?person=1` to `/api/channels` and `/api/posts` to overlay
 the user's messages and replies when enabled), and sliders for repulsion, link length and mark size,
 kept across visits. Beside the settings
 button sits a capsule time-range switcher (`24h`, `3d`, `7d`, `30d`, default `3d`, persisted across
 visits) that refetches `/api/channels?hours=<N>`, updates both the
 channel list and the force graph (excluding older loaded posts outside the window from graph nodes
 and links), and refits the graph.
- **Bottom right: the posts in full,** Markdown and all, the newest at the end where it opens.
- **One current post across the panels:** scrolling the diagram or the posts moves the other to the
 same post; the posts in view are a band on the diagram and light their senders, addressees and
 links in the graph. Scrolling either back near its start loads the posts before (as far back as
 the board goes).
- **Pin-host folding in Channels:** in the flat model, agents have no `parent`; the Channels graph
 reads `pin` from `/api/agents` and optionally folds children pinned under a host into that host
 (`Pinned Hosts` / `Cross-Group` / `All`, default `All`). The posts still name the real sender.
- **Layout:** Mac and iPad, the list and the diagram on top, the graph and the posts below, every
 area a card or paper (no dividers); narrower wide windows split the lower row half and half. The
 iPhone stacks the diagram, the graph and the posts and picks the channel from the toolbar's
 `.principal` menu. Trackpad pinch reaches the graph through `PageWebHost.passPinch` / `Page.pinch`.
- **Performance:** the page stays at 60 fps with thousands of posts loaded: the diagram draws only
 the stretch around the view in a view-sized SVG, no transitions on its shapes; the posts use
 `content-visibility`; new posts are appended, never a re-render of the list.

## Page transitions

One transition for every large area whose content is replaced or takes time to load. This
replaces the one-frame swap of builds 281 to 308.

- **One split page (2026-12-15)**. When restoring a conversation with an open right pane,
 lay both columns out together under paper. Reveal them in one fade on the main transcript's
 session-specific first frame and, for a restored peer chat, its first frame too. A spinner
 is not a transcript. Empty and failed chats are ready as soon as laid out. The sidebar stays
 usable throughout a switch.
- **Out at the tap.** The old content starts to fade right after the tap (`Motion.leave`, 0.15 s,
 ease-in): in the same frame for native areas, and for a web view as soon as the page has taken
 the new content, within 0.3 s at most. It never waits for a load.
- **In when ready.** The new content fades in once it is laid out, scrolled to its place and painted
 (`Motion.arrive`, 0.2 s, ease-out). When it is ready before the old one is gone the two overlap,
 which reads as a cross-fade; it never waits for the fade-out to finish.
- **The Mac switches at once.** Switching chats on the Mac is constant and keyboard-driven, so nothing
 fades: the transcript shows in the frame it is ready (`html[data-platform="mac"] #root`), pictures
 page at once in the preview, and picking another trace step swaps the reader. The rules below are
 for iPhone and iPad.
- **The composer never animates a switch**, on any platform. Its height, text, attachments, quotes,
 voice drafts and buttons are the new chat's first look: `ChatWebHost.setSession` holds its motion
 (`motionHeld`) until the transcript has arrived. The archived banner follows the same rule.
- **Opacity only.** Nothing slides, scales or settles. Content is laid out while invisible, so no
 layout is ever seen running (no initial layout animation).
- **Paper between, never black.** What shows between the two is the page's own background
 (`Color.paper`, the pages' `--bg`), never the window behind or a white web view.
- **Chrome stays.** What is the same before and after does not fade: the composer, the title
 label, toolbars, the pane's bar. The title changes at once.
- **Pictures too.** An image in a chat that had to load fades in when it comes (`.arrive`); one
 shown before, or smaller than 48 pt, just shows.
- **Pictures keep their place.** Every inline picture in a chat reserves its exact frame height
 before its bytes arrive, so opening a conversation never changes scroll length while images load
 (the user 2026-12-02, 2026-12-18). User photos use `w`/`h` from the runner or composer (`.sized`) or
 a locked 4:3 frame when dimensions are absent; inline `attached_outputs` single images and chat
 Markdown images (`img[data-md-img]`) hold a locked 4:3 `object-fit: contain` frame on `--bubble`
 (or the exact fitted ratio when `w`/`h` or cached dimensions are known from a prior open, never
 resizing mid-session after load). Pictures are kept on disk by the hash of their bytes
 (`MediaItem.key`, `swarm://media/<key>`), so a conversation opened again shows them at once.
- **Placeholders wait.** A spinner shows only when the wait passes 1 s (`Motion.wait`), fading in;
 the content that replaces it fades in the same way. No skeletons.
- **Slides stay slides.** Drawers, the iPhone drawer's interactive left-edge swipe peel, sheets and
 the pane opening keep their own motion. Inside the open iPhone right drawer (`MembersView`),
 subpages push from the trailing edge and pop back to the trailing edge (with `-28%` under-page
 parallax, `Depth.edge` / `.depthShadow`, and interactive leading-edge swipe-back when popping
 in-drawer), replacing the old `.fadeSwap` cross-fade.
- **Spatial motion over generic fades (the user, 2026-12-31).** Reserve opacity-only transitions for
 async content loads without a spatial origin (`.arrive`), full-screen spotlight dim masks, and
 Reduce Motion fallbacks. Everywhere an element has a physical source or edge, express it spatially:
  - **Image preview (iOS / iPadOS):** `MediaPreviewPresentation` zooms out from the tapped thumbnail
    rect via `.navigationTransition(.zoom)` + `.matchedTransitionSource` and shrinks back on dismiss;
    Mac keeps its modal sheet.
  - **Composer attachments:** new tiles spring in (`scale` + `opacity`) and removals shrink out while
    remaining tiles slide across to close the gap (`Composer.swift` keyed tile views on iOS,
    `MacComposerViews.swift` on Mac).
  - **Live decision and draft cards:** fold from the measured open height to the receipt with the
    chat spring. Keep the bottom pinned as the card shrinks, or preserve the reader’s place further
    up the thread. Historical receipts and Reduce Motion render immediately.
  - **Collapsible disclosures (`FoldReveal` + `Motion.fold`):** content unfolds from directly beneath
    its header inside a clipped container while a single `chevron.right` rotates `90°` (`Archived`,
    `Older Artifacts`, `RawFold`, `TraceItemReader`, `RuntimeProcessesView`).
  - **Toasts and edge banners (`AnyTransition.edgeSlide` + `Motion.toast`):** slide in from and back
    out to their nearest screen edge (`SettingsView`, `RuntimeView`, `ArchiveUndoToast`, and live
    archive/unarchive of `ArchivedSessionBanner`; Mac stays short and non-bouncing, iOS uses a
    gentle spring).
  - **Small state cues:** progress counts roll vertically (`contentTransition(.numericText())` on
    SwiftUI, clipped roll in UIKit `ProgressCapsule`, suppressed during chat switches), and Copy →
    Checkmark / icon toggles use `.contentTransition(.symbolEffect(.replace))`.

Where it applies: a chat to another chat, Wiki and Runtime, the pane's pages
(Overview, a peer chat, a web page, an artifact, a file) and another chat's Overview,
the chat list's first load, a chat or artifact still loading. Not for small changes in place (a
row, a card's content, streaming text), which keep their own rules.

How to build it (use these, do not write another):
- A web view that swaps its whole content (`ChatWebHost`: chat, artifact): give
 the content a key in `swap(to:)` before sending it and call `armSwap` after. On screen, a still
 picture of the old content (without the composer, which stays live) fades out over the page; off screen, the web view stays hidden until
 the page has painted and then fades in. A chat's transcript fades in by itself on `arrived`
 (`#root.arriving` in app.css).
- An area SwiftUI swaps in one frame: `.fadeSwap(key)` on a container that outlives the swap
 (the main column in `Detail` and `SwarmPane` on iPad).
- Native content that loads: `WaitSpinner` as the placeholder, `.transition(.arrive)` on the
 content under `.animation(Motion.arrive, value:)`.
- In a page: `.waits` on the placeholder, `.arrive` on what replaces it (tokens.css).

## Behavior rules

- **Intermediate output & non-streaming delivery (updated 2026-12-18)**. Token-by-token assistant text streaming is retired: while a turn works, in-flight `live` assistant text stays hidden behind the compact working capsule, and explicit `send_message` bubbles (or completed legacy replies) pop in atomically once done. Finished commentary from legacy turns still folds into the inspector when the turn closes (`foldCommentary`), preserving final answers, progress, questions, approvals, artifacts, terminal errors and display preferences for board messages.

- **Liquid Glass presses & restrained cross-platform haptics (`Haptics.swift`, `DrawerDetentPolicy.swift`):** Liquid Glass presses brighten and grow slightly, native or via `press.js`. Ordinary navigation taps (opening a chat, tapping back or toolbar navigation controls, opening menus) stay silent. Discrete cross-platform cues route through centralized `Haptics.*` (`design-lint.js` rejects raw `FeedbackGenerator` / `.sensoryFeedback` outside `Haptics.swift`; `MacSwipeNavigation.swift` triggers its continuous scroll-event Force Touch detent directly via `NSHapticFeedbackManager`):
  - **Physical threshold & detent gestures (iOS soft Taptic Engine + macOS Force Touch `.alignment`):** swipe-to-quote crossing 60 pt (`threshold`, `.soft` at `0.50`), macOS/iPadOS trackpad back/forward navigation crossing its commit threshold, iPhone drawer / right-drawer left-edge peel and narrow iPad overlay crossing commit threshold with hysteresis (`DrawerDetentPolicy`, `.soft` at `0.50`), split-pane resize divider double-tap reset and min/max edge clamp (`detent`, `UISelectionFeedbackGenerator`), and image/PDF zoom settling back to 1× (`detent`).
  - **iOS / iPadOS state, confirmation & error feedback (silent on macOS):** sending/queueing/continuing a message and non-destructive card/quick-reply/question submissions stay silent. Everyday impact cues use `UIImpactFeedbackGenerator(style: .soft)` with low intensities instead of sharp `.light`/`.medium` knocks: voice input start (`voiceStart`, `.soft` `0.55`), press-and-hold zone snap (`voiceSnap`, `UISelectionFeedbackGenerator`), voice stop-to-edit (`voiceStop`, `.soft` `0.45`), voice cancel (`voiceCancel`, `.soft` `0.45`), discrete selection changes (model/effort/filter/Runtime tabs, card radio choices, sidebar fold, pin drag slot/host changes: `selection`, `UISelectionFeedbackGenerator`), copy actions / quote delivery / pin drop commit (`copied`, `.soft` `0.45`), and task completions such as inline annotation attachment, spotlight region capture, bug report delivery, or unarchive (`success`, `.soft` `0.60`). Only strong semantic cues retain firmer separation: interrupting a turn, archiving, danger card actions, attachment removal, confirmed failed-message discard, or deliberate shake-to-report-bug (`interrupt`, `.soft` `0.80`), two-press failed-message delete arming (`warning`, `UINotificationFeedbackGenerator`), and visible errors (`error`, `UINotificationFeedbackGenerator`).
- **macOS trackpad back/forward navigation (`MacSwipeNavigation.swift`, `NavigationHistory.swift`)**:
 - Two-finger horizontal scroll-wheel swipes (`NSEvent.isSwipeTrackingFromScrollEventsEnabled` + `trackSwipeEvent`) and three-finger `.swipe` events navigate back and forward independently in the **Main Column** (visited chats plus Wiki, Runtime, and Channels) and **Right Pane** (per-chat Overview, peer chats, files, archive members, artifacts, and webpages), as well as unzoomed sibling images in `MediaPreviewSheet`. `⌘[` and `⌘]` drive the same full history for the focused column.
 - A non-interactive Liquid Glass edge chevron pill (with the target destination name when navigating columns) emerges smoothly from the swiped column's edge and fires one Force Touch `.alignment` detent upon arming.
 - Strict horizontal-scroll & gesture guards yield to native `NSScrollView` horizontal scroll/zoom (images, PDFs, Overview strips, tab bar), WebKit DOM horizontal scrollables (code blocks, wide tables, KaTeX, Channels graph/sequence diagram, iframes), WebKit's own webpage history (`allowsBackForwardNavigationGestures`, handing off to right-pane history at its boundary), sidebar rows, composer, toolbar, and Remote Desktop. When forward history exists in a chat column, two-finger swipe left navigates forward; at the head of history, swiping left over a message bubble continues to trigger swipe-to-quote.
- **iOS / iPadOS native interaction parity (`IOSSwipeNavigation.swift`, `PaneOverviewView.swift`, `RuntimeView.swift`, `MediaPreviewSheet.swift`, `FilePDFView.swift`, `FileViewer.swift`, `Composer.swift`, `Shortcuts.swift`, `PaneSafariBar.swift`, `ModalChrome.swift`):**
  - Overview and Runtime support pull-to-refresh (`.refreshable`); Overview deliverables, workspace files, references, and scheduled watches provide native `.contextMenu` actions (Open, Copy Path/Link, Open in Browser, AgentMenu) and cross-app `.onDrag`.
  - iPadOS trackpad two-finger back/forward swipes (`IOSSwipeNavigation.swift` via `allowedScrollTypesMask = .continuous` over shared `NavigationHistory` + `SwipeNavigationPolicy`) navigate the Main Column, Right Pane, and `MediaPreviewSheet` with the same Liquid Glass edge chevron pill, destination title, horizontal-scroll/zoom/DOM guards, WebKit history handoff, and `Haptics.threshold()` detent as macOS; side-by-side split right-pane subpages (files, archive members, artifacts, peer threads, web at boundary) also support leading-edge touch swipe-back (`IOSPaneEdgeBackHost`).
  - External keyboard parity: `⌘+` / `⌘-` / `⌘0` step or reset `Prefs.textScale` (`TextScalePolicy`) across chat and composer on both iPadOS and macOS (and zoom images inside `MediaPreviewSheet`); layered `⌘W` (`SwarmRouting.iosCloseAction`) dismisses modals/Quick Look -> Command Center -> archive member / right-pane subpage -> open split pane without disabling the File > Close menu item.
  - Smart zoom & drag-out: `FilePDFView` configures `PDFZoomPolicy` scale bounds, double-tap smart zoom toggle, and pinch-back-to-fit haptic detent; chat image bubbles (`ChatWebMediaDragDelegate`), `ZoomableImageView`, `FileCapsule` / `FileViewer`, and Overview deliverables drag real image/file payloads across apps (`FileDragProvider`); iOS/iPadOS composer attachment chips support tap/long-press Quick Look (`QLPreviewController`), context menu actions, and drag-out; and iPad glass chrome and composer controls expose native pointer hover effects (`.padHoverHighlight()` / `UIPointerInteraction`).
- **Full-chain tactile & surface spring motion (2026-12-18, Claude Duet study)**:
 - **The composer grows from its foot (the user, 2026-12-31).** When a picture, a quote, a recording, an error or a line of text changes its height, the bottom edge and the button row stay put and only the top edge moves, on one spring (`Motion.surface`). The queued messages, the progress card and the jump button ride that edge on the same spring (`dock` with `spring`). While the keyboard moves, the new height joins the keyboard's own animation.
 - **Composer chrome & eased height (`Composer.swift`, `ChatWebHost.swift`):** interactive draft growth/shrink, attachment strip toggles, voice bar transitions, and send clear ease the composer height with `Motion.surface` (session switches and keyboard animations stay immediate or follow the keyboard's own curve). Floating and toolbar controls (`ComposerDownButton`, `CompletionMenu`, `errorPill`, `ProgressCapsule`, `continueButton`) animate in and out with `Motion.setVisible` instead of hard `isHidden` snaps, and `CompletionMenu` eases height as filtering narrows results. Every native composer control (`ComposerActionButton`, `ProgressCapsule`, `ModelChipButton`, `ComposerRoundButton`, `ComposerDownButton`) uses `Motion.pressScale` spring highlight feedback, and `ComposerActionButton` transitions its circle fill and springs new glyphs in when swapping between Voice / Send / Stop.
 - **Unified Web send motion (`Composer.swift`, `Web/app.js`, `Web/app.css`):** the native composer eases its draft height shrink with `Motion.surface` while the transcript's `.user-in` bubble drives a single, non-ghosting 280 ms spring height unfold (`growHeight` + top-anchored `.user-in` bloom) paired with frame-locked smooth scroll glide (no decoupled native send-flight duplicate pill). Skipped under Reduce Motion.
 - **Command Center & Overview (`Shortcuts.swift`, `CommandCenter.swift`, `PaneOverviewView.swift`):** `CommandCenter` enters and dismisses with `Motion.surface` scale + opacity and eases its result-list height (`Motion.standard`). `OverviewRowButtonStyle` and tappable web cards/buttons apply subtle spring micro-scale on press. All spring motion respects Reduce Motion.
- **Swipe to quote**: a block of a
 reply (paragraph, list item, heading, table row, a whole code block, a displayed formula as its
 TeX; the user's bubble and an inbox message as a whole) dragged left follows the finger 1:1 up to
 60 pt, then rubber-bands; a round reply mark fades in at its right. Crossing 60 pt gives one soft
 threshold haptic; letting go past it adds the block to the composer as `> `
 lines (the Reply path), once per block, in the order swiped, without raising the keyboard. Below
 60 pt nothing happens. It springs back either way. It never takes a vertical drag, the 56 pt edge
 strips (drawers), a selection, a link or chip, or a code block, table or formula that can still
 scroll left. Mac and iPad trackpad: the same from a two-finger swipe (`app.js` swipe section).
- **The conversation never gets shorter while a turn runs.** Room that content gives up (a work
 area resting, the composer after a send) is held by the spacer under the
 transcript until new content fills it, so nothing above the end moves throughout the turn.
 The spacer is never blank space the reader is left with
. It holds
 only what the screen can see: scrolling up cuts away the rest in the same event, so nothing on
 screen moves and coming back down lands on the conversation's end, never in blank space. Room
 that was never content's to give takes no spacer at all: text reflowing at a new window or pane
 width, and a draft box getting shorter by itself, hand it straight back (a send keeps it for the
 moment the sent message takes to arrive). Once the turn is idle and still (nothing working or
 leaving, the reader not scrolling), the spacer eases to nothing, a few points a frame
 (`easeFloor` in app.js). Regression gate: `runFloorSpacerTest` and `runCollapseJumpTest`.
- **Live motion (2026-12-15)**. A patch never cuts short a running message fade. At the bottom,
 reveal new lines over the text fade and follow the actual height each frame. Leave detached
 readers in place. Slide a newly opened agent pane in from the right. Reordering visible Overview
 rows keeps their identity and animates their positions. Respect Reduce Motion.
- **Replies stream above the status row.** Progress visibility follows the user’s last toggle.
- **Stop answers at once:** the stop button spins and the reasoning card's newest line becomes
 Stopping (the send's times freeze), then Stopped with how long it took; the card keeps it until
 the next message. A stop the runner refused turns that line red.
- **No phase waits forever:** a send phase that runs past its limit (Sending 30 s, Starting 2 min,
 Preparing 90 s, behind the previous step 10 min, Waiting for first token 5 min) stops counting and
 states it (Message failed to send / Failed to start / Received, but never started / Received, queued behind previous step / Timed out waiting for a response), and the chat is loaded again once; a late
 step still moves the card on. It is red
 only once nothing runs: while the turn still runs (Stop shows) it stays in quiet ink with an
 hourglass, so it never contradicts the Stop button. Sending stays red. While this device's own
 link is down (the Reconnecting pill) no phase times out, since the page cannot see the turn move
. Past Sending the runner has the message, so a timed-out phase says Received and never
 reads like a lost link. A message Claude Code or Codex took in mid-turn (`held`) waits behind the
 model call in flight like an agy steer (`behind`): Finishing previous step, not Preparing's 90 s.
- **Keyboard motion.** The composer and the end of a pinned conversation travel together
 with the docked keyboard, in the keyboard's own animation (the native composer and the scroll
 view's offset both animate with its curve). Keep history in place while the reader
 is away from the end. A tap in the composer must preserve which of these two states the reader was
 in. A tap on the transcript, or a swipe down across it, puts the software keyboard down.
- **What hangs above the composer never lags the page.** Fixed web boxes (the dock with the queued
 messages, the mask under the panel) are placed at `top: calc(var(--vp-h) - <their own height>)`
 (`--dock-float`, `--composer-mask-height`, set by app.js from the app's `dock` message) and take
 their width from `--vp-w` (`Web/viewport.js`) or the panel's column (`--panel-x/-w`), never
 `right:`/`bottom:`/`inset:` (the lint fails on them): WebKit places fixed boxes by a viewport rect
 that arrives after a size change (pane, chat, keyboard), seconds late on a busy Mac, so the
 composer sat at the old size while the transcript had moved on .
 No transform to place them either: hung from `top: var(--vp-h)` and moved up by
 `translateY(-100%)` (the lint fails on it), the glass was cut off at the bottom safe area, 13 pt
 short of the box (the user 2026-12-01, the recording panel's edge ran through its buttons), and
 `top: 0` with a translate down gave the dock's buttons 774 pt tall accessibility frames.
- **Report a Bug**: ⇧⌘B, Help > Report a Bug, the
 command center, or a shake on iPhone and iPad opens one native sheet (`BugReportSheet`) immediately over
 **any** screen, `.sheet`, `.fullScreenCover`, alert, or Settings window — never blocked by an active modal
 on `RootView`: `BugReportPresenter` hosts it in a dedicated transparent overlay `UIWindow` (`normal + 1`,
 below keyboard/IME/edit menus, torn down cleanly on dismiss) on iPhone and iPad, and presents it on the
 key window via `NSWindow.beginSheet` on macOS (with `Help > Report a Bug` / ⇧⌘B enabled
 even in Settings). The screenshot is captured before presentation (never pasting occluded
 background web views over an active modal); one field, a mic for a voice note, Cancel and Send. Nothing in
 the app advertises it. `BugReportPresentationTests` (AgentixCore) tests the presenter state machine and
 chain resolution.
 The shake has to be deliberate: the app reads the
 accelerometer itself (`ShakeMonitor`, 30 Hz, only while the app is active and no report sheet is open) instead
 of UIKit's `.motionShake`, and `ShakeDetector` fires only on three swings of 2 g or more in alternating directions
 within 0.8 s. A knock, walking, a slow sway or a gentle wobble never opens it; it listens only 1 s after the app
 becomes active or the sheet closes, and stays quiet 2 s after a shake. No proximity sensor (turning it on blanks
 the screen). `ShakeDetectorTests` (AgentixCore) holds these cases.
- **Usage shows what can run out** (the user picked A, 2026-12-02): only the limits that actually bind lead
 (Claude: week and Fable week; Antigravity: Gemini week). The runner marks them (`key`), the app never
 decides. Shown on Runtime > Usage since 2026-12-15.
- **Scroll bars hide themselves** (overlay scrollers that appear only while scrolling, also on the
 Mac with a mouse attached). Web views pin LTR semantics (`semanticContentAttribute =.forceLeftToRight`,
 `<html dir="ltr">`), disable automatic scroll-indicator inset adjustments
 (`automaticallyAdjustsScrollIndicatorInsets = false`), skip zero-width adoption frames
 (`ScrollIndicatorPolicy.canAdoptFrame`), and suppress vertical scroll indicators across page swaps
 and the post-swap drawer-slide settle window so
 programmatic `scrollTo`/layout shrinks never flash a misplaced indicator on the left edge.
- **Time stamps** (the user picked A, 2026-12-03; refined 2026-12-06): centered headers (`.time-sep`) mark day boundaries only (`Yesterday`, `Today`, weekday or date, never clock times) — once at the top if the conversation starts before today, and whenever the calendar day changes — in quiet `--ink-quiet` (`12px` iOS / `--font-sub` Mac). Clock times (`HH:MM`) stay beside their content at `--font-sub` `tabular-nums` in `--ink-quiet` (never outweighing day headers): left-aligned with the source arc for agent turns (`.turn-source-time` inside `.turn-source` / `.turn-source.turn-time`, after a 5-minute pause or a new source), and right-aligned above the user's blue bubble (`.user-time`, after a 5-minute pause or a day boundary). The avatar side status dates what already happened at the end of its line (see "Avatar side status", past-event stamp).
- **Reading width & platform-specific bubble layout** (Mac Option A approved 2026-12-22; iPad Duet-matched rule refined 2026-12-22; medium-width breathing margins tuned 2026-12-24):
  - **Mac & desktop Web (`data-platform="mac"`, `#if os(macOS)`):** the centered conversation stage
    (`--read-w: var(--read-w-mac)`, `960 px`) and flush edge-to-edge composer/queued messages use a
    smooth responsive horizontal margin (`--stage-pad-x: clamp(32px, 8vw, 80px)`, matching
    `ComposerColumnLayout.macSidePadding` and Web shell `#composer`) so medium split panes
    (`~600–1100 px`) keep generous ~7–8% breathing room on each side like Claude Duet instead of
    hugging the pane walls, reaching the full centered `960 px` stage cleanly at `1120 px+`.
    Individual bubbles stay capped at comfortable reading widths
    (`--agent-bubble-max: clamp(min(100%, 470px), calc(100% - 64px), 640px)` on the left,
    `--user-bubble-max: min(540px, calc(100% - max(52px, 24%)))` on the right), giving a
    continuous, strictly monotonic transition from `100%` (0 px stagger) on compact stages
    (`<= 470 px`) through a smooth `0 → 64 px` stagger ramp (`470–534 px` stages) up to a
    `320 px` (~1/3) stagger corridor on wide screens with zero breakpoint cliffs; centered
    `.time-sep` and timeline events stay centered on the stage, and `.msg-hover-bar` anchors to
    `.agent-bubble`'s own top-right corner (clamped to its left edge for short replies). Native
    composers share `ComposerColumnLayout.column` on the 0.5 pt dock grid so composer and queued
    edges stay symmetric and within <= 0.25 pt of the continuous CSS stage edges.
  - **iPad (`data-platform="ios"` non-phone, `#else`):** follows its own centered `640 px` reading
    column (`--read-w: 640px`, `ComposerMetrics.readWidth = 640`, matching Claude Duet's ~639 pt
    iPad measure) with responsive side padding (`--stage-pad-x: clamp(16px, calc(12vw - 32px), 48px)`,
    matching `ComposerColumnLayout.padSidePadding`): `16 px` in narrow Slide Over (`<= 400 px`),
    ramping smoothly up to `48 px` across medium splits (`500–736 px`), and centered at `640 px` in
    portrait/landscape (`>= 736 px`). Inside that column, long AI bubbles, code/tables, `.bpanel`,
    `.checklist`, and `.question-card` span up to `100%` (`--agent-bubble-max: 100%`, no horizontal
    stagger; short replies stay text-hugging), user bubbles and queued messages right-align cleanly
    within the same column (`--user-bubble-max: calc(100% - max(52px, 24%))`), and the composer
    stays flush with the column edges.
  - **iPhone (`data-platform="ios"` `data-phone="1"`):** fills viewport width minus `16 px` `--pad-x`
    margins, with `100%` AI bubbles and `max(52px, 24%)` user left gutter. Tables and code wider
    than the bubble scroll inside their own box; the page never scrolls sideways.
- **Earlier messages come by themselves**:
 scrolling up to within a screen of a conversation's top loads the page before it, as a short
 conversation (under two screens) always did; one request at a time. While it loads, the slot at
 the top holds the shared spinner (after 1 s, "Placeholders wait"); the Earlier messages button
 shows there only when a request brought nothing for 8 s or twelve pages came without the reader
 scrolling. The slot keeps one height either way. Older items never go in while a finger or its
 momentum still moves the page: they wait off screen until it settles, then go in with the text
 being read held in place in the same frame (also when the first block on screen gives up its date
 line). Regression gate: `runOlderAutoloadTest`.
- **A page's first line sits under its bar.** Every web page in a pane or drawer page clears the
 status bar and its floating bar (the iPhone drawer's back button and title label), whatever safe
 area the web view itself reports: `ChatWebHost.minTopClearance` is the whole distance from the
 screen's top edge, and the host subtracts the web view's own `safe-area-inset-top` (iPad
 `MemberPane`, iPhone `PhoneMemberPane`, `PhoneArtifactPage`, and document `PhoneFilePage`).
- **Spacing & Claude-matched typography in the transcript**: iOS uses Claude's exact unified `1.40` leading across both user bubbles and the agent's bubbles (`22.4pt` at `16pt` since 2026-12-17, Claude's iPhone size; Mac follows at 13 pt, the iPhone size times 0.8; user bubble `padding: 8.5px 14px`, `padding-left: max(52px, 24%)`), while Mac uses `--line-user: 1.42` (`padding: 7px 12px`) and `--line-prose: 1.46` (`19pt` at `13pt`) to keep wider desktop lines readable. Prose blocks keep compact CJK density (`.md p` / list margin `.45em`, `6px` iOS / `5px` Mac list item spacing, `24px` iOS / `22px` Mac list indent, unified `600` Semibold `.md strong`, asymmetric heading margins anchored to the section below, and `2.5px` quiet quote rule with `8px 0 10px` iOS / `8px 0 9px` Mac margins). Never apply
 `text-wrap: pretty` or `balance` to `.user-text` or `.md p`: WebKit balances whole CJK paragraphs
 across every line, making consecutive paragraphs and bubbles fluctuate irregularly in width. Turn
 rhythm separates new turns (`28px` above `.block-user` with the `8px` slot gap) while keeping a
 prompt and its reply close (`12px` below the tail) and clustering consecutive user bubbles `4px`
 apart. No blank space is reserved under a finished turn (the spacer that held a collapsing card
 eases away once the turn is idle, see "The conversation never gets shorter while a turn runs").
 Regression gate: the `user bubble` spec in `frontend/tests/gestures.spec.ts`.
- **iPhone composer** keeps the field and toolbar visible with the keyboard up or down. It needs no grabber or swipe to grow.
- Everything uses the regular chat composer in the default runner's workspace. There is no folder picker.
- **Composer copy and voice**. The placeholder is "Ask anything" everywhere. While
 recording the field stays transparent even before the first word. Tap the mic for
 hands-free recording with Cancel, waveform, Stop and Send, or hold the composer (280 ms, 12 pt slop)
 for three-way magnetic snap using the exact same icons and sizes with no adjacent text labels:
 left half snaps to Stop (keeps transcript in the input), right half snaps to Send (sends on release),
 and dragging outside the composer above or to the sides floats a circular Liquid Glass `✕` above
 the panel (out of its layout, the covered height unchanged) to cancel and restore the prior draft. Hysteresis
 is ±14 pt across the 50% split and box boundary; the bottom edge never cancels; initial touchdown
 within 26 pt of center biases to Send. Empty or unfocused drafts allow holding anywhere on the
 composer including toolbar buttons, except attachments. A hold consumes the button tap. Focused non-empty text reserves the
 text area for native caret/selection/paste while keeping the bottom toolbar and mic holdable (and
 mouse/iPad trackpad never hijacks non-empty input or uses `setPointerCapture`).
 The hold starts on the native panel's deadline even without a move or lift. A swipe before
 activation scrolls the draft (`ComposerHoldGesture`, zones in `VoiceZone.swift`, tested by
 `VoiceZoneTests` (AgentixCore)), which locks transcript scroll and suppresses `DrawerPanGesture`
 while held. On touch alone the
 stop button (or left-snap hold release) ends recording without focusing the field (no keyboard), and tapping trailing space after the text places the caret at the end; a tap on the field during recording ends it and
 goes on to edit. With a keyboard (Mac, or a keyboard attached) Enter, ⌘D and the
 stop button end recording, keep the text and put the caret at its end; a second Enter sends.
 If the software keyboard was visible when recording started, tapping Stop keeps it down
 even when the system also reports a hardware keyboard.
 Escape cancels voice recording from anywhere in the window (the composer's own key commands while
 recording, and the page forwards it when it has the focus), restores
 the prior draft and returns the caret to the composer when a keyboard is attached.
- **Keyboard shortcuts**:
 - **⌘N** opens Everything in the main column and focuses its composer, even from another pane.
 - **⌘P** opens/closes the command center (replaces ⌘K; system Print is removed); **⇧⌘P** opens it
 in `>` commands mode and **⌘O** opens it in `@` agents mode, both with the caret placed after
 the prefix (unselected, never overwritten on the first keystroke).
 - **⌘F** focuses Search Chats (replaces ⌥⌘F; system Edit > Find is removed).
 - **⌘I** toggles the right pane (Members/Overview).
 - Chat actions use **⇧⌘** rather than ⌥⌘ where free of system conflicts:
 **⇧⌘R** Rename, **⇧⌘C** Copy ID; **⌥⌘P** Pin/Unpin; **⇧⌘A** Archive.
 Archive runs immediately from the menu bar, agent menu, Command Center, keyboard or a right
 swipe on a pinned row. Show only Archive in menus. A tooltip may explain the action.
 Stop the targeted agent, clear subscriptions, scheduled wakes and queued inputs, then unpin
 only after Kill succeeds. Keep history. On success return the archived chat to Everything, or
 its member pane to Overview. Leave any other selected chat alone. Show failures in an alert.
 No archive state or section. Reorder mode reserves horizontal drags for changing depth.
 The composer `Stop` button (`⌘.`) continues to interrupt only the current turn.
 - **⌘W** (`File > Close` on Mac) closes the frontmost layer in priority order: attached modal
 sheet/popover, Command Center overlay, open right-pane subpage, or the active window (Settings or
 chat window, keeping the app alive in the Dock); **⇧⌘W** (`File > Close Window`) closes the
 active window directly. System File > Save (`⌘S`) stays removed so the Wiki editor keeps `⌘S`.
 - **⌘⏎** submits the focused Question Card's free-form input when one has focus, otherwise queues
 the composer draft.
 - **⌘.** is enabled only while the target agent is running and routes through the active page's
 stop flow so Stopping feedback shows immediately.
 - **Active pane routing** (`SwarmRouting.isPaneActive`): live keyboard focus
 (`containsFirstResponder`) always beats the last-interacted `paneFocused` fallback, so shortcuts
 like ⌘D never fire in the right pane while the cursor is in the main column.
 - Every modal sheet, including Markdown source (`MarkdownSourceView`), closes on Esc.
- **The cursor waits in the composer** wherever typing needs no on-screen keyboard: at launch, on every way into a chat (list, ⌘1…9, ⇧⌘[ ], command center),
 and when the command center, a sheet or a prompt closes. Enter while no field has the cursor sends
 the draft. Letters typed then are not moved into the composer: they would skip the Chinese input
 method. On touch alone nothing takes the focus.
- **Command center order**: a much better text match (the whole name, or the
 start of its words) comes first; within the same match, what is near comes first: commands on the
 agent at the left of the field, then agents pinned in the chat list, then its own group, then
 everything else; recent use lifts a row by one step at most. Rules and tests in
 `Packages/AgentixCore/Sources/AgentixCore/PaletteRank.swift` only, never weights elsewhere.
- **Agent order**: the composer's @, command center @ (⌘O) and Overview use
 `AgentOrder.Priority`. Show the focused agent's own working/asking workers, then its workers with
 output in the last 10 minutes, then other working/asking agents and other recent workers. Within
 these groups prefer newer work. Idle workers outside the window lose their creator boost. Overview
 keeps its interacted peers and direct subagents, @ keeps its board-wide search. Exact ids and names
 win over partial matches. Pins stay in manual order.
- **The composer's @** lists board agents. The draft shows names, never ids. No file
 mentions. A leading `@` is a normal mention like one anywhere else in the message: it stays in
 the text (rendered as an agent chip) and sends to the current conversation, never redirecting to
 another agent. ⌃N and ⌃P move through every keyboard list as ↓ and ↑.
- **`@` and `/` open their menus anywhere in the draft**,
 right after Chinese, English or punctuation, full-width `＠` and `／` too (`ComposerTrigger`). The query
 runs from the nearest trigger to the caret and ends at a space or line break. Only typing the trigger
 (or an input method committing text that ends with it) opens a menu: pasted text, caret moves and typing
 into an old token keep an open one but never pop one up, so links, paths and addresses stay quiet. No match hides the menu and Return sends; picking replaces only the trigger and query.
- **Copy ID copies the agent's board id as a mention**, `@workspace`, ready to paste into a message
; an id that already starts with `@` is never doubled. Every entry (agent menu,
 ⇧⌘C, command center, menu bar) copies `AgentFacts.copyableBoardID` (`Packages/AgentixCore/Sources/AgentixCore/BoardID.swift`, tested
 by `BoardIDTests` (AgentixCore)), never its own `"@" + id`. A conversation that is not on the
 board has no Copy ID. Nothing copies a conversation id.
- **Edge swipes**: a sideways
 swipe starting within 56 pt of either side (`Space.edgeSwipe`) opens Chats (left) or the right
 pane (right), and pops or closes a pane over a page that scrolls sideways. Nothing in a page takes
 a touch that starts there, swipe to quote included.
- **Standard hierarchical right pane & Overview (Proposal A, 2026-12-27)** replaces the retired
  Safari multi-tab bar (`PaneTabBar`) and iPhone numbered tab switcher (`PhoneTabSwitcher`) with a
  calm, standard hierarchical navigation model (`Overview` root + `<` Back):
  - **Overview (`PaneOverviewView`)**: Coordinators show a frameless white paper stream with a
    native segmented control (`Threads | Files | Scheduled`, `Scheduled` omitted when empty):
    hosted in the macOS right-pane window toolbar (standalone `ToolbarItem` without
    `.sharedBackgroundVisibility(.hidden)` and sized intrinsically via `.fixedSize()` without
    `.frame(width:)` so AppKit's `NSToolbarPlatterView` wraps the segmented control 1:1 with
    concentric inner/outer capsule radii, inset 16 pt right of the split divider via two fixed
    toolbar spacers and live-measured right toolbar overhead across macOS 27.x builds, dropping
    counts and falling back to content-area `.pickerStyle(.tabs)` on very narrow panes), and kept
    at the top of the Overview content stream on iOS/iPadOS. `Threads` partitions
    owned tracks into 4 deterministic sections (`Needs Attention` from hard protocol signals only:
    blocking question, fresh `<24h` action card/approval, or fresh `<24h` unread reply; `Working`
    for live running tracks + idle tracks with an upcoming scheduled wake so active workers never
    vanish between turns; `Done` for recent `<= 24h` finished tracks; and collapsible `Earlier`).
    Track rows never render inline image thumbnails and lead with `briefTitle` (what the thread
    owns) plus a concise status/milestone line only on `Needs Attention` and active `Working` rows.
    `Working` locks its internal row order strictly by immutable creation time descending
    (`created` desc, `name` asc tie-breaker) so live workers and scheduled watches never swap
    positions between turns, while `Needs Attention`, `Done`, and `Earlier` sort by last real
    communication/milestone timestamp descending (`last_ts` desc, `name` asc tie-breaker) so the
    newest trigger, latest finished thread, and most recently aged-out thread each land at row 1.
    `Done` vs `Earlier` membership and 24h signal expiry also anchor on `last_ts`, never silent
    tool steps or file `mtime`. Deliverables and references live cleanly in `Files` (deduplicated
    across `~/artifacts/...` and expanded paths, with `> 7d` artifacts collapsed under `Older
    Artifacts`).
  - **Mac & iPad (`PaneSafariBar`)**: Overview shows left-aligned `Overview` (or on macOS, the
    native Liquid Glass segmented filter `Picker` directly in the toolbar when tabs are available
    and fit) beside one trailing grouped Liquid Glass capsule `[ + | ⊞ ]`; pushing any peer, file, artifact, webpage, or desktop
    replaces the leading slot with `< Overview` (or `< <Agent>` when stacked, circular `<` on
    narrow panes), centers the subpage title/capsule, and pairs contextual trailing actions
    (`[ Open in Main | ⊞ ]` grouped capsule on peers; quick action on files or region select on
    webpages beside `⊞`). Active background webpages/desktops remain reachable from Overview
    without a persistent multi-tab bar.
  - **iPhone right drawer (`MembersView`)**: keeps its entire top chrome on one single `50 pt`
    Liquid Glass row across all 5 page types (`Overview`, `Member`, `File`/Archive, `Artifact`,
    `Web`) with symmetric `44 × 44 pt` circular glass buttons (`[ < ]  Overview  [ + ]`,
    `[ < ]  Member  [ ⊞ ]`, `[ < ]  File  [ action ]`, `[ < ]  Artifact  [ reload ]`,
    `[ < ]  Web  [ ••• ]`). Tapping `<` inside a subpage returns to `Overview` via `.fadeSwap`,
    while a horizontal edge swipe from any subpage or Overview always slides the entire right drawer
    off in one step back to the main chat and preserves the active subpage so swiping back from the
    right edge returns straight to it. Every floating-bar drawer page (`MembersView.topBar`,
    `PhoneArtifactPage`, `PhoneFilePage`; never `PhoneWebPage`) renders `TopEdgeBlur` behind its
    bar controls and `MembersView` clips horizontally only (`HorizontalBoundsClip`, guarded by
    `scripts/agent-state-check.js`).
- **Drawer depth**: what slides
 over something else reads as on top of it. On the iPhone the chat pushed aside by Chats is a card
 with the screen's continuous corners (0 when closed, the screen's own radius when out), a
 hairline edge (`Depth.edge`: faint dark in light mode, faint light in dark mode, where a shadow
 on black does not show) and a short shadow cast onto the list (`.depthShadow`); the right drawer's
 leading edge gets the same hairline and shadow while it slides over the chat. The card stays
 paper and is never dimmed, and the list under it keeps its own background. Edge and shadow reach
 full strength in the first third of the slide. The shadow is drawn by a plain shape behind the
 card, never by the page itself, so a drag does not render the chat off screen every frame.
- **Links open in the system browser**: a tapped `http(s)` link in a message,
 post, progress output or the Overview opens in Safari (or the default browser on the Mac). Only
 `example.test` and its subdomains, localhost and private addresses, and Tailscale machines (100.64/10,
 bare machine names, `*.ts.net`) open in the built-in viewer, as do `file://`, `machine:/path`,
 conversation and artifact links. One rule, `LinkRoute.opensInApp`, asked by `Nav.openWeb`; never
 decide it per place. An outside link's menu has no second "Open in Browser".
- **Local links open on the agent's machine**: `localhost`/`127.0.0.1` links and
 `file://` links (images, text, HTML/PDF pages) open on the machine the linking conversation runs on
 (swarmd names it in `X-Agentix-Machine`, `API.machine(of:)`), never by default on the main machine.
 A link can name its machine itself: `file://cloud-vm/abs/path` or `cloud-vm:/abs/path`. A
 localhost or file tab shows the machine's short name first ("gce / Channels", `WebTab.shortMachine`),
 so the same `localhost:8979` on two machines never looks alike.
- **Agent navigation**. Select a pinned agent in the main column, including children of folded
 hosts. Restore that agent's own saved right pane on wide screens. Never show the same conversation
 twice or restore a pane over the main chat in a narrow window. Open other agents, including
 archived ones, in the current chat's pane (the right drawer on iPhone). From a top-level page
 use the most recent available chat, then Everything. If neither exists, open the target directly.
 Apply this to both transcripts, Overview, sidebar, search, Channels, notifications, shortcuts
 and agent details. Explicit Open in Main and history restoration preserve the requested column.
- **Any agent opens in any chat's pane**: a
 worker of another group opened from a chip stays in the pane beside the current chat; the pane's
 Overview and Board stay the current group's. It falls back to the Overview only when the
 conversation no longer exists (`SwarmRouting.keepsMemberPane`), never because a member list refreshed.
- **Three-module information architecture (2026-12-19)**:
  1. **Main Chat**: shows only what the agent intentionally communicates to the user (message bubbles, cards, suggested replies, attachments) plus the fixed-size Editorial Paper Capsule at the bottom for active turns and resting background waits (zero expanding/collapsing inline status cards).
  2. **Work-only Overview (`PaneOverviewView.swift`)**: shows purely this thread's work, deliverables, and related threads—no `AgentScanCard` and no agent telemetry. Each block hides when empty:
     1. `Progress` (the conversation's latest checklist with `done / total` count; no horizontal progress bar in Overview or Agent Detail checklists)
     2. `Artifacts` (session deliverables from `GET /v1/sessions/<id>/artifacts`, with count; items with `path` open directly in `FileViewerView`, others open in `ArtifactPaneView`)
     3. `Threads` (interacted peers from `GET /v1/sessions/<id>/peers` + direct subagents, ordered by work priority then recency + open-frequency lift; defaults to top 6 rows with a `Show all (N)` toggle, tapping navigates directly to that thread)
     4. `Webpages` (and active `Remote Desktop` sessions in scope)
  3. **On-Demand Agent Detail (`AgentScanCard.swift`, zero space when idle/working)**: opens only when the user taps the avatar (to `Status`) or the status capsule (to `Steps`) to inspect or debug the agent. Native `.sheet` on iPhone (snug on `Status`, `.large` on `Steps`) and adaptive popover (`432 pt` wide, up to `620 pt` tall on `Steps`) on iPad/Mac; slide-over drawer in the Web shell (`web/shell.js`). `Status` holds the 48h context/wake chart, compact `Compact ×N` / `Recycle ×N` runtime strip, context breakdown, and 4 borderless capsule actions. `Steps` holds the full-conversation chronological turn-grouped trace with `All / Tools / Thinking / Messages` filters, `Load earlier turns` across retired lineage, context-reset dividers, active checklist, live tailing, and inline `StepDetail` drill-down. No separate Agents page; historical turn steps also remain reachable from transcript actions via `ReasoningView` / `StepSheet`.
- **Settings (system form, 2026-12-31):** all configurable app, engine, mechanism, and environment settings live in
  12 panes in 4 groups:
  1. **Client:** `Display & Chat`, `Voice & Input`, `Notifications`.
  2. **Engines:** `Antigravity`, `Claude Code`, `Codex`, each in the same order: model and permissions, `Accounts`, `Instructions`, `Advanced…`.
  3. **Mechanisms:** `Context & Lifecycle`, `Coordination`, `Memory & Rules`.
  4. **Environment & System:** `Environment`, `Network & Services`, `Advanced` (versions, `Restore Defaults`, and the 52-mechanism catalog, the only place built-in mechanisms are listed).
  - **System controls only:** every pane is `Section`s of `Toggle`, `Picker`, `LabeledContent`, `TextField` and `Button` in a grouped `Form`, shared by the Mac and iOS. No hand-drawn cards, dividers, row paddings, fonts, scope labels, status text, value pills or modified dots: the form supplies the look.
  - **One line per setting:** plain sentence-case names, no caption under each row. When a group needs explaining, one sentence goes in the section footer (`SettingsFootnote`). A second line is only for identifying an item (an account's email) or an error. Values read as words (`15 minutes`, not `15m`).
  - **`Advanced…`** (`SettingsAdvancedButton`, `SettingsAdvancedSheet`): settings people rarely change open in a sheet from the trailing button that ends the pane, with `Restore Defaults` and `Done`. The sheet hangs from the Settings window, not from the button's row, which may not exist yet in a long pane. Search hits and catalog rows for those settings open the sheet (`SettingsMechanism.opensAdvanced(for:)`, by the words searched when a mechanism has settings on both sides); keep its lists in step when moving a setting. Any other changed setting offers `Reset to Default` on right-click or long press.
  - **macOS (`MacSettingsWindow`):** `NavigationSplitView` with a sidebar `List` (system selection, colored `SettingsIconSquare` icons, groups separated by space without headers), system sidebar search, and the pane's name as the window title.
  - **Pane icons (`SettingsIconSquare`):** the glyph fits a box about 0.6 of the square, so wide symbols keep the same margin as round ones. The three engines show their own logos (`brand-*` assets) as their app icons do: Antigravity in color on white, Claude white on its orange, Codex black on white.
  - **iOS / iPadOS (`SettingsView`):** grouped `Form` in a `NavigationStack` with `.searchable`, pushing the same panes.
  - **Zero fake toggles:** local preferences (hold Spacebar to dictate + threshold, unfocused Return to send, voice text fade-in, Mac automatic speech gain, cancelled recording retention, iOS haptics, iOS shake to report bug) wire directly to runtime logic; Hub-backed policies read and write `GET/PUT /v1/configs/policies` with optimistic version locking (reloading + toast on HTTP 409, key deletion on `Reset`, and automatic fallback to a read-only value on older Hubs); runtime host controls (`sandbox`, `egress_guard`, `drive`, `services`) consume `GET /v1/settings.runtime` and write via `POST /v1/settings`; and `OverviewGrouping.staleSignalWindow` tracks `policies.overviewExpiryHours` live.
- **Runtime page** (was Environment; native SwiftUI in `Swarm/Runtime/`, while the browser shell keeps `pages.html`): three real-time observability sections in a native segmented control — `Usage` (opens first), `Plugins`, and `Processes` (`.principal` on iPad and Mac, `.safeAreaInset(edge:.top)` below the title on iPhone). Environment editing (`configs/environment`) now lives in main Settings > `Environment` and `Network & Services`; no Settings tab remains in Runtime. Each section shows signals and numbers as they are; nothing is picked out, ranked as a problem or colored for crossing a threshold (present raw signals without auto-judging "needs attention"). Old stored tabs `repos` and `settings` fall back cleanly to `Usage`.
 - **Usage**: one tile per account, its lowest key limit large with a bar and reset time, the other key
 limits in a line. Then each agent's share of the metered cost (what the same tokens cost on the API,
 so cache reads do not swamp the rest; runner `agentuse.py`) for Today or 7 Days: one stacked bar by
 engine, then the agents with an engine dot, a share bar, their top plugins and plugin calls (showing each agent's usage share). The first twelve show; the rest fold into one row that opens in
 place. Settings has no Usage pane any more.
 - **Plugins**: one table in call order (enabled servers by calls, then local, then off) with each
 plugin's calls per day this week as a sparkline, the failed share as a bar and the last day's checks
 as a strip. No switches here. A row opens its status, MCP tools (7-day counts
 per tool) and contents under it on wide windows and pushes them on the phone. No list of single calls
 (the user approved dropping them, 2026-12-14, simplification study C5). The runner reads plugin state
 from files, never `agy plugin list` (1.3 s a call).
 - **Processes**: per machine (a chip each when there are
 several) tiles for memory, swap, load on N cores and disk; memory by kind as a stacked bar and a table
 (runner, each engine's hosts, plugin servers, agent commands, services, Drive, other) with memory,
 CPU and count; a kind opens to its processes (name, folder, memory, CPU, age). Runner `processes.py`.
 The `tools`, `environment` and `runtime` specs in `frontend/tests/pages.spec.ts` (in the gate) check all of it.
- **Subagents are their parent's hollow clones.** A subagent (agy's invoke_subagent, Claude Code's
 Agent) belongs to the tool call that started it, not to the board (the user picked this, 2026-11-30).
 Everywhere it shows it is its parent's badge hollowed out (`Look.hollow`, `Badge.svg({hollow})`): a
 dashed ring around the bare line art. In Overview's Agents list, direct subagents of the
 focused agent appear as rows alongside regular workers (with a `Subagent` tag, newest step and
 running time), while a worker's subagents hang under that worker's row on a right-angle line
 (`SubagentStem`) with their newest step and how long they have run; in the reasoning card its
 call's row carries the clone; its report is a
 received row with the clone. It is listed only while its call runs, opens read-only ("Subagent of
 …"), and never shows in the chat list, search, @ or as a plan owner. Its menu is Open parent,
 Copy Session ID.

## Wiki page

Every label says Wiki (chat
list row, title, command center "Open Wiki", search), with a book symbol; the code keeps `Page.memory`,
`MemoryView`, `page: "memory"` and the runner's `/v1/memory` routes.

`MemoryView` over `Web/pages.html`, data from the runner's `/v1/memory/files`,
`/v1/memory/timeline` (the memory Worker's day timeline), `/v1/memory/status`, `/v1/memory/dream` and
`/v1/instructions`. Timeline defaults to today with drag-range selection; file tree on the left and Markdown source editor on the right.

- **No tabs:** one page, no Activity/Wiki/Instructions split. Under `Changes` sits a
 dynamic `Rules` section (the retired `Sidecar` row has been removed), followed by `Memory` (`Profile`, `Preferences`, and
 folders). Each rule row uses its real filename (adding a concise disambiguating path prefix such as
 `.gemini/AGENTS.md` when filenames collide), engine mark (Agentix blue for dual-engine, Gemini
 gradient, Claude orange), and token count; its detail header stays uncluttered with just the filename
 and active engine pills (no mount-path list in the header; the single path stays in the footer),
 byte budget against Antigravity's 24 KB per-file cap when applicable, and inline creation (`+` beside
 `Rules`) and deletion of custom rules.
- **Syntax-highlighted Markdown editor (shared by every Wiki file and Rules file):**
 opening any file puts you straight into the live syntax-highlighted raw Markdown source (dimmed YAML
 frontmatter, dimmed headings/list markers, tinted `[stated]`/`[observed]`/`[inferred]`, inline code,
 and blue `[[wikilink]]` tokens), with no custom entry-list mode. Runs on a single-layer local
 CodeMirror 6 bundle (`Web/vendor/codemirror-wiki.min.js`) with native caret/selection/IME—never a
 transparent `<textarea>` stacked over a highlight backdrop. Lines added or edited in the
 selected day-strip range get a green or orange left gutter bar. Outgoing `[[slug]]` chips sit above
 the footer for one-tap navigation, and incoming backlinks open from the footer's backlinks button.
 Edits auto-save 0.7 s after the last keystroke (`/v1/memory/write` for Wiki files,
 `/v1/instructions?target=<key>` for editable Rules; read-only plugin-bundled rules open read-only);
 an emptied editor never saves, and a failed save keeps the typed text with a red error and Revert.
- **Day strip** (a calendar row, the user asked for a prettier timeline than a chart): weekday, date, the
 day's new (green) and changed (orange) bars. Opens on today; tap a day, drag across days for a range,
 shown as one blue capsule with solid ends. Its head: the range, "N new, M changed, ±K tokens", and on
 the right the library's size and file count, so bloat shows.
- **Tree:** Changes, Rules (dynamic ground-truth dual-engine rules), then Memory (Profile, Preferences, folders). A row shows
 `+n ~m` for the picked days, else its size in tokens.
- **Changes view:** groups the range's additions and edits by file (an edit shows the removed words
 struck, the added ones marked).
- **Layout:** wide windows, three cards on the paper (strip across the top, tree left, content right),
 no line between them. iPhone: strip and tree in one grouped column; a file pushes in.
- Regression gate: the `memory page` spec in `frontend/tests/pages.spec.ts`.

## File viewer

Unified out-of-the-box preview for every `file://` link and `~/artifacts/` item:

- **One shared document engine (`SwarmFileView` in `frontend/src/fileview/`, built into `Web/app.js` over `ArtifactWebHost`):** Markdown, code, CSV/TSV, JSON, JSONL, Diff/Patch, directory listings, and read-only archive browsers all render inside the shared `index.html?mode=artifact` web host reusing `SwarmMarkdown` (GFM, KaTeX, Mermaid, Alerts, Carousel, tables, lightbox) and `tokens.css` (never a second Markdown renderer). Markdown opens rendered by default with relative image and file links resolved against its directory; links carrying `#L10-L20` land directly in line-numbered source with the target range highlighted.
- **Full-document highlighting & multi-line selection:** `SwarmMarkdown.highlightLines` tokenizes the full document once (preserving multi-line comments, triple-quoted strings, HTML/XML, CSS, SQL, YAML/TOML, JSON) and renders into an unselectable line-number gutter beside selectable code cells, with wrap/horizontal-scroll toggle, click-line-number copy, in-file search (`⌘F`), and chunked paging (`offset`/`tail`) for files over 2 MB.
- **Native specialist views:** images keep `ZoomableImageView` (with Copy Image and Share), PDFs open natively with `PDFKit` (`FilePDFView`), standalone HTML/SVG keep `WebTab` (plus `View Source` into `FileViewerView`), audio/video stream natively via `AVPlayerViewController` / `AVPlayerView` over `/v1/fs` HTTP `Range` (206), and Office/iWork/RTF/EPUB preview via native `QuickLook` (embedded `QLPreviewController` on iOS/iPadOS; `QLPreviewView` on macOS).
- **Unified annotation system (all surfaces — Claude Duet Inline Reply, 2026-12-27):** one native Liquid Glass interaction model across Chat, FileViewer (Markdown/code/tables with automatic `#L` ranges), Markdown Artifacts, Images, HTML/Webpages, and PDFs, suppressing system Writing Tools / `Ask Siri` popups (`writingToolsBehavior = .none` / `.disabled`, `.writingToolsAffordanceVisibility(.hidden)`, and `@objc var allowsWritingToolsAffordance: Bool { false }` on macOS `WKWebView`/`PDFView`/`NSTextView` subclasses):
  1. **Text selection (Chat, FileViewer, Artifact, Web, PDF):** all native app surfaces share one SwiftUI Liquid Glass component (`InlineReplyAnchor` + `InlineReplyBar` + `InlineReplyLayout` over `.replyCapsuleChrome()` — WebKit bridges selection coordinates via `selectionAnchor` and hides its DOM fallback capsule when `nativeAnnotator` is enabled). Selecting text floats the `Reply` capsule (`300 × 36 pt` on Mac, `40 pt` touch) directly above the selection's top-left edge (falling back below when near the top bar) and focuses the input immediately so the user can start typing right away without an extra hover or click, while preserving `⌘C` to copy the underlying selected text whenever the inline field has no selection of its own. While the native `Reply` capsule holds focus or voice dictation, the underlying selection stays crisply highlighted in blue without mutating DOM content (via CSS Custom Highlight API `::highlight(selection-reply)` on WebKit surfaces and `PDFView.highlightedSelections` on PDFs) and clears immediately on submit or dismiss. Typed, pasted, or dictated notes wrap upward from a fixed bottom edge. At 116 pt or the top clearance, the field scrolls internally. On Mac, Shift-Return inserts a newline. The bottom right carries only two controls: a microphone button wired to `VoiceInputController` (`InlineVoiceSession`) and a circular upward-arrow submit button. Pressing Return or clicking submit commits the excerpt and optional note as a capsule into the composer without losing place.
  2. **Visual region capture (Image, HTML/Webpage, PDF):** images support **direct drag-to-box** at 1× fit zoom (double-click/pinch still zooms; `⌥`-drag works while zoomed). HTML/Webpages and PDFs unify on the exact same red spotlight box drag via `⌥`-drag on macOS or the toolbar `viewfinder` toggle (preserving bare-drag text selection), silently capturing overlapping CSS selector + accessible text hints (`probeDOMHint`) under the hood for HTML pages. Releasing a drag freezes the spotlight cutout and floats the same minimal `Reply` capsule (`FloatingRegionNoteBar` over `InlineReplyBar`, immediately typable with voice + submit) directly above the box; committing renders an expanded spotlight-dimmed JPEG (`PreviewSpotlightRenderer`), leaves a persistent numbered red pin (`1`, `2`, …) on the open preview, and stays in place so multiple regions can be annotated continuously.
  3. **Composer wrapping capsule shelf & paired quote-bubble rendering:** accumulated annotations live inside the composer field top as wrapping single-line Liquid Glass capsules (`DraftAnnotation` / `AnnotationCodec`, up to 2 rows before scrolling) that always display the quoted target/source alongside any note plus a `×` remove button; clicking any capsule opens an inspector popover to view full excerpt/crop/DOM hint and edit or remove the note. Sending serializes `<annotations>...</annotations>` (keeping a single bare chat quote as standard leading `> ` Markdown) plus spotlight JPEGs as image attachments, rendered in the transcript as paired quote/region attachments above their matching user message bubbles (`Quote 1 → Bubble 1`, `Quote 2 → Bubble 2`, plus any trailing general body bubble).
- **Restrained top bar (`FileCapsule` + single `FileQuickActionButton`):** dual-view files (Markdown, CSV, JSON, JSONL, Diff) place one Preview/Source toggle circle button on the right, code/folder views place a Search circle button, images and PDFs place Region Select (`viewfinder`), and media/QuickLook place Share; Find, Outline, Wrap Lines, Copy Path, Copy Content/Image, Share, and Reload live in the `FileCapsule` system menu.
- **Imported attachments:** `swarmd` `/v1/file` and `/v1/fs` fall back directly to the local attachment database for `~/artifacts/` files and directories whenever runners are offline or return 404/503/5xx.
- Regression gate: the `file viewer` spec in `frontend/tests/pages.spec.ts`, plus `markdown-cases.js`, `hub/test/artifacts.test.ts`, and `runner-ts/test/store-api.test.ts`.

## Before you ship

Go through every line; say in the PR which ones you checked on screen.

1. Pre-ship automated gate passes (`bash scripts/web-gate.sh` and `node scripts/agent-state-check.js`):
 `node scripts/design-lint.js` (tokens, single-source spinners/marks/badges, one agent span, left-aligned agent timestamps, UI copy, no hardcoded machine/agent names, `Keyed` isolation),
 `node scripts/design-lint-tests.js`, `node scripts/agent-state-check.js` (single state/name source + Swift tests), `node scripts/markdown-cases.js`, and `npx playwright test --grep @gate` in `frontend/` (all specs: `npx playwright test`).
2. Any new radius, color, duration or margin comes from the tokens; any new control is one of the
 components above or an extension of one.
3. Simulator screenshots of what changed, zoomed into every corner: concentric,
 continuous, 16 pt side margin on the phone. Light and dark.
4. Press every new or changed control: glass brightens and grows; rows grey; nothing else moves.
5. Send a message in a chat: no blue bubble that is not the user's, the conversation never gets
 shorter while the turn runs, and only one status row sits below replies. Toggle Progress
 and check that the messages and the composer stay in place, including through Steer and completion.
 A new or changed large area follows "Page transitions": record a switch into and out of it
 (`-cycle`) and read the frames. No frame is empty paper between two
 pages that were both ready, the old content never holds still and then snaps, nothing moves.
6. With Show Agent Messages off, no agent's message shows.
7. Dictate into the composer and end it (send, and stop), and open a new and an existing chat with
 the keyboard up and down: the composer's bottom edge and width are the same before and after (the stop button raises no keyboard),
 and neither it nor the page drops in from above (record it, read the frames). On the Mac, switch
 between a chat with the right pane open and one without, and to Everything, with
 `-motionProbe YES -motionStall 800`. The composer stays centred under the page in every frame.
8. No visible instructional text, no `·` or `|` between values (AGENTS.md "UI copy").
 No line between two areas: a card instead, or a vertical line that runs the window's full height
 ("Dividers").
9. iPad and Mac still lay out (the same code runs on all three).
10. A new decision from the user goes into this file in the same PR.
11. Verify both iOS and native macOS build cleanly from `project.yml` via `xcodegen` before merging.
