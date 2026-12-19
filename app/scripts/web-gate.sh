#!/bin/bash
# Run Agentix's pre-ship web & static guardrails (no Xcode required).
# Used on the cloud Linux container before dispatching a cloud macOS build so
# GitHub Actions macOS minutes are spent only on Swift tests, archiving, and upload.
set -euo pipefail
cd "$(dirname "$0")/.."

node scripts/design-lint.js
node scripts/design-lint-tests.js
node scripts/agent-state-check.js
node scripts/markdown-cases.js

# The pages' Playwright specs (frontend/tests), the gate set: the committed bundles must match their
# sources, then every @gate spec runs against app/Swarm/Web.
cd ../frontend
[ -d node_modules ] || npm ci --no-audit --no-fund
npm run build -- --check
npx playwright test --grep @gate
