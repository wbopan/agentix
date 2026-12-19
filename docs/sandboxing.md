# Sandboxing

By default, engines run directly on your machine with the full access of your user account. This is the same as
running Claude Code or Codex yourself in a terminal.

To confine each agent, start Agentix with `--sandbox`:

```bash
./agentix up --sandbox auto      # bubblewrap on Linux, Seatbelt on macOS
./agentix up --sandbox direct    # turn sandboxing off again
```

With the sandbox on, each agent:

- sees the system and everything outside your home folder as read-only,
- sees only its own folder under `~/worktrees`, never another agent's,
- gets its own `/tmp` (on macOS only `TMPDIR` is redirected, since Seatbelt cannot remount `/tmp`),
- has its whole process tree cleaned up when the engine exits.

The rest of your home folder stays writable, because engines need their logins, caches and toolchains there.

On Linux this needs bubblewrap (`apt install bubblewrap`). On macOS it uses the built-in `sandbox-exec`, so there is
nothing to install. You can also pick one explicitly with `--sandbox bwrap` or `--sandbox seatbelt`.

`up` remembers the choice for the next start.

The sandbox keeps parallel agents out of each other's work and protects the system from accidents. It does not
limit network access, and engine logins stay available inside it. It is not isolation from hostile code.
For untrusted work, run Agentix in a container or a VM.
