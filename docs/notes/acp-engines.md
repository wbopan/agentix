description: Read before changing ACP engine hosts, Antigravity/Claude/Codex turn queues, prompt handoff, gateway model catalogs, transcript parsing, or worktree sandboxing.
updated: 2026-12-29

# ACP engines, turn queues, and sandboxing

## Runner instance locking and host displacement

- **Custom `RUNNER_PORT` does not isolate state (PR #75, #76)**: A second runner sharing `HOME` used to take a per-port lock, adopt every ACP host (`agyhost_event: "replaced"`), and leave the primary silently stranding HTTP 202 sends on `AcpDetached`. Writable runners must contend on one `runner.lock` per state dir (`env/lock.ts`); on unexpected `"replaced"` outside shutdown, call `shutdown("replaced", false)` (save `pending.json`, detach hosts without killing turns, release lock) so the supervisor restarts cleanly (`acp/engine.ts`, `runner.ts`). Always pass a fresh `HOME` in isolated tests (`test/host-replaced.test.ts`, `test/lock.test.ts`).

## Antigravity turn lifecycle and handoff ordering

- **Unattended PTY color probes block `gh` (PR #160)**: GitHub CLI 2.4.0 sends OSC 11 / cursor-position queries on `gh pr view --json state` and blocks fd 1 even under `TERM=dumb` and `PAGER=cat`, holding prompts and the recycle guard open. Inspect unfinished `run_command` steps/processes before marking a prompt stale. The host defaults `NO_COLOR=1` for new AGY processes; handoff preserves existing env and blocked commands.
- **Errored planner step during retries emits false `turn_end` (PR #78)**: Failed AGY generation attempts leave an errored planner step at the transcript tail past the 10s quiet window; closing the turn lets new board input enter the retrying prompt and stall. Keep the turn open while the trailing planner step is failed and its prompt is active; refresh transcript on active direct sends, hold immediate inputs durably across restarts, and release them one by one after completion (`store/turns-send.ts`, `store/turns.ts`).
- **Adopted prompt + immediate-send vs queue race (PR #46, #71)**: An AGY prompt can stay open for background work after its visible reply. Let `immediateAgyMessage()` bypass `s.queue` on active adopted turns unless the trailing step is a failed retry; keep `invert: true` and non-steer inputs queued behind active work. Reserve distinct sequential `item.base` positions when `s.inflight > 1 || store.hasAdoptedPrompt(s)` and serialize submission until each receipt is accepted (`store/turns-send.ts`, `store/turns.ts`).
- **Reverse completion on legacy hosts drops `prompt_done` (PR #46, #54)**: Reconcile inherited prompts against the same host after outstanding RPCs in both directions drain, and never cancel a stalled AGY prompt without rechecking parent and descendant SQLite DBs and deferring on SQLite contention (`acp/engine.ts`).
- **Double-counted `>60s` AGY compaction markers (`usage/info.ts`, PR #184)**: `s.stepTimes` stores `max(createdAt, completedAt)` while `agyTrajectorySteps` reads `metadata.createdAt`; merging both reads made `dedupEventTimestamps(..., 60)` emit twin markers for `>60s` compactions. Filter checkpoints to `STEP_STATUS_DONE` / `STEP_STATUS_CLEARED`, prefer `step.items[0]?.ts` (`createdAt`) in `stepCompactions`, and use `trajCompacts` directly when `agyTrajectorySteps` is present.

## Codex transcript parsing and bounded tool JSON

- **Keep Codex live ACP plans out of transcript items (PR #187)**: Injecting an evaluated plan as a synthetic `LIVE_STREAM_ORD - 1` tool item (`codex-live-plan`) pinned it above later rollout actions and returned HTTP 404 on detail fetches. Expose prompt-scoped plans off `chatItems()` via `Session.livePlanItem()`, pass them with history to `checklistProgress(history, livePlan)`, replace the plan object reference only on real step diffs (ignoring replays via `isDeepStrictEqual` so timestamps stay stable) for progress-only SSE updates, and fall back to the recorded checklist when cleared (`engines/codex-session.ts`, `transcript/session.ts`, `transcript/text.ts`).
- **Dynamic JS args & quote escapes in Codex replies (PR #94, #135)**: Without a recorded MCP call, dynamic JS args fall back to scalar parsing where the 512-char preview clipped replies; share the message/edit string limit across both parsers while bounding ordinary tool previews, and leave unevaluated template expressions literal (never execute scripts). In `jsReadString` (`text/tools.ts`), decode escapes in one pass across all three JS quote styles before paragraph splitting so `\n\n` and escaped backticks do not collapse bubbles (`test/messaging-tools.test.ts`).
- **Premature truncation in `serializeBoundedJson` (PR #101)**: Try `strCap = limit` first, stepping down (`0.9 * limit`, `0.75 * limit`) only when total serialized length exceeds `limit` (`transcript/text.ts`).

## Claude gateway models and context window

- **Wrong model chip and 200k/1M meter on gateway slots before turn 1 (PR #50, #65)**: Gateway Claude accounts (`anthropic-gateway`) reuse `opus@<effort>` aliases; before ACP loads (`this.models === null`), global fallbacks showed default Claude names/windows instead of the 500k gateway cap. Carry `account` on `SessionSummary`, resolve `gatewayModels(account)` on new and resumed sessions (`engines/claude.ts`, `store/persist.ts`, `store/turns.ts`), default unspecified gateway windows to 500k while reporting Claude Code's effective compaction window, and pass `account` into `Meta.fallbackModels(for:account:)` (`AgentixCore/Models.swift`).

## Worktree sandboxing and Git admin protection

- **Cross-project `git worktree prune` corrupts hidden sibling worktrees (PR #79)**: Sandboxes hide sibling directories under `~/worktrees/`, so Git maintenance prunes `<base>/.git/worktrees/<name>` and later reuses bind the checkout to the sibling's branch/index. Mount every shared `<base>/.git/worktrees` read-only across all projects in both sandbox backends and reopen only the current thread's verified entry **last** (`sandbox/index.ts`, `gitAdminDirs`). Verify reverse `gitdir` pointers with `hasMismatchedRegistration()` (`home/worktrees.ts`) before reusing, inspecting, closing, or sending; fail with a conflict instead of silently resetting.

## Explicit messaging and legacy transcripts

- **Never re-inject per-message `<agentix-reminder>` blocks or revive `NO_REPLY` branches (PR #61)**: Explicit messaging (`send_message` / `no_reply_needed`) is unconditional and documented upfront in MCP `instructions` and `~/AGENTS.md` (critical for lazy-loaded MCP clients). Keep `explicitStartStep > 0` guards when moving or recycling pre-cutover sessions so legacy transcripts render cleanly (`hub/src/board/`, `store/turns-send.ts`).
