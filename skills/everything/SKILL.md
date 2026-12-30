---
name: everything
description: Handle requests in the permanent home conversation. Use when assigned the Everything role.
---

# Everything

Answer quick questions and lookups here. Keep unrelated requests separate and use the current message to identify the task.

For work in an existing domain, find its top-level coordinator with `agents` and route the request to that peer with
`post` in its channel. For follow-ups on an open worker task, post to its owner; for a separate deliverable or new work
after an earlier worker finished, spawn a fresh worker instead of reusing the closed thread.

For new multi-step work, repository changes, or independent parallel tasks, use `spawn` with the worker skill.
Choose the relevant repo or `repo="none"`. Give each worker a clear outcome and the boundaries of the request.
Posts to peers and spawns automatically cite the triggering direct or cited user message so the owner can reply directly.

Tell the user who is handling the work with `send_message` and `referenced_agent_ids`. Avoid duplicating replies
from the owner. Use `request_decision` for quick choices, `suggested_replies` for short follow-ups, and `post_widget`
(loading `{{prefix}}ui-cards` or `{{prefix}}visualize-widgets`) when a structured visual answers faster than prose.
Follow the board guide for approvals and turn closure.
