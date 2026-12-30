description: Read before debugging CI flakes, Playwright @gate races, sandbox timezone mismatches, Xcode/RPATH/entitlements failures, guardrails ratchets, or runner-ts test isolation.
updated: 2026-12-31

# Build, test, CI, and verification recipes

## Committed web bundles and workspace linkage

- **Stale `@agentix/protocol` link after merging protocol changes**: `hub/`, `protocol/`, and `runner-ts/` are npm workspaces. Reusing an old worktree's `node_modules` after pulling protocol schema additions can resolve `@agentix/protocol` to pre-merge types and fail with spurious `TS2339` errors (seen after PR #66/#68). Run `npm ci` at the repository root after rebasing across `protocol/` changes, or verify in a clean `git archive` checkout.
- **Built web assets are committed**: `frontend/build.mjs` compiles `frontend/src/` into `app/Swarm/Web/` and `web/`. Always run `cd frontend && npm run check && npm run build -- --check` after any frontend change; CI fails immediately on bundle drift.

## Apple builds, RPATH, and sandbox entitlements

- **XcodeGen multiplatform preset emits iOS-only `LD_RUNPATH_SEARCH_PATHS`**: With `supportedDestinations: [iOS, macOS]`, XcodeGen defaults `LD_RUNPATH_SEARCH_PATHS` to `@executable_path/Frameworks`, breaking `@rpath` resolution in native macOS `.app` bundles where frameworks live at `Contents/Frameworks` (`@executable_path/../Frameworks`). Keep explicit SDK-qualified `LD_RUNPATH_SEARCH_PATHS` for `iphone*` and `macosx*` in `app/project.yml` (PR #39), and validate unsigned Release outputs with `app/scripts/verify-rpath.py` (PR #56).
- **Sandboxed macOS file picker requires explicit read-only entitlement**: Native macOS Release builds without `com.apple.security.files.user-selected.read-only` fail to present `NSOpenPanel` (PR #64). Verify Release entitlements whenever changing `app/project.yml` or macOS signing templates.
- **Linux cannot compile `AgentixCore` Swift tests**: `swift test` fails on Linux (`no such module 'CoreGraphics'`). Local Linux verification covers `app/scripts/*` and `scripts/guardrails.mjs`; rely on the `App` GitHub Actions workflow (`core-tests`, `build (macOS)`, `build (iOS)`) or a macOS host for Swift compilation and tests.
- **Swift Testing `#expect` macro rejects mutating calls**: Writing `#expect(state.mutate() == ...)` fails Swift compilation inside `#expect` macro expansion; bind the result to a local `let` before asserting (PR #104).
- **macOS Swift compiler type-checking timeout on monolithic modifier chains (PR #199)**: Expanding `KeyboardHost.body(content:)` (`app/Swarm/Shortcuts.swift`) as one long modifier chain triggers `unable to type-check this expression in reasonable time` on macOS builds (invisible to Linux `app-lint`). Keep `KeyboardHost` split into small `-> some View` helpers (`overlayAndShortcuts`, `macMonitors`, `lifecycleObservers`, `promptsAndFocus`).

## Playwright `@gate` races and known WebKit skip bug

- **Never rely on fixed `waitForTimeout()` for layout, wheel, or rAF assertions**: Under parallel `@gate` load on macOS headless Chromium:
  - `page.setViewportSize(...)` updates `window.innerHeight` immediately while BeginMainFrame (`resize` / `ResizeObserver` / `swarm:viewport`) can lag ~220 ms (PR #86).
  - `mouse.wheel(...)` compositor scroll commits can exceed 80 ms (PR #86).
  - Staggered bubble entrance animations (`growHeight` + `.bubble-pop`) take ~535-615 ms (PR #69).
  - Headless Chromium rAF can throttle past 100-150 ms/frame, so `easeFloor`'s `<= 18px/frame` cap takes several seconds to reach `0` (PR #111, #112).
  - **Invariant**: Poll observable browser state (`getAnimations({ subtree: true })`, `scrollLeft`, `.arriving` cleared, `floorH() === 0`, >=4 post-reveal rAF samples) with bounded timeouts (2-8s) instead of fixed sleeps. Note synthetic `new Event("wheel")` leaves `deltaY === undefined` and will not trigger `readerGoesUp()` (PR #86).
- **Playwright `test-results/` concurrency collision**: Running two `npx playwright test` processes concurrently in the same checkout collides on shared `test-results/` and causes spurious trace `ENOENT` failures; run serially or isolate output dirs. Test image/scroll regressions under WebKit (`webkitPage`), since Chromium masks WebKit's replaced-element `aspect-ratio` collapse.
- **Known live test bug on `main` (`frontend/tests/streaming.spec.ts:118-120`)**: `runTableStreamTest` declares `let webkit;` and immediately calls `webkit = await webkit.launch();`, shadowing the module import and throwing `TypeError` on every run so the test silently logs `SKIPPED (no WebKit)` even when Playwright WebKit is installed. Do not treat a green `streaming.spec.ts` run as WebKit table-streaming proof until that shadow is fixed.

## `runner-ts` test isolation, sandbox timezones, and CI flakes

- **`HOME` is captured at module import time**: Runner path constants bind `process.env.HOME` on import. Without `test/setup-home.ts` via `runner-ts/vitest.config.ts` (`setupFiles`), tests write fake sessions into the invoking user's Git Wiki snapshot index and `authored.json`, or inherit `AGENTIX_STATE=r2` (PR #55). Never import runner modules before isolating `HOME` in ad-hoc scripts.
- **Sandbox `TZ` without matching `/etc/localtime` breaks `agy-idle.test.ts`**: `runner-ts/test/cli-fixture.ts` does not forward `TZ` into spawned child processes. Inside a sandbox that sets a non-UTC `TZ` without `/etc/localtime`, parent and child clocks disagree by the zone offset and 6 tests in `runner-ts/test/agy-idle.test.ts` fail against `agy-recovery.ts`'s local-time matching. Mount a matching `/etc/localtime` or run with consistent UTC.
- **Recurring CI timing flakes**: `runner-ts/test/agy-idle.test.ts` occasionally hits transient SQLite busy locks under CI contention; `runner-ts/test/agy-cutover.test.ts` flakes if a fixture writes transcript history and starts the adopted prompt in the same millisecond (backdate fixture mtimes explicitly, PR #78).
- **Branch protection `required_status_checks`**: `main` requires `hub`, `runner-ts`, and `app-lint` (legacy Python `runner` retired in PR #84). Update branch protection in lockstep if renaming CI jobs.

## Guardrails and structural lint discipline

- **Ratchets (`scripts/guardrails.mjs` / `scripts/guardrails.json`)**: Enforces zero new explicit `any` in TS, zero new Swift Objective-C runtime reflection calls (0 allowed on macOS AppKit), and a 1,000-line ceiling on TS source files under `hub/src`, `protocol/src`, `frontend/src`, and `runner-ts/src`. Split files rather than raising ceilings.
- **Avoid brittle whole-file string lints in `app/scripts/agent-state-check.js`**: Scope new structural checks to the target function body and verify each rule with a negative mutation check (PR #88).

## Repeatable pre-PR verification recipe

1. **Reproduce before fixing**: Run a targeted regression test against unmodified `main` and confirm it fails with the reported symptom before asserting green on the fix.
2. **Run every affected suite**:
   - `protocol/`: `cd protocol && npm run check`
   - `hub/`: `cd hub && npm run check && npm run build:node && npm run build:web`
   - `runner-ts/`: `cd runner-ts && npm run check && npm run build`
   - `frontend/`: `cd frontend && npm run check && npm run build -- --check && npx playwright test`
   - `app/`: `cd app && node scripts/design-lint.js && node scripts/design-lint-tests.js && node scripts/agent-state-check.js && node scripts/markdown-cases.js`
3. **Run repo-wide gates**: `node scripts/guardrails.mjs && git diff --check origin/main...HEAD`.
4. **Public-repo hygiene scan**: Grep the full diff for personal names, emails, private domains, local home paths (`/home/`, `/Users/`), hostnames, internal URLs, and key prefixes before pushing.
