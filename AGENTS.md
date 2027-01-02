# Agentix

This is a **public, English-default** open-source repository.

## Conventions

- **English by default**: write all code, comments, UI copy, role skills (`skills/`), standing guides (`home/`), docs, commit messages, and PR descriptions in English. Refer to the person using the system as `user` / `the user` (configurable per deployment via `--user`, `--name`, `--pronoun`, `--lang`).
- **User-facing text**: write it in English at the call site, `t("Show {n} more", { n })` in `frontend/`, `say(...)` in `hub/`, a literal or `.localized` in Swift, and add its translations to `frontend/src/locales/`, `hub/src/locales/` or `app/Swarm/Localizable.xcstrings`. Text a model reads stays in English and uses `{{language}}`.
- **Public repository hygiene**: never commit personal names, private email addresses, personal domains, machine hostnames, internal company names, API keys, tokens, or local user paths. Use generic examples (`alice@example.com`, `hub.test`, `/home/ada`) in tests and docs.
- **Repository layout**:
  - `protocol/`: `@agentix/protocol`, the Zod schemas and types of every wire format (runner socket, `/v1` API, SSE events, MCP, messaging cards, app bridge). The hub validates with it; clients type with it. Run `cd protocol && npm run check`.
  - `hub/`: the board server (TypeScript, Node SQLite host). Run `cd hub && npm run check`. `hub/`, `protocol/`, and `runner-ts/` are npm workspaces: install with `npm ci` at the root.
  - `runner-ts/`: the local machine runner managing engines over ACP, worktrees, optional sandboxing, and the shared Git Wiki (Node 22, TypeScript). Run `cd runner-ts && npm run check && npm run build`.
  - `web/`: the browser shell served by `hub/`.
  - `frontend/`: TypeScript sources of the web views and the browser shell, built with esbuild into `app/Swarm/Web/` and `web/` (built files are committed), plus their Playwright specs. Run `cd frontend && npm run check && npm run build -- --check && npx playwright test`.
  - `app/`: the native iPhone, iPad, and Mac Catalyst app (`Swarm/`, `Swarm/Web/` shared with `web/`, `project.yml`, `DESIGN.md`). Run `cd app && node scripts/design-lint.js && node scripts/design-lint-tests.js && node scripts/agent-state-check.js && node scripts/markdown-cases.js`.
  - `skills/`: role skill templates (`agentix`, `orchestrate`, `worker`, `monitor`, `memory-maintainer`, `notes-maintainer`, `swarm-maintainer`) and on-demand skills (`ui-cards`, `visualize-widgets`).
  - `home/`: standing instruction templates (`AGENTS.md`, `PRINCIPLES.md`, `MEMORY-RULES.md`) and Wiki seed files.
  - `agentix`: single-command launcher (`./agentix up|down|status`).
  - `scripts/guardrails.mjs`: CI ratchets for explicit `any`, Swift runtime reflection and file size (ceilings in `scripts/guardrails.json`; run `node scripts/guardrails.mjs`).
  - `scripts/check-locales.mjs`: every user-facing string has a translation in every language (run `node scripts/check-locales.mjs`).
  - `docs/`: user documentation linked from `README.md`. The README says what Agentix is, how to start it and what it offers. Mechanisms, options and reference tables belong here.
  - `docs/notes/`: tacit engineering notes (pitfalls, falsified approaches, cross-module invariants, and verification traps). Skim `docs/notes/README.md` before changing a subsystem.
- **Verification**: run the test suite for every area you touch before opening a PR, and keep changes minimal and well-tested. CI runs the whole runner suite, which needs no network or installed engines.
- **Pull requests**: one focused change per PR, with an imperative English commit subject. Update `docs/` in the same PR when users would notice the change. Changes to `skills/` or `home/` change how every agent behaves, so describe the behavior before and after.
