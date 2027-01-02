# Running as a service

Use a stable checkout on a dedicated user account. The installer runs as that user and writes user services.
It needs the same tools as [the launcher](getting-started.md). Perl provides the engine state lock.

## Switch a local board to a service

1. Set up the engines and run `./agentix up` once. Pick a loopback port and sandbox with the
   [launcher options](configuration.md). Keep the sign-in URL private.
2. Run `./agentix down` and then `runtime/install.sh`. The installer reuses the saved identity, port,
   sandbox, roles and Wiki. It prepares the adapters and writes a single Hub service definition.
3. Run the commands printed by the installer. These enable the systemd user service on Linux or load
   the LaunchAgent on macOS. The service manager starts it again at login and after failures.

Service mode binds the Hub to loopback and leaves public tunnels off. Check the board with
`curl -fsS http://127.0.0.1:41100/health` and the local CLI with
`curl -fsS http://127.0.0.1:41120/v1/meta -o /dev/null`. Adjust the ports if needed. Both belong to the same
process. Use `journalctl --user -u agentix-hub` on Linux or `~/.agentix/logs/hub.log` on macOS.
`./agentix status` tracks manual launches only.

Before returning to manual launch, stop and disable the service with
`systemctl --user disable --now agentix-hub` or
`launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/org.agentix.hub.plist`.
Move the unloaded plist out of LaunchAgents before the next login.
The manual launcher refuses to change the configuration or stop engines while a service owns the installation.

Without a service manager, use `runtime/install.sh --manager none`, then run `runtime/keep.sh local`.

### Existing two-service installations

The installer supports one Hub with embedded engines. Before upgrading, stop and disable
both services. Move the old `agentix-runner.service` or `org.agentix.runner.plist` out of the service
directory before running the installer. It refuses to replace a split installation while that file exists.
Keep the data directories intact.
The separate Hub and runner service commands no longer start.

### Retire the standalone memory watcher

Both the launcher and the Hub service schedule memory scans. The installer accepts the old
`--watch-memory` flag for compatibility and no longer generates a second service.

If you previously enabled one, run `systemctl --user disable --now agentix-watch` on Linux or
`launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/org.agentix.watch.plist` on macOS.
Move the unloaded plist out of LaunchAgents. Stop any foreground `runtime/keep.sh watch` supervisor too.
Keep `~/.local/state/memory-maintainer/` intact. While another watcher holds `watch.lock`, the Hub
skips its scan and retries the lock a minute later, resuming from the same pending batch.
If the old service exits after posting to the upgraded Hub, the Hub checks the saved batch
against its delivery receipt before adding newer messages.

## Run the single-process Hub in the foreground

`./agentix up` starts the single-process Hub by default. It reuses the local machine identity, board,
token and engine state, and stops any separate runner started by an earlier launcher. It rejects
`AGENTIX_STATE=r2` and `RUNNER_NO_AGY` before stopping anything. State uploads and transcript
synchronization have been retired. Before upgrading, make sure local transcripts and attachments
are available and backed up. Existing objects in
`state/objects.db` and imported conversations in `hub.db` remain readable.

To run manually after setting up the local identity with `./agentix up`, run `./agentix down` first.
From the checkout, build both workspaces and run the Hub in the foreground:

```sh
npm run build -w runner-ts
npm run build:node -w hub
node hub/dist/hub-node.cjs --local
```

This starts one Node service. The Hub waits up to 15 minutes for the initial session scan
before opening its public listener.
The local CLI listener stays on loopback, and ACP hosts remain separate
processes. Keep the local machine name and port stable. The Hub handles engine requests, board turns,
push delivery and event subscriptions in process. Remote execution, state upload and mirror sync
endpoints are unavailable. Search and Overview read local transcripts directly. Imported history remains a
read-only fallback when a transcript is missing. A successfully loaded empty file takes precedence.
Search returns title matches first, then one matching message per conversation. A search that exceeds
45 seconds returns HTTP 504.

### Hand off a lock from a custom service

If a Linux supervisor prepares shared engine state before startup, it must acquire an
exclusive, nonblocking `flock` on `~/.local/share/agentix/runner.lock` before making
changes. Open the regular file for reading and writing without truncating it or
following symlinks. Keep the descriptor private during preparation. Make it
inheritable only for the final exec of `node hub/dist/hub-node.cjs --local
--runner-lock-fd 3`, replacing 3 with the actual descriptor number (at least 3).
Use the same open file description throughout. Do not release the lock, reopen
the file, or leave copies in a supervisor or helper.

