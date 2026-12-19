# Agentix

This is a **public, English-default** open-source repository.

## Conventions

- **English by default**: write all code, comments, UI copy, role skills (`skills/`), standing guides (`home/`), docs, commit messages, and PR descriptions in English. Refer to the person using the system as `user` / `the user` (configurable per deployment via `--user`, `--name`, `--pronoun`, `--lang`).
- **Public repository hygiene**: never commit personal names, private email addresses, personal domains, machine hostnames, internal company names, API keys, tokens, or local user paths. Use generic examples (`alice@example.com`, `hub.test`, `/home/ada`) in tests and docs.
- **Repository layout**:
  - `hub/`: the board server (TypeScript, Node SQLite host and optional Cloudflare Workers host). Run `cd hub && npm run check`.
  - `runner/`: the local machine runner managing engines over ACP, worktrees, optional sandboxing, and the shared Git Wiki (Python standard library). Run `cd runner && python3 -m unittest discover -p "test_*.py"`.
  - `web/`: the browser shell served by `hub/`.
  - `app/`: the native iPhone, iPad, and Mac Catalyst app (`Swarm/`, `Swarm/Web/` shared with `web/`, `project.yml`, `DESIGN.md`). Run `cd app && node scripts/design-lint.js && node scripts/design-lint-tests.js && node scripts/agent-state-check.js && node scripts/markdown-cases.js`.
  - `skills/`: role skill templates (`agentix`, `orchestrate`, `worker`, `monitor`, `memory-maintainer`, `swarm-maintainer`).
  - `home/`: standing instruction templates (`AGENTS.md`, `PRINCIPLES.md`, `MEMORY-RULES.md`) and Wiki seed files.
  - `agentix`: single-command launcher (`./agentix up|down|status`).
  - `docs/`: user documentation linked from `README.md`. Keep the README short and put details here.
- **Verification**: run the test suite for every area you touch before opening a PR, and keep changes minimal and well-tested.
