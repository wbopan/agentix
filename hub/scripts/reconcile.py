"""Compare a frozen Hub import and independent file inventory with an offline restore."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys

HUB = ".agentix/hub/"
BUCKET = HUB + "state/objects.db"
UPLOADS = ".local/share/agentix/uploads/"


def require(condition):
    if not condition:
        raise ValueError("Invalid input")


def read_json(raw):
    # Node expects TEXT. SQLite's json_extract and JSON.parse disagree on duplicate keys.
    require(isinstance(raw, str))

    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs))
        return obj

    def invalid_constant(_):
        raise ValueError("Invalid JSON number")

    return json.loads(raw, object_pairs_hook=unique, parse_constant=invalid_constant)


def regular(root, name):
    require(all(part not in ("", ".", "..") for part in name.split("/")))
    path = root.absolute() / name
    require(path.resolve(strict=True) == path and path.is_file())
    return path


def fingerprint(stream):
    size = 0
    digest = hashlib.sha256()
    while chunk := stream.read(1024 * 1024):
        size += len(chunk)
        digest.update(chunk)
    return [size, digest.hexdigest()]


def frozen(path):
    # immutable ignores WAL and rollback journals. Never accept a live or torn generation.
    for suffix in ("-wal", "-journal", "-shm"):
        require(not os.path.lexists(str(path) + suffix))
    db = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
    db.execute("PRAGMA trusted_schema=OFF")
    return closing(db)


class Restore:
    def __init__(self, root, group):
        self.home = root / "home"
        self.record = read_json(regular(root, "manifest.json").read_text(encoding="utf-8"))
        require(self.record["version"] == 1 and self.record["group"] == group)
        self.files = self.record["files"]

    def checked(self, name):
        path = regular(self.home, name)
        with path.open("rb") as f:
            require(fingerprint(f) == self.files[name])
        return path


def mirrors(db):
    result = {}
    for session, machine, summary, detail, archived, worker, sort, stamp in db.execute(
            "SELECT id,machine,summary,detail,archived,worker,sort,stamp FROM sessions"):
        digest = hashlib.sha256(json.dumps([summary, detail, worker, sort, stamp], allow_nan=False).encode())
        count = 0
        for item in db.execute("SELECT id,ord,body FROM items WHERE session=? ORDER BY id", (session,)):
            digest.update(json.dumps(item, allow_nan=False).encode() + b"\n")
            count += 1
        result[session] = (machine, archived, count, digest.hexdigest())
    require(sum(r[2] for r in result.values()) == db.execute("SELECT count(*) FROM items").fetchone()[0])
    return result


def compare_board(source, restored, emit):
    # Completed batches keep a stamped receipt so clients can retry a lost response.
    for label, db in (("source", source), ("restore", restored)):
        for sid, in db.execute("SELECT session FROM mirror_uploads WHERE stamp=''"):
            emit("pending", kind="mirror_uploads", session=sid, side=label)
        for sid, in db.execute("SELECT DISTINCT session FROM mirror_stage"):
            emit("pending", kind="mirror_stage", session=sid, side=label)
    expected, actual = mirrors(source), mirrors(restored)
    for sid in sorted(expected.keys() | actual.keys()):
        before, after = expected.get(sid), actual.get(sid)
        row = before or after
        status = "unexpected" if not before else "missing" if not after else "ok" if before == after else "changed"
        emit(status, kind="mirror", session=sid, source_machine=row[0], archived=row[1], items=row[2],
             restored_items=after[2] if after else None)

    for kind, sql in (
        # Pagination breaks equal retirement times by insertion order, independently per agent.
        ("retired", """SELECT session,machine,agent,at,
                    CASE WHEN agent IS NOT NULL THEN row_number() OVER (
                      PARTITION BY agent,at ORDER BY rowid DESC) END FROM retired"""),
        ("assignment", "SELECT session_id,machine,name FROM agents WHERE session_id<>''"),
    ):
        old = set(source.execute(sql))
        new = set(restored.execute(sql))
        for row in sorted(old | new, key=lambda r: r[0]):
            sid, machine = row[:2]
            status = "ok" if row in old and row in new else "changed"
            if sid not in actual or actual[sid][0] != machine:
                status = "unresolved"
            emit(status, kind=kind, session=sid, source_machine=machine, agent=row[2])


def attachments(db):
    refs = Counter()
    for mid, agent, raw in db.execute(
            "SELECT id,agent,attached_outputs FROM user_messages WHERE attached_outputs != '[]'"):
        outputs = read_json(raw)
        require(isinstance(outputs, list))
        for item in outputs:
            if item["kind"] != "link":
                require(item["kind"] == "file" and isinstance(item["ref"], str) and item["ref"])
                refs[mid, agent, item["ref"]] += 1
    return refs


def parse_metadata(raw):
    try:
        value = read_json(raw)
        if not isinstance(value, dict) or value.keys() - {"customMetadata", "httpMetadata"}:
            return None
        if not all(isinstance(v, dict) for v in value.values()):
            return None
        if not all(isinstance(v, str) for v in value.get("customMetadata", {}).values()):
            return None
        json.dumps(value, allow_nan=False)
        return value
    except (TypeError, ValueError):
        return None


def archive_metadata_valid(metadata):
    custom = metadata.get("customMetadata", {})
    version = custom.get("version", "")
    if not re.fullmatch("[1-9][0-9]{0,15}", version) or int(version) > 2**53 - 1:
        return False
    try:
        json.dumps(read_json(custom.get("meta", "{}")), allow_nan=False)
        return True
    except ValueError:
        return False


def objects(db, record):
    result, metadata = {}, {}
    latest = None
    for rid, key, uploaded, typ, size, raw in db.execute(
            "SELECT rowid,key,uploaded,typeof(body),length(body),metadata FROM objects"):
        require(typ == "blob" and isinstance(key, str) and key)
        metadata[key] = parse_metadata(raw)
        # Read slices on Python versions predating sqlite3.Blob.
        digest = hashlib.sha256()
        step = 1024 * 1024
        for offset in range(0, size, step):
            chunk, = db.execute("SELECT substr(body,?,?) FROM objects WHERE rowid=?",
                                (offset + 1, step, rid)).fetchone()
            require(len(chunk) == min(step, size - offset))
            digest.update(chunk)
        result[key] = [size, digest.hexdigest()]
        latest = uploaded if latest is None else max(latest, uploaded)
    require(record["databases"][BUCKET] == dict(objects=len(result), max_uploaded_ms=latest,
                                                 bytes=sum(r[0] for r in result.values())))
    return result, metadata


def check_files(inventory, refs, blobs, metadata, core, cold, emit):
    # Only exact object names go into this map. Never interpret one as a pathname.
    seen_keys, seen_refs, seen_uploads = set(), set(), set()
    origins = defaultdict(set)
    versions = defaultdict(set)
    rows = []
    with inventory.open(encoding="utf-8") as lines:
        for line in lines:
            row = read_json(line)
            machine, mid, ref, key, path = (row[k] for k in (
                "source_machine", "message_id", "ref", "object_key", "target_rel"))
            require(all(v is None or isinstance(v, str) and v for v in (machine, mid, ref, key, path)))
            require((mid is None) == (ref is None))
            if mid:
                seen_refs.add((mid, ref))
                origins[mid, ref].add(machine)
                versions[mid, ref].add((row["size"], row["sha256"]))
            rows.append(row)

    for mid, ref in sorted(refs - seen_refs):
        emit("unmapped", kind="file", message_id=mid, ref=ref, source_machine=None)
    for row in rows:
        machine, mid, ref, key, path, size, sha = (row[k] for k in (
            "source_machine", "message_id", "ref", "object_key", "target_rel", "size", "sha256"))
        issues = []
        if row.get("status", "ok") != "ok":
            issues.append("unresolved_source")
        if not machine or (mid and ((mid, ref) not in refs or len(origins[mid, ref]) != 1)):
            issues.append("unknown_origin")
        if mid and len(versions[mid, ref]) != 1:
            issues.append("conflicting_sources")
        if not key and not path:
            issues.append("unmapped")
        if type(size) is not int or size < 0 or not isinstance(sha, str) or not re.fullmatch("[0-9a-f]{64}", sha):
            issues.append("missing_fingerprint")
        if key:
            seen_keys.add(key)
            if "\0" in key:
                # Node 22 truncates these names while listing a bucket.
                issues.append("unsafe_key")
            if key not in blobs:
                issues.append("missing_object")
            else:
                if blobs[key] != [size, sha]:
                    issues.append("object_mismatch")
                archive = not key.startswith(("artifacts/", "durable/", "artifacts-trash/")) and re.fullmatch(
                    r"[A-Za-z0-9._-]+/(?:org|(?:conv|files)/.+)", key, re.DOTALL)
                if metadata[key] is None or (archive and not archive_metadata_valid(metadata[key])):
                    issues.append("invalid_metadata")
                if (archive or "metadata" in row) and (row.get("metadata") is None or row["metadata"] != metadata[key]):
                    issues.append("metadata_mismatch")
        if path:
            restore = cold
            if path.startswith(UPLOADS):
                restore = core
                seen_uploads.add(path)
            elif not path.startswith(("artifacts/", "durable/")):
                restore = None
            if not restore or path not in restore.files:
                issues.append("unmapped_target")
            else:
                try:
                    restore.checked(path)
                    if restore.files[path] != [size, sha]:
                        issues.append("file_mismatch")
                except (ValueError, OSError, RuntimeError):
                    issues.append("unverified_file")
        emit("difference" if issues else "ok", kind="file", source_machine=machine, message_id=mid,
             ref=ref, object_key=key, target_rel=path, size=size, sha256=sha, issues=issues)

    for key in sorted(blobs.keys() - seen_keys):
        emit("unexpected", kind="object", object_key=key)
    for path in sorted(core.files.keys() - seen_uploads):
        if path.startswith(UPLOADS):
            emit("unexpected", kind="upload", target_rel=path)
    for key, value in sorted(blobs.items()):
        if key.startswith("artifacts/"):
            other = "durable/" + key[len("artifacts/"):]
            if other in blobs:
                emit("ok" if value == blobs[other] else "conflict", kind="alias",
                     preferred=key, fallback=other)


def reconcile(args, emit):
    core = Restore(args.core, "core")
    cold = Restore(args.cold, "cold") if args.cold else None
    record = core.record
    require(record["hub"] is True and record["bucket_source"] > 0 and record["source"] > 0)
    snapshot = read_json(core.checked(HUB + "manifest.json").read_text(encoding="utf-8"))
    target = core.checked(HUB + "hub.db")
    require(snapshot["format"] == 1 and snapshot["sha256"] == core.files[HUB + "hub.db"][1])
    source = regular(args.source.parent, args.source.name)
    require(not source.samefile(target))
    with frozen(source) as src, frozen(target) as dst, frozen(core.checked(BUCKET)) as bucket:
        for db in (src, dst):
            require(db.execute("SELECT value FROM hub_meta WHERE key='boot'").fetchone() == (snapshot["boot"],))
            require(db.execute("SELECT coalesce(max(g),999999999999) FROM hub_events").fetchone() == (snapshot["head"],))
        compare_board(src, dst, emit)
        refs, actual = attachments(src), attachments(dst)
        require(actual == Counter((item["message_id"], item["agent"], item["ref"])
                                  for item in snapshot["attachments"]))
        for mid, agent, ref in sorted(refs.keys() | actual.keys()):
            if refs[mid, agent, ref] != actual[mid, agent, ref]:
                emit("changed", kind="reference", message_id=mid, agent=agent, ref=ref)
        # Message ownership matters to Overview, but does not establish the original machine.
        keys = {(mid, ref) for mid, _, ref in refs}
        blobs, metadata = objects(bucket, record)
        check_files(regular(args.inventory.parent, args.inventory.name), keys, blobs, metadata, core, cold, emit)
    emit("ok", kind="generation", source=record["source"], bucket_source=record["bucket_source"],
         cold_source=cold.record["source"] if cold else None, boot=snapshot["boot"], head=snapshot["head"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("source", "core", "cold", "inventory", "report"):
        parser.add_argument("--" + arg, type=Path, required=arg != "cold")
    args = parser.parse_args()
    os.umask(0o077)
    counts = Counter()
    with args.report.open("x", encoding="utf-8") as report:
        def emit(status, **fields):
            counts[status] += 1
            print(json.dumps(dict(status=status, **fields), allow_nan=False), file=report)

        reconcile(args, emit)
    print(json.dumps(counts, sort_keys=True))
    return int(any(status != "ok" for status in counts))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, TypeError, RuntimeError, KeyError, OSError, sqlite3.Error) as exc:
        print(f"Cannot verify frozen inputs ({type(exc).__name__}). Discard any incomplete report.", file=sys.stderr)
        sys.exit(2)
