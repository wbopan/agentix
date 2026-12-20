#!/bin/bash
# Package the simulator services for a test host without a source checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
dest=build/SimulatorServices
mkdir -p "$dest/app/scripts/sim" "$dest/runner"
cp scripts/sim/{mock_swarmd,folded_chat,services}.py "$dest/app/scripts/sim/"
find ../runner -maxdepth 1 -name '*.py' ! -name 'test_*' -exec cp {} "$dest/runner/" \;
