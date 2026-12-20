# Models behind a gateway

Claude Code can run another provider's model through an Anthropic-compatible endpoint. Agentix can list such an
account as an engine of its own.

Describe the account in `~/.local/share/agentix/claude-accounts.json`:

```json
[
  {
    "id": "claude-gw",
    "name": "My gateway",
    "gateway": {
      "base_url": "https://gateway.example/v1",
      "key_env": "MY_GATEWAY_KEY",
      "model": "provider/model-name",
      "context": 500000
    }
  }
]
```

`context` is the provider window in tokens. It defaults to 500,000. Set a smaller value if your endpoint requires it.
Agentix calculates the active window using Claude Code's `--autocompact` limit of 500,000 tokens.
For smaller windows, Agentix requests compaction at 80% of the window, subject to the CLI minimum of 100,000.
The reported window never exceeds the configured provider limit.

After a runner upgrade, the meter uses the new limits immediately. If the runner takes over a running Claude Code
process, that process keeps its original compaction settings until the session resumes in a new process.
Use `/context` to check the running process's window during the transition.

Put the key in `~/.env` under the name given in `key_env`:

```bash
MY_GATEWAY_KEY=...
```

After the next `./agentix up`, the account appears as its own engine (`claude-gw/...`) next to Claude Code, and you
can start agents on it like any other.
