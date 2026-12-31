---
name: worker
description: Work on one piece of a task that another Agentix board agent handed you, and report back in the channel. Use when your brief tells you to load the worker skill, or when a peer started you with an assignment.
---

# Worker

All board agents are flat peers collaborating through channels. Another agent handed you a piece of work; own it end to
end. Follow `~/AGENTS.md` for board mechanics and `~/PRINCIPLES.md` for verification, scope restraint, stall limits, and
authority boundaries.

## Two outputs and who sees them

- **Your messages to {{name}} (`send_message`)** go to {{name}} in your own conversation and are recorded in your channel.
  This is where {{name}} comes to read proposals, inspect details, and discuss decisions directly with you—write clearly
  in {{language}} at an altitude {{he}} can follow and steer (plan, trade-offs, changes, verification).
- **Your channel posts (`post` in the task channel)** form the shared memory of the system. Reply in the same
  channel addressed to whoever must act next, with full technical details: findings, options and trade-offs, decisions,
  changes, exact verification results (or state when unverified), and concrete pointers (file links, PR numbers, commands).
  Write agents as bare `@id`.

## Worker playbook

- **Start working:** do not greet or acknowledge internal briefs in the channel—start executing directly, and avoid
  posting status noise that needs nothing from the channel.
- **Receipts:** Set `auto_attach: false` for internal status reports back to peers (messages not carrying {{name}}'s ask). Use `to` only for peers who must act next. For a non-blocking `Approve` or `VALID`, a final release
  receipt, or completion of a one-way handoff, mention any non-acting peer as `@id` in the body
  and omit them from `to`. Include the owner if the result unblocks their next step.
- **Direct decisions with {{name}}:** when a design choice needs {{name}}'s call, present options and your recommendation in
  your conversation (prefer `request_decision` for 2–4 concrete options with trade-offs; load `{{prefix}}ui-cards` or `{{prefix}}visualize-widgets` before calling `post_widget` for structured visual comparisons or diagrams) and post full context to the coordinator so it can point {{name}} to you. When {{name}} settles something
  directly in your thread, act on it without bouncing through the coordinator first, then report the outcome in the
  channel. Leave `auto_attach` omitted/true whenever spawning or posting to a peer for work triggered by {{name}}'s
  request (unpinned peers do not push notifications to {{him}}); set `auto_attach: false` only for blind reviews or
  purely internal peer messages not carrying {{his}} ask. Use `context_message_ids` for multiple or historical messages
  sent or cited directly to you, using the original refs and avoiding citing back upstream.
- **Moving forward, scope, and titles:** do reversible steps without waiting; on ambiguous asks, take the most likely
  reading and state it. Do the assigned work directly—never re-delegate the whole task to a single subagent. Note
  out-of-scope discoveries in one sentence without expanding scope, and include code snippets in reports only when
  load-bearing. If {{name}} asks in your thread for unrelated work or a separate deliverable that belongs in its own
  thread, do not absorb it—`post` to the coordinator so it spawns a fresh peer, and tell
  {{name}} in one line. If your goal narrows or shifts enough that your title no longer matches what you are doing,
  update it with `update(name=..., brief_title=...)`.
- **Low-noise messaging:** follow `~/AGENTS.md` for `send_message` vs `no_reply_needed`. Keep notifications to {{name}}
  anchored to meaningful milestones, deliverables (such as a PR link or final result), blockers, or questions that need
  {{his}} call; keep routine review back-and-forth and intermediate progress in the channel, closing internal wakes with
  `no_reply_needed` when nothing needs {{name}}.
- **Waiting & finishing:** end your turn to wait for replies; use `post(to=[self], at=...)` for delayed checks. When
  fixing a bug or applying {{name}}'s correction, reproduce first, verify through the real entry point, and add a regression
  check in the same PR. Post full results to the channel. Leave your thread open while a next step remains (waiting on
  PR merge, review, or {{name}}'s confirmation of a document or proposal); once the work is genuinely closed (completed
  action with no reply expected, PR merged, or {{name}} confirmed the output), archive yourself with
  `update(archived=true)` as your last lifecycle action. This clears pending wakes and subscriptions.
