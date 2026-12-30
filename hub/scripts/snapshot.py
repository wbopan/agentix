"""Export a Node Hub without starting the server, its timers or its engines."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import time


def now_ms():
    return time.time_ns() // 1_000_000


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def manifest(db):
    if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise ValueError("Snapshot failed quick_check")
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise ValueError("Snapshot failed foreign_key_check")

    db.row_factory = sqlite3.Row
    tables = [name for name, in db.execute(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name")]
    boot = db.execute("SELECT value FROM hub_meta WHERE key='boot'").fetchone()
    if not boot or not boot[0]:
        raise ValueError("Missing Hub event log identity")
    counts = {}
    for name in tables:
        quoted = name.replace('"', '""')
        counts[name] = db.execute(f'SELECT count(*) FROM "{quoted}"').fetchone()[0]
    # Match ALARM_TIMES in src/board/schema.ts. Receipt expiry never wakes the board.
    deadlines = {}
    for key, source in (
        ("later", "SELECT at AS due FROM later"),
        ("ci_watches", "SELECT expires AS due FROM ci_watches"),
        ("retry", "SELECT retry_at AS due FROM agents WHERE retry_at > 0"),
        ("holding", "SELECT holding_due AS due FROM agents WHERE holding_due > 0"),
    ):
        deadlines[key] = dict(db.execute(
            f"SELECT count(*) AS count, min(due) AS earliest_ms FROM ({source})").fetchone())
    attachments = []
    for mid, agent, machine, raw in db.execute("""
        SELECT m.id, m.agent, a.machine, m.attached_outputs FROM user_messages m
        LEFT JOIN agents a ON a.name=m.agent WHERE m.attached_outputs != '[]' ORDER BY m.seq
    """):
        outputs = json.loads(raw)
        if not isinstance(outputs, list):
            raise ValueError("Invalid attachment list")
        for item in outputs:
            if item["kind"] == "link":
                continue
            if item["kind"] != "file" or not isinstance(item["ref"], str) or not item["ref"]:
                raise ValueError("Invalid attachment reference")
            # These are opaque references, never paths to open with the backup user's privileges.
            attachments.append(dict(message_id=mid, agent=agent, machine=machine, ref=item["ref"]))
    approvals = []
    if "artifact_approvals" in tables:
        approvals = [dict(row) for row in db.execute(
            "SELECT session,rel_path,sha256,mtime FROM artifact_approvals ORDER BY session,rel_path")]
    return dict(
        schema_version=db.execute("PRAGMA schema_version").fetchone()[0],
        boot=boot[0], head=db.execute("SELECT coalesce(max(g),999999999999) FROM hub_events").fetchone()[0],
        sequences=dict(db.execute("SELECT name,seq FROM sqlite_sequence ORDER BY name")),
        counts=counts, deadlines=deadlines, attachments=attachments, approvals=approvals,
        earliest_ms=min((d["earliest_ms"] for d in deadlines.values() if d["count"]), default=None),
        host_alarm_ms=db.execute("SELECT min(at) FROM host_alarm").fetchone()[0],
        last_post_seq=db.execute("SELECT max(seq) FROM posts").fetchone()[0],
        last_message_seq=db.execute("SELECT max(seq) FROM user_messages").fetchone()[0],
    )


def snapshot(data, output):
    source = (data / "hub.db").resolve(strict=True)
    output.mkdir(mode=0o700)  # A failed export cannot replace a previous generation.
    try:
        export_database(source, output)
    except BaseException:
        # Never sweep the parent or touch a generation we did not create.
        for name in ("manifest.tmp", "hub.db-journal", "hub.db-wal", "hub.db-shm", "hub.db"):
            (output / name).unlink(missing_ok=True)
        raise


def export_database(source, output):
    target = output / "hub.db"
    started = now_ms()
    # sqlite3.backup retries BUSY/LOCKED independently of the connection timeout.
    last_progress = time.monotonic()
    deadline = last_progress + 300

    def progress(status, remaining, total):
        nonlocal last_progress
        if time.monotonic() >= deadline:
            raise TimeoutError("Hub snapshot exceeded the five-minute read window")
        if status in (sqlite3.SQLITE_OK, sqlite3.SQLITE_DONE):
            last_progress = time.monotonic()
        elif time.monotonic() - last_progress > 5:
            raise TimeoutError("Snapshot blocked by another SQLite connection")

    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=5)) as live:
        live.execute("PRAGMA query_only=ON")
        live.execute("BEGIN")
        live.execute("SELECT count(*) FROM sqlite_schema").fetchone()  # Pin one WAL read view.
        with closing(sqlite3.connect(target)) as copy:
            live.backup(copy, pages=512, progress=progress)
        live.rollback()
    # All watermarks, including the scheduler state, belong to the copy, never a later live read.
    with closing(sqlite3.connect(target.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as frozen:
        frozen.execute("PRAGMA trusted_schema=OFF")
        fields = manifest(frozen)
    record = dict(format=1, source=str(source), started_ms=started, sha256=digest(target),
                  finished_ms=now_ms(), **fields)
    pending = output / "manifest.tmp"
    with pending.open("x", encoding="utf-8") as f:
        json.dump(record, f, sort_keys=True, allow_nan=False)
        f.flush()
        os.fsync(f.fileno())
    pending.rename(output / "manifest.json")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    snapshot(args.data, args.output)
