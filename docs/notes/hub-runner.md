description: Read before changing Hub SQLite/DO storage, mirror uplink sync, send/recycle idempotency, self-hosted Node Hub/APNs, or runner-ts CPU/heap hot paths.
updated: 2026-12-27

# Hub storage, mirror sync, and runner-ts hot paths

For Overview 24h expiry reconciliation, References URL filtering, and deliverable URLs, see [hub-overview.md](hub-overview.md).

## Subscription rollback

- Builds predating batched chat delivery only read `subscriptions.since`. Rolling back directly can replay previously delivered replies and expose internal posts to automatic followers. Keep the batch-aware delivery code when rolling back unrelated changes. Advancing the old cursor to the newest reply can skip intervening posts.

## Mirror uplink concurrency and SQLite write amplification

- **Falsified fallback: re-fetching manifest on `session-delta` 404 clobbers concurrent writes**: When `POST /sync/session-delta` returns 404 (e.g. rolling back to an older Hub), fetching the latest server version and retrying `POST /sync/session` with it overwrites concurrent updates from another writer.
  - **Invariant**: Preserve the original `base_version` on 404 fallback so `POST /sync/session` (`first: true`) fails fast with HTTP 409 if another writer advanced the session (`runner-ts/src/link/uplink.ts`, `runner-ts/test/link-tunnel.test.ts`, PR #66).
- **Mirror and DO amplification traps**:
  - Filter transient `live: true` streaming items before uplink; mirroring ephemeral `live<seq>` items forces a `first: true` full-session rewrite every flush (`runner-ts/src/link/uplink.ts`, PR #66).
  - Use `removed_ids` on `SyncSession` for deletions, keep the direct single-batch fast path in `Mirror.writeBatch()` (skipping `mirror_stage` copy+delete), and maintain `sessions.item_count` so `/sync/manifest` never full-scans `items` (`hub/src/mirror.ts`, PR #66).
  - Keep `Cloud` in `hub/src/cloud.ts` as an inert export (no `FALLBACK_MS`, no `renewActivityTimeout()`) so existing Wrangler configs can run `deleted_classes: ["Cloud"]` cleanly (PR #66).

## Client send/recycle idempotency and schema parity

- **Background suspension retries duplicate sends and recycles**: A mobile client suspended during a slow send or 8s cold recycle wakes hours later to `URLError.timedOut` and replays the POST against the retired session ID.
  - **Invariant**: `withClientSendIdempotency` (`hub/src/hub/idempotency.ts`, `hub/src/hub/sessions.ts`, PR #73) persists committed 2xx rows in `client_sends` (pruned >7d at most hourly; zero DB touches when `client_msg_id` is absent) and coalesces in-flight duplicates via `Hub.clientSendInFlight`. Strip `client_msg_id` on internal `redirectToActive` recursion to prevent self-deadlock, and never cache non-2xx responses.
- **Two P1 idempotency traps caught in review (PR #73)**:
  1. Never upgrade an `unconfirmed` recycle to 200 merely because the session is now `retired`: an unrelated request B may have triggered that recycle while A's payload was dropped. Replay `unconfirmed` without a credential tied to A.
  2. Return HTTP **409** (non-retryable), not 502, for unconfirmed recycles without `client_msg_id`; legacy clients automatically retry 502 (`SendRetry.swift`) and double-create sessions.
- **Cross-host schema parity**: Every new Hub SQLite table must be registered in `SCHEMA`, `migrate(sql)`, and `hub/src/export.ts` (`tables`) so Cloudflare DO export and `hub/scripts/import-hub.cjs` stay aligned (PR #68, #73).

## Self-hosted Node Hub, APNs, and migration freeze

- **APNs requires HTTP/2 ALPN (`h2`)**: Node `fetch` defaults to HTTP/1.1, which Apple APNs rejects; inject the reusable `node:http2` transport in `hub/src/node-apns.ts` while keeping 410/400 token cleanup and 403 JWT refresh (`hub/src/node.ts`, PR #68).
- **Long-lived sockets and WAL shutdown**: Keep `requestTimeout = 0`, `keepAliveTimeout = 65_000`, `headersTimeout = 70_000`, SQLite WAL + `busy_timeout = 5000`, startup alarm restoration from `min(at)` in `later`, and `SIGTERM`/`SIGINT` sending WS `1001 Going Away` before `PRAGMA wal_checkpoint(TRUNCATE)` (`hub/src/node.ts`, PR #68).
- **Migration freeze/rollback**: Rolling back a frozen DO migration requires a build containing `PAUSED` recovery logic; never roll back directly to an older build that ignores the freeze flag. WS clients receiving `1001 Migration` stop writing immediately, though TCP close callbacks can take >6s (PR #68).

## Runner reconnects, discovery, and event-stream sizing

- **Reconnect storms & upgrade order**: Disable WebSocket per-message deflate on the Node runner (HTTP bodies keep negotiated deflate) and batch missing briefs (up to 128). When shipping batch handshake changes, upgrade Hub before Runner so the Hub accepts batched frames (`runner-ts/src/link/`, PR #45).
- **Streaming discovery without poisoning mirrors**: Stream JSONL discovery past long instruction headers without full reads (`runner-ts/src/engines/`, PR #43, #44). Discovery hints must never advance transcript offsets or authorize offline mirror writes; a locked SQLite DB must preserve the prior mirror.
- **No full-directory broadcasts or startup reset loops**: Emit deduplicated `state` events for edits and small `list` invalidations for membership changes, never full session directories (PR #52). Emit at most one reset when a previously ready engine exits, not on repeated startup failures (PR #52). On offline mirror reads, set one durable per-machine flag and emit a single numbered reset when that runner reconnects so idle read-only chats unlock (`hub/src/hub/`, PR #49).

## Runner-ts steady-state heap and CPU traps

- **Drop `_use` payloads & raw JSON diff maps (~1.19 GB RSS cut, PR #82)**:
  - Never retain raw tool inputs/results in `step.items[0]._use` after completion (~865 MB across 58k tools); save JSONL byte offsets in `toolLocs` and seek on demand in `fullItem()` (`runner-ts/src/engines/{jsonl,claude,codex}-session.ts`). Store 16-char SHA-256 `slimDigest` hashes instead of raw JSON strings in `dbSlimSnap`/`snapshot`.
  - **Equal-length atomic JSONL rewrite trap**: Seeking by cached offset returns the wrong tool if a file is atomically replaced at identical length. Invalidate indexes on non-append rewrites, verify `call_id`/payload identity on seek, and record uncompressed offsets for `.jsonl.zst` `web_search_call` items without `callId` (PR #82).
- **SQLite `SQLITE_BUSY` vs missing schema**: In `runner-ts/src/engines/codex-rollout.ts` (`loadSubagentsByParent`), treating busy locks as empty and advancing `subDbStamp` permanently hides Codex subagents until the DB changes. Only swallow `isMissingSchema()`; propagate busy errors without committing `subDbStamp` (PR #82).
- **Negative caches, `EACCES`, and async slices**: Bypass 10s `dbPath` negative caches on direct `GET` and `runUplink` (only backoff background polls, PR #82). In `runner-ts/src/store/artifacts.ts`, key scan caches on `boardNames` object identity across `await inSlices` (PR #82). In `store/catalog.ts` and `artifacts.ts`, treat only `ENOENT` as empty; fall back to direct `stat` on `EACCES` (PR #83).
- **Idle syscall storms & mutable `Set` caches (PR #83)**: Never call `hostAcpSync()` or `acp.alive()` (`process.kill(pid, 0)`) per idle session; check `typeof acp?.activePrompts?.[sid] === "number"` first (`store/{hosts,catalog,board}.ts`). Key `NotificationManager.latestStepCache` on serialized `retriedSteps` contents (`retriedKey`) and replace the `Set` + bump `stepsVer` on mutation, never `Set` reference identity (`store/{notifications,turns}.ts`).
