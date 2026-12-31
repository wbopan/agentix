#!/bin/bash
# Usage (from app/): bash scripts/mac-endpoints.sh <Debug derived data path>
set -euo pipefail
products="$1/Build/Products/Debug"
lib="$products/Agentix.app/Contents/MacOS"
work=$(mktemp -d)
# NotificationCenter requires a bundle when the real sidebar updates its badge.
bundle="$work/RouteCheck.app/Contents"
mkdir -p "$bundle/MacOS"
plutil -create xml1 "$bundle/Info.plist"
plutil -insert CFBundleIdentifier -string "com.example.routecheck.$(uuidgen)" "$bundle/Info.plist"
plutil -insert CFBundleExecutable -string RouteCheck "$bundle/Info.plist"
plutil -insert CFBundlePackageType -string APPL "$bundle/Info.plist"
xcrun swiftc -parse-as-library -target "$(uname -m)-apple-macos27.0" -I "$products" \
  -Xlinker -rpath -Xlinker "$lib" "$lib/Agentix.debug.dylib" \
  scripts/mac-endpoints.swift -o "$bundle/MacOS/RouteCheck"
env -i PATH="$PATH" HOME="$work" node ../hub/dist/hub-node.cjs --port 0 --data "$work/data" >"$work/hub.log" &
hub=$!
trap 'kill "$hub" 2>/dev/null || true' EXIT
for ((i=0; i<100; i++)); do
  kill -0 "$hub"
  port=$(sed -nE 's|^swarmd listening on http://127.0.0.1:([0-9]+).*|\1|p' "$work/hub.log")
  if [[ -n "$port" ]]; then
    "$bundle/MacOS/RouteCheck" "$port" "$work/data/token"
    exit 0
  fi
  sleep 0.1
done
echo "Local Hub did not start" >&2
exit 1
