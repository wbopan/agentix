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
# Hold the real client's GET and edit open long enough to switch credentials.
node -e '
  const server = require("node:http").createServer((req, res) => {
    console.log(req.method, req.url.split("?")[0])
    setTimeout(() => res.writeHead(502).end(), 2000)
  })
  server.listen(0, "127.0.0.1", () => console.log(server.address().port))
' >"$work/stall.log" &
stall=$!
trap 'kill "$hub" "$stall" 2>/dev/null || true' EXIT
for ((i=0; i<100; i++)); do
  kill -0 "$hub" "$stall"
  port=$(sed -nE 's|^swarmd listening on http://127.0.0.1:([0-9]+).*|\1|p' "$work/hub.log")
  if [[ -n "$port" && -s "$work/stall.log" ]]; then
    # Seed two pages of read-only history in this run's private SQLite database.
    test -f "$work/data/hub.db"
    sqlite3 -bail "$work/data/hub.db" <<'SQL'
.timeout 4000
BEGIN IMMEDIATE;
INSERT INTO sessions(id,machine,summary,detail,archived,worker,sort,stamp,item_count)
SELECT 'paged','local',info,json_set(info,'$.machine','local'),0,0,1000,'test',160
FROM (SELECT '{"id":"paged","title":"History","working":false,"waiting_on_you":false,"updated":1000,"preview":"Archive"}' AS info);
WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<160)
INSERT INTO items(session,id,ord,body)
SELECT 'paged','item-' || n,n,json_object('id','item-' || n,'ord',n,'kind','user','text','Question ' || n,'ts',n) FROM seq;
COMMIT;
SQL
    HOME="$work" CFFIXED_USER_HOME="$work" "$bundle/MacOS/RouteCheck" "$port" "$work/data/token" "$work/stall.log"
    exit 0
  fi
  sleep 0.1
done
echo "Local Hub did not start" >&2
exit 1
