"""Batch local Agentix user messages. The maintainer owns all interpretation and read cursors."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote
from urllib.request import urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runner"))
from wiki import atomic_text


def save_json_atomic(path, data):
    atomic_text(path, json.dumps(data))


TARGET = "memory-maintainer"
STATE = Path.home() / ".local/state" / TARGET
BOARD = Path.home() / ".local/share/agentix/board.json"
WIKI = Path.home() / "personal-wiki"
INTERVAL, QUIET, SIZE = 60, 12 * 60, 10


def runner(path):
    with urlopen(f"http://127.0.0.1:{int(os.getenv('RUNNER_PORT', '41120'))}/v1/" + path, timeout=15) as response:
        return json.load(response)


def direct(item):
    # Ignore provisional bubbles. Their saved copies have different IDs.
    return item["kind"] == "user" and not item.get("queued") and not item.get("live")


def messages(sid, since):
    # Runner renders scheduled, forwarded and peer inputs as 'inbox', not 'user'.
    url = "sessions/" + quote(sid, safe="") + "?limit=5"
    before = ""
    while True:
        page = runner(url + before)
        items = page["session"]["items"]
        for item in items:
            if direct(item) and item["ts"] >= since:
                yield item["id"], item["ts"]
        if not page["has_older"] or any(0 < i.get("ts", 0) < since for i in items):
            return
        next_page = "&before=" + quote(page["oldest_id"], safe="")
        if next_page == before:
            raise RuntimeError("runner pagination stalled")
        before = next_page


def scan(state, now):
    names = json.loads(BOARD.read_text())["agents"]
    if TARGET not in names.values():
        raise RuntimeError("maintainer is not on this runner")
    # Overlap scans for late transcript writes and multiple messages in one second.
    since = state.get("through", now - QUIET) - 2 * INTERVAL
    seen = {k: t for k, t in state.get("seen", {}).items() if t >= since}
    pending = state.setdefault("pending", {})
    for s in runner("sessions?all=1")["sessions"]:
        sid = s["id"]
        name = names.get(sid)
        if not name or name == TARGET or s["updated"] < since:
            continue
        for item, ts in messages(sid, since):
            key = sid + "/" + item
            if key not in seen:
                seen[key] = ts
                batch = pending.setdefault(name, {"count": 0, "last": ts})
                batch["count"] += 1
                batch["last"] = max(batch["last"], ts)
    state.update(through=now, seen=seen)


def snapshot():
    # Compare the files themselves so uncommitted edits are visible too. A Wiki
    # edit alone must never start a new turn (the maintainer edits it as well).
    if not (WIKI / "MEMORY.md").is_file():
        raise RuntimeError("Wiki not mounted")
    return {str(p.relative_to(WIKI)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in WIKI.glob("**/*.md") if ".git" not in p.parts and not p.is_symlink() and p.is_file()}


def payload(pending, previous, current):
    count = sum(v["count"] for v in pending.values())
    lines = ["Use the memory-maintainer skill to catch up from your cursors. Counts and last messages (UTC):"]
    for name, batch in sorted(pending.items()):
        when = datetime.fromtimestamp(batch["last"], timezone.utc).strftime("%m-%d %H:%M")
        lines.append(f'{name}  {batch["count"]}  {when}')
    changes = sorted(k for k in current.keys() | previous.keys() if current.get(k) != previous.get(k))
    if changes:
        lines.append("Wiki changes (may include your own): " + ", ".join(changes[:20]))
        if len(changes) > 20:
            lines.append(f"{len(changes)} files changed in total. Review the remaining changes too.")
    return {"channel": TARGET, "to": [TARGET], "title": f"Memory catch-up for {count} messages in {len(pending)} threads",
            "text": "\n".join(lines)}


def board(tool, **args):
    result = subprocess.run([sys.executable, str(Path(__file__).with_name("board.py")), "-o", "json", "--session", "watch-memory", tool,
                             "--json", json.dumps(args)], capture_output=True, text=True,
                            timeout=35, check=True)
    return json.loads(result.stdout)["text"]


def deliver(data):
    # Kill clears the maintainer's own Dream timer. Don't resurrect it.
    listing = board("agents", channel=TARGET)
    line = next((s for s in listing.splitlines() if s.startswith((f"- @{TARGET} ", f"- @{TARGET}:"))), None)
    if line is None:
        raise RuntimeError("cannot confirm maintainer status")
    if "wakes itself at " not in line or ": idle," not in line:
        return False
    receipt = board("post", **data)
    if not receipt.startswith(f"Posted {TARGET}#") or not any(
            f"@{TARGET} {status}" in receipt for status in ("was idle", "is working", "is offline")):
        raise RuntimeError("no delivery receipt for memory batch")
    print(receipt.split(".")[0], flush=True)
    return True


def ready(pending, now):
    if not pending:
        return False
    return (sum(v["count"] for v in pending.values()) >= SIZE
            or now - max(v["last"] for v in pending.values()) >= QUIET)


def tick(preview=False):
    path = STATE / "watch.json"
    state = json.loads(path.read_text()) if path.exists() else {}
    now = int(time.time())
    scan(state, now)
    pending = state["pending"]
    if "wiki" not in state:
        state["wiki"] = snapshot()
    if not preview:
        save_json_atomic(path, state)
    due = ready(pending, now)
    if preview:
        print(json.dumps({"due": due, "pending": pending}, ensure_ascii=False))
    elif due:
        current = snapshot()
        if deliver(payload(pending, state["wiki"], current)):
            state.update(pending={}, wiki=current, posted=now)
            save_json_atomic(path, state)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview", action="store_true", help="scan once without writing or posting")
    parser.add_argument("--once", action="store_true", help="process one scan and exit")
    args = parser.parse_args()
    if args.preview:
        return tick(True)
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / "watch.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while True:
            tick()
            if args.once:
                return
            time.sleep(INTERVAL)


if __name__ == "__main__":
    main()
