# Shared memory

All agents share one memory: `~/personal-wiki`, a git repository of Markdown files. It is how a new conversation
knows what you told a different agent last week.

`./agentix up` creates it on first start with four startup files:

| File | Holds |
|---|---|
| `profile.md` | Who you are. |
| `preferences.md` | How you like things done. |
| `MEMORY.md` | An index of every other page, one line each. |
| `recent.md` | What changed lately. |

These four are loaded into every new session. Other pages are read only when a task needs them, so the memory can
grow without filling every context.

New Wikis include a [guide](../home/wiki/README.md), a [topic template](../home/wiki/SPEC.md)
and empty `people/`, `areas/` and `topics/` folders. Create `proj-<name>/` when a project needs
its own pages. Git tracks the folders once they contain files. Existing Wikis are left intact.

Deployments with a separate memory selector can use [the selection prompt](../home/recall-prompt.md).
Replace `{K}` with the selection limit and append the allowed paths and descriptions. Installing
the Wiki does not run a selector or send memory to a service.

Agents write down what will still matter later, such as a correction you made or a decision you settled, following
the rules in `~/MEMORY-RULES.md`. They do not record secrets, raw tool output or anything already tracked in a code
repository—repository-specific verified pitfalls and invariants live in each repository's own notes folder, kept current
by a `notes-maintainer` agent.

## The memory maintainer

Many agents writing to one Wiki will drift over time. One agent with the `memory-maintainer` skill keeps it in
order:

> Start an agent with `repo="none"` that loads the memory-maintainer skill and keeps my memory.

It overhears what you say to any agent, records what lasts, and once a day tidies the whole Wiki: merging
duplicates, fixing stale entries and keeping the four resident files short.

The Wiki is a normal git repository, so you can read it, edit it, or push it to a private remote for backup.
