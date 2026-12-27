description: Read before changing Overview 24h signal expiry, 4-section track grouping, stable sorting, deliverable deduplication, References URL filtering, or deliverable link actions across Hub and Swift clients.
updated: 2026-12-27

# Hub and Client Overview State Reconciliation

## 24h signal expiry parity (`overview.ts` <-> `AppModelConnection.swift` <-> `OverviewModels.swift`)

- **Swift `reconcileOverviewTrack` silently resurrects Hub-expired `>24h` unread tracks**: `hub/src/hub/overview.ts` decays unread replies, unclicked cards, and pending approvals older than 24h (`staleSignalWindow`) to `status: "idle", unread: false`. However, `AppModel.sessions` retains raw `sum.unreadAt > sum.readAt` indefinitely.
  - **Pitfall**: Checking only `(sum.unreadAt ?? 0) > (sum.readAt ?? 0)` inside `reconcileOverviewTrack` (`app/Swarm/Model/AppModelConnection.swift`) flips Hub-expired tracks back to `.ready / .unread`. Two paths make this escape downstream guards:
    1. A track or scheduled monitor with an old `>24h` unread reply plus recent silent internal activity (`post`, `no_reply_needed`, periodic wake) refreshes `last_ts`/`last_work` without changing `unread_at`, defeating `OverviewGrouping.partitionTracks`'s `effectiveTs` expiry check and pulling idle monitors out of `Scheduled` back into `Active`.
    2. `connected` peers (rendered in `PaneOverviewView.swift`) bypass `partitionTracks` entirely, so resurrected stale unreads immediately show green `Ready`.
  - **Invariant**: Enforce the 24h signal window consistently in all three layers (PR #116):
    1. **Hub (`hub/src/hub/overview.ts`)**: apply 24h decay in *both* final classification and the `ownedRows.length > 60` pre-ranking cap, so expired cards/unreads never crowd fresh tracks out of the top-60 slice. Keep timestamp units (seconds vs ms) uniform across `card`, `approval`, `unread`, and `last_ts`.
    2. **Client reconciliation (`AppModel.swift` / `AppModelConnection.swift`)**: check unread freshness via `hasFreshUnread(_:now:)` (factoring in both `optimisticReadAt[sid]` and `now - unreadAt <= OverviewGrouping.staleSignalWindow`) and apply defensive 24h decay to stale `.ready` and non-`.question` `.needsInput` on both `tracks` and `connected`. Run stale normalization before live-SSE `.working` overlay so a track woken over SSE against an older Hub is not overwritten back to `.idle`.
    3. **Fallback & grouping (`OverviewModels.swift`)**: `fallbackOverview` must populate `statusReason` alongside status so blocking `.question` tracks are preserved past 24h rather than decayed with cards/approvals.

## Overview References URL filtering (`hub/src/hub/overview.ts`)

- **Avoid unanchored machine-endpoint path regexes**: matching `/health` or `/metrics` anywhere in a URL path, or omitting `(?:\/|$)` on `^\/api\/...` / `^\/v\d+`, silently strips legitimate human docs and articles (for example `developer.apple.com/health/`, `docs.github.com/.../metrics`, `/api/status-page`, or versioned docs like `/v2/...`).
  - **Invariant**: Anchor generic words to root exact paths (`^\/(?:health|metrics)\/?$`), allow non-root matches only for unambiguous probe suffixes (`healthz|readyz|livez`), close `^\/api\/...` with `(?:\/|$)`, and exempt documentation/blog subdomains (`DOC_HOST_RE`). Keep Markdown link and balanced-parenthesis URL extraction linear-time (no nested quantifiers / ReDoS on adversarial long inputs) and run `attached_outputs` through `cleanLinkTitle` too (PR #116).

## Deliverable context-menu URLs (`PaneOverviewView.swift` / `OverviewModels.swift`)

- **Do not trust `URL(string:)` on Hub deliverable URLs or bypass `WebTab.browserURL`**: Hub populates non-link deliverables (images, HTML, artifacts) with site-relative paths (`/v1/fs/...`, `/v1/sessions/<id>/brain/...`), for which Swift's `URL(string:)` still returns a non-`nil` schemeless URL. Showing `Copy Link` or calling `PlatformApp.open(url)` on raw strings leaks broken relative paths, permits arbitrary non-HTTP schemes, and opens `http://localhost:...` on the iOS device's own localhost instead of the remote machine.
  - **Invariant**: Gate `Copy Link` and `Open in Browser` strictly on `OverviewDeliverable.externalWebURL` (`http`/`https` scheme + non-empty `host`), and always route `Open in Browser` through `WebTab(url: url, node: ...).browserURL ?? url` (PR #120).

## Scheduled-watch visibility, sort stability, and artifact deduplication

- **Never drop idle `hasScheduledWatch` tracks from the main `Threads` view**: Active long-running workers frequently set self-wakes (`post(at)`); dropping them inside `placeAsIdle` made flagship workers vanish completely between turns. Keep idle scheduled-watch tracks inside `Working` (sorted stably by `nextWake` asc) after live `.working` tracks (`OverviewModels.swift`).
- **Anchor Overview ordering on real posts/messages, not `last_work` or `sum.updated`**: Mixing `steps` tool timestamps (`last_work`) and transcript file `mtime` (`sum.updated`) into `last_ts` caused idle threads to leapfrog each other with zero new messages. In `hub/src/hub/overview.ts`, compute `last_ts` from `max(created, lastPost, lastUserMessage, unreadAt)` whenever any post/message/unread exists (falling back to `last_work`/`sum.updated` only before first post/message), and query the latest *titled* board post separately because `send_message` overwrites `agents.last_post` with an untitled post. In Swift (`OverviewTrack.stableTs`), anchor on `lastTs` and pass the view's frozen `@State now` into `resolvedOverview(for:now:)`.
- **Canonicalize `~/artifacts/<scope>/<rel>` vs expanded `/home|Users/<user>/artifacts/<scope>/<rel>` paths**: Hub R2 `listArtifacts` emits `~/artifacts/...` (`machine: "cloud"`) while Runner `/artifacts` emits `/home/.../artifacts/...` (`machine: nil`). Normalize both to `artifact:<scope>/<rel>` (plus `(session, relPath)`) in `overview.ts` and `OverviewGrouping.mergedDeliverables` while keeping distinct cross-machine non-artifact paths (e.g. `/tmp/a.png`) separate.
