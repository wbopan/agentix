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
| `~/personal-wiki` | The shared memory. |
| `~/projects/<name>` | Repositories agents can work in. |
| `~/worktrees/<agent>/<name>` | Each agent's own worktree. |

`up` never replaces a file that is already there.

## HTTP API

The hub also exposes the runner's conversations over HTTP at `/v1/sessions`, signed in with the same token
(`Authorization: Bearer <token>`). The web client and the native app are both built on it.
The hub and Node runner reject malformed JSON and incorrectly typed session fields with HTTP 400.
For example, send `{"text":"123"}` for a numeric message and `{"invert":false}` for a boolean option.

## Node runner networking

The Node runner uses `HTTP_PROXY` for HTTP and WS, `HTTPS_PROXY` for HTTPS and WSS, and
`ALL_PROXY` as a fallback. Lowercase names take precedence. Set `NO_PROXY` to a comma-separated
list of hosts or domain suffixes to bypass the proxy, or to `*` for all connections.
The runner supports HTTP and HTTPS proxies, including credentials in the proxy URL.
It allows 20 seconds for proxy connection setup, including CONNECT and TLS negotiation.

The hub keeps the previous offline transcript visible until the last batch of a mirror update
commits. A failed batch leaves the previous transcript and its version intact. Both runners
send an upload ID, a batch number and the version they read from the manifest. The hub
rejects outdated batches with HTTP 409.

Older runners have no upload IDs. Run only one legacy upload at a time per machine.
Reading a new manifest during a legacy upload interrupts that upload and requests a
complete replacement on the next sync. The hub rejects late legacy batches even if
a newer runner publishes in the meantime. Only a complete legacy upload restores
incremental uploads for that client.
