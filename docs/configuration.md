# Configuration reference

## `./agentix up` options

| Option | Default | Effect |
|---|---|---|
| `--port` | `41100` | Port the hub listens on. |
| `--host` | `127.0.0.1` | Address the hub listens on. Use `0.0.0.0` for the local network. |
| `--expose tailscale\|cloudflare` | off | Publish the web client over HTTPS. See [Browser and phone](remote-access.md). |
| `--sandbox auto\|bwrap\|seatbelt\|direct` | `direct` | Confine each agent. See [Sandboxing](sandboxing.md). |
| `--user` | `user` | The id agents use for you on the board. |
| `--name` | `the user` | Display name in the app. |
| `--pronoun he\|she\|they` | `they` | Saved profile value for compatibility. |
| `--lang auto\|en\|zh\|zh-Hant\|ja\|ko\|es\|fr\|de` | `auto` | Language of replies and board notices. See [Language](#language). |

`up` remembers the person and sandbox settings, so you only pass them once. `./agentix status --show-token` prints
the sign-in token and QR code again.

## Language

Agentix speaks English (`en`), Simplified Chinese (`zh`), Traditional Chinese (`zh-Hant`), Japanese (`ja`), Korean
(`ko`), Spanish (`es`), French (`fr`) and German (`de`). Each part follows the language you already use and falls
back to English:

| Part | Follows |
|---|---|
| Replies and board notices | The language of the machine that runs the Hub: `LC_ALL`, then the macOS language list, `LC_MESSAGES` and `LANG`. Detected again on every `up`. |
| Web client | The browser's language. |
| Native app | The system's language, or the one set for Agentix in the system's settings. |

`--lang <code>`, or a language picked during first-run setup, replaces the detected one for replies, notices and the
web client, and is remembered. Setup starts on Automatic, which keeps detection on. `--lang auto` goes back to it. Installs from before detection keep the
language they saved until you pass `--lang`.

Instructions that agents read stay in English and name the language to reply in. Tool steps reported by an engine
and technical errors are shown as they arrive.

## Where things live

| Path | Contents |
|---|---|
| `~/.agentix/hub` | The board's SQLite database and its sign-in token. |
| `~/.agentix/logs` | Hub log (`hub.log`) and optional tunnel log. |
| `~/.config/agentix` | This machine's name, the hub it uses, its token, and the saved person and sandbox settings. |
| `~/.local/share/agentix` | Local session state, rendered role skills and the engines' ACP adapters. |
| `~/AGENTS.md`, `~/PRINCIPLES.md`, `~/MEMORY-RULES.md` | What every agent reads. Written once, then yours to edit. |
| `~/.claude/CLAUDE.md`, `~/.codex/CODEX.md`, `~/.gemini/AGENTS.md` | Engine instructions for Claude Code, Codex, and Antigravity, respectively. |
| `~/personal-wiki` | The shared memory. |
| `~/projects/<name>` | Repositories agents can work in. |
| `~/worktrees/<agent>/<name>` | Each agent's own worktree. |

Both home installers render the [Claude Code](../home/.claude/CLAUDE.md), [Codex](../home/.codex/CODEX.md),
and [Antigravity](../home/.gemini/AGENTS.md) templates with your reply language when the destination
is missing. Generated prompts always say “the user” and use “they”. Citations and subscriptions use your board ID.
On upgrade, only lines matching a known generated version are refreshed. Edited lines, existing Wiki pages and
unrelated symlinks are preserved. Claude Code also reads the shared
guides through `~/.claude/rules/`. If a file or unrelated symlink occupies a required Wiki rule path,
installation stops and reports the path, preserving the original. Role skills refresh on each install.

## Account commands

Run `runtime/install.sh --commands-only` to install these commands and `agentix-board` under
`~/.local/bin`. See [Running as a service](runtime.md) for the optional background services and hooks.

Use `agentix-acct list --json` to pipe the account list into another program.
Run `agentix-acct <command> --help` or `agentix-headless -h` to see the available options.
For prompts that start with a dash, use `--prompt=TEXT` or put the text after `--`.
For example, `agentix-headless --account ACCOUNT -- --help` sends the literal prompt `--help`.

## HTTP API

List conversations with `GET /v1/sessions` using the same token as the web and native apps
(`Authorization: Bearer <token>`). To start a worker, call the [spawn tool](getting-started.md).
The hub returns 405 for `POST /v1/sessions` and 404 for the retired `POST /api/agents` and
`POST /sync/agent` routes. Pinning a session without a board agent returns 404.

Runner-local session creation is still used internally. A standalone CLI conversation joins
the board on its first MCP tool call. Starting it or sending a message alone leaves it unregistered.

The hub and Node runner reject malformed JSON and incorrectly typed session fields with HTTP 400.
For example, send `{"text":"123"}` for a numeric message and `{"invert":false}` for a boolean option.

The event stream reports row edits as `state` and directory membership changes as `list`.
Fetch the current list from `/v1/sessions` on a `list` event. Engine startup failures,
including initialization and authentication errors, no longer trigger a global refresh.

The local Hub waits for initial session discovery before opening the board listener.
It fails startup if discovery is still pending after 15 minutes. The loopback CLI can serve
metadata while history loads. The session list waits for directory discovery. The runner scans
complete JSONL records past long instruction headers and stops once it finds a visible
item. It reads the full history when visibility is unclear or pending messages need
reconciliation. If a locked SQLite database prevents discovery, the runner returns
HTTP 503 with `Retry-After` for the list and retries in the background. A locked
conversation does not block reads of other conversations. Previews and sort order
can change as transcripts load. Opening a conversation loads its history immediately.

After an OS account change, Antigravity may retain absolute paths in its conversation index.
For board conversations, the Node runner maps an inaccessible former home or its `workspace`
to the current `~/workspace`. It also recognizes an existing `~/worktrees/<agent>/<repo>`
for the same agent. The destination must be accessible and free of redirected path components.
If that destination is missing or redirected, sending fails with HTTP 409 instead of
opening the conversation in another folder. The runner leaves readable paths and the
original index unchanged.

## Local runtime networking

The Hub calls the engine in process. Remote execution and file synchronization routes
return HTTP 404. Clients can subscribe to the same numbered event stream over WebSocket
or SSE at `/v1/events`. The local engine supplies missing conversation titles in batches.

The Node runner uses `HTTP_PROXY` for HTTP and WS, `HTTPS_PROXY` for HTTPS and WSS, and
`ALL_PROXY` as a fallback. Lowercase names take precedence. Set `NO_PROXY` to a comma-separated
list of hosts or domain suffixes to bypass the proxy, or to `*` for all connections.
The runner supports HTTP and HTTPS proxies, including credentials in the proxy URL.
It allows 20 seconds for proxy connection setup, including CONNECT and TLS negotiation.

## Board policies

Read `GET /v1/configs/policies` for the current overrides (`body`), shared `defaults` and
`version`. An untouched board starts at version 0 with an empty body. Replace the whole
body with `PUT /v1/configs/policies`, for example:

```json
{"version":0,"body":{"recycleIdleMinutes":90,"maxBubbles":2,"asrHotwords":["Agentix"]}}
```

The MCP `configs` tool takes the same `name`, `version` and `body`. Read the latest version
before editing. A stale version returns HTTP 409. Unknown keys and invalid values return
400 without changing the file. Remove a key to inherit its default, or send an empty
body to reset all policies. To restore an earlier version, read
`GET /v1/configs/policies/history` and write that entry's body with the **current** version.
The Hub keeps 50 earlier versions. See [the schema](../protocol/src/policies.ts) for
the accepted fields, units, ranges and default values.

The Hub applies changes to subsequent decisions and sends a fresh snapshot to the local
engine at startup and on change. The local copy at `~/.local/share/agentix/policies.json`
also serves the maintenance scripts. Existing deadlines and active turns keep their state.

- **Context and coordination.** Automatic recycling requires both idle time and token
  thresholds. Manual recycling remains available. Set `autoResumeMax` or `replyGateMax`
  to zero to disable the corresponding retry. Board wakes have at most one reply reminder.
  `maxBubbles: 1` keeps a reply together. Explicit citation choices override `autoAttach`.
  Set `progressNudge` to `off`, `active`, `standard` (default) or `relaxed` to control
  [mid-turn progress reminders](runtime.md#mid-turn-progress-reminders). The runner applies
  preset changes on its next refresh, including during a turn. Each enabled preset repeats
  its final interval while work continues, every 60 minutes for `active`, 120 for `standard`
  and 180 for `relaxed`. After the first update or reminder, each reminder requires at
  least three new completed top-level tool calls.
- **Models.** Use a model ID including its effort suffix from `GET /v1/meta` for
  `claudeDefaultModel` or `codexDefaultModel`. Availability depends on the runner and
  account. The default applies to new conversations. Antigravity retains its existing
  `defaultModel` in `/v1/settings`. Each engine's instructions and rules remain editable
  through `/v1/control` using the keys listed there.
- **Execution.** Claude and Codex modes apply on session creation or resume. In review
  modes permission requests go to the user. Enable `agyReviewPermissions` to launch new
  Antigravity hosts without skipping permissions. Existing hosts can outlive a runner
  restart. Start a fresh host before relying on a stricter policy. These modes do not
  replace the [machine sandbox](sandboxing.md).
- **Compaction.** Antigravity checks its threshold between turns. Claude receives its
  threshold at session creation or resume. Both inherit `compactTokens` unless overridden.
  Codex retains its native window unless `codexCompactTokens` is set. Codex document,
  compaction and MCP conflict settings and Claude thinking display take effect on new hosts.
  `claudeGateways` overrides only the model and window of an existing gateway slot.
  `gatewayPlugins` can narrow the deployment's plugin list.
- **Voice and notifications.** Cloud dictation uses vocabulary only when the device opts in to
  [context sharing](native-app.md#dictation-and-notifications). Custom hotwords have priority within the 100-word limit.
  Disabling `asrDynamic` excludes session and conversation context. Notification delay
  affects new replies while another conversation is open. Child notification eligibility
  also controls badge counts.
- **Maintenance.** The memory watcher reads its batch and quiet thresholds on each scan.
  `memoryWatcherEnabled` is the saved preference (default on). GET and PUT on `/v1/configs/policies`
  return a separate read-only `memoryWatcherState` outside `body`. It is `unavailable` without a local
  memory maintainer, `disabled` when switched off, `starting` until the first scan, `waiting` when
  scanning without a Daily Dream routine or self-post, or `active` when scheduled. `legacy` indicates another
  scanner held the lock and `error` a failed scan. Both retry on the next tick.
  An explicit `worktreeDays` applies to both cleanup jobs. Omitting it preserves the
  original 7-day standalone and 14-day sandbox defaults. Explicit CLI arguments take
  precedence. Disk pressure can reclaim clean pushed trees sooner. Dirty and unpushed
  worktrees remain protected. Plugin-specific check intervals override the shared interval.

## Machine settings

`GET /v1/settings` includes a `runtime` object with the configured and active sandbox,
available backends, CLI versions, gateway slots, managed service status, drive mount
status and egress guard availability. The authenticated Hub accepts a single
`POST /v1/settings` change of `{"sandbox":"auto"}` for the next runner start, or
`{"resetEgressGuard":true}` on deployments supporting a reset. Both writes are refused
on the unauthenticated local listener.

Use the versioned `environment` file for machine provisioning. Set a managed service's
`enabled` field to false to stop it on the next supervisor tick after refresh. Omission
enables the service. Drive provisioning is deployment-specific. Runner overlays can
report mount and guard state via `driveMounted()` and `egressGuardStatus()` and implement
`resetEgressGuard()`. The latter must reject on failure.
