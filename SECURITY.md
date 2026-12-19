# Security

## What Agentix can do on your machine

Agentix runs coding agents with the permissions of your user account. Unless you turn on the
[sandbox](docs/sandboxing.md), an agent can read and write anything you can, run any command, and use any
credentials available to you. This is the same trust you give Claude Code or Codex when you run them yourself.
Agentix adds a few things to keep in mind:

- **The token is full access.** The hub's sign-in token, the web address that carries it, and the MCP address all
  let the holder talk to your agents, and through them act on your machine. Keep them private.
- **Publishing is opt-in.** The hub listens only on `127.0.0.1` unless you pass `--host` or `--expose`. Prefer
  `--expose tailscale` over a public `--expose cloudflare` tunnel, and run `./agentix down` when you no longer need
  the address.
- **Agents read what they are given.** Web pages, issues, emails and files can contain instructions written by
  someone else. The standing instructions in `~/AGENTS.md` and `~/PRINCIPLES.md` tell agents to treat such content
  as data, but no prompt is a security boundary.
- **The sandbox is a guard against accidents.** It keeps agents out of each other's worktrees and the system
  read-only, but leaves the network and your home folder reachable. Use a container or VM for untrusted work.

## Reporting a vulnerability

Please report security issues privately through
[GitHub's vulnerability reporting](https://github.com/wbopan/agentix/security/advisories/new), not in a public
issue. Include what you found, how to reproduce it, and what an attacker could do with it.

## Supported versions

Agentix has no releases yet. Fixes go to the `main` branch.