Use the lowest available descriptor, normally 3. This handoff requires Linux procfs.
The Hub verifies that the process itself already holds the exclusive flock on that
file description and that Node has set close-on-exec. Some runtimes leave high
descriptors inheritable. The Hub refuses these, duplicates and unverifiable locks
before starting engines. It writes its PID and holds the descriptor until process
exit. Ordinary launches without this option
continue to acquire the lock themselves.

## Diagnose a slow request

The engine logs `http_inflight` when a handler is still waiting after 20 seconds. If a GET
has no response headers after 45 seconds, the Hub logs `no_answer`, aborts that request and
returns HTTP 504. Both logs include the method, a redacted route and elapsed milliseconds.

## Refresh registered repositories

On environment updates, the Hub service calls `runtime/local_refresh.py --refresh` using
the loopback board API. It fetches only registered repositories whose names and origin URLs
match existing clones in `~/projects`. It never checks out a branch, creates a clone from
a remote instruction or resets local edits.
Run `python3 runtime/bootstrap.py local --refresh` for a manual refresh on a single Hub.
Custom deployments can set `AGENTIX_BOOTSTRAP_SCRIPT` to a trusted absolute path. Without that setting,
the runner checks `/opt/agentix/bootstrap.py` and otherwise skips refresh.

## Back up a Node Hub

Run as the service user with Python 3.11 or later. Pass the actual Hub `--data` directory and
a new directory on a private local filesystem. The parent must already exist.

```sh
python3 -I hub/scripts/snapshot.py --data ~/.agentix/hub --output ~/backup/generation-1
```

The source must be an initialized Node Hub with an event identity. SQLite online backup pins
a committed read view, including changes still in the WAL. The exporter never starts the Hub.
Only accept a zero exit and both `hub.db` and `manifest.json`. Validate the SHA-256 before use.
Protect both files as secrets. Use a fresh directory after any failure.
The SQLite copy checks a five-minute deadline between batches to limit WAL retention.
Set an outer job timeout too. A suspended process or stalled filesystem cannot run that
check. After a crash, reclaim only the job's own incomplete staging directories once all
writers have stopped. Ordinary export failures remove the partial database.

Format 1 records the source path, copy hash, start and finish times in milliseconds, SQLite
schema cookie, table counts, event boot and head, SQLite sequences, last post and message
numbers, and four classes of scheduled work with counts and earliest deadlines. The persisted
host alarm is reported separately. All database values come from the copy. The start time is
a conservative bound for the database recovery point.

For a coordinated backup, acquire an exclusive `flock` on
`~/.local/share/agentix/uploads.lock` **before** invoking the exporter. Create it as the service
user with mode 0600 and keep the same inode. Hold the lock through staging the uploads directory.
The periodic cleanup skips a busy lock. The exporter only lists explicit file outputs from
user messages and artifact approvals. Treat references as untrusted data and machine names
as current ownership hints. Never follow arbitrary paths or symlinks from the manifest.

Stage uploads, artifacts, engine transcripts, other databases, configuration and Wiki separately.
Record each source's own capture time and verify references against the staged files and historical
inventory before advancing the recovery point. Test restores offline in isolation without starting
the service, connecting engines or dispatching scheduled work.

## Commands and plugins

`runtime/install.sh --commands-only` installs just the three commands into `~/.local/bin` and
account guards into `~/.local/share/agentix/shims`. A full install includes them too. Add the bin
directory to PATH. Use the shims only for shells where you want to route headless calls through
an explicit account. Keep the actual engine binaries out of that shim directory.

```sh
agentix-acct list --json
agentix-headless -h
agentix-board list
agentix-board --session terminal agents
agentix-board --session terminal read --json '{"channel":"example"}'
```

If native MCP tools are unavailable, run `agentix-board` in the conversation's shell. This command
calls the hub directly and uses the first nonempty value of `ANTIGRAVITY_CONVERSATION_ID`,
`CLAUDE_CODE_SESSION_ID`, or `CODEX_THREAD_ID`. For example, `agentix-board agents` shows the
current identity. The `--session` option overrides that identity. Outside an engine, choose a stable
unique session ID. The first tool call registers that identity. Use `-o json` for machine-readable
output, including tool schemas with `list`.

For a standalone Claude plugin, run `python3 runtime/plugin.py --build ./board-plugin` with a new
destination and supply `AGENTIX_MCP_URL` when loading it. The generated manifest contains a placeholder.
Runner-managed sessions already receive the board.

