description: Read before changing chat WebView rendering, scroll pinning, floor spacer, entrance animations, pagination, Markdown images, text selection/quoting, or recycle UI.
updated: 2026-12-26

# Frontend, WebKit chat rendering, and motion

For native iOS keyboard/dock handoff, `swapCover`, and cold-mount traps, see [ios-chat-host.md](ios-chat-host.md). For native Mac `HostContainerView` autoresizing, see [macos-appkit.md](macos-appkit.md).

## Scroll pinning and entrance animations

- **Never anchor scroll pinning on `getBoundingClientRect()` during CSS transforms**: `pinBlock()`, `holdPin()`, and `foldCommentary()` previously measured block tops via `getBoundingClientRect().top`, which includes `.bubble-pop`'s `translateY(14px -> 0)`. Each upward entrance frame looked like a layout shrink above the anchor, pulling `window.scrollY` upward ~1 px/frame; meanwhile `scrollFrame()` used `Math.max(trackGrew, catchup)`, freezing the 4 px lag until `growHeight` finished.
  - **Invariant**: Measure untransformed position via `layoutDocTop(el)` (`.transcript-blocks` document top + `el.offsetTop`) in `frontend/src/chat/motion.ts` and `scroll.ts`, and advance `scrollFrame()` by `trackGrew + catchup` so residual bottom gaps converge during height growth (PR #97).
- **Frame-0 bubble height jump on 120 Hz WebKit**: Omitting `fill: "backwards"` on WAAPI `growHeight`, `morphFrom`, `reveal`, and `present` lets fast 120 Hz frames (where `syncStart` lag <= 4 ms) paint full height on frame 0 and teleport scroll.
  - **Invariant**: Always set `fill: "backwards"`, sync-start CSS entrance classes alongside `growHeight`, clear `snapUntil` on animated arrivals, and gate `.icard-receipt` entrance strictly on live `.morph-in` so session loads never replay receipt animations (`frontend/src/chat/motion.ts`, `reconciler.tsx`, PR #93).

## Responsive column parity and floor spacer white-screen invariant

- **CSS and Swift column-width parity & `--panel-w` default**: Keep desktop (960 px staggered), iPad (640 px centered non-staggered), and Web shell (`#composer` `%` against `#main`) `clamp(...)` formulas strictly matched across `app/Swarm/Web/{tokens,app}.css`, `web/shell.css`, and `AgentixCore/ComposerColumnLayout.swift` (0.5 pt rounding) so native composers and pending cards stay 0 px flush at every width (PR #90, #92, #103). Keep CSS `--panel-w` defaulting to the centered column width (never `0px`) and fall back to the centered column when `w <= 0`, or `.pending-list` and `.live-card` collapse to `0px` before the first `dock` arrives. Remember `scroll.ts` `duration > 0` dock animation paths affect iOS multiline `.layout(animated: true)` as well as macOS.
- **Do not let `floorEl` + `--dock-height` exceed viewport height or stay frozen while `working`**: Stacking an uncapped `floorEl` on top of `#root`'s `--dock-height` padding pushes the entire iPhone transcript off-screen into a solid blank screen.
  - **Invariant**: Cap `floorEl` with `maxFloorHeight()` (`min(45% * innerHeight, 45% * (innerHeight - dockCovers))`), call `preserveFloor` only on actual height shrinkage (`prevH - newH > 0.5`, never unconditionally on `entry.sig !== sig`), and reclaim `easeFloor` during `working: true` via a one-shot wake timer (1.8 s steady, avoiding an idle rAF loop) (`frontend/src/chat/scroll.ts`, `reconciler.tsx`, PR #110).

## Initial reveal, tool-heavy pagination, and WebKit broken images

- **Hide before flushing placeholder->content transitions & coordinate `nativeCover`**: Switching from the loading placeholder to real blocks flashes real blocks for one frame at `opacity: 1` if `scroll.arrive()` runs after `portals.flush()`. Call `scroll.prepareArrive(nativeCover)` *before* `portals.flush()`. When `nativeCover: true`, scroll to bottom and emit `arrived` without stacking a second `#root.arriving` opacity fade on top of native `swapCover`.
- **Tool-heavy thread open jump (`fillOlder()` vs `arrive()`) & `TranscriptWindow` parity**: An 80-item tail often holds only 1-2 visible bubbles, triggering multi-page `fillOlder()` prepends that jump messages down after reveal.
  - **Invariant**: Hold `#root.arriving` while `isFillingOlder()` is true (900 ms `arriveUntil` cap; release immediately on `!stickToBottom`), snap late `loadOlder` prepends synchronously via `scrollToBottom(false)` + `+800ms` `snapUntil` when sticky and not folding, and preserve cached visible counts in `ChatView` (PR #108). `AgentixCore/TranscriptWindow.swift` (`isTranscriptVisible`, `minItems = 80`, `minVisible = 12`, `maxItems = 320`) duplicates frontend visibility rules; keep both in sync and step `loadOlder` from `max(shown, initialShownCount(...)) + 80` to match `hasOlder`.
- **macOS `WKWebView` 404/slow Markdown image aspect-ratio collapse**: Bare `<img data-md-img>` with `aspect-ratio: 4/3` expands to a 1:1 square (~90 px shift) in macOS WebKit on 404/slow load while Chromium masks the bug.
  - **Invariant**: Reserve 4:3 on a non-replaced wrapper `<span class="md-img-frame">` (`frontend/src/markdown/render.ts`) scoped under `.transcript-blocks .md`, fill with `width: 100%; height: 100%; aspect-ratio: auto` on `> img[data-md-img]`, keep `.md-img-frame` at `display: contents` outside chat so FileViewer/Artifact previews stay natural, match clicks via `closest("img[data-md-img]")`, and keep `height: auto` on `.att-media-tile img` (`app/Swarm/Web/app.css`, PR #108).

## Text selection, triple-click spillover, and `Copy | Quote` pill

- **Ghost boundary carets and WebKit triple-click spillover**: Collapsed `Range` carets accept 0-width rects on adjacent unselected lines, while WebKit triple-click extends to offset 0 of the *next* selectable paragraph, dragging intervening attribution/timestamp labels into `getClientRects()` (misplacing `#selection-reply`) and clipboard text.
  - **Invariant**: Anchor strictly via `collectSelectionLines(range)` over non-whitespace `Text` slices inside message bodies (`frontend/src/chat/selection.ts`), clip stationary multi-clicks to the clicked body while keeping intentional cross-message drags, keep all transcript chrome `user-select: none` (`app.css`), defer full measurement during pointer drags (3,000-item list perf), and pass `preserveWhitespace` to preserve code indentation through copy/quote/send (`frontend/src/chat/gestures.ts`, PR #85, #98).

## Seamless context recycle promotion

- **Swallowed optimistic bubble and full-page flash**: Hub stitches retired predecessor items as `sh~<oldID>~<id>`. Clearing the optimistic bubble before `load(newID)` finishes swallows the message, and navigating as a fresh chat wipes DOM identity.
  - **Invariant**: Promote recycled sessions in place (not only `new-*`), keep the optimistic bubble until stitched history loads, and remap `blockNodes`, `openFolds`, `openQuoteFolds`, `itemSeenBatch`, `closedThrough`, and `sendTracker` from `<id>` to `sh~<promotedFrom>~<id>` (`frontend/src/chat/reconciler.tsx`, `frontend/src/shell/chat.ts`, `app/Swarm/ChatView.swift`, PR #35).
