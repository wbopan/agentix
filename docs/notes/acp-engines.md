description: Read before changing ACP engine hosts, Antigravity/Claude/Codex turn queues, prompt handoff, gateway model catalogs, transcript parsing, or worktree sandboxing.
updated: 2026-12-28

# ACP engines, turn queues, and sandboxing

## Runner instance locking and host displacement

- **Custom `RUNNER_PORT` does not isolate state -> zombie runner stranding every prompt**: Starting a second runner on a different port with the same `HOME` used to take a per-port lock, enter the live state dir, adopt every running ACP host (`agyhost_event: "replaced"`), and leave the primary runner connected with dead `replaced = true` handles. Because `runPromptLoop()` returned silently on `AcpDetached`, the primary accepted HTTP 202 sends indefinitely while stranding every prompt in `pending`.
  - **Invariant**: Writable runners contend on a single `runner.lock` per state dir (`runner-ts/src/env/lock.ts`, PR #75). On unexpected `agyhost_event: "replaced"` outside shutdown, exit in place (`shutdown("replaced", false)`): save `pending.json`, detach remaining hosts without killing turns, and release the lock so the supervisor restarts cleanly (`acp/engine.ts`, `runner.ts`, PR #76).
  - **Verification**: Always pass a fresh `HOME` for isolated runner tests (`test/host-replaced.test.ts`, `test/lock.test.ts`).

## Antigravity turn lifecycle and handoff ordering

- **Unattended PTY color probes block `gh` and keep prompts open (PR #160)**: GitHub CLI 2.4.0 can send OSC 11 and a cursor position query during `gh pr view --json state` and block reading fd 1 even under `TERM=dumb` and `PAGER=cat`, holding both the prompt and recycle guard open. Check unfinished `run_command` steps and processes before treating a long prompt as stale. The host sets `NO_COLOR=1` by default for new Antigravity processes; runner handoff preserves existing engine env and any blocked commands.
- **Errored planner step during generation retries triggers false `turn_end` (PR #78)**: Antigravity writes an errored planner step on each failed attempt; while the provider retries, that step can sit at the transcript tail past the 10s quiet window. Treating it as a finished reply emits a false `turn_end`, letting the next board input enter the retrying prompt and stall when retries exhaust.
  - **Invariant**: Keep the turn open while the trailing AGY planner step is failed and its prompt is active; refresh transcript on active direct sends, hold immediate inputs durably during the retry gap (preserving delivery mode across restarts), and release them individually after completion (`store/turns-send.ts`, `store/turns.ts`).
- **Adopted prompt + immediate-send hijacking vs ordinary-queue race (PR #46, #71)**: An AGY prompt can stay open for background work after its visible reply ends. Hijacking `steer: true` sends into `s.queue` breaks AGY's immediate-send contract, whereas letting ordinary queued items bypass an active adopted prompt lets them jump ahead of in-flight work across `SIGUSR1` handoffs.
  - **Invariant**: Let `immediateAgyMessage()` bypass the queue on active adopted turns unless the trailing step is a failed generation retry; keep `invert: true` and non-steer messages queued behind active work. Reserve distinct sequential `item.base` positions when `s.inflight > 1 || store.hasAdoptedPrompt(s)` and serialize submission until each receipt is accepted (`store/turns-send.ts`, `store/turns.ts`).
- **Reverse completion on legacy hosts drops `prompt_done` (PR #46, #54)**: If an older inherited prompt finished before a newer local RPC on the same session, `prompt_done` was dropped and queued messages stalled. Reconcile inherited prompts against the same host after outstanding RPCs in both directions drain, and never cancel a stalled AGY prompt without rechecking parent and descendant SQLite DBs and deferring on SQLite contention (`acp/engine.ts`).
- **Double-counted `>60s` AGY compaction markers (`usage/info.ts`, PR #184)**: `s.stepTimes` stores `max(createdAt, completedAt)` while `agyTrajectorySteps` reads `metadata.createdAt`; merging both reads of the same SQLite DB made `dedupEventTimestamps(..., 60)` emit twin compaction markers whenever compaction lasted >60s. Filter checkpoints to `STEP_STATUS_DONE` / `STEP_STATUS_CLEARED`, prefer `step.items[0]?.ts` (`createdAt`) in `stepCompactions`, and use `trajCompacts` directly when `agyTrajectorySteps` is present rather than merging both.

## Codex transcript parsing and bounded tool JSON

- **Dynamic JS args cut off Codex replies mid-bubble (PR #135)**: Without a recorded MCP call, any dynamic field in JS arguments forces scalar fallback; the 512-char tool preview used to clip message text before escape decoding and paragraph splitting even when the receipt listed all four IDs.
  - **Invariant**: Share the same string limit for message and edit text across both parsers while keeping ordinary tool previews bounded. Leave unevaluated template expressions literal in old transcripts; never execute scripts to reconstruct them.
- **Codex messages collapse into one bubble with literal `\n\n` (PR #94)**: Decoding only double-quoted JSON strings in `jsReadString` (`runner-ts/src/text/tools.ts`) left `\n\n` and escaped backticks undecoded inside template literals and single-quoted strings, emitting 1 bubble despite multiple Hub message IDs. Decode JS escapes in one pass across all three quote styles before paragraph splitting, preserving doubled backslashes in code and unescaping Markdown backticks (`test/messaging-tools.test.ts`).
- **Premature truncation in `serializeBoundedJson` (PR #101)**: Try `strCap = limit` first, stepping down (`0.9 * limit`, `0.75 * limit`) only when total serialized length exceeds `limit` (`runner-ts/src/transcript/text.ts`).

## Claude gateway models and context window

- **Wrong model chip and 200k/1M meter on gateway slots before turn 1 (PR #50, #65)**: Gateway Claude accounts (`anthropic-gateway`) reuse `opus@<effort>` aliases. Before ACP loads (`this.models === null`), falling back to global `claudeModels` / `resolvedClaudeEngines.first` showed default Claude names and 200k/1M windows instead of the gateway's 500k cap.
  - **Invariant**: Carry `account` on `SessionSummary`, resolve `gatewayModels(account)` on new and resumed sessions (`engines/claude.ts`, `store/persist.ts`, `store/turns.ts`), default unspecified gateway windows to 500k while reporting Claude Code's effective compaction window, and pass `account` into `Meta.fallbackModels(for:account:)` (`AgentixCore/Models.swift`).

## Worktree sandboxing and Git admin protection

- **Cross-project `git worktree prune` corrupts hidden sibling worktrees (PR #79)**: Sandboxes hide sibling directories under `~/worktrees/`. Git maintenance inside a sandbox treats hidden siblings as missing and prunes `<base>/.git/worktrees/<name>`; reusing `<name>` later silently binds the old checkout to the sibling's branch and index.
  - **Invariant**: Mount every shared `<base>/.git/worktrees` read-only across all projects in both sandbox backends and reopen only the current thread's verified entry **last** in bind order (`sandbox/index.ts`, `gitAdminDirs`). Verify reverse `gitdir` pointers with `hasMismatchedRegistration()` (`home/worktrees.ts`) before reusing, inspecting, closing, or sending; fail with a workspace conflict rather than silently resetting.

## Explicit messaging and legacy transcripts

- **Never re-inject per-message `<agentix-reminder>` blocks or revive `NO_REPLY` branches (PR #61)**: Explicit messaging (`send_message` / `no_reply_needed`) is unconditional and documented upfront in MCP `instructions` and `~/AGENTS.md` (critical for lazy-loaded MCP clients). Keep `explicitStartStep > 0` guards when moving or recycling pre-cutover sessions so legacy transcripts still render cleanly (`hub/src/board/`, `store/turns-send.ts`).