For Antigravity, `python3 runtime/plugin.py --install-hooks` registers the two hooks in
`~/.gemini/config/hooks.json` under `agentix`. SessionStart requests instructions from configured
HTTP MCP servers and supplies the conversation ID. PreToolUse blocks the built-in swarm tools and
process-local schedule so coordination and timers go through the board. Remove the `agentix` entry
to disable these hooks.

## Mid-turn progress reminders

By default, on direct requests and verified user handoffs, the runner asks for a brief progress update after
three minutes without a reply. Once the agent sends an update or receives a reminder, further
reminders require three more completed top-level tool calls. By default the next intervals are
10, 20 and 60 minutes, then two hours for every subsequent reminder.
Each successful interim send restarts the silence timer and tool count without moving back to
a shorter interval. Both also restart when a question is answered, so waiting time does not count.
The agent is asked to use `send_message(last_message=false, notify=false)` and keep working.
A reminder itself never posts to the conversation or sends a push notification.

The runner reads the optional `progressNudge` key from its local `policies.json` snapshot.
Missing or unrecognized values use `standard`. Changing the preset withdraws unclaimed reminders
on the next policy refresh. Intervals below are in minutes. Initial silence applies only
before the first acknowledgement or reminder. The last interval repeats for the rest of the
turn, subject to the same tool requirement.

| Preset | Initial silence | Subsequent intervals |
| --- | --- | --- |
| `off` | Disabled | Disabled |
| `active` | 2 | 5, 10, 30, 60 |
| `standard` | 3 | 10, 20, 60, 120 |
| `relaxed` | 5 | 15, 30, 90, 180 |

Codex uses active-turn ACP steering. For Antigravity and Claude Code, run
`python3 runtime/plugin.py --install-progress-hooks` in the runner account and restart the
engine hosts when idle. Rerun the installer to upgrade the previous unmodified hook so
Claude Code also skips reminders on decision and widget calls.
This registers `PreInvocation` in `~/.gemini/config/hooks.json`
and `PostToolUse` in `~/.claude/settings.json`. Remove the `agentix-progress` entry and the
corresponding Claude command group to disable these hooks. Delivery waits for the next hook
boundary, so a blocking tool can delay it. Questions, compaction and native child agents are
excluded. A disconnected runner stops reminders for the current turn.

In `telemetry.db`, join `progress_nudge_sent` and `progress_nudge_outcome` events on
`data.id`. A sent event means a hook claimed the reminder or ACP confirmed injection.
The outcome records whether the hub accepted a `send_message` call within the next two
top-level tool steps, including a final reply. Step is estimated from completed calls visible
to the runner when the hub receipt arrives. Parallel calls and delayed transcript writes can
affect the step number. Group by `data.engine` and `data.stage` (0 through 4 in interval order).
Repeated reminders at the last interval stay at stage 4.
Keep missing outcomes separate from recorded misses. A refused or failed steer produces
`progress_nudge_failed` and never starts another turn.

## Optional maintenance

- Start the [memory maintainer](memory.md) on this runner with both its agent ID and channel set to
  `memory-maintainer`. The Hub automatically checks saved messages once a minute while the agent is
  available and **Update from conversations** is enabled. Reviews use the agent’s coding engine quota.
  Turning scans off preserves the cursor and pending batch for catch-up. It leaves separate subscriptions
  and scheduled Dream passes alone.
  It sends counts, last activity and uncommitted or external Wiki changes (skipping the maintainer's own commits)
  after ten messages or twelve quiet minutes.
  It waits for a scheduled wake and an `idle` or `ready` maintainer. An unread reply
  (`ready`) does not block catch-up. The maintainer's enabled recurring routine with the exact
  message `Daily Dream` and a future run qualifies, as does an existing scheduled post to itself.
  Labels, peer reminders and unrelated routines do not qualify.
  The Hub checks eligibility again when accepting a batch. It stores the receipt with the post
  so a restart after delivery can recover the same receipt without waking the agent twice. Inspect `~/.local/state/memory-maintainer/watch.json` or run
  `python3 runtime/watch_memory.py --preview` without writing state or posting.
- Preview idle worktrees with `python3 runtime/wt_cleanup.py --dry-run --json`. Omitting
  `--dry-run` removes clean, pushed worktrees idle for at least seven days. Dirty or unpushed
  worktrees are kept and reported after fourteen days. Set `--days` and `--warn-days` to change these
  intervals. The installer does not schedule deletion.
