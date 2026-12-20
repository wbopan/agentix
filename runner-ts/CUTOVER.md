# Cutover & Rollback Checklist (Python `runner/` -> Node 22 `runner-ts/`)

`runner-ts` supports bidirectional cutover and rollback with the legacy Python runner (`runner/runner.py`):

- **Identical on-disk state**: `~/.local/share/agentix/` (`pending.json`, `notify_state.json`, `board.json`, `organize.json`, `usage.db`, `telemetry.db`, `runner.lock`, `in-place-restart.json`) and `~/.config/agentix/` (`hub`, `runner.key`, `machine`, `sandbox`, `person`).
- **Identical engine-host socket protocol**: `dist/agyhost.mjs` and `runner/agyhost.py` speak the exact same `{"agyhost": ...}` hello, renumbering, replay, and active-prompt adoption protocol, verified in both directions (`test/engine.test.ts` and `test/cutover.test.ts`).
- **Identical single-instance lock & port**: `runner.lock` flock and port `41120` (overridable via `RUNNER_PORT`).

## 1. Pre-Cutover Verification Gates

Before switching any live machine from `runner/runner.py` to `runner-ts/dist/runner.mjs`:

1. **Build & test green**:
   ```bash
   npm ci
   node scripts/guardrails.mjs
   (cd protocol && npm run check)
   (cd hub && npm run check)
   (cd runner-ts && npm run check && npm run build)
   ```
2. **Isolated bypass smoke on a copy of `$HOME`** (never touching port `41120`):
   - Boot `RUNNER_PORT=41260 RUNNER_NO_AGY=1 python3 runner/runner.py` and `RUNNER_PORT=41261 RUNNER_NO_AGY=1 node runner-ts/dist/runner.mjs` against a read-only home copy.
   - Verify HTTP status & payload parity on `/v1/meta`, `/v1/sessions`, `/v1/board`, `/v1/instructions`, `/v1/control`, `/v1/usage`, and `/v1/plugins/overview`.
   - Node inspection uses cached quota information only. Missing or stale usage is expected.
3. **Optional deployment overlay check** (when using `$AGENTIX_RUNNER_OVERLAY`):
   - Translate any Python deployment overlay (`personal.py`) into an ESM `.mjs` module exporting `{ hub, marketplace, boardMcpConfigs, gatewayPlugins, wikiOrigin, timezone, person, plugins, toolRows }`.
   - Confirm `AGENTIX_RUNNER_OVERLAY=/path/to/overlay.mjs node runner-ts/dist/runner.mjs` logs `overlay: /path/to/overlay.mjs` on startup.

## 2. Public Repo Cutover (Launcher & CI)

When ready to switch `./agentix` to the Node 22 runner:

1. **`agentix` launcher**:
   - Build `runner-ts/dist/runner.mjs` and `runner-ts/dist/agyhost.mjs` in `build_runner()` alongside `build_hub()` when `runner-ts/src/` or `protocol/src/` is newer than `runner-ts/dist/runner.mjs`.
   - Point `RUNNER` to `runner-ts/dist/runner.mjs` (launched via `node`) instead of `runner/runner.py`.
   - Replace `python3 runner/home.py ...` with `node runner-ts/dist/runner.mjs home ...`.
   - Replace direct `runner/sandbox.py` imports in `agentix` with `node runner-ts/dist/runner.mjs sandbox ...`.
   - Keep engine-host process discovery matching both `agyhost.py` and `agyhost.mjs` during the transition window.
2. **Live handover (`SIGUSR1`)**:
   - Send `SIGUSR1` to the running Python `runner.py` process (detaches live `agyhost` sockets without killing active turns, writes `in-place-restart.json`, releases `runner.lock` and port `41120`).
   - Start `node runner-ts/dist/runner.mjs` (acquires `runner.lock`, binds `41120`, adopts live `agyhost.py` sockets, reconnects to the Hub).
   - Verify `curl -sf http://127.0.0.1:41120/v1/meta`, `curl -sf http://127.0.0.1:41120/v1/board`, and confirm existing agents stay responsive on the board.
3. **Post-cutover retirement** (separate follow-up PR after soak):
   - Remove `runner/*.py` and the `runner` Python CI job once all managed deployments have soaked on `runner-ts` with zero regressions.

## 3. Managed Deployment Cutover (External Overlay / Systemd / Launchd)

For managed hosts that wrap this repository with a deployment installer, supervisor (`keep.sh` / `systemd` / `launchd`), and process checks:

1. **Supervision & launchers**:
   - Update the daemon command (`keep.sh`, `systemd` `ExecStart`, `launchd` `ProgramArguments`) from `python3 .../runner.py` to `node .../runner-ts/dist/runner.mjs`, passing `AGENTIX_RUNNER_OVERLAY` if used.
   - Update CLI shims (`agentix-acct`, `agentix-headless`, `sandbox`) to invoke `node .../runner-ts/dist/runner.mjs <subcommand>`.
2. **Process detection & health checks**:
   - Update any `pgrep` / `pkill` / `ps` checks looking for `runner.py` to match both `runner\.py` and `runner-ts/dist/runner\.mjs` during transition (and `agyhost\.(py|mjs)` for engine hosts).
   - Update host bootstrap/rebuild scripts that invoke `runner/worktrees.py` or `runner/render.py` to use `runner-ts/dist/runner.mjs` (or wait until retirement).
3. **Cold-start validation**:
   - Replace `python3 -m py_compile runner.py` preflight checks with `node --check runner-ts/dist/runner.mjs`.

## 4. Instant Rollback Procedure

If any issue appears after cutover:

1. Send `SIGUSR1` to the running `node runner-ts/dist/runner.mjs` process (detaches live `agyhost.mjs` / `agyhost.py` hosts cleanly without killing active turns).
2. Restart `python3 runner/runner.py` (adopts both `agyhost.mjs` and `agyhost.py` sockets and resumes on `41120` with the same on-disk state files).
3. Verify `curl -sf http://127.0.0.1:41120/v1/board` and active sessions on the Hub.
