description: Read before debugging CI flakes, Playwright @gate races, node:test discovery traps, sandbox timezone mismatches, Xcode/RPATH/entitlements failures, guardrails ratchets, or runner-ts test isolation.
updated: 2026-12-31

# Build, test, CI, and verification recipes

## Committed web bundles and workspace linkage

- **Root `npm ci` required for `@agentix/protocol` and `zod` (PR #66, #68, #245, #249)**: `hub/`, `protocol/`, and `runner-ts/` are npm workspaces. Running `npm ci` only inside `frontend/` fails `tsc` on `../protocol/src/api.ts: Cannot find module 'zod'`, and reusing stale worktree `node_modules` after protocol schema changes causes spurious `TS2339` errors. Run `npm ci` at the repository root (or in a clean `git archive` checkout).
- **Built web assets are committed**: `frontend/build.mjs` compiles `frontend/src/` into `app/Swarm/Web/` and `web/`. Run `cd frontend && npm run check && npm run build -- --check` after any frontend change; CI fails immediately on bundle drift.

## Apple builds, RPATH, and sandbox entitlements

- **XcodeGen multiplatform preset emits iOS-only `LD_RUNPATH_SEARCH_PATHS`**: With `supportedDestinations: [iOS, macOS]`, XcodeGen defaults to `@executable_path/Frameworks`, breaking `@rpath` in macOS `.app` bundles (`Contents/Frameworks`). Keep explicit SDK-qualified `LD_RUNPATH_SEARCH_PATHS` for `iphone*` and `macosx*` in `app/project.yml` (PR #39), and validate Release outputs with `app/scripts/verify-rpath.py` (PR #56).
- **Sandboxed macOS file picker requires `com.apple.security.files.user-selected.read-only` (PR #64)**: Without it, Release builds fail to present `NSOpenPanel`. Re-verify Release entitlements whenever changing `app/project.yml` or signing templates.
- **Linux cannot compile `AgentixCore` Swift tests**: `swift test` fails on Linux (`no such module 'CoreGraphics'`). Verify locally with `app/scripts/*` and `scripts/guardrails.mjs`, and rely on the `App` GitHub Actions workflow or a macOS host for Swift compilation/tests.
- **Swift Testing `#expect` & macOS type-checker timeouts (PR #104, #199)**: Bind mutating calls to a local `let` before asserting inside `#expect(...)`. Keep `KeyboardHost.body(content:)` (`app/Swarm/Shortcuts.swift`) split into small `-> some View` helpers (`overlayAndShortcuts`, `macMonitors`, `lifecycleObservers`, `promptsAndFocus`) to avoid macOS `unable to type-check this expression in reasonable time` failures (invisible to Linux `app-lint`).

## Playwright `@gate` races, `node:test` discovery, and known WebKit skip bug

- **Never put `node:test` `*.test.mjs` files inside `frontend/tests/` (PR #243)**: Playwright's default discovery imports and runs them during both `playwright test --list` and `playwright test`, printing TAP `not ok` failures (e.g. `ERR_MODULE_NOT_FOUND` when `hub/dist` is unbuilt) while still exiting `0` in CI. Keep Node test scripts outside `frontend/tests/` (e.g. `frontend/scripts/check-artifact.test.mjs`) and invoke `npm run build:node --workspace hub && node --test ...` explicitly in `.github/workflows/ci.yml`.
- **Never rely on fixed `waitForTimeout()` for layout, wheel, or rAF assertions (PR #69, #86, #111, #112)**: Under parallel `@gate` load on headless Chromium, BeginMainFrame (`resize`/`ResizeObserver`) lags `setViewportSize` by ~220 ms, `mouse.wheel` scroll commits exceed 80 ms, bubble entrances take ~535–615 ms, and throttled rAF slows `easeFloor` (`<= 18 px/frame`) to several seconds. Poll observable browser state (`getAnimations({ subtree: true })`, `scrollLeft`, `.arriving` cleared, `floorH() === 0`, >=4 post-reveal rAF samples) with bounded timeouts (2–8 s). Note synthetic `new Event("wheel")` leaves `deltaY === undefined` and does not trigger `readerGoesUp()`.
- **Playwright `test-results/` collision & known `streaming.spec.ts` WebKit shadow**: Concurrent `npx playwright test` runs in one checkout collide on `test-results/` (`ENOENT`); run serially or isolate output dirs, and test image/scroll regressions in WebKit (`webkitPage`). On `main`, `frontend/tests/streaming.spec.ts:118-120` (`let webkit; webkit = await webkit.launch();`) shadows its import and logs `SKIPPED (no WebKit)` even when WebKit is installed—do not treat green `streaming.spec.ts` as WebKit table-streaming proof.

## `runner-ts` test isolation, sandbox timezones, and CI flakes

- **`HOME` is captured at module import time (PR #55)**: Runner path constants bind `process.env.HOME` on import. Without `test/setup-home.ts` via `runner-ts/vitest.config.ts` (`setupFiles`), tests pollute the user's Git Wiki snapshot index and `authored.json`. Never import runner modules before isolating `HOME`.
- **Sandbox `TZ` without matching `/etc/localtime` breaks `agy-idle.test.ts`**: `runner-ts/test/cli-fixture.ts` does not forward `TZ` to spawned children. Inside a sandbox with non-UTC `TZ` and missing `/etc/localtime`, parent/child clocks disagree and 6 tests in `agy-idle.test.ts` fail against `agy-recovery.ts`'s local-time matching. Mount a matching `/etc/localtime` or use UTC.
- **Recurring CI flakes & branch protection (PR #78, #84)**: `agy-idle.test.ts` occasionally hits transient SQLite busy locks under CI contention; `agy-cutover.test.ts` flakes if transcript history and the adopted prompt share a millisecond (backdate fixture mtimes explicitly). `main` branch protection requires `hub`, `runner-ts`, and `app-lint`; update in lockstep if renaming CI jobs.

## Guardrails and repeatable pre-PR verification

- **Ratchets (`scripts/guardrails.mjs` / `scripts/guardrails.json`)**: Enforces zero new explicit `any` in TS, zero new Swift Objective-C runtime reflection calls (0 allowed on macOS AppKit), and a 1,000-line ceiling on TS source files under `hub/src`, `protocol/src`, `frontend/src`, and `runner-ts/src`. Scope new rules in `app/scripts/agent-state-check.js` to target function bodies and test each with a negative mutation (PR #88).
- **Pre-PR verification recipe**:
  1. Reproduce the failure against unmodified `main` before fixing.
  2. Run every affected suite (`protocol`, `hub` + `build:node`/`build:web`, `runner-ts` + `build`, `frontend` `check`/`build -- --check`/Playwright + `node --test frontend/scripts/check-artifact.test.mjs`, `app/scripts/*`).
  3. Run `node scripts/guardrails.mjs && git diff --check origin/main...HEAD`.
  4. Scan the full diff for personal names, emails, private domains, local home paths (`/home/`, `/Users/`), hostnames, internal URLs, and key prefixes before pushing.
