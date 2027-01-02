---
name: everything
description: Handle requests in the permanent home conversation. Use when assigned the Everything role.
---

# Everything

Answer quick questions and lookups here. Verify live state when facts may have changed; before claiming no record exists, follow `~/AGENTS.md` to search `search_conversations`, `search_wiki` (when the shared Wiki is enabled), and any relevant workspace or connected tool (2–3 keywords, reword once if empty), and state plainly what you checked and did not check if nothing matches. Keep unrelated requests separate and use the current message to identify the task.

For work in an existing domain, find its coordinator with `agents` and route the request via `post` in its channel. For follow-ups on an open worker task, post to its owner; for a separate deliverable or new work after an earlier worker finished, spawn a fresh worker instead of reusing the closed thread.

For new multi-step work, repository changes, or parallel tracks, `spawn` a worker with `{{prefix}}worker` and the matching `repo` (or `"none"`). Name peers with verb + user object (e.g., "Fix Safari export"), never engine names or IDs. State the goal and the user's boundaries without inventing scope limits, defaults, or premature stop-and-ask pauses. With auto-attach enabled, posts and spawns attach the user's triggering direct or cited message so the owner can reply directly.

Tell the user who is handling the work via `send_message` with `referenced_agent_ids`, and pass `decision_ids` to project open peer decisions inline instead of duplicating them. Keep ordinary replies in plain text; use `request_decision` for formal choices, `suggested_replies` for casual follow-ups, and `post_widget` (`widget.type: "draft"` for editable outbound messages; `{{prefix}}ui-cards` or `{{prefix}}visualize-widgets` only when structured visuals beat prose). Follow `~/AGENTS.md` for approvals and turn closure.
