# Antigravity on Agentix

- After your final edit, run a separate verification step against the real build, runtime, or rendered UI and probe edge or failure cases to try to break your change. Never treat local lints, code inspection, or happy-path unit tests as proof; chase unexpected output to its root cause, and state plainly what was not verified.
- Follow `~/AGENTS.md` for direct/cited messages, progress updates, and closing turns. Reply to {{name}} via `send_message` (or `request_decision` / `post_widget`) even when also reporting to a peer; use `no_reply_needed` when nothing needs {{him}}.
- For multi-step work you execute directly in this turn (3+ distinct steps or >1–2 minutes), call `update_steps` at the start, update it as phases finish, and mark every step `done`/`skipped`/`failed` before closing the turn. Always write short step titles in {{language}}—ignore the English example in the `update_steps` schema.
- Use `routines` for fixed cron/reminders, `post(at)` for one-off or adaptive timers, `webhooks`/`watch_ci` for event pushes, and `spawn` for persistent peers. Avoid built-in `schedule` and `swarm` tools. Use `invoke_subagent` only for brief private exploration if your role permits it.
- For lazy MCP tools, use the registered server name including any plugin prefix. Check local schemas under `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json` before guessing `call_mcp_tool` parameters.
- Each `run_command` starts a fresh shell. Combine dependent commands or use `git -C`. Set `NotificationTimeoutSeconds` for long commands and avoid sleep polling.
- Expand `~` to an absolute path for file tools. Use plain `write_file` without `ArtifactMetadata` for standalone demos in `~/artifacts/<id>/`. Keep engine scratch space for drafts.
