# Runner on Node 22: architecture

This package is the TypeScript runner on Node 22 that replaced the retired Python runner (`runner/*.py`, ~28k lines of Python standard library).

## Goals

- One process, one event loop. The Python runner runs 24 threads guarded by 13 locks. It also talks to itself over
  HTTP: `link.py` reaches the rest of the runner through `127.0.0.1:41120` and polls it every second. Here the hub
  link calls the store directly and follows its events.
- Typed boundaries. Hub messages come from `@agentix/protocol` (`RunnerMessage`, `HubMessage`). App-facing JSON keeps
  its current shape, so the hub and the app need no change.
- Compatible on disk across restarts. The runner reads and writes `~/.local/share/agentix`, taking `runner.lock` and
  persisting `in-place-restart.json`, `pending.json`, and detached engine host sockets so an in-place restart
  resumes without losing conversations or running turns.
- Port behavior, not code. Dead code, duplicated implementations and workarounds that only exist because of Python
  threads are not ported (see "Not ported" below).

## Process model

```
runner.mjs (one Node process)
 ├─ http: node:http on 127.0.0.1:$RUNNER_PORT (default 41120) ─┐
 ├─ link: ws to <hub>/exec/<machine> ── tunnel ─────────────────┴─> api/router (in process, no loopback)
 ├─ store: sessions, turns, queues, notifications, board directory
 ├─ engines: EnginePool<key> per engine ── unix socket ──> engine host (detached, survives runner restarts)
 │                                                           └─ agy acp | claude-agent-acp | codex-acp
 └─ background tasks: shared sync, R2 state, usage, plugin checks, cost index, uplink, updater (timers, no threads)
```

- Engine hosts. Each engine process runs under a detached host (`dist/agyhost.mjs`) that holds its stdio and relays
  it to one runner over a Unix socket: the `{"agyhost": ...}` hello line, request renumbering, replay of unanswered
  engine requests, and `prompt_done` / receipt tracking. A restarted runner reconnects to and adopts surviving hosts
  (including hosts speaking the earlier protocol without `inherited_prompt_done`).
- Handover. SIGUSR1 (in-place restart) and SIGTERM (stop) work as today: go silent, close the hub socket, free the
  port, detach from every host, write `pending.json` and the in-place marker, exit. The successor takes
  `runner.lock`, binds the port and adopts the hosts. The on-demand instance still logs `handed off: exiting`, which
  `entrypoint.sh` waits for.
- Sandbox. `runner.mjs sandbox exec --backend bwrap|seatbelt -- <cmd>` replaces `python3 sandbox.py exec`, with the
  same bwrap arguments and Seatbelt profile.

## Modules

| Path | Replaces | Responsibility |
|---|---|---|
| `src/env/` | constants spread over every file | paths, `~/.config/agentix` identity (hub, key, machine), atomic JSON/text writes, log ring buffer |
| `src/overlay.ts` | `import personal` | optional deployment overlay (see below) |
| `src/text/` | `phrases.py`, `render.py`, `tools.py` | tool rows, phrases, template rendering |
| `src/acp/` | `Acp`, `AcpPool`, `ClaudePool`, `CodexPool`, `agyhost.py` | JSON-RPC client, `EnginePool<key>` with per-engine hooks, host process |
| `src/engines/agy/` | protobuf decoder, `step_items`, agy SQLite reader, agy accounts | Antigravity adapter |
| `src/engines/claude/` | `ClaudeSession`, Claude env/gateway/accounts | Claude Code adapter |
| `src/engines/codex/` | `CodexSession`, `codex_engine.py` | Codex adapter |
| `src/transcript/` | `Session` base, commentary/paging/NO_REPLY/midstream-400 | engine-neutral step model and shaping |
| `src/store/` | `Store` | sessions, send/steer/queue/cancel, models and accounts, pending, board directory, notifications, artifacts |
| `src/api/` | `Handler` | router `(request) -> response` shared by the HTTP server and the tunnel; SSE |
| `src/link/` | `link.py`, `uplink.py` | hub socket (`ws`), tunnel, board turns driven by store events, mirror |
| `src/sync/` | `shared.py`, `state.py`, `services.py` | shared settings, R2 state, container services |
| `src/usage/` | usage fetchers ×3, `Cost`, timelines, `agentuse.py` | one cached probe per engine, cost and timeline |
| `src/plugins/` | `pluginstats.py`, settings/plugins/control | plugin inventory, checks, settings |
| `src/home/` | `home.py`, `wiki.py`, `worktrees.py`, instructions | home seeding, Wiki, worktrees, standing instructions |
| `src/sandbox/` | `sandbox.py` | bwrap and Seatbelt |
| `src/cli/` | `acct_cli.py`, `headless.py` | `agentix-acct` and headless subcommands |

## Deployment overlay

Deployment-specific configuration (custom tool row formats, plugin health checks, gateway-only plugins, hub address,
marketplace, Wiki origin, Codex gateway, person, and ASR words) is loaded from an ES module at `$AGENTIX_RUNNER_OVERLAY`
exporting a plain object matching `Overlay` in `src/overlay.ts`. Nothing deployment-specific lives in this package.

## Not ported

Dead (no caller in hub, app, web, skills or the launcher): `GET /v1/health`, `GET /v1/telemetry` and
`/v1/telemetry/summary` (only reached by a hub fan-out nobody calls), `Session._is_explicit_messaging`,
`Events.since`, `ClaudePool.ready`, `ClaudePool.WORKTREE_IDLE`, `accounts.engine_family_of`, the `agentix_posts`
alias, the dead `cancel_first` branch of `drain_idle_queues`.

Legacy:
- the old `rules()` family (`rule:<name>` keys go through the instruction scanner that already covers them)
- moving a conversation to another machine or folder (only R2 restore of the same conversation is used)
- the Antigravity desktop `app` source and the multi-entry `DIRS`
- fallbacks for agyhost versions older than the current hello
- the one-off `stale_hosts` repair
- the three legacy account file shapes, migrated once into `accounts.json`
- `cost48h` once the hub reads `timeline72h`

Thread workarounds: the loopback HTTP hop and its `request_queue_size`, open-file and body-timeout tuning; the
condition-variable SSE; the `load_db`/`apply_db` split; busy-wait loops in `ensure_loaded` and host freshness; the
global spawn lock that serializes every host start behind a fixed 6 s sleep; a thread per turn, per request and per
hub message; `uplink.py` importing all of `runner.py` in a subprocess every 10 minutes.

Duplicates merged:
- Claude and Codex transcript classes share one JSONL transcript base and one subagent tailer
- the three pools become `EnginePool`
- the three usage caches become one probe
- the three account lookups become one registry
- model remembering and `model@effort` ids are shared
- one atomic write helper and one hub HTTP client replace about ten copies

## Kept on purpose

- Both messaging regimes (legacy NO_REPLY and explicit `send_message`): the hub still sends both prompt variants.
  They can be removed together with the hub side later.
- `/v1/media`, `/v1/uploads`: the runner writes these URLs into items.
- `~/durable` → `~/artifacts` path mapping: old transcripts still link there.
- The localhost HTTP listener: the headless CLI, the private deployment's health checks and tests use it.

## Verification

- `npm run check` (`tsc --noEmit && vitest run`) verifies the runner against real files, real Unix/TCP sockets, real
  sandboxes (`bwrap`/`seatbelt`), and real child processes: a fake engine speaking ACP, recorded Claude/Codex/AGY
  transcripts, R2 state recovery, `SIGUSR1` in-place restart handover, and `./agentix up|down|status`.
