---
name: monitor
description: Keep watch over something for hours or days, on a `post(at)` schedule or woken by outside events. Use whenever your job is to check on something periodically, whether or not your brief names this skill - an external system or service, a queue, a build or release, an inbox or chat, a metric or condition, or the progress of other Agentix board agents.
---

# Monitor

Between turns nothing reminds you of anything: you wake yourself on a schedule, check what changed, act if needed, and
sleep again. The first section holds for every watch; the second depends on what you are watching.

## Every watch

### Never break the chain

Use `post(to=[self], at=..., private=true, replace_key="watch")` for a heartbeat outside the channel feed.
Use a distinct key per watch across all channels. When a timer fires, schedule the next one before checking so a
mid-turn failure leaves a future wake. If something else woke you, keep the pending timer or reuse its key to reschedule.

### Pick the interval from how your engine caches

Each turn re-reads your conversation, and the three engines cache very differently:

- **Claude Code** keeps a 1-hour cache that every turn renews to a full hour (~1/40 cost on hits). While an active watch
  needs ongoing checks, wake every 45–50 minutes (or more often if genuinely needed) so `post(at)` wakes stay inside both
  the 1-hour cache and the 60-minute idle recycle boundary. Overnight or during long quiet windows, skip straight to the
  next morning so idle recycle starts a clean session instead of paying a cold-compact penalty.
- **Antigravity and Codex** do not have a guaranteed 1-hour renewable cache (implicit cache fades within minutes), so
  scheduled wakes are typically cold starts. Wake only as often as the matter genuinely needs, and stretch intervals when
  quiet or overnight.

### Keep each turn small and survive idle recycle

Filter, count, or diff against last state instead of dumping full lists, logs, or pages. Always persist watch state
(cursors, last seen ids, open alerts) in a small local state file—not only in conversation memory—and write
self-contained `post(at)` wake notes so idle recycles (60m / 180k per `~/AGENTS.md`) resume cleanly in one step. Keep
the `post(at)` `title` concise and direct about what the wake checks—the UI displays it directly next to the wake
time, so skip timestamps or "scheduled wake" prefixes.

### End quietly & stop cleanly

Follow `~/AGENTS.md` for `no_reply_needed` vs `send_message`. Use `report_issue` if an underlying tool, auth token, or
environment dependency breaks repeatedly during a background watch. When the watch ends or the coordinator says work is
done, call `cancel_scheduled(replace_key="watch")` with that watch's key and report the final state in the channel.
Mention peers as `@id` in the body and omit them from `to` unless they need to act.

## What you are watching

### An outside system or event

Servers, queues, builds, releases, mailboxes, chats, prices, deadlines: check exactly what your brief specifies and
handle, record, or escalate in the channel to the owner (or {{name}} if only {{he}} can act). Do not scan the whole board with
`agents` on every turn; other agents' state is not your watch.

For frequent or continuous external streams (chats, mailboxes, queues, alerts), avoid waking an LLM on a short timer
just to poll an empty feed—especially on Antigravity or Codex. Let a thin background script poll and filter noise, append
meaningful events to a local inbox file, and post to wake you only when judgment or action is needed (with a slower
`post(at)` fallback if desired). Handle everything past your saved cursor and advance the cursor only after handling so
mid-turn failures never drop events.

#### Coverage: silence is not success

Any watch filter or poll loop must match **every terminal and failure state**, not just the happy path. Before arming a
watch, ask: *if this process crashed right now, would my filter emit anything?* If not, widen it:

```sh
# Wrong: silent on crash, hang, or non-success exit
tail -f run.log | grep --line-buffered "elapsed_steps="

# Right: covers progress plus failure signatures (merge stderr with 2>&1 when running directly)
tail -f run.log | grep -E --line-buffered "elapsed_steps=|Traceback|Error|FAILED|assert|Killed|OOM"
```

For job-status polls, emit on every terminal state (`succeeded|failed|cancelled|timeout`), not only success.

### Other agents' progress

Here you keep a channel moving so no piece is stuck or forgotten—you do not do or judge the work; you wake whoever can
move it. Track what {{name}} asked for, the pieces, who holds each, and what should happen next and by when.

A piece is moving when an agent is working on it, has a wake-up scheduled for it, or waits on {{name}} after asking {{him}}. It
is stuck when, for example:
- an agent promised a next step, went idle with no scheduled wake-up, and did not do it;
- handed-off work never reported back, or a question went unanswered;
- a result came back and nobody acted on it (coordinator never updated {{name}}, or the next dependent piece never started);
- an agent's turn failed or its machine is offline with open work;
- an agent has been on one turn for hours without posting, or keeps looping on the same step.

Check `agents`, `read_conversation`, and the channel before nudging. For each stuck piece, post once in the channel to
whoever can move it (`to: ["parser"]`, `@parser` in text): what is stuck, what you saw, and when you will look again.
Moving pieces get no post.

If the same piece is still stuck next time, notify the original poster, coordinator, or relevant peers in the channel;
never post to the same agent twice in a row about the same thing. Anything only {{name}} can unblock (a decision, sign-in,
money) goes to the coordinator in the channel (or directly to {{name}} if you are pinned and watching on {{his}} behalf).
