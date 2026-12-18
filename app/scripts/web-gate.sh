#!/bin/bash
# Run Agentix's pre-ship web & static guardrails (no Xcode required).
# Used on the cloud Linux container before dispatching a cloud macOS build so
# GitHub Actions macOS minutes are spent only on Swift tests, archiving, and upload.
set -euo pipefail
cd "$(dirname "$0")/.."

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

node scripts/design-lint.js
node scripts/design-lint-tests.js
node scripts/agent-state-check.js
node scripts/markdown-cases.js
ONLY=gate node scripts/web-shots.js "$WORK/web-gate-shots"
