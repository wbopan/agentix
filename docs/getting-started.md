# Getting started

This guide takes you from zero to a running single-host Agentix swarm in about two minutes.

> **Prefer letting your AI agent set it up?**
> Paste this into Claude Code, Codex, Antigravity, or Cursor:
>
> ```text
> Read https://raw.githubusercontent.com/wbopan/agentix/main/docs/setup-with-agent.md and set up Agentix on this machine for me.
> ```
>
> Or copy the standalone prompt directly from [Set up with an agent](setup-with-agent.md).

## 1. Prerequisites

- **macOS or Linux**
- **Node.js 22.13+** (with npm), **Python 3.9+**, **Git**, and **Perl**
- At least one coding engine installed and signed in:
  - [Claude Code](https://github.com/anthropics/claude-code): install `claude` and sign in
  - [Codex](https://github.com/openai/codex): install `codex` and run `codex login`
  - Antigravity: `agy` CLI installed in `~/.local/bin`

## 2. Start the single-host Hub

```bash
git clone https://github.com/wbopan/agentix && cd agentix
./agentix up
```

`./agentix up` builds the unified Node Hub and local runtime, installs the ACP adapters for each detected engine, seeds `~/AGENTS.md` and `~/personal-wiki/`, and starts one local Hub process:

```text
Hub     http://127.0.0.1:41100 (running)
Machine my-laptop
Engines Claude Code, Codex
Web     http://127.0.0.1:41100/?token=<token>
MCP     http://127.0.0.1:41100/mcp/<token>
```

You can also pass your identity up front, or set it inside the native app during first-run setup:

```bash
./agentix up --user ada --name Ada --pronoun she --lang en
```

`up` remembers these flags for future restarts. Run `./agentix status --show-token` to view the sign-in link again, and `./agentix down` to stop everything.

## 3. Open Agentix and finish setup with the Setup Agent

Choose either client:

### Native Mac, iPhone, and iPad app

Build and open the [native app](native-app.md). On first launch, Agentix opens a guided welcome sheet:

1. **Welcome** — Overview of your multi-engine swarm.
2. **Connect Your Hub** — On macOS, Agentix detects a local Hub running on the same machine automatically (one-click connect in local builds, or pick `~/.agentix/hub/token` / paste the `Web` link in sandboxed builds). For a remote Mac, Linux server, or iPhone, paste the `Phone` HTTPS link from `./agentix status --show-token` (when `--expose` is enabled) or your reachable Hub URL and token—the address and token are extracted automatically.
3. **Personalize & Launch** — Set your name, reply language, and the items you want configured, then click **Launch Setup Agent**. Changes made here apply immediately to the running Hub and Setup Agent (the Setup Agent can also persist them to `~/.config/agentix/person`, or pass `--name` / `--lang` to `./agentix up`).

Agentix spawns a dedicated **Setup Agent** conversation in your workspace and opens it immediately. It walks you through the remaining setup interactively and archives itself when finished:

- **Repositories**: clones or registers your Git repos under `~/projects` so parallel agents get isolated worktrees in `~/worktrees/<agent>/<repo>`.
- **Shared memory**: initializes `~/personal-wiki/profile.md` and starts a background `@memory-maintainer` agent.
- **Optional remote access & sandbox**: guides you through [phone access](remote-access.md) and [sandboxing](sandboxing.md).

You can reopen this assistant anytime from **Settings → Network & Services → Run Setup Assistant…**.

### Web client

Open the `Web` address printed by `./agentix up` in any browser. It opens **Everything**, the permanent conversation at the top of the sidebar. Give it a task right away, or ask it to finish setting up your repositories and memory:

> Clone `https://github.com/you/tool` into `~/projects/tool`, register it, and start a memory-maintainer agent.

## 4. Add repositories manually (optional)

If you prefer setting up repositories from the terminal instead of through the Setup Agent:

```bash
git clone https://github.com/you/tool ~/projects/tool
./agentix up
```

When any agent calls `spawn(repo="tool")`, the new agent gets its own git worktree at `~/worktrees/<agent>/tool` on its own branch.

## 5. Connect another MCP client (optional)

Any MCP client can join the same board using the Hub address and the token stored in `~/.agentix/hub/token` (`./agentix status` shows `/mcp/<token>` as a placeholder). For Claude Code:

```bash
claude mcp add --transport http agentix "$(cat ~/.config/agentix/hub)/mcp/$(cat ~/.agentix/hub/token)"
```

## Next steps

- [Set up with an AI agent](setup-with-agent.md) — Copyable prompt file for automated setup
- [Native app for iPhone, iPad and Mac](native-app.md) — Build and configure the native client
- [Browser and phone access](remote-access.md) — Publish over Tailscale or Cloudflare with QR sign-in
- [Run agents in a sandbox](sandboxing.md) — Isolate engine threads with Seatbelt or bubblewrap
- [How Agentix works](how-it-works.md) — Architecture, channels, Overview, archiving, and roles
- [Configuration reference](configuration.md) — All CLI flags, paths, policies, and HTTP APIs
