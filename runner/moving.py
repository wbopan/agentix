"""Packing and unpacking Claude Code and Antigravity conversations for R2 state persistence.

Claude Code keeps a conversation in ~/.claude/projects/<folder>/<id>.jsonl, plus a folder of the same name for its
subagents and large tool results. The archive is a gzipped tar: meta.json, transcript.jsonl and extra/<path>.
Antigravity keeps a conversation in ~/.gemini/antigravity-cli: conversations/<id>.db (SQLite), brain/<id>/ and
annotations/<id>.pbtxt.
"""

import datetime
import io
import json
import os
import re
import tarfile


def pack(transcript, folder, meta):
    """The archive of one conversation: its transcript file, its folder (if any) and `meta`."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz", compresslevel=6) as tar:
        data = json.dumps(meta, ensure_ascii=False).encode()
        info = tarfile.TarInfo("meta.json")
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
        tar.add(transcript, arcname="transcript.jsonl", recursive=False)
        if folder and os.path.isdir(folder):
            for root, _, files in os.walk(folder):
                for name in files:
                    path = os.path.join(root, name)
                    if os.path.isfile(path) and not os.path.islink(path):
                        tar.add(path, arcname="extra/" + os.path.relpath(path, folder), recursive=False)
    return out.getvalue()


def recwd(data, old, new):
    """Transcript lines say where they ran (`"cwd":"..."`): those under `old` now say `new`. Nothing else changes, so
    paths the conversation talked about stay as they were said."""
    if not old or old == new:
        return data
    o, n = json.dumps(old)[1:-1].encode(), json.dumps(new)[1:-1].encode()
    return re.sub(rb'("cwd":\s*")' + re.escape(o) + rb'(?=["/])', lambda m: m.group(1) + n, data)


def unpack(blob, project_dir, sid, new_cwd):
    """Writes a conversation's archive under `project_dir` (the folder's Claude Code project folder) as `sid`.
    Returns its meta. Nothing is written when the archive is not one."""
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
        members = {m.name: m for m in tar.getmembers() if m.isfile()}
        if "meta.json" not in members or "transcript.jsonl" not in members:
            raise ValueError("not a conversation archive")
        meta = json.loads(tar.extractfile(members["meta.json"]).read())
        if meta.get("session_id") != sid:
            raise ValueError("the archive is conversation %s, not %s" % (meta.get("session_id"), sid))
        old = meta.get("cwd")
        os.makedirs(project_dir, exist_ok=True)
        folder = os.path.join(project_dir, sid)
        for name, m in members.items():
            if not name.startswith("extra/"):
                continue
            rel = os.path.normpath(name[len("extra/"):])
            if rel.startswith("..") or os.path.isabs(rel):
                continue
            path = os.path.join(folder, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            data = tar.extractfile(m).read()
            with open(path, "wb") as f:
                f.write(recwd(data, old, new_cwd) if name.endswith(".jsonl") else data)
        transcript = recwd(tar.extractfile(members["transcript.jsonl"]).read(), old, new_cwd)
        path = os.path.join(project_dir, sid + ".jsonl")
        tmp = path + ".moving"
        with open(tmp, "wb") as f:
            f.write(transcript)
        os.replace(tmp, path)
    return meta


def read_meta(blob):
    """The meta.json of an archive made here."""
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
        return json.loads(tar.extractfile("meta.json").read())


def keep_pending_archive(sid, local, remote):
    """Compare payload files before extraction. Only whole JSONL lines can be appended."""
    def payload(blob):
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
            files = {m.name: tar.extractfile(m).read() for m in tar if m.isfile()}
        meta = json.loads(files.pop("meta.json"))
        engine = meta.get("engine")
        main = {"claude-code": "transcript.jsonl", "codex": "rollout.jsonl", "antigravity": "agy.db"}.get(engine)
        if meta.get("session_id") != sid or main not in files:
            raise ValueError("invalid pending conversation archive")
        return engine, files

    def contains(newer, older):
        for name, data in older.items():
            current = newer.get(name)
            if current == data:
                continue
            if (current is None or not name.endswith(".jsonl") or not current.startswith(data)
                    or (data and not data.endswith(b"\n")) or not current.endswith(b"\n")):
                return False
        return True

    local_engine, here = payload(local)
    remote_engine, there = payload(remote)
    if local_engine == remote_engine:
        if contains(here, there):
            return True
        if contains(there, here):
            return False
    raise ValueError("pending conversation conflicts with remote archive: " + sid)


def _add_bytes(tar, name, data):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    tar.addfile(info, io.BytesIO(data))


def _add_tree(tar, folder, prefix):
    if folder and os.path.isdir(folder):
        for root, _, files in os.walk(folder):
            for name in files:
                path = os.path.join(root, name)
                if os.path.isfile(path) and not os.path.islink(path):
                    tar.add(path, arcname=prefix + os.path.relpath(path, folder), recursive=False)


def _safe_rel(name, prefix):
    rel = os.path.normpath(name[len(prefix):])
    return None if rel.startswith("..") or os.path.isabs(rel) else rel


def pack_agy(root, sid, meta):
    import sqlite3
    import tempfile
    out = io.BytesIO()
    with tempfile.TemporaryDirectory() as tmp:
        copy = os.path.join(tmp, "agy.db")
        src = sqlite3.connect("file:%s?mode=ro" % os.path.join(root, "conversations", sid + ".db"), uri=True)
        dst = sqlite3.connect(copy)
        try:
            src.backup(dst)  # a consistent copy, WAL included, while agy may hold the database open
        finally:
            dst.close()
            src.close()
        with tarfile.open(fileobj=out, mode="w:gz", compresslevel=6) as tar:
            _add_bytes(tar, "meta.json", json.dumps(dict(meta, engine="antigravity"), ensure_ascii=False).encode())
            tar.add(copy, arcname="agy.db", recursive=False)
            ann = os.path.join(root, "annotations", sid + ".pbtxt")
            if os.path.isfile(ann):
                tar.add(ann, arcname="annotation.pbtxt", recursive=False)
            _add_tree(tar, os.path.join(root, "brain", sid), "brain/")
    return out.getvalue()


def unpack_agy(blob, root, sid):
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
        members = {m.name: m for m in tar.getmembers() if m.isfile()}
        meta = json.loads(tar.extractfile(members["meta.json"]).read())
        if meta.get("session_id") != sid or "agy.db" not in members:
            raise ValueError("not an archive of Antigravity conversation %s" % sid)
        for name, m in members.items():
            if name.startswith("brain/"):
                rel = _safe_rel(name, "brain/")
                if rel:
                    path = os.path.join(root, "brain", sid, rel)
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                    with open(path, "wb") as f:
                        f.write(tar.extractfile(m).read())
        if "annotation.pbtxt" in members:
            os.makedirs(os.path.join(root, "annotations"), exist_ok=True)
            with open(os.path.join(root, "annotations", sid + ".pbtxt"), "wb") as f:
                f.write(tar.extractfile(members["annotation.pbtxt"]).read())
        db = os.path.join(root, "conversations", sid + ".db")
        os.makedirs(os.path.dirname(db), exist_ok=True)
        with open(db + ".moving", "wb") as f:
            f.write(tar.extractfile(members["agy.db"]).read())
        for stale in (db + "-wal", db + "-shm"):
            if os.path.exists(stale):
                os.remove(stale)
        os.replace(db + ".moving", db)
    return meta


def pack_codex(rollout_bytes, meta, rollout_rel=None):
    """Archive one Codex conversation rollout JSONL + meta.json for R2 state persistence."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz", compresslevel=6) as tar:
        full_meta = dict(meta, engine="codex")
        if rollout_rel:
            full_meta["rollout_rel"] = rollout_rel
        _add_bytes(tar, "meta.json", json.dumps(full_meta, ensure_ascii=False).encode())
        _add_bytes(tar, "rollout.jsonl", rollout_bytes)
    return out.getvalue()


