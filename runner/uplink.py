#!/usr/bin/env python3
"""Copy this machine's conversations to swarmd, the cloud side of Agentix.

    uplink.py <machine-name> [--dry]

Reads every conversation the way the runner does (it imports the runner for that, without starting it, so
the running the runner is left alone) and pushes each one's summary and slim transcript items to
<hub>/sync. A conversation whose files have not changed since it was pushed
is skipped, and of one that changed only the items that are new or different are sent (SENT remembers a
digest of each item pushed); the whole conversation goes again only when swarmd's copy does not match what
SENT says it holds. `--dry` only counts.

The key is the one line in ~/.config/agentix/runner.key.
"""

import json
import os
import sys
import time
import urllib.error
import uuid
import zlib

import runner  # noqa: E402
import shared  # noqa: E402

CHUNK = 1_500_000  # characters of items in one request
ITEM_MAX = 900_000  # swarmd stores one item in one row, which SQLite there caps at 2 MB
SENT = os.path.join(runner.STATE, "uplink-sent-v2.json")  # conversation -> committed version and item digests


def call(method, path, body=None):
    return shared.swarmd(path, body, method=method, timeout=120, retries=4)


def post_delta(body):
    """POST to /sync/session-delta, failing fast on 404 (older Hub) while retrying transient errors."""
    for attempt in range(5):
        try:
            return shared.swarmd("session-delta", body, method="POST", timeout=120, retries=0)
        except urllib.error.HTTPError as e:
            if e.code == 404 or attempt == 4:
                raise
            time.sleep(3 * (attempt + 1))
        except Exception:
            if attempt == 4:
                raise
            time.sleep(3 * (attempt + 1))


def chunk_items(items):
    runs, run, size, chars = [], [], 0, 0
    for it in items:
        text = json.dumps(it, ensure_ascii=False)
        if run and size + len(text) > CHUNK:
            runs.append(run)
            run, size = [], 0
        run.append(it)
        size += len(text)
        chars += len(text)
    runs.append(run)
    return runs, chars


def stamp_of(s):
    """Changes whenever the conversation's files or what the user did to it in the app change.

    An empty -wal file counts as none: SQLite creates and removes one whenever anyone opens the database to
    read it, which changed the stamps of some 130 untouched agy conversations a round (2026-12-02)."""
    parts = []
    for p in (getattr(s, "db_path", None), (getattr(s, "db_path", None) or "") + "-wal", getattr(s, "path", None)):
        try:
            st = os.stat(p)
            parts.append("%d:%d" % (st.st_mtime, st.st_size) if st.st_size else "-")
        except (OSError, TypeError):
            parts.append("-")
    visual_mine = {k: v for k, v in (s.mine or {}).items() if k in ("title", "shape", "color")}
    mine = json.dumps([visual_mine, runner.STORE.session_notify_fields(s.id, 0)[1:]], sort_keys=True, ensure_ascii=False)
    # Refresh unchanged offline mirrors once when the transcript projection changes.
    return "chat-v2:" + "|".join(parts) + "|" + mine


def load_sent():
    try:
        with open(SENT) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_sent(sent):
    tmp = SENT + ".%s.tmp" % os.getpid()
    with open(tmp, "w") as f:
        json.dump(sent, f, separators=(",", ":"))
    os.replace(tmp, SENT)


def to_send_delta(items, before, held, allow_delete=False):
    """The items to push, whether they start over, current digests, and removed IDs."""
    digests = {str(it["id"]): d for it, d in items}
    held_count = 0 if held is None else held
    if before is not None and held_count == len(before):
        removed = [k for k in before.keys() if k not in digests]
        if not removed or (allow_delete and len(removed) <= len(items)):
            return [it for it, d in items if before.get(str(it["id"])) != d], False, digests, removed
    return [it for it, _ in items], True, digests, []


def to_send(items, before, held):
    """The items to push and whether they start the conversation over.

    `before` is what SENT says swarmd holds ({id: digest}), `held` how many items swarmd says it has. When they
    agree and nothing it holds has gone, only new and changed items go; otherwise everything does."""
    sent, first, digests, _ = to_send_delta(items, before, held, allow_delete=False)
    return sent, first, digests


