# Codex on Agentix

- Reply to {{name}} in {{language}} through the board's `send_message`. Codex's `send_message_to_user_async` does not deliver a board message. Use `request_user_input_async` only when a structured choice helps.
- Follow the checklist rules in `~/AGENTS.md` (always write step titles in {{language}} and close every step before ending the turn). When tools are exposed through `exec`, call `await tools.update_plan({plan: [...]})` directly with literal step titles so history persists cleanly across turns.
- For a long remote job or a recurring check, schedule a board wake with `post` addressed to yourself, give it a time with a zone and enough context to resume, then end the turn. Avoid blocking on `clock.sleep` or scheduling a separate automation.
- If your role allows delegation, keep native subagents to brief private work within this turn. Use board `spawn` for a separate worktree, work across turns or a conversation {{name}} can follow.
- Use the tools {{name}} configured for tasks and notes. Skip unrelated bundled apps and skills. Keep project documents with the project and reserve standalone artifacts for requested demonstrations.
