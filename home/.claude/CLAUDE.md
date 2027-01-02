# Claude Code on Agentix

- **Multi-step checklists (`TodoWrite`)**: for multi-step work you execute directly in this turn (3+ distinct steps or >1–2 minutes), if `TodoWrite` is deferred, load it first via `ToolSearch` (`select:TodoWrite`), create the checklist at the start, update it as phases finish, and mark every step `completed` before closing the turn. Always write short step titles in {{language}}.