def main():
    machine = sys.argv[1]
    dry = "--dry" in sys.argv
    store = runner.STORE
    store.catalog()
    store.scan()
    manifest = {"stamps": {}, "counts": {}} if dry else call("GET", "manifest?versioned=1")
    have, counts = manifest["stamps"], manifest.get("counts") or {}
    versions = manifest.get("versions") or {}
    allow_delete = manifest.get("delete_ids") is True
    sent = load_sent()
    sessions = sorted(store.sessions.values(), key=lambda s: -(s.updated or 0))
    print(len(sessions), "conversations here,", len(have), "in swarmd", flush=True)
    total = {"pushed": 0, "whole": 0, "skipped": 0, "items": 0, "characters": 0, "cut": 0, "failed": 0}
    for n, s in enumerate(sessions):
        try:
            stamp = stamp_of(s)
            if have.get(s.id) == stamp:
                total["skipped"] += 1
                continue
            with store.lock:
                s.read_db()
                detail = s.detail()
                summary = s.summary()
            items = detail.pop("items")
            if not summary.get("updated"):
                summary["updated"] = detail["updated"] = max([it.get("ts") or 0 for it in items] or [0])
            texts = []
            for it in items:
                if it.get("live") is True:
                    continue
                text = json.dumps(it, ensure_ascii=False)
                if len(text) > ITEM_MAX:
                    total["cut"] += 1
                    it = {k: v for k, v in it.items() if k in ("id", "ord", "ts", "kind")}
                    it["text"] = "(too long to store in hub: %d chars)" % len(text)
                    text = json.dumps(it, ensure_ascii=False)
                texts.append((it, text))
            version = versions.get(s.id, 0)
            cached = sent.get(s.id) or {}
            before = cached.get("digests") if cached.get("version") == version else None
            hashed = [(it, zlib.crc32(text.encode())) for it, text in texts]
            items, first, digests, removed_ids = to_send_delta(
                hashed, before, counts.get(s.id), allow_delete=allow_delete)
            runs, chars = chunk_items(items)
            if not dry:
                def push_runs(batch_runs, is_first, base_ver, rem):
                    upload_id = uuid.uuid4().hex
                    for i, run in enumerate(batch_runs):
                        last = i == len(batch_runs) - 1
                        use_delta = last and bool(rem)
                        payload = {
                            "machine": machine, "id": s.id, "summary": summary, "detail": detail,
                            "upload_id": upload_id, "batch": i, "base_version": base_ver,
                            "stamp": stamp if last else "", "first": is_first and i == 0, "items": run}
                        if use_delta:
                            payload["removed_ids"] = rem
                            post_delta(payload)
                        else:
                            call("POST", "session", payload)

                try:
                    push_runs(runs, first, version, removed_ids)
                except urllib.error.HTTPError as e:
                    if removed_ids and e.code == 404:
                        # Hub rolled back mid-sync to a version without /sync/session-delta: re-read manifest and replace.
                        allow_delete = False
                        fresh = call("GET", "manifest?versioned=1")
                        versions.update(fresh.get("versions") or {})
                        version = versions.get(s.id, 0)
                        items = [it for it, _ in hashed]
                        first = True
                        removed_ids = []
                        runs, chars = chunk_items(items)
                        push_runs(runs, True, version, [])
                    else:
                        raise
                sent[s.id] = {"version": version + 1, "digests": digests}
            total["items"] += len(items)
            total["characters"] += chars
            total["pushed"] += 1
            total["whole"] += first
            # A conversation read here is not needed again: let go of its steps so memory stays flat.
            s.steps.clear() if hasattr(s, "steps") else None
            s.db_items = []
            s.db_stamp = None
        except Exception as e:
            total["failed"] += 1
            print("failed", s.id, type(e).__name__, e, flush=True)
        if n % 25 == 24:
            print(n + 1, total, flush=True)
            dry or save_sent(sent)
    dry or save_sent(sent)
    print("done", total, flush=True)


if __name__ == "__main__":
    main()
