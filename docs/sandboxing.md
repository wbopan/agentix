# Sandboxing

By default, engines run directly on your machine with the full access of your user account. This is the same as
running Claude Code or Codex yourself in a terminal.

To select a sandbox, start Agentix with `--sandbox`:

```bash
./agentix up --sandbox auto      # bubblewrap on Linux, Seatbelt on macOS
./agentix up --sandbox direct    # turn sandboxing off again
```

`auto` falls back to direct execution when neither backend works. For a required sandbox, select
`bwrap` or `seatbelt` explicitly. The launcher refuses an unavailable named backend.

With the sandbox on, each agent:

- sees the system and everything outside your home folder as read-only,
- sees only its own agent folder when started inside `~/worktrees/<agent>/`,
- gets its own `/tmp` (on macOS only `TMPDIR` is redirected, since Seatbelt cannot remount `/tmp`),
- has its whole process tree cleaned up when the engine exits.

When other threads are hidden, the sandbox protects existing Git worktree registrations in
all repositories under `~/projects`. Only the current thread's matching entries stay writable.
This keeps Git maintenance from pruning hidden checkouts. If an old checkout points to a Git
registration now owned by another thread, the runner refuses to use that checkout. Check
`git worktree list --porcelain` in the base repository before repairing the registration.
Keep any uncommitted files in place.

Most of your home folder stays writable, because engines need their logins, caches and toolchains there.

On Linux this needs bubblewrap (`apt install bubblewrap`). On macOS it uses the built-in `sandbox-exec`, so there is
nothing to install. You can also pick one explicitly with `--sandbox bwrap` or `--sandbox seatbelt`.

`up` remembers the choice for the next start.

The sandbox keeps parallel agents out of each other's work and protects the system from accidents. It does not
limit network access, and engine logins stay available inside it. It is not isolation from hostile code.
For untrusted work, run Agentix in a container or a VM.

## Verify the boundary

Run `node runner-ts/dist/runner.mjs sandbox status` (after `npm ci && (cd runner-ts && npm run build)`)
to see the saved choice, resolved backend and available backends. Then run the real process tests from
the checkout:

```sh
cd runner-ts
npx vitest run test/sandbox-worktrees.test.ts -t "real sandbox boundary"
```

The tests check a Git commit inside the agent's own worktree, denial of sibling worktree reads and
writes, forged `.git` pointers, read-only config and system paths, protection of hidden worktree
registrations against `git worktree prune`, visibility when started **outside** `~/worktrees`, and
cleanup of detached child processes when the run ends. A skipped suite means the machine could not
exercise a real backend (`bwrap` or `seatbelt`).
