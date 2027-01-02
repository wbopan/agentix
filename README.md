<p align="center">
  <a href="https://swarm.wenbo.io">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/icon-dark.png">
      <img src="docs/assets/icon-light.png" width="80" height="80" alt="Agentix">
    </picture>
  </a>
</p>

<h1 align="center">Agentix</h1>

<p align="center">Organize Claude Code, Codex and Google Antigravity into one connected swarm.</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="https://swarm.wenbo.io">Website</a> ·
  <a href="docs/design-paper.pdf">Design paper</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="docs/native-app.md">Mac &amp; iPhone app</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
    <img src="docs/assets/hero-light.png" width="100%" alt="Agentix on macOS and iPhone: Schema Worker running GPT-6 in an isolated parser/schema-v2 git worktree on Mac, while the Parser Migration coordinator running Opus surfaces an inline Merge PR #42 approval card on iPhone.">
  </picture>
</p>

Most multi-agent tools wire a fixed team before the work starts. Agentix is a single-host harness that connects
[Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Google Antigravity
and any Anthropic-compatible [gateway](docs/gateways.md) through flat channels, a shared Git wiki and isolated git worktrees.

Runs locally on your own machine with your existing CLI subscriptions. Free, zero telemetry and [MIT-licensed](LICENSE).

- **Channels, not fixed org charts.** Any agent can spawn a peer in its own git worktree, post in a flat channel or schedule a follow-up for days later. Roles (`Coordinator`, `Worker`, `Monitor`, `Personal agent`) are plain Markdown skills.
- **Shared Git memory.** Finished work is distilled into a compact plain-text Git wiki that every agent reads at session start, keeping context consistent across engines.
- **Zero-token idle and human gates.** Waiting agents hold no active process and spend zero tokens. Merges and high-stakes actions pause for inline decision cards in the web client or native Mac/iPhone app.

## Quick start

Run a local swarm in about two minutes:

```bash
git clone https://github.com/wbopan/agentix && cd agentix
./agentix up
```

Open the `Web` URL printed by `up` (works immediately in any desktop or mobile browser) and start in **Everything**, the permanent conversation at the top of the sidebar. Run `./agentix down` to stop everything. The open-source SwiftUI [Mac, iPhone and iPad app](docs/native-app.md) builds from `app/` with Xcode.

Requires macOS or Linux with Node.js 22.13+, Python 3.9+, Git, Perl (used for engine state locking), and at least one signed-in CLI (`claude`, `codex` or `agy`). See the [getting started guide](docs/getting-started.md) for repositories, phone access and external MCP clients.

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
- **Unmodified engines (`runner-ts/`).** Each agent runs as a standard Claude Code, Codex or Antigravity session in its own git worktree and branch.
- **Plain-text roles and memory (`skills/`, `home/`).** Role skills and shared memory live in Git-tracked Markdown files you can inspect and edit directly. See [How Agentix works](docs/how-it-works.md).

## Security and reliability

- **Local-only by default.** The Hub listens only on `127.0.0.1` with a per-install bearer token. Remote phone access is opt-in via `--expose tailscale` (recommended) or `--expose cloudflare` ([remote access](docs/remote-access.md)).
- **Explicit sandbox boundaries.** `--sandbox auto` (macOS Seatbelt / Linux bubblewrap) isolates sibling worktrees and mounts system paths read-only, verified by process tests (`test/sandbox-worktrees.test.ts`). It does not restrict network access; use a container or VM for untrusted code ([sandboxing](docs/sandboxing.md)).
- **Restart and context safety.** Channels, schedules and SQLite state survive restarts; long idle sessions recycle cleanly into fresh context seeded from channel logs and the Git wiki.
- **Zero external telemetry.** No accounts, analytics or cloud relays. All transcripts, logs and wiki notes stay on your machine ([SECURITY.md](SECURITY.md)).

## Evidence and benchmarks

Agentix itself is built and maintained by a swarm running on Agentix. Full methodology, ablations and logs are in the [design paper](docs/design-paper.pdf) (see [Evaluation](docs/evaluation.md) to run a local test board).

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

- **Setup:** [Getting started](docs/getting-started.md) · [Agent setup prompt](docs/setup-with-agent.md) · [Native app](docs/native-app.md) · [Phone access](docs/remote-access.md) · [Configuration](docs/configuration.md)
- **Guides:** [How it works](docs/how-it-works.md) · [Memory](docs/memory.md) · [Sandboxing](docs/sandboxing.md) · [Gateways](docs/gateways.md) · [Evaluation](docs/evaluation.md) · [Design paper](docs/design-paper.pdf)
- **Code:** [`agentix`](agentix) · [`hub/`](hub) · [`runner-ts/`](runner-ts) · [`skills/`](skills) · [`home/`](home) · [`web/`](web) · [`app/`](app) · [`site/`](site)

## Contributing & License

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for running tests and [SECURITY.md](SECURITY.md) to report a vulnerability privately. Licensed under the [MIT License](LICENSE).
