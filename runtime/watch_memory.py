"""Batch local Agentix user messages. The maintainer owns all interpretation and read cursors."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import secrets
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote
from urllib.request import urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import atomic_text


def save_json_atomic(path, data):
    atomic_text(path, json.dumps(data))


TARGET = "memory-maintainer"
STATE = Path.home() / ".local/state" / TARGET
BOARD = Path.home() / ".local/share/agentix/board.json"
WIKI = Path.home() / "personal-wiki"
INTERVAL, QUIET, SIZE = 60, 12 * 60, 10
EXTERNAL_COMMIT_PREFIXES = ("agentix:", "mcp:", "sidecar:")
_LOG_FORMAT = "%H%x1f%P%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s%x1e"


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


def scan(state, now, quiet=QUIET, preview=False):
    try:
        directory = json.loads(BOARD.read_text())
    except FileNotFoundError:
        return False
    # "agents" retains transcript bindings across recycle. The current directory
    # can already contain the maintainer before its first transcript is saved.
    names = directory["agents"]
    if TARGET not in directory.get("names", names.values()):
        return False
    # The directory also retains archived sessions. A legacy service uses
    # the same Hub eligibility check as a managed scan before writing state.
    if not preview:
        probe = {}
        if state.get("pending") and "sending" not in state:
            probe["memory_checkpoint"] = hashlib.sha256((STATE / "watch.json").read_bytes()).hexdigest()
        listing = board("agents", **probe)
        memory = listing.get("_meta", {}).get("agentix/memory", {})
        if memory.get("available") is not True:
            return False
        # A stopped standalone daemon may have posted this exact checkpoint.
        # Keep its seen IDs so only messages arriving since then enter the next batch.
        if memory.get("legacy_delivered") is True:
            state.update(pending={}, posted=now)
    # Resolve a lost receipt before merging newer messages into this batch.
    # The Hub returns the original receipt when the post already committed.
    if not preview and "sending" in state:
        sending = state["sending"]
        if submit(sending["data"]):
            finish(state, sending, now)
        else:
            del state["sending"]
    # Overlap scans for late transcript writes and multiple messages in one second.
    since = state.get("through", now - quiet) - 2 * INTERVAL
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
    return True


def _is_md_path(path: str) -> bool:
    if not path or not path.endswith(".md"):
        return False
    parts = Path(path).parts
    return ".git" not in parts and ".." not in parts


def _git(wiki: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "--literal-pathspecs", "-c", "core.quotePath=false", "-c", "log.showSignature=false", *args],
        cwd=wiki,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
    )


def wiki_head(wiki: Path | None = None) -> str | None:
    root = wiki or WIKI
    if not (root / ".git").exists():
        return None
    try:
        result = _git(root, "rev-parse", "--verify", "-q", "HEAD")
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    return result.stdout.strip() or None


def _commit_exists(wiki: Path, rev: str) -> bool:
    if not rev:
        return False
    return _git(wiki, "rev-parse", "--verify", "-q", f"{rev}^{{commit}}").returncode == 0


def _local_git_identity(wiki: Path) -> tuple[str, str]:
    name = _git(wiki, "config", "--get", "user.name")
    email = _git(wiki, "config", "--get", "user.email")
    return (
        name.stdout.strip() if name.returncode == 0 else "",
        email.stdout.strip().lower() if email.returncode == 0 else "",
    )


def is_maintainer_commit(
    author_name: str,
    author_email: str,
    committer_name: str,
    committer_email: str,
    subject: str,
    local_identity: tuple[str, str],
) -> bool:
    subj = (subject or "").strip().lower()
    if any(subj.startswith(prefix) for prefix in EXTERNAL_COMMIT_PREFIXES):
        return False
    local_name, local_email = local_identity[0].strip(), local_identity[1].strip().lower()
    if not local_name or not local_email:
        return False
    a_name, a_email = (author_name or "").strip(), (author_email or "").strip().lower()
    c_name, c_email = (committer_name or "").strip(), (committer_email or "").strip().lower()
    return (
        a_name == local_name
        and c_name == local_name
        and a_email == local_email
        and c_email == local_email
    )


def _parse_commits(stdout: str) -> list[dict]:
    commits = []
    for rec in stdout.split("\x1e"):
        rec = rec.strip("\r\n")
        if not rec:
            continue
        parts = rec.split("\x1f")
        if len(parts) < 7:
            continue
        sha, parents, an, ae, cn, ce, subject = parts[:7]
        commits.append({
            "sha": sha,
            "parents": parents.split() if parents else [],
            "author_name": an,
            "author_email": ae,
            "committer_name": cn,
            "committer_email": ce,
            "subject": subject,
        })
    return commits


def _commit_md_files(wiki: Path, sha: str, is_merge: bool = False) -> set[str]:
    args = ["diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", "-z"]
    if is_merge:
        args.append("--cc")
    else:
        args.append("--root")
    args.append(sha)
    result = _git(wiki, *args)
    if result.returncode != 0:
        raise RuntimeError(f"git diff-tree failed for {sha}: {result.stderr.strip()}")
    return {p for p in result.stdout.split("\0") if _is_md_path(p)}


def _uncommitted_md_changes(wiki: Path) -> set[str]:
    result = _git(wiki, "status", "--porcelain=v1", "-z", "--untracked-files=all")
    if result.returncode != 0:
        raise RuntimeError(f"git status failed: {result.stderr.strip()}")
    changed: set[str] = set()
    tokens = result.stdout.split("\0")
    i = 0
    while i < len(tokens):
        entry = tokens[i]
        i += 1
        if not entry or len(entry) < 4:
            continue
        xy = entry[:2]
        paths = [entry[3:]]
        if "R" in xy or "C" in xy:
            if i < len(tokens):
                paths.append(tokens[i])
                i += 1
        for p in paths:
            if _is_md_path(p) and not (wiki / p).is_symlink() and not (wiki / p).is_dir():
                changed.add(p)
    return changed


def snapshot():
    # Compare the files themselves so uncommitted edits are visible too. A Wiki
    # edit alone must never start a new turn (the maintainer edits it as well).
    if not (WIKI / "MEMORY.md").is_file():
        raise RuntimeError("Wiki not mounted")
    return {str(p.relative_to(WIKI)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in WIKI.glob("**/*.md") if ".git" not in p.parts and not p.is_symlink() and p.is_file()}


def wiki_changes(previous, current, previous_head=None, current_head=None, wiki=None):
    root = wiki or WIKI
    snap_diff = sorted(k for k in current.keys() | previous.keys() if current.get(k) != previous.get(k))
    if current_head is None:
        current_head = wiki_head(root)
    if not current_head:
        return snap_diff

    try:
        uncommitted = _uncommitted_md_changes(root)
        local_id = _local_git_identity(root)
    except (RuntimeError, OSError, subprocess.SubprocessError):
        return snap_diff

    changed = set(uncommitted)
    if previous_head == current_head:
        return sorted(changed)

    try:
        if previous_head and _commit_exists(root, previous_head):
            res = _git(root, "log", f"--format={_LOG_FORMAT}", f"{previous_head}..{current_head}")
            if res.returncode != 0:
                return sorted(changed | set(snap_diff))
            commits = _parse_commits(res.stdout)
            if not commits:
                # HEAD moved backwards (e.g. git reset); fall back to snapshot diff.
                return sorted(changed | set(snap_diff))
            for c in commits:
                if not is_maintainer_commit(
                    c["author_name"], c["author_email"],
                    c["committer_name"], c["committer_email"],
                    c["subject"], local_id,
                ):
                    changed.update(_commit_md_files(root, c["sha"], is_merge=len(c["parents"]) > 1))
            return sorted(changed)

        # Legacy state without wiki_head (or GC'd previous_head): classify snapshot-changed files by latest commit.
        for path in snap_diff:
            if path in changed:
                continue
            res = _git(root, "log", "-n", "1", f"--format={_LOG_FORMAT}", current_head, "--", path)
            commits = _parse_commits(res.stdout) if res.returncode == 0 else []
            if not commits:
                changed.add(path)
                continue
            c = commits[0]
            if not is_maintainer_commit(
                c["author_name"], c["author_email"],
                c["committer_name"], c["committer_email"],
                c["subject"], local_id,
            ):
                changed.add(path)
    except (RuntimeError, OSError, subprocess.SubprocessError):
        return sorted(changed | set(snap_diff))
    return sorted(changed)


def payload(pending, previous, current, changes=None):
    count = sum(v["count"] for v in pending.values())
    lines = ["Use the memory-maintainer skill to catch up from your cursors. Counts and last messages (UTC):"]
    for name, batch in sorted(pending.items()):
        when = datetime.fromtimestamp(batch["last"], timezone.utc).strftime("%m-%d %H:%M")
        lines.append(f'{name}  {batch["count"]}  {when}')
    if changes is None:
        changes = sorted(k for k in current.keys() | previous.keys() if current.get(k) != previous.get(k))
    else:
        changes = sorted(changes)
    if changes:
        lines.append("Uncommitted or external Wiki changes: " + ", ".join(changes[:20]))
        if len(changes) > 20:
            lines.append(f"{len(changes)} files changed in total. Review the remaining changes too.")
    return {"channel": TARGET, "to": [TARGET], "title": f"Memory catch-up for {count} messages in {len(pending)} threads",
            "text": "\n".join(lines)}


def board(tool, **args):
    result = subprocess.run([sys.executable, str(Path(__file__).with_name("board.py")), "-o", "json", "--session", "watch-memory", tool,
                             "--json", json.dumps(args)], capture_output=True, text=True,
                            timeout=35, check=True)
    return json.loads(result.stdout)


def deliver(data):
    # Names and titles can contain status and timer text. Use only the Hub's channel metadata.
    listing = board("agents", channel=TARGET, all=True)
    record = listing.get("_meta", {}).get("agentix/agents", {}).get(TARGET)
    if record is None:
        raise RuntimeError("cannot confirm maintainer status")
    # Kill clears both self-posts and the recurring Dream.
    dream = listing["_meta"].get("agentix/memory", {}).get("dream_routine") is True
    if record.get("status") not in ("idle", "ready") or not (record.get("self_wake") is True or dream):
        return False
    # The user can turn updates off while a scan or status lookup is in flight.
    if not watcher_policy()[0]:
        return False
    return submit(data)


def submit(data):
    receipt = board("post", **data)["text"]
    if receipt == "Memory batch deferred.":
        return False
    if not receipt.startswith(f"Posted {TARGET}#") or not any(
            f"@{TARGET} {status}" in receipt for status in ("was idle", "is working", "is offline")):
        raise RuntimeError("no delivery receipt for memory batch")
    print(receipt.split(".")[0], flush=True)
    return True


def ready(pending, now, size=SIZE, quiet=QUIET):
    if not pending:
        return False
    return (sum(v["count"] for v in pending.values()) >= size
            or now - max(v["last"] for v in pending.values()) >= quiet)


def watcher_policy():
    try:
        policy = json.loads(BOARD.with_name("policies.json").read_text(encoding="utf-8"))
        if not isinstance(policy, dict):
            raise ValueError("Expected a policy object")
    except FileNotFoundError:
        policy = {}
    except (OSError, ValueError, RecursionError):
        print("watch_memory.py: cannot read policies, using defaults", file=sys.stderr)
        policy = {}

    def number(key, maximum, default):
        value = policy.get(key)
        return value if type(value) is int and 1 <= value <= maximum else default

    enabled = policy.get("memoryWatcherEnabled") is not False
    size = number("memoryBatchSize", 100, SIZE)
    quiet = number("memoryQuietMinutes", 1440, QUIET // 60) * 60
    return enabled, size, quiet


def finish(state, sending, now):
    del state["sending"]
    state.update(pending={}, wiki=sending["wiki"], posted=now)
    if sending["head"]:
        state["wiki_head"] = sending["head"]
    else:
        state.pop("wiki_head", None)


def tick(preview=False):
    enabled, size, quiet = watcher_policy()
    if not enabled:
        if preview:
            print(json.dumps({"due": False, "disabled": True}))
        return False
    path = STATE / "watch.json"
    state = json.loads(path.read_text()) if path.exists() else {}
    now = int(time.time())
    if not scan(state, now, quiet, preview):
        if preview:
            print(json.dumps({"due": False, "unavailable": True}))
        return False
    pending = state["pending"]
    if "wiki" not in state:
        head = wiki_head()
        state["wiki"] = snapshot()
        if head:
            state["wiki_head"] = head
    if not preview:
        save_json_atomic(path, state)
    due = ready(pending, now, size, quiet)
    if preview:
        print(json.dumps({"due": due, "pending": pending}, ensure_ascii=False))
    elif due:
        current_head = wiki_head()
        current = snapshot()
        changes = wiki_changes(state["wiki"], current, state.get("wiki_head"), current_head)
        data = payload(pending, state["wiki"], current, changes=changes)
        data["memory_batch_id"] = secrets.token_hex(16)
        sending = state["sending"] = {"data": data, "wiki": current, "head": current_head}
        save_json_atomic(path, state)
        if deliver(data):
            finish(state, sending, now)
        else:
            del state["sending"]
        save_json_atomic(path, state)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview", action="store_true", help="scan once without writing or posting")
    parser.add_argument("--once", action="store_true", help="process one scan and exit")
    args = parser.parse_args()
    if args.preview:
        return tick(True)
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / "watch.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | (fcntl.LOCK_NB if args.once else 0))
        except BlockingIOError:
            # A previous installation may still run the standalone daemon.
            raise SystemExit(75)
        while True:
            scanned = tick()
            if args.once:
                if not scanned:
                    print("skipped")
                return
            time.sleep(INTERVAL)


if __name__ == "__main__":
    main()
