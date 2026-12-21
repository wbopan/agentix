#!/bin/bash
# Package the simulator services for a test host without a source checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$(cd .. && pwd)"
runner="$root/runner-ts/dist/runner.mjs"
if [[ ! -f "$runner" ]] || [[ -n "$(find "$root/runner-ts/src" "$root/protocol/src" -type f -newer "$runner" -print -quit)" ]]; then
  if [[ ! -f "$root/node_modules/.package-lock.json" ]]; then
    (cd "$root" && npm ci --no-audit --no-fund)
  fi
  (cd "$root/runner-ts" && npm run build)
fi
dest=build/SimulatorServices
rm -rf "$dest/runner"
mkdir -p "$dest/app/scripts/sim" "$dest/runner-ts/dist"
cp scripts/sim/{mock_swarmd,folded_chat,services}.py "$dest/app/scripts/sim/"
cp "$runner" "$dest/runner-ts/dist/runner.mjs"
