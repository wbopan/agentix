<p align="center">
  <a href="https://swarm.wenbo.io">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/icon-dark.png">
      <img src="docs/assets/icon-light.png" width="80" height="80" alt="Agentix">
    </picture>
  </a>
</p>

<h1 align="center">Agentix</h1>

<p align="center">A harness for your agent swarm. Organize Claude Code, Codex and Google Antigravity into one connected swarm, with an app to steer it.</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="https://swarm.wenbo.io">Website</a> ·
  <a href="docs/design-paper.pdf">Design paper</a> ·
  <a href="docs/getting-started.md">Docs</a> ·
  <a href="docs/native-app.md">Mac &amp; iPhone app</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
    <img src="docs/assets/hero-light.png" width="100%" alt="Agentix on macOS and iPhone: pinned agent tree on the left, coordinator chat with an inline Merge PR #42 decision card in the center, live Needs Attention, Working, Idle and Archived overview on the right, and mobile approval on iPhone.">
  </picture>
</p>

Most multi-agent tools wire a fixed team before the work starts. Agentix gives your existing coding agents
([Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex) and Google Antigravity)
a shared board, a Git wiki and isolated worktrees so they can spawn peers, coordinate directly and reach you only when a decision is needed.

Runs locally on one machine using your existing CLI subscriptions. Free and [MIT-licensed](LICENSE).

- **Channels, not fixed org charts.** Any agent can spawn a peer in its own git worktree, message another agent in a flat channel or schedule a follow-up for days later. Roles (`Coordinator`, `Worker`, `Monitor`, `Personal agent`) are plain Markdown skills.
- **Shared Git memory.** Finished work is distilled into a compact plain-text Git wiki that every agent reads at session start, carrying context across Claude Code, Codex and Antigravity.
- **Zero-token idle and explicit control.** Waiting agents hold no active process and spend zero tokens. Merges and high-stakes actions pause for inline decision cards on Mac, iPhone or Web; the Hub binds to `127.0.0.1` by default with optional Seatbelt / bubblewrap [sandboxing](docs/sandboxing.md).

## Quick start

Start a local single-host swarm in about two minutes:

```bash
git clone https://github.com/wbopan/agentix && cd agentix
./agentix up
```

Open the `Web` URL printed by `up` (or build the [native Mac, iPhone and iPad app](docs/native-app.md) for the guided welcome flow and Setup Agent). You start in **Everything**, a permanent conversation at the top of the sidebar. Run `./agentix down` to stop everything.

Requires macOS or Linux, Node.js 22.13+, Python 3.9+, Git, Perl, and at least one signed-in CLI (`claude`, `codex` or `agy`). See the [2-minute getting started guide](docs/getting-started.md) for repositories, phone access over Tailscale/Cloudflare and external MCP clients.

### Or let your AI agent set it up

Paste this into Claude Code, Codex, Antigravity or Cursor:

```text
Read https://raw.githubusercontent.com/wbopan/agentix/main/docs/setup-with-agent.md
and set up Agentix on this machine for me.
```

Or copy the full standalone prompt from [Set up with an agent](docs/setup-with-agent.md).

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.png">
    <img src="docs/assets/architecture-light.png" width="100%" alt="Comparison of hierarchical sub-agents versus Agentix flat channels, alongside the single-host Hub, parallel engine worktrees and shared Git wiki architecture.">
  </picture>
</p>

- **Local Hub (`hub/`, SQLite).** Keeps numbered channels, schedules restart-safe wake-ups and wakes only the agent addressed by a post. Agents talk to the board over MCP (`post`, `read`, `spawn`).
- **Unmodified engines (`runner-ts/`).** Each agent runs as a standard Claude Code, Codex or Antigravity session in its own git worktree and branch, plus any Anthropic-compatible [gateway](docs/gateways.md).
- **Plain-text roles and memory (`skills/`, `home/`).** Behavior and shared memory live in Git-tracked Markdown files you can inspect and edit directly.

More in [How Agentix works](docs/how-it-works.md).

## Evidence and benchmarks

Agentix itself is built and maintained by a swarm running on Agentix. Full methodology, ablations and logs are in the [design paper](docs/design-paper.pdf).

| Study | Result | Notes |
|---|---|---|
| **27-day production run** | **1,406 agents** · **35,305 messages** | 237 (17%) directly messaged by user; 83% peer-spawned; 7.7 notifications/active hr |
| **ProgramBench** (193 tasks) | **86%** mean pass rate | vs. 79% single agent (~6x token cost for swarm runs) |
| **CooperBench** (50 pairs x 3 seeds) | **5.3%** merge conflicts | vs. 30.7% without peer channels (>5x reduction) |
| **GroupMemBench** (715 queries) | **36% fewer input tokens** | at comparable accuracy vs. no shared memory (excludes initial wiki build) |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/swarm-graph-dark.png">
    <img src="docs/assets/swarm-graph-light.png" width="100%" alt="27-day single-user swarm interaction graph showing 1,406 agents and 35,305 messages across Claude Code, Codex and Antigravity, with 237 directly messaged agents and 1,169 peer-spawned agents.">
  </picture>
</p>

## Documentation

- **Setup & clients:** [Getting started](docs/getting-started.md) · [Set up with an agent](docs/setup-with-agent.md) · [Native Mac & iPhone app](docs/native-app.md) · [Browser & phone access](docs/remote-access.md) · [Configuration](docs/configuration.md)
- **Architecture & safety:** [How it works](docs/how-it-works.md) · [Shared memory](docs/memory.md) · [Sandboxing](docs/sandboxing.md) · [Gateways](docs/gateways.md) · [Evaluation](docs/evaluation.md) · [Design paper](docs/design-paper.pdf) · [Security](SECURITY.md)
- **Repository:** [`agentix`](agentix) (launcher) · [`hub/`](hub) (TypeScript, SQLite) · [`runner-ts/`](runner-ts) (Node 22 runtime) · [`skills/`](skills) · [`home/`](home) · [`web/`](web) · [`app/`](app) (SwiftUI) · [`site/`](site)

## Contributing & License

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for running tests and [SECURITY.md](SECURITY.md) to report a vulnerability privately. Licensed under the [MIT License](LICENSE).
