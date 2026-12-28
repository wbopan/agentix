description: Read before changing chat WebView rendering, WebKit Liquid Glass/squircles, scroll pinning, floor spacer, entrance animations, pagination, Markdown images/thumbnails, text selection/Reply, or recycle UI.
updated: 2026-12-28

# Frontend, WebKit chat rendering, and motion

For native iOS keyboard/dock handoff, `swapCover`, and cold-mount traps, see [ios-chat-host.md](ios-chat-host.md). For native Mac `HostContainerView` and `InlineReplyCapsule` focus traps, see [macos-appkit.md](macos-appkit.md).

## Native WebKit Liquid Glass, squircles, semantic colors, and typography (PR #173)

- **Semantic colors vs explicit elevation tokens**: `-apple-system-secondary-background` matches `-apple-system-background` on macOS, and `-apple-system-background` is `#000` on iPadOS where `Color.pageList` uses `#1e1e1e`. Keep card, bubble, and pane elevation surface tokens explicit in `app.css`/`pages.css` while binding text/chrome tokens to `-apple-system-*` under `@supports (color: -apple-system-label)`.
- **Squircle SVG fallback cannot consume semantic color keywords**: `corners.js` exits early when `CSS.supports("corner-shape", "squircle")` (macOS 27.4+, preserving outer box-shadows on cards/menus). On older WebKit / iOS 27.0 beta, standalone `data:image/svg+xml` 9-slice borders cannot resolve `-apple-system-separator`; resolve CSS variables via a hidden DOM probe (`getComputedStyle`) before baking SVGs, and re-run on `prefers-contrast: more` as well as `prefers-color-scheme: dark`.
- **High-contrast cascade, typography, and Mac window blur**: Place `@media (prefers-contrast: more)` *after* `:root`/`html[data-theme]` token blocks (including a nested `prefers-color-scheme: dark` rule for auto theme) so auto theme does not overwrite boosted hairlines. Keep `text-wrap: pretty` off fit-content chat bubbles (prevents ragged right gaps; reserve it for document/card prose), and reset `text-autospace`, `text-wrap`, and `hanging-punctuation` on code, tables, and KaTeX. Drive unfocused Mac WebKit glass dimming (`-apple-system-glass-material-subdued`) via `html[data-platform="mac"].window-blurred` (`setWindowActive` from native window/app active notifications), with an opaque `var(--card)` fallback under `prefers-reduced-transparency: reduce`.

## Scroll pinning, idle anchors, and entrance animations

