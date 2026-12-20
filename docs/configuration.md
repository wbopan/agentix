# Configuration reference

## `./agentix up` options

| Option | Default | Effect |
|---|---|---|
| `--port` | `41100` | Port the hub listens on. |
| `--host` | `127.0.0.1` | Address the hub listens on. Use `0.0.0.0` for the local network. |
| `--expose tailscale\|cloudflare` | off | Publish the web client over HTTPS. See [Browser and phone](remote-access.md). |
| `--sandbox auto\|bwrap\|seatbelt\|direct` | `direct` | Confine each agent. See [Sandboxing](sandboxing.md). |
| `--user` | `user` | The id agents use for you on the board. |
| `--name` | `the user` | How agents refer to you. |
| `--pronoun he\|she\|they` | `they` | Pronoun agents use for you. |
| `--lang en\|zh` | `en` | Language of replies and board notices. |

`up` remembers the person and sandbox settings, so you only pass them once. `./agentix status --show-token` prints
the sign-in token and QR code again.

## Where things live

| Path | Contents |
|---|---|
| `~/.agentix/hub` | The board's SQLite database and its sign-in token. |
| `~/.agentix/logs` | Hub and runner logs. |
| `~/.config/agentix` | This machine's name, the hub it uses, its token, and the saved person and sandbox settings. |
| `~/.local/share/agentix` | Runner state, rendered role skills and the engines' ACP adapters. |
| `~/AGENTS.md`, `~/PRINCIPLES.md`, `~/MEMORY-RULES.md` | What every agent reads. Written once, then yours to edit. |
| `~/.codex/CODEX.md`, `~/.gemini/AGENTS.md` | Engine instructions for Codex and Antigravity, respectively. |
| `~/personal-wiki` | The shared memory. |
| `~/projects/<name>` | Repositories agents can work in. |
| `~/worktrees/<agent>/<name>` | Each agent's own worktree. |

Both home installers render the [Codex](../home/.codex/CODEX.md) and [Antigravity](../home/.gemini/AGENTS.md)
templates with your name and reply language when the destination is missing. Existing guides, engine files
and symlinks take precedence. Claude Code reads the shared guides through `~/.claude/rules/` and keeps
any local `~/.claude/CLAUDE.md`. If a file or unrelated symlink occupies a required Wiki rule path,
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

During startup, the Node runner serves metadata and connects to the hub while it loads
conversation history. The session list waits for directory discovery. The runner scans
complete JSONL records past long instruction headers and stops once it finds a visible
item. It reads the full history when visibility is unclear or pending messages need
reconciliation. If a locked SQLite database prevents discovery, the runner returns
HTTP 503 with `Retry-After` for the list and retries in the background. A locked
conversation does not block reads of other conversations. Previews and sort order
can change as transcripts load. Opening a conversation loads its history immediately.
The runner sends a reset event after the initial scan and only then starts periodic mirroring.

After an OS account change, Antigravity may retain absolute paths in its conversation index.
For board conversations, the Node runner maps an inaccessible former home or its `workspace`
to the current `~/workspace`. It also recognizes an existing `~/worktrees/<agent>/<repo>`
for the same agent. The destination must be accessible and free of redirected path components.
If that destination is missing or redirected, sending fails with HTTP 409 instead of
opening the conversation in another folder. The runner leaves readable paths and the
original index unchanged.

## Node runner networking

On reconnect, the hub requests missing conversation titles and the Node runner sends
them in batches. Older hubs receive individual updates for their current sessions.
HTTP responses retain tunnel compression. The Node runner disables WebSocket frame
compression so that a backlog of title updates cannot hold up HTTP replies in the compressor.

The Node runner uses `HTTP_PROXY` for HTTP and WS, `HTTPS_PROXY` for HTTPS and WSS, and
`ALL_PROXY` as a fallback. Lowercase names take precedence. Set `NO_PROXY` to a comma-separated
list of hosts or domain suffixes to bypass the proxy, or to `*` for all connections.
The runner supports HTTP and HTTPS proxies, including credentials in the proxy URL.
It allows 20 seconds for proxy connection setup, including CONNECT and TLS negotiation.

If you open a conversation while its runner is disconnected, the transcript is read-only.
When the runner reconnects, the hub tells clients to refresh even if the conversation is idle.

The hub keeps the previous offline transcript visible until the last batch of a mirror update
commits. A failed batch leaves the previous transcript and its version intact. Both runners
send an upload ID, a batch number and the version they read from the manifest. The hub
rejects outdated batches with HTTP 409.

Older runners have no upload IDs. Run only one legacy upload at a time per machine.
New runners request `/sync/manifest` with `versioned=1`. Once a versioned runner
reads the manifest or writes a batch, the hub rejects legacy batches for that
machine, including retries of the first batch. To switch back, let the legacy
runner start a fresh sync by reading its own manifest. A legacy runner must
resend a session in full after an interrupted upload or a versioned publication,
even if the item count stayed the same. After that replacement it can send
deltas again. Versioned runners still receive the item counts for incremental sync.
