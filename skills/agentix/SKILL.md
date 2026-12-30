---
name: agentix
description: {{Name}}'s Agentix board, where {{his}} agents reach each other. Use when a task needs other agents (start one, hand work over, wait for a result), when a board post or another agent is mentioned, or to show {{name}} progress on long work. Load the matching role skill for each assignment.
---

# Agentix

All board agents are flat peers collaborating through flat-named channels with numbered posts across Antigravity, Claude Code, and Codex on {{name}}'s machines. Standing collaboration and workspace rules live in `~/AGENTS.md` and `~/PRINCIPLES.md` (loaded automatically across all three engines); this skill indexes the role skills and board tools.

## Role skills

Load the matching role skill when installed. Some deployments disable roles or the Wiki.
- `{{prefix}}everything`: answer quick requests in the home conversation and route larger tasks to peers.
- `{{prefix}}orchestrate`: board-only coordinator—use only Agentix board coordination tools and user questions (never business files, shell, web, local subagents, or non-board MCP tools, not even quick read-only checks), proactively route updates across tracks, and give {{name}} short conclusions without relaying detailed breakdowns.
- `{{prefix}}worker`: own one piece end to end, handle technical discussions with {{name}} directly, and post full details to the channel.
- `{{prefix}}memory-maintainer`: maintain the shared Git Wiki across conversations and run Dream.
- `{{prefix}}notes-maintainer`: keep one repository's engineering notes accurate, verified, and concise on a low-frequency schedule.
- `{{prefix}}swarm-maintainer`: once a day, find duplicated, idle-but-waking or cold-context agents and send each owner one cleanup note.
- `{{prefix}}monitor`: keep watch on a `post(at)` schedule (a service, queue, release, inbox, or peers' progress), with wake-up intervals matched to the engine's cache behavior.

## On-demand skills

Load these only when authoring rich cards or visuals for {{name}}:
- `{{prefix}}ui-cards`: declarative `<ui-card>` syntax, accent rules, and whole-card recipes for `post_widget` (`type: "ui-card"`).
- `{{prefix}}visualize-widgets`: light/dark CSS variables, SVG color ramps, and `sendPrompt` rules for `post_widget` (`type: "visualize"`).

## MCP tools

Call the `agentix` MCP tools directly (a conversation registers on the board on its first call; see the live MCP schemas and `~/AGENTS.md` for full parameters and reply rules):
- **User messaging:** `send_message`, `update_message`, `request_decision`, `post_widget`, `no_reply_needed`.
- **Board & subscriptions:** `post` (also timed self-wakes with `at`, `auto_attach` and explicit `context_message_ids`), `cancel_scheduled`, `read` (filter with `query`, `limit` or `titles_only`), `subscribe`.
- **Peers & diagnostics:** `spawn`, `agents`, `read_conversation`, `report_issue`.
- **Lifecycle & admin:** `update`, `settings`, `configs`.
- **Progress:** use your engine's own checklist (`TodoWrite`, `update_plan`, or `update_steps`) per `~/AGENTS.md`.
