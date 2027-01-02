description: Read before changing macOS trackpad swipe navigation, PDFView/scroll edge gating, sheet media previews, FileViewer reuse, pinned/unpinned agent click routing, member-header Find menus, pane focus, or iPadOS drag interactions.
updated: 2027-01-02

# Navigation History, Trackpad Swipes, and Pane Focus

## AppKit trackpad swipe mechanics (`MacSwipeNavigation.swift`)

- **Do not swallow scroll events in a local `NSEvent` monitor while `trackSwipeEvent` is active**: once `event.trackSwipeEvent(...)` enters `.tracking`, `NSEvent.addLocalMonitorForEvents` must pass scroll events through instead of returning `nil`, or it starves `trackSwipeEvent`'s tracking loop. AppKit's sign convention is `+1` = Back, `-1` = Forward (PR #119).
- **`PDFView` zoom and `NSScrollView` bounds coordinate traps**:
  - `PDFView` zooms via `pdfView.scaleFactor` (`> scaleFactorForSizeToFit * 1.02`), NOT `NSScrollView.magnification` (which remains `1.0`). Checking only `scroll.magnification > 1.02` misses zoomed PDFs and lets edge panning trigger back/forward navigation.
  - Comparing `scroll.contentView.bounds` directly against `doc.bounds` mixes clip-view and document-view coordinate spaces under zoom or non-zero origin; always compare `scroll.documentVisibleRect` against `doc.bounds` (PR #119).
- **Async WebKit DOM-probe timing, momentum suppression, and modal gating**:
  - Start the 45ms DOM horizontal-scroll probe timeout from `.began` / first `.changed`, NEVER `.mayBegin` (resting two fingers on the trackpad >45ms before swiping would immediately expire the probe on the first motion frame).
  - Never suppress post-swipe momentum with a short fixed timer (e.g. 200ms -- macOS flick momentum lasts 0.5-1.0s); gate on `event.momentumPhase == .ended || .cancelled` (or a new `.began`/`.mayBegin`) with a ~1.5s safety cap.
  - Gate parent-window swipes on `MacWindows.frontmostModal(for: window) == nil` so SwiftUI `.popover` overlays (e.g. `IconPicker`) block background navigation.
- **Swipe-forward vs chat swipe-to-quote (`ChatWebHost.swift` <-> `frontend/src/chat/gestures.ts`)**:
  - When `MacSwipeNavigation` claims a left-swipe for Forward history on a chat view, call `SwarmWebView.resetTrackpadGesture()` sending `'cancel'` (`swipeEnd(false)`), NOT `'rest'` (which triggers `swipeEnd(true)` and commits a quote if an early sub-threshold frame `(-0.5, 0)` reached `SwarmWebView`).
  - In `.undecided`, block `accumX < 0` (not `accumX < -0.5`) and yield immediately once `webProbe` resolves `canScrollRight: true` so horizontal code blocks/tables are never eaten (PR #119).

## SwiftUI <-> AppKit view lifecycle traps

- **Never put `.id(index)` on a macOS swipe container whose overlay attaches to `hostView.superview`**: in macOS SwiftUI, an `NSViewRepresentable`'s `superview` is the persistent sheet `NSHostingView`. Committing a page turn at `phase == .ended` (before `trackSwipeEvent` emits `isComplete == true`) with `.id(index)` destroys the old `NSView` and swipe tracker mid-animation (`[weak self]` becomes `nil`), stranding the overlay visibly on `NSHostingView` forever, leaking an `NSView` per swipe, and wiping momentum suppression.
  - **Invariant**: Reuse `ZoomableImageView` / `MacMediaSwipeHost` across indices (no `.id(index)` on macOS), strongly capture the overlay in `trackSwipeEvent`'s completion handler, call `removeFromSuperview()` in `hide()`, and clean up in `dismantleNSView` / `viewWillMove(toWindow: nil)` / `deinit` (`MediaPreviewSheet.swift`, `MacMediaViews.swift`, `MacSwipeNavigation.swift`, PR #119).
- **Inner `viewDidMoveToWindow()` can fire before outer `.macWindow { MacWindows.bind(...) }`**: looking up `MacWindows.swipeController(for: window)` directly in an inner `AnchorView.viewDidMoveToWindow()` silently drops anchor registration on cold launch (and SwiftUI may not re-run `updateNSView` if inputs are constant). Queue weak anchor registrations by `ObjectIdentifier(window)` and attach them in `MacWindows.bind` (clearing on `handleWillClose`, PR #119).
- **`SwarmPane` mounts `FileViewerView` without `.id(ref)`**: switching directly from a `.zip` archive member to an image/PDF/media/QuickLook tab skips `onDisappear` and `documentBody.wireController()`, leaving stale `activeMember` and `nav.activeFileBack` / `activeFileBackTitle`. Always reset them in `.onChange(of: fileIdentityKey, initial: true)` as well as `onDisappear`, and key `controller?.reset(for:)` on `fileIdentityKey` (`path|machine|forceSource`) so `#L` anchor jumps do not wipe callbacks (`app/Swarm/FileViewer.swift`, PR #96, #119).

## Pane focus, agent click routing, and compact (`!split`) navigation history

- **Pinned vs unpinned agent click routing & column focus handoff (`SwarmApp.swift`, `ChatView.swift`, `Shortcuts.swift`, `FileViewer.swift`, `ArtifactPaneView.swift`, `AgentDetail/ContextAndTriggersPanel.swift`, PR #261)**:
  - Selecting a pinned agent (including folded children) opens its main chat and restores its saved right pane; unpinned and archived agents open in the right pane or compact drawer (preserving explicit `Open in Main` and history restoration).
  - Resign the previous chat's first responder on column switch, gate `ChatView.task` auto-focus on `handlesCommands`, and do not let `Shortcuts.swift` unconditionally reset focus on main-chat change (else keyboard shortcuts keep firing in the old column). Capture and call the owning window's `nav` directly when dismissing Agent Detail sheets instead of posting a global notification, track `lastMainChat` independently of Back/Forward history direction, and route both `FileViewer` and `ArtifactPaneView` through `nav.open`.
- **Do not clear `nav.paneFocused` unconditionally in `ChatView.onDisappear`**: navigating back inside the right pane (member chat -> Overview) destroys the member `ChatView` while the right pane stays open, causing an immediate `Cmd+]` Forward to jump the main column. Only clear `paneFocused` when `!nav.isRightPaneVisible` (PR #119).
- **Maintain `paneHistories` in `!split` (iPhone / iPad compact) right drawers**: skipping `recordPaneHistory` when `!split` leaves compact right drawers with empty history so `Cmd+]` after `Cmd+[` falls through to `goForwardMain`, silently switching the underlying main chat. Keep `paneHistories` synced in fallback branches of `goBackPane` too (PR #119).
- **Member-chat headers must keep Find menu wiring (`ChatHeader.swift`, `PaneSafariBar.swift`, `MembersView.swift`, PR #279)**: Once `Find in Chat` lives in the header menu instead of sidebar rows (`AgentMenu.swift` hides it when `inChat == false`), right-pane and compact-drawer member chats have no `ChatView` More toolbar—leaving touch users without Find if `ChatHeader` disables its menu by default or callers omit `onFind`/tap callbacks. Keep the member-header menu enabled by default and test through the actual header view (a direct `inChat: true` menu harness misses unwired views).

## iPadOS pointer and drag interactions (`MediaPreviewSheet.swift`)

- **iPadOS indirect pointer triggers `UIDragInteraction` immediately on click-drag**: unlike touch (which requires long-press), an iPad trackpad/mouse fires `UIDragInteraction` on click-and-move, hijacking panning on zoomed images.
  - **Invariant**: Keep a weak `scrollView` reference on `ZoomableImageView`'s `Coordinator` (synced in both `makeUIView` and `updateUIView`), gate `dragInteraction(_:itemsForBeginning:)` on `(scrollView?.zoomScale ?? 1) <= 1.05`, and guard `UITargetedPreview` creation (`fittedImagePreview()`) with `imageView.window != nil` (PR #120).
