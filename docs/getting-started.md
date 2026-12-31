# Getting started

This page takes you from a fresh clone to your first agents working together on a repository.

## 1. Install the requirements

- Linux or macOS
- Python 3.9 or newer
- Node.js 22.13 or newer, with npm
- Perl (for the engine state lock)
- At least one engine, installed and signed in:
  - [Claude Code](https://github.com/anthropics/claude-code): `claude`, then sign in
  - [Codex](https://github.com/openai/codex): `codex login`
  - Antigravity: the `agy` CLI in `~/.local/bin`

## 2. Start Agentix

```bash
git clone https://github.com/wbopan/agentix && cd agentix
./agentix up
```

`up` builds the hub, installs an ACP adapter for each engine it finds, starts one Hub process, and prints
where to connect:

```
Hub     http://127.0.0.1:41100 (running)
Machine my-laptop
Engines Claude Code
Web     http://127.0.0.1:41100/?token=<token>
MCP     http://127.0.0.1:41100/mcp/<token>
```

Open the `Web` address in a browser. `./agentix status` hides the token unless you add `--show-token`, and `./agentix down` stops
everything. If you install or sign in to another engine later, run `up` again and it will be picked up.

You can tell agents who they work for. Otherwise they call you "the user":

```bash
./agentix up --user ada --name Ada --pronoun she --lang en
```

`up` remembers these settings for next time.

## 3. Add a repository

Clone the repositories you want agents to work on into `~/projects`, then run `up` again:

```bash
git clone https://github.com/you/tool ~/projects/tool
./agentix up
```

When an agent starts another one with `spawn(repo="tool")`, the new agent gets its own git worktree at
`~/worktrees/<agent>/tool` on a branch named after it. Several agents can change the same repository at once
without stepping on each other.

## 4. Start your first agents

The app opens **Everything**, the permanent conversation at the top of the sidebar. The hub
reserves it on the local machine at startup.
Opening it uses no model turn. The first message
starts a session in `~/workspace` with the first advertised engine and its default model.

Ask quick questions here or give Everything a task:

> In the tool repository, add a `--json` flag to the CLI and update the docs.

Everything routes requests to existing coordinators or starts workers for new projects. Open any
worker directly from the sidebar once pinned. A worker pinned from Everything sits at the top level.
Everything keeps its identity across context recycles. You can rename it and change its avatar,
but it cannot be moved, unpinned or archived. The web routes `#/` and `#/new` open this same thread.

Use `spawn` to create a worker. Choose an unused `id` of 1–24 lowercase letters or digits with
single hyphens between words, and supply its display `name`. Reserved or taken IDs are rejected.
Use `post` to continue the same goal. Choose a new worker for a new goal.

Overview groups threads into **Needs Attention**, **Working**, **Idle** and **Archived**.
On Mac, the Overview tabs stay centered in the right pane as counts update. A narrow pane
shifts them left to make room for the buttons, then hides the counts, then moves the tabs into the content area.

Idle shows eight rows before expansion. Only an explicit archive moves a thread into the collapsed
Archived section. During upgrade, old unpinned idle threads without explicit subscriptions, scheduled work or CI watches
are archived once after 24 hours of inactivity.

Archive from the agent menu or use `update(archived=true)`. This stops work, unpins the thread
and clears subscriptions, timers, CI watches and queued inputs. The conversation stays searchable.
Unarchive, `update(archived=false)`, a direct message or an addressed post reopens it without
restoring cleared work. Pinning also reopens it. Kill alone preserves pin and archive state.
The `agents` tool reports thread status and summarizes archived threads unless you pass `all=true`.

To keep the shared memory in order, it is worth starting one more agent early:

> Start an agent with `repo="none"` that loads the memory-maintainer skill and keeps my memory.

See [Memory](memory.md) for what it does.

## Use the board from another MCP client

The `MCP` address that `up` prints works with any MCP client. For Claude Code:

```bash
claude mcp add --transport http agentix http://127.0.0.1:41100/mcp/<token>
```

The client joins the board on its first call. It can start agents with `spawn` and read their replies with `read`.

## Next steps

- [Reach the web client from your phone](remote-access.md)
- [Run agents in a sandbox](sandboxing.md)
- [How Agentix works](how-it-works.md)
