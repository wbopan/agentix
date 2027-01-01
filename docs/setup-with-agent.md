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

```markdown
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
   - Antigravity: `~/.local/bin/agy`
4. Optional tools if present: `tailscale`, `cloudflared`, `xcodegen` / `xcodebuild` (macOS only)
5. Existing state: whether `~/agentix` (or the current repo) already exists, whether `~/.agentix/hub/hub.db` or `~/.config/agentix/hub` exists, and which git repositories already exist in `~/projects`.

### Phase 2: One compact interview

Report what is ready and what is missing in a short bullet summary. Then ask the user **one** grouped set of questions before installing or starting anything:
1. **Install location & identity**: Confirm clone directory (default `~/agentix`), how agents should address them (`--user`, `--name`, `--pronoun he|she|they`), and preferred reply language (`--lang en|zh`).
2. **Missing prerequisites (if any)**: Ask permission before installing missing runtimes (Node 22.13+, etc.) or prompting them to sign into an engine (`claude`, `codex login`, or `agy`).
3. **Repositories (optional)**: Ask which Git repository URLs or existing local clones they want agents to work on (they will be cloned into `~/projects/<name>` so each agent gets an isolated worktree in `~/worktrees/<agent>/<name>`).
4. **Phone access & sandbox (optional)**:
   - Remote access: keep local-only (`127.0.0.1`, default), publish privately over Tailscale (`--expose tailscale`, recommended for phones), or use a temporary Cloudflare quick tunnel (`--expose cloudflare`).
   - Engine sandbox: `direct` (default) or `auto` (macOS Seatbelt / Linux bubblewrap).
5. **Client preference**: Web client only, native macOS/iOS app build (`app/`), and/or registering this Hub as an MCP server in their existing CLI (`claude mcp add ...`).

Wait for the user's answers before running mutating commands.

### Phase 3: Install, configure, and start the single-host Hub

Execute idempotently:
1. Clone (or fast-forward pull if already cloned) `https://github.com/wbopan/agentix` into the chosen directory.
2. Start the Hub with the user's confirmed flags:
   ```bash
   cd <agentix-dir>
   ./agentix up --user <id> --name "<Name>" --pronoun <he|she|they> --lang <en|zh> [--sandbox auto] [--expose tailscale|cloudflare]
   ```
   - `./agentix up` installs workspace npm packages, builds `hub/` and `runner-ts/`, installs ACP adapters for detected engines, initializes `~/AGENTS.md`, `~/PRINCIPLES.md`, `~/MEMORY-RULES.md`, role skills, and `~/personal-wiki/`, and starts one local Node Hub process on port `41100` (use `--port` if occupied).
3. If the user named repositories, clone each into `~/projects/<repo-name>` (skip if already present), then run `./agentix up` once more so the Hub registers them in `configs/environment`.
4. If the user wants their existing Claude Code CLI connected to the board via MCP, offer to run:
   ```bash
   claude mcp add --transport http agentix <MCP URL from ./agentix status --show-token>
   ```
5. If the user wants the native macOS app built locally (macOS with Xcode + XcodeGen installed):
   ```bash
   cd <agentix-dir>/app
   xcodegen
   xcodebuild -scheme Swarm -destination 'generic/platform=macOS' CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=NO
   ```

### Phase 4: Verify live and hand off cleanly

Verify the live installation before reporting success:
1. Confirm `curl -fsS http://127.0.0.1:<port>/health` returns `agentix`.
2. Run `./agentix status` and confirm:
   - Hub status is `running`
   - At least one engine is listed without missing adapter/login warnings
   - Requested repositories appear as registered
3. Optionally offer to seed `~/personal-wiki/profile.md` with 2–3 lines about the user's role/preferences (ask before writing).
4. Give the user a crisp final handoff:
   - **Open Web client**: run `./agentix status --show-token` to view the clickable `Web` link (and QR code if `--expose` was enabled).
   - **Open Native App (Mac / iPhone / iPad)**: launch the app; on the same Mac it auto-detects the local Hub in one click, or paste the `Web` link directly into the first-run onboarding sheet to connect and launch the built-in Setup Agent.
   - **Daily commands**: `./agentix status`, `./agentix up`, `./agentix down`.

### Safety rules

- Never print raw Hub tokens, API keys, or `.env` secrets into shared logs, git commits, PRs, or external tools. Tell the user to run `./agentix status --show-token` locally if they need to inspect the token.
- Never overwrite existing user files such as `~/.claude/CLAUDE.md`, `~/.zshrc`, or existing clones in `~/projects`.
- Never expose the Hub outside `127.0.0.1` (`--host 0.0.0.0` or `--expose cloudflare`) without explicit user confirmation.
- If a prerequisite check or `./agentix up` fails, inspect `~/.agentix/logs/hub.log`, report the exact error cleanly, and stop rather than hiding failures.
```