- **Never anchor scroll pinning on `getBoundingClientRect()` during CSS transforms (PR #97)**: `getBoundingClientRect().top` includes `.bubble-pop`'s `translateY(14px -> 0)`, looking like layout shrink above the anchor and pulling `scrollY` up ~1 px/frame while `Math.max(trackGrew, catchup)` froze the 4 px lag. Measure untransformed position via `layoutDocTop(el)` (`.transcript-blocks` top + `el.offsetTop`) in `motion.ts`/`scroll.ts`, and advance `scrollFrame()` by `trackGrew + catchup`.
- **Refresh visible anchors after idle reader scrolls (PR #174)**: When the reader scrolls while no `scrollFrame` (`loopRaf`) is pending, updating only `pin.y = y` leaves `pin` pointing at an off-screen block so a later width/reflow resize compensates all the way back to the old anchor and jumps the viewport. Only update `pin.y = y` when `pin && loopRaf`; otherwise call `pinBlock()` (`frontend/src/chat/scroll.ts`).
- **Frame-0 bubble height jump on 120 Hz WebKit (PR #93)**: Always set `fill: "backwards"` on WAAPI `growHeight`, `morphFrom`, `reveal`, and `present`, sync-start CSS entrance classes alongside `growHeight`, clear `snapUntil` on animated arrivals, and gate `.icard-receipt` entrance strictly on live `.morph-in` so session loads never replay receipt animations.

## Responsive column parity and floor spacer white-screen invariant

- **Column-width parity & `--panel-w` default (PR #90, #92, #103)**: Keep desktop (960 px staggered), iPad (640 px centered), and Web shell `clamp(...)` formulas strictly matched across `app/Swarm/Web/{tokens,app}.css`, `web/shell.css`, and `AgentixCore/ComposerColumnLayout.swift` (0.5 pt rounding). Default `--panel-w` to the centered column width (never `0px`) and fall back when `w <= 0`, or `.pending-list`/`.live-card` collapse before the first `dock`. Remember `scroll.ts` `duration > 0` dock animation paths affect iOS multiline `.layout(animated: true)` too.
- **Prevent `floorEl` + `--dock-height` blank screens (PR #110)**: Cap `floorEl` with `maxFloorHeight()` (`min(45% * innerHeight, 45% * (innerHeight - dockCovers))`), call `preserveFloor` only on real shrinkage (`prevH - newH > 0.5`), and reclaim `easeFloor` while `working: true` via a one-shot 1.8 s timer (no idle rAF loop).

## Initial reveal, pagination, images, and inline thumbnails

- **Hide before flushing placeholder->content transitions**: Call `scroll.prepareArrive(nativeCover)` *before* `portals.flush()` to avoid a 1-frame `opacity: 1` flash; when `nativeCover: true`, skip `#root.arriving` fade so it does not double-stack over native `swapCover`.
- **Tool-heavy pagination & `TranscriptWindow` parity (PR #108)**: Hold `#root.arriving` while `isFillingOlder()` (900 ms cap; release on `!stickToBottom`), snap late sticky `loadOlder` prepends synchronously with `+800ms` `snapUntil`, and keep `AgentixCore/TranscriptWindow.swift` (`minItems = 80`, `minVisible = 12`, `maxItems = 320`) in sync with frontend visibility and `loadOlder` stepping.
- **macOS `WKWebView` 404/slow image collapse & inline `?thumb=1` previews (PR #108, #181)**: Bare `<img data-md-img>` with `aspect-ratio: 4/3` collapses to 1:1 (~90 px shift) in macOS WebKit on 404/slow load while Chromium masks it. Reserve 4:3 on `<span class="md-img-frame">` under `.transcript-blocks .md` (`display: contents` outside chat), match clicks via `closest("img[data-md-img]")`, and keep `height: auto` on `.att-media-tile img`. `markdown/render.ts` rewrites raster `/v1/fs/` inline `src` to `?thumb=1` and records the original in `data-full-src`; full-screen viewers must strip `thumb` (`MediaURLPolicy.strippingThumbQuery`) so opening an image fetches full resolution.

## Selection, triple-click spillover, and Mac Reply races

- **Ghost carets and WebKit triple-click spillover (PR #85, #98)**: Anchor via `collectSelectionLines(range)` over non-whitespace `Text` slices inside message bodies (`selection.ts`), clip stationary multi-clicks to the clicked body while preserving intentional cross-message drags, keep transcript chrome `user-select: none`, defer full measurement during pointer drags, and pass `preserveWhitespace` to preserve code indentation.
- **Mac double-click Reply survival & scroll measurement (PR #178)**: A `selectionRaf` queued on click 1 can run after click 2's `mouseup` while `doubleClickTimer` awaits a triple-click, hiding Reply. Bail out of `syncSelectionUI()` while `doubleClickTimer` is armed, cancel/suppress it on `window` `blur` (no Reply field exists yet to take focus), and on Mac when `nativeAnchor.mightBeOpen`, measure synchronously in `onNativeScroll()` instead of deferring a frame after re-pinning or Reply focus moves coordinates (`gestures.ts`).

## Seamless context recycle promotion (PR #35)

- Promote recycled sessions in place (not only `new-*`), keep the optimistic bubble until stitched `sh~<oldID>~<id>` history loads, and remap `blockNodes`, `openFolds`, `openQuoteFolds`, `itemSeenBatch`, `closedThrough`, and `sendTracker` from `<id>` to `sh~<promotedFrom>~<id>` (`reconciler.tsx`, `shell/chat.ts`, `ChatView.swift`).
