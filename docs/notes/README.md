# Engineering Notes

Tacit pitfalls, falsified approaches, cross-module invariants, and verification traps across Agentix subsystems that cannot be read off the code or commit history alone. Skim the matching note before modifying an area.

| Topic | Read when touching |
| --- | --- |
| [acp-engines.md](acp-engines.md) | ACP engine hosts, lock FD adoption, Antigravity/Claude/Codex turn queues, Wiki update cursors, progress nudges, gateway model catalogs, transcript parsing, or worktree sandboxing |
| [board-and-notifications.md](board-and-notifications.md) | Board subscriptions, reconnect post scans, citations, `auto_attach` prompts, routines/webhooks, cross-thread live decisions, closed-turn guards, shared bubble splitting, unread dots, or APNs gating |
| [hub-runner.md](hub-runner.md) | Hub SQLite storage, read-only imported history, FTS5 search index, HTTP gzip/ETag parity, cold-start timeouts, relay timeouts, binary tunnel backpressure, idempotency, Node Hub/APNs, or `runner-ts` hot paths |
| [hub-overview.md](hub-overview.md) | `hub/src/hub/overview.ts`, configurable Overview expiry (`policies.overviewExpiryHours`), live decision status, persistent archive (`archived_at`), `Model/AppModelConnection.swift`, `OverviewModels.swift`, `PaneOverviewView.swift`, or Overview ranking/references |
| [frontend-webkit.md](frontend-webkit.md) | `frontend/src/chat/`, `frontend/src/markdown/`, `frontend/scripts/check-artifact.mjs`, `app/Swarm/Web/{app,corners,pages}.css`, WebKit Liquid Glass/squircles, `visualize` widget sandboxing, cited `<annotations>`, scroll pinning, animations, pagination, selection/Reply, inline thumbnails, or recycle UI |
| [ios-chat-host.md](ios-chat-host.md) | `app/Swarm/ChatView.swift`, `ChatWebHost*.swift`, `app/Swarm/WebHost/`, `IOSComposerControls.swift`, `SwarmPane.swift` (iPad top glass), or iOS keyboard/pointer/swap transitions |
| [ios-swiftui.md](ios-swiftui.md) | Shared SwiftUI/iOS UI, Liquid Glass hit targets, segmented Picker resync, iOS `InlineReplyCapsule`, Settings Form/Policies/search routing, iPhone drawer spatial push/snapshots, `TraceExplorerView`, `RemoteMediaCache`, mention picker, REST HTTP/2 pools, or iOS background presence |
| [macos-appkit.md](macos-appkit.md) | `app/Swarm/Platform/Mac/` (`MacChatWebHost.swift`, `MacComposer.swift`, `MacKeyMonitor.swift`, `MacPaneViews.swift`, `MacWindow.swift`), `CommandCenter.swift`, `VoiceAudioCapture.swift`/`VoiceSpeechGain.swift`, `InlineReplyCapsule.swift`, `ThreadsView.swift`, `PaneSafariBar.swift`, `NotificationService.appex`, or Swift 6 `NSImage` |
| [navigation-and-gestures.md](navigation-and-gestures.md) | `MacSwipeNavigation.swift`, `NavigationHistory.swift`, `MediaPreviewSheet.swift`, `MacMediaViews.swift`, `FileViewer.swift`, `Shortcuts.swift`, `frontend/src/chat/gestures.ts`, or `paneFocused` / `paneHistories` |
| [build-and-ci.md](build-and-ci.md) | CI flakes, Playwright `@gate` races, `node:test` discovery traps, sandbox timezone mismatches, Xcode/RPATH/entitlements, guardrails ratchets, or `runner-ts` test isolation |
