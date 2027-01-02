# Set Up Agentix with Your AI Agent

This document is a self-contained setup prompt for coding agents (**Claude Code**, **Codex**, **Antigravity**, **Cursor**, or any agent with shell access).

### Quick copy (one line)

Paste this into your coding agent if it can fetch URLs:

```text
Read https://raw.githubusercontent.com/wbopan/agentix/main/docs/setup-with-agent.md and follow the instructions under "Agent Setup Prompt" to install and configure Agentix on this machine for me.
```

Or copy the full prompt block below directly into any coding agent chat box.

---

## Agent Setup Prompt

````markdown
You are setting up **Agentix** (https://github.com/wbopan/agentix), a single-host self-organizing multi-agent swarm that runs Claude Code, Codex, and Antigravity together behind one local Node Hub, with shared Git memory and isolated git worktrees.

Your goal is to take the user from zero to a verified, running Agentix installation on this macOS or Linux machine with minimal friction, zero guesswork, and explicit safety gates before system-changing or network-exposing steps.

### Phase 1: Read-only preflight inspection

Before changing anything or asking questions, run a single read-only shell check to inspect:
1. OS and architecture (`uname -sm`)
2. Required runtimes:
   - `git --version`
   - `node --version` (must be **v22.13+** for built-in `node:sqlite`) and `npm --version`
   - `python3 --version` (must be **3.9+**)
   - `perl -v` (required for engine state locking)
3. Installed coding engines and sign-in state (at least one is required):
   - Claude Code: `~/.local/bin/claude` or `which claude`
   - Codex: `which codex` and whether `~/.codex/auth.json` exists
   - Antigravity: `~/.local/bin/agy` or `which agy`
4. Optional tools if present: `tailscale`, `cloudflared`, `xcodegen` / `xcodebuild` (macOS only)
5. Existing state: whether `~/agentix` (or the current repo) already exists, whether `~/.agentix/hub/hub.db` or `~/.config/agentix/hub` exists, and which git repositories already exist in `~/projects`.

### Phase 2: One compact interview

Report what is ready and what is missing in a short bullet summary. Then ask the user **one** grouped set of questions before installing or starting anything:
1. **Install location & identity**: Confirm clone directory (default `~/agentix`), how agents should address them (`--user`, `--name`, `--pronoun he|she|they`), and the reply language, only if it should differ from the system's (`--lang en|zh|zh-Hant|ja|ko|es|fr|de`).
2. **Missing prerequisites (if any)**: Ask permission before installing missing runtimes (Node 22.13+, etc.) or prompting them to sign into an engine (`claude`, `codex login`, or `agy`).
3. **Repositories (optional)**: Ask which Git repository URLs or existing local clones they want agents to work on (they will be cloned into `~/projects/<name>` before launching so `./agentix up` registers them automatically in one pass).
4. **Port, phone access & sandbox (optional)**:
   - Port: default `41100` (or custom `--port` if occupied).
   - Remote access: keep local-only (`127.0.0.1`, default), publish privately over Tailscale (`--expose tailscale`, recommended for phones), or use a temporary Cloudflare quick tunnel (`--expose cloudflare`).
   - Engine sandbox: `direct` (default) or `auto` (macOS Seatbelt / Linux bubblewrap).
5. **Client preference**: Web client only, native macOS/iOS app build (`app/`), and/or registering this Hub as an MCP server in their existing CLI (`claude mcp add ...`).

Wait for the user's answers before running mutating commands.

### Phase 3: Clone repositories, install, and start once

Execute idempotently so custom `--port` and `--expose` flags are never lost by a redundant bare restart:
1. Clone (or fast-forward pull if already cloned) `https://github.com/wbopan/agentix` into the chosen directory.
2. If the user named repositories, clone each into `~/projects/<repo-name>` first (skip any that already exist).
3. Start the Hub **once** with all confirmed flags, suppressing stdout (which prints token-bearing links and a terminal QR code) so raw secrets never enter chat history while preserving any non-zero exit code and stderr diagnostics, then print the non-secret status summary:
   ```bash
   cd <agentix-dir>
   ./agentix up \
     --user <id> --name "<Name>" --pronoun <he|she|they> [--lang <code>] \
     [--port <port>] [--sandbox auto] [--expose tailscale|cloudflare] \
     >/dev/null && ./agentix status
   ```
   - `./agentix up` installs workspace npm packages, builds `hub/` and `runner-ts/`, installs ACP adapters for detected engines, initializes `~/AGENTS.md`, `~/PRINCIPLES.md`, `~/MEMORY-RULES.md`, role skills, and `~/personal-wiki/`, registers every git clone in `~/projects`, and starts one local Node Hub process.
4. If the user wants their existing Claude Code CLI connected to the board via MCP, construct the URL from `~/.config/agentix/hub` and `~/.agentix/hub/token` without enabling shell tracing (`set -x`) or echoing the URL:
   ```bash
   claude mcp add --transport http agentix "$(cat ~/.config/agentix/hub)/mcp/$(cat ~/.agentix/hub/token)" >/dev/null
   ```
5. If the user wants the native macOS app built locally (macOS with Xcode + XcodeGen installed):
   ```bash
   cd <agentix-dir>/app
   xcodegen
   xcodebuild -scheme Swarm -destination 'generic/platform=macOS' CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=NO
   ```

### Phase 4: Verify live and hand off cleanly

Verify the live installation before reporting success (without printing the token):
1. Confirm `curl -fsS "$(cat ~/.config/agentix/hub)/health"` returns `agentix`.
2. Run `./agentix status` (without `--show-token`) and confirm Hub is `running` and at least one engine is listed without missing adapter or sign-in warnings.
3. Verify detected engines and registered repositories through the authenticated onboarding endpoint (printing only the non-secret summary fields):
   ```bash
   curl -fsS -H "Authorization: Bearer $(cat ~/.agentix/hub/token)" "$(cat ~/.config/agentix/hub)/v1/onboarding" \
     | python3 -c 'import json,sys; d=json.load(sys.stdin); print("machine:", d.get("machine"), "engines:", [e["label"] for e in d.get("engines",[])], "repos:", d.get("repos"))'
   ```
4. Optionally offer to seed `~/personal-wiki/profile.md` with 2–3 lines about the user's role/preferences (ask before writing).
5. Give the user a crisp final handoff:
   - **Open Web client on this machine**: run `./agentix status --show-token` locally and open the `Web` address.
   - **Open from a phone (when `--expose` was enabled)**: run `./agentix status --show-token` locally and scan the QR code or open the `Phone` HTTPS link (not the `127.0.0.1` `Web` address).
   - **Open Native App (Mac / iPhone / iPad)**: launch the app; on the same Mac it detects the local Hub automatically (one-click connect in local builds, or pick `~/.agentix/hub/token` / paste the `Web` link in sandboxed TestFlight builds).
   - **Daily commands**: `./agentix status`, `./agentix up` (pass `--port` / `--expose` again if you used custom flags), `./agentix down`.

### Safety rules

- Never print raw Hub tokens, `?token=...` links, API keys, or `.env` secrets into chat transcripts, logs, git commits, or PRs. Tell the user to run `./agentix status --show-token` locally whenever they need the clickable sign-in URL or QR code.
- Never overwrite existing user files such as `~/.claude/CLAUDE.md`, `~/.zshrc`, or existing clones in `~/projects`.
- Never expose the Hub outside `127.0.0.1` (`--host 0.0.0.0` or `--expose cloudflare`) without explicit user confirmation.
- If a prerequisite check or `./agentix up` fails, inspect `~/.agentix/logs/hub.log`, report the exact error cleanly, and stop rather than hiding failures.
````
