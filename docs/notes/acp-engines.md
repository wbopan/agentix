description: Read before changing ACP engine hosts, Antigravity/Claude/Codex turn queues, prompt handoff, gateway model catalogs, transcript parsing, or worktree sandboxing.
updated: 2026-12-27

# ACP engines, turn queues, and sandboxing

## Runner instance locking and host displacement

- **Custom `RUNNER_PORT` does not isolate state -> zombie runner stranding every prompt**: Starting a test or secondary runner with a different port but the same `HOME` used to take a per-port lock (`runner-<port>.lock`), enter the live state directory, adopt every running ACP engine host (`agyhost_event: "replaced"`), and leave the primary runner connected to the Hub with dead `replaced = true` handles in `EnginePools`. Because `runPromptLoop()` silently returned on `AcpDetached`, the primary runner accepted HTTP 202 sends indefinitely while stranding every prompt in `pending`.
  - **Invariant**: Writable runners must contend on a single `runner.lock` per state directory (`runner-ts/src/env/lock.ts`, PR #75). When an active runner receives an unexpected `agyhost_event: "replaced"` outside shutdown, it must trigger an in-place exit (`shutdown("replaced", false)`) that saves `pending.json`, detaches remaining hosts without killing turns, and releases the lock so the supervisor restarts cleanly (`runner-ts/src/acp/engine.ts`, `runner-ts/src/runner.ts`, PR #76).
  - **Verification**: Always pass a fresh `HOME` for isolated runner tests; a custom port alone never isolates state (`runner-ts/test/host-replaced.test.ts`, `runner-ts/test/lock.test.ts`).

## Antigravity turn lifecycle and handoff ordering

- **A finished reply can leave a live command waiting for the terminal.** In an unattended PTY, GitHub CLI 2.4.0 can send OSC 11 and a cursor position query during `gh pr view --json state`, then block reading a byte from fd 1. Even `TERM=dumb` and `PAGER=cat` allow this. The command keeps the prompt and recycle guard active. Check unfinished `run_command` steps and their processes before treating a long prompt as stale.
  - The host sets `NO_COLOR=1` by default for new Antigravity processes. A runner handoff preserves the existing engine environment and any blocked commands.
- **Errored planner step during generation retries triggers false `turn_end` and stalls next input**: Antigravity writes an errored planner step on each failed generation attempt; while the provider retries, that step can sit at the tail of the transcript longer than the runner's 10s quiet window. Counting it as a finished reply emits a false `turn_end`, letting the next board input enter the retrying prompt, get acknowledged, and stall when retries exhaust.
  - **Invariant**: Keep the turn open while the latest AGY planner step is failed and its prompt is still active; refresh the transcript on active direct sends, hold immediate inputs durably during that retry gap (preserving their original delivery mode across restarts), and release them individually once the prompt completes or leaves background work (`runner-ts/src/store/turns-send.ts`, `runner-ts/src/store/turns.ts`, PR #78).
- **Adopted prompt + immediate-send hijacking vs ordinary-queue race**: An Antigravity prompt can remain open for background work after its visible reply ends. Hijacking direct `steer: true` sends (`queuedMessages: "send-immediately"`) into `s.queue` during active adopted turns violates AGY's immediate-send contract (PR #71), whereas letting ordinary queued items bypass an active adopted prompt lets them jump ahead of in-flight work across consecutive `SIGUSR1` handoffs (PR #46).
  - **Invariant**: Let `immediateAgyMessage()` bypass the queue on active adopted turns unless the trailing step is a failed generation retry, while keeping `invert: true` and non-steer messages queued behind active work. Reserve distinct sequential `item.base` positions whenever `s.inflight > 1 || store.hasAdoptedPrompt(s)` and serialize submission until each receipt is accepted before dispatching the next prompt (`runner-ts/src/store/turns-send.ts`, `runner-ts/src/store/turns.ts`, PR #46, #71).
- **Reverse completion on legacy hosts drops `prompt_done`**: Older ACP hosts only checked inherited prompt completion when the old prompt ended; if an older inherited prompt finished before a newer local RPC on the same session, `prompt_done` was dropped and queued messages stalled.
  - **Fix & boundary**: Reconcile inherited prompts against the same host after outstanding RPCs in both directions drain, and never cancel a stalled AGY prompt without rechecking parent and descendant SQLite databases and deferring on SQLite contention (`runner-ts/src/acp/engine.ts`, PR #46, #54).

## Codex transcript parsing and bounded tool JSON

- **Codex replies cut off mid-bubble**: Without a recorded MCP call, a dynamic field anywhere in the JavaScript arguments forces scalar fallback. The 512-character tool preview formerly cut off the message before escape decoding and paragraph splitting, even when the receipt listed all four IDs.
  - **Invariant**: Use the same string limit for message and edit text in both parsers. Keep ordinary tool previews bounded. Unevaluated template expressions remain literal in older transcripts. Never execute a script to reconstruct them.
- **Codex messages collapse into one bubble with literal `\n\n`**: The runner reconstructs Codex `send_message` payloads from JS `exec` source (`runner-ts/src/text/tools.ts`, `jsReadString`). Decoding only JSON-compatible double-quoted strings left `\n\n` and escaped backticks undecoded inside template literals and single-quoted strings, so `transcript/messaging.ts` emitted 1 bubble even when the Hub returned multiple message IDs.
  - **Invariant**: Decode JS escapes in a single pass across all three quote styles before paragraph splitting, preserving doubled backslashes in code samples and unescaping Markdown backticks (`runner-ts/src/text/tools.ts`, `runner-ts/test/messaging-tools.test.ts`, PR #94).
- **Premature truncation in `serializeBoundedJson`**: Starting string capping below the overall JSON byte budget clipped commands that already fit under the limit.
  - **Invariant**: Attempt `strCap = limit` on the first pass, stepping down (`0.9 * limit`, `0.75 * limit`) only when total serialized length exceeds `limit` (`runner-ts/src/transcript/text.ts`, PR #101).

## Claude gateway models and context window

- **Wrong model chip and 200k/1M meter on gateway slots before turn 1**: Gateway Claude accounts (`anthropic-gateway`) reuse `opus@<effort>` aliases. Before ACP loads on turn 1 (`this.models === null`), falling back to global `claudeModels` in runner and `resolvedClaudeEngines.first` in `Meta.fallbackModels` showed default Claude model names and inferred 200k/1M windows instead of the gateway's effective 500k cap.
  - **Invariant**: Carry `account` on `SessionSummary`, resolve `gatewayModels(account)` on both new and resumed sessions (`runner-ts/src/engines/claude.ts`, `runner-ts/src/store/persist.ts`, `runner-ts/src/store/turns.ts`), default unspecified gateway windows to 500k while reporting Claude Code's effective compaction window, and pass `account` into `Meta.fallbackModels(for:account:)` (`app/Packages/AgentixCore/Sources/AgentixCore/Models.swift`, PR #50, #65).

## Worktree sandboxing and Git admin protection

- **Cross-project `git worktree prune` corrupts hidden sibling worktrees and reuses admin IDs**: Sandboxes hide sibling directories under `~/worktrees/`. When Git maintenance runs inside one sandbox, it sees hidden sibling checkouts as missing and prunes their `<base>/.git/worktrees/<name>` registrations; if Git later reuses `<name>` for a new worktree, the old checkout silently resolves to the sibling's branch and index.
  - **Invariant**: Mount every shared `<base>/.git/worktrees` admin directory read-only across all projects in both sandbox backends and reopen only the current thread's verified entry **last** in bind order (`runner-ts/src/sandbox/index.ts`, `gitAdminDirs`). Verify the reverse `gitdir` pointer with `hasMismatchedRegistration()` (`runner-ts/src/home/worktrees.ts`) before reusing, inspecting, closing, or sending to a worktree; fail with a workspace conflict rather than silently resetting or re-checking out (PR #79).

## Explicit messaging and legacy transcripts

- **Never re-inject per-message `<agentix-reminder>` blocks or revive `NO_REPLY` branches**: Explicit messaging (`send_message` / `no_reply_needed`) is unconditional and documented upfront in MCP `instructions` and `~/AGENTS.md` (important for lazy-loaded MCP clients). Keep `explicitStartStep > 0` guards when moving or recycling pre-cutover sessions so legacy transcript history still renders cleanly (`hub/src/board/`, `runner-ts/src/store/turns-send.ts`, PR #61).
