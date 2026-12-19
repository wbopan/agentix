# Contributing

Thanks for helping improve Agentix. Bug reports, fixes and documentation improvements are all welcome.

## Before you start

For anything larger than a small fix, please open an issue first so we can agree on the approach. Agentix tries to
stay small: a change that adds a fixed workflow or a new configuration switch needs a strong reason.

## Development setup

You need the same tools as for running Agentix: Python 3.9+, Node.js 22+, and npm. The native app also needs Xcode
and XcodeGen, but its checks below run on Linux too.

Run the tests for each area you change:

```bash
# hub/ and web/
npm ci && (cd protocol && npm run check) && (cd hub && npm run check && npm run build:node)

# runner/
cd runner && python3 -m unittest discover -p "test_*.py"

# app/ (design rules, no Xcode needed)
cd app && node scripts/design-lint.js && node scripts/design-lint-tests.js \
  && node scripts/agent-state-check.js && node scripts/markdown-cases.js

# frontend/ (the web views' TypeScript, built into app/Swarm/Web, and their Playwright specs)
cd frontend && npm ci && npx playwright install chromium
npm run check && npm run build && npx playwright test   # --grep @gate for the pre-ship subset

# every area: the ratchets below
node scripts/guardrails.mjs
```

The pages' scripts are written in `frontend/src` and built into `app/Swarm/Web` (and `web/`) with
`npm run build`. Commit the built files with their sources: the app and the hub serve them as they are,
and CI fails when they differ from a fresh build.

CI runs all of these checks on every pull request. The runner tests need no network or installed engines.

`scripts/guardrails.mjs` holds three ceilings, kept in `scripts/guardrails.json`: explicit `any` in `hub/` and
`protocol/` TypeScript, Objective-C runtime reflection in the app's Swift (private classes or selectors looked up by
name, swizzling), and a 1000-line limit for `hub/` and `protocol/` files. A file may stay at its ceiling or go below
it, and a new file starts at zero. When you remove some, run `node scripts/guardrails.mjs --update` to lower the
ceilings; raising one needs a reason in the pull request.

## Pull requests

- Keep each pull request focused on one change, with tests for new behavior.
- Write code, comments, docs and commit messages in English.
- Do not commit personal names, email addresses, hostnames, local paths, API keys or tokens. Use generic examples
  such as `alice@example.com` or `/home/ada` in tests and docs.
- Update the docs when you change something a user would notice.

## Changing the role skills and standing instructions

[`skills/`](skills) and [`home/`](home) are prompts, not code, and small wording changes can shift how every agent
behaves. When you change them, describe in the pull request what behavior you saw before and after, ideally with a
short example.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
