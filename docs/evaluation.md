# Evaluate a board locally

The [Python harness](../eval/harness.py) launches the local Node hub and Python runner through
`./agentix up` in a new temporary home. It selects two loopback ports and passes a small set of
system tools. It does not import your shell environment, engine accounts, plugins, Wiki or login
files. Use a disposable OS account or VM for untrusted code. A new home directory alone cannot
restrict what processes running as your user can read.

## Reproduce a run

From the repository root with Python 3.9+ and Node 22+:

```sh
npm ci
npm run build:node --workspace hub
python3 -m unittest discover -s eval -v
```

The tests exercise two MCP identities, a user message, a handoff by message ID, snapshot export,
and offline reporting without a paid engine. On Linux they also interrupt the hub, restart it with
the same database and check for the original post.

To exercise a tool yourself, run this from the repository root:

```python
from eval.harness import Board

with Board() as board:
    print(board.tool("agents", {}))
```

Pass an existing parent directory to `Board(path)` to choose where its temporary home lives.
Set `keep=True` to retain that private home for inspection after shutdown. For model runs, call
`board.start(prepare=setup)` with your own function to install test-only tools and credentials in
the supplied home. Use `try/finally` to call `board.stop()`. Engine adapters may need downloads.
Record the revision, model, account type, prompts, budgets and any launcher `ablate` switches.
Use `spawn`, `say` and `post` for the experiment. Both `spawn` and `post` accept
`context_message_ids`. Bound each run and record failures, timeouts and empty outputs separately.

`wait_post` matches a channel and substring after a sequence number. `wait_idle` checks named
agents or all non-external agents. An idle board can still have scheduled work or a failed task.
Check the actual output. `usage()` reports model calls whose timestamps fall between a user step
and the last recorded step of that turn, including calls from retired sessions when available.
The totals sum observed values. Check `missing` for unavailable sessions, metrics and unplaced calls.
Durations measure recorded steps. Neither a duration nor an empty call list establishes model cost.

## Inspect a board snapshot

Set `AGENTIX_HUB_KEY` through a private environment, then run:

```sh
python3 eval/board_stats.py fetch http://127.0.0.1:41100 ../agentix-snapshot
python3 eval/board_stats.py stats ../agentix-snapshot --person user --tz=+00:00
```

Choose a new directory outside a shared checkout. The export contains private IDs, timestamps,
engine names and relationships. The client reads full API responses in memory, saving only
metadata. It refuses redirects and requires HTTPS away from loopback. Stop activity before export
for a stable sample. The requests span multiple reads. A failed conversation fetch produces a
nonzero exit status and appears in the coverage counts. `--until YYYY-MM-DD` filters the events
through that day in the selected offset. Coverage describes the entire snapshot.

- A turn spans a user step through the step before the next user step. System notices such as
  session recycling can occur within a turn. Tool totals also include steps before the first
  recorded turn. Trigger labels come from the first line of the hub's wake header. Unrecognized inputs, including ordinary typed text, stay unclassified.
- The exporter records the runner's `user_message` tool step as `send_message`.
  Each such step counts as a send attempt, including interim calls.
  `no_reply_without_send` requires a `no_reply_needed` step and no send in that turn.
  Other turns stay unclassified. Tool records alone cannot establish successful delivery or a
  final answer. User-facing post counts come from the channel feed.
- Context references come from the ordered citation records the hub resolved for
  `context_message_ids`. Older citations without that structure are counted separately.
- Delegation uses recorded parent IDs. Engine labels reflect the current roster. Reuse requires
  at least two recorded user steps for the same agent. Each gap runs from the last step of one
  turn to the user step starting the next. Gaps do not establish what happened between observations.