_CODEX_CANONICAL_REL_RE = re.compile(
    r"^\d{4}/\d{2}/\d{2}/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-.+\.jsonl$"
)


def _canonical_codex_rollout_rel(sid, raw_bytes, meta, rel_hint=None):
    """Ensure unpacked Codex rollouts always use Codex's canonical `YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<sid>.jsonl`
    layout. Empirically verified on Codex 0.177.3 + codex-acp 2.14.0: with a canonical path, `session/resume` natively
    discovers the rollout and backfills `state_5.sqlite` (even on an empty DB or changed cwd), whereas a flat
    `rollout-<sid>.jsonl` path is rejected with `does not have a canonical rollout filename`."""
    if rel_hint:
        norm = os.path.normpath(str(rel_hint).lstrip("/")).replace("\\", "/")
        if norm.endswith(".zst"):
            norm = norm[:-4]
        if not norm.startswith("..") and not os.path.isabs(norm) and _CODEX_CANONICAL_REL_RE.match(norm):
            return norm
    dt = None
    # Try line-0 session_meta timestamp from the rollout JSONL first.
    if raw_bytes:
        try:
            first_line = raw_bytes.split(b"\n", 1)[0]
            obj = json.loads(first_line)
            ts = obj.get("timestamp") or (obj.get("payload") or {}).get("timestamp")
            if isinstance(ts, str) and ts:
                dt = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00"))
        except Exception:
            dt = None
    if dt is None and meta and meta.get("created"):
        try:
            dt = datetime.datetime.fromtimestamp(float(meta["created"]), tz=datetime.timezone.utc)
        except Exception:
            dt = None
    if dt is None:
        dt = datetime.datetime.now(datetime.timezone.utc)
    dt = dt.astimezone(datetime.timezone.utc)
    return "%04d/%02d/%02d/rollout-%04d-%02d-%02dT%02d-%02d-%02d-%s.jsonl" % (
        dt.year, dt.month, dt.day,
        dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second,
        sid,
    )


def unpack_codex(blob, sessions_root, sid, new_cwd):
    """Unpack a Codex conversation archive into `sessions_root` (rewriting `cwd` via `recwd`).
    Always writes to a canonical dated rollout filename so Codex natively resumes and backfills
    `state_5.sqlite` on demand. Returns (meta, written_rollout_path)."""
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
        members = {m.name: m for m in tar.getmembers() if m.isfile()}
        if "meta.json" not in members or "rollout.jsonl" not in members:
            raise ValueError("not a Codex conversation archive")
        meta = json.loads(tar.extractfile(members["meta.json"]).read())
        if meta.get("session_id") != sid:
            raise ValueError("the archive is conversation %s, not %s" % (meta.get("session_id"), sid))
        old = meta.get("cwd")
        raw_orig = tar.extractfile(members["rollout.jsonl"]).read()
        rel_norm = _canonical_codex_rollout_rel(sid, raw_orig, meta, rel_hint=meta.get("rollout_rel"))
        target = os.path.join(sessions_root, rel_norm)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        raw = recwd(raw_orig, old, new_cwd)
        tmp = target + ".moving"
        with open(tmp, "wb") as f:
            f.write(raw)
        os.replace(tmp, target)
    return meta, target
