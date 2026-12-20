"""Keeping this runner's conversations, service state folders, and ~/artifacts files in R2.

Such a runner (AGENTIX_STATE=r2, set by the environment's container) may be replaced by another instance of the same
machine name at any time: the everyday one on a free host, or the stand-by one swarmd starts in Cloudflare when that
host is gone.
- Conversations (`conv/<sid>`) and service state folders (`files/<path>`) go to per-machine R2 keys
  `/state/<machine>/...` with monotonic versions, and are restored synchronously before hello.
- Artifacts (`~/artifacts/<scope>/<relPath>`) go to the global R2 prefix `/state/artifacts/<scope>/<relPath>`
  as individual files (incremental by sha256, soft-deleted to artifacts-trash/ on removal), synced asynchronously at
  turn end (`save`) and when runner's artifact scanner sees changes (`sync_artifacts`), and restored incrementally in
  a background thread on startup so connecting to swarmd is never blocked.
- Git worktrees are treated as ephemeral cache and are no longer snapshotted to R2.
"""

import hashlib
import io
import json
import mimetypes
import os
import queue
import re
import signal
import tarfile
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request

import moving
import shared

ENABLED = os.environ.get("AGENTIX_STATE") == "r2"
BASE = shared.hub_address()
HOME = os.path.expanduser("~")
VERSIONS = os.path.join(HOME, ".local", "share", "agentix", "r2-versions.json")
IN_PLACE_MARKER = os.path.join(HOME, ".local", "share", "agentix", "in-place-restart.json")
IN_PLACE_MAX_AGE = 60.0  # seconds: only a fresh same-machine SIGUSR1 restart skips blocking R2 restore
TIMEOUT = 300
ARTIFACT_MAX_BYTES = 50 * 1024 * 1024

_ARTIFACT_MIME = {
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".pdf": "application/pdf",
}
_SCOPE_RE = re.compile(r"^[A-Za-z0-9._-]+$")

_store = None
_jobs = queue.Queue()
_idle = threading.Event()
_idle.set()
_pending = 0
_failed_writes = set()  # jobs that have not been superseded by a successful write
_sync_conversations = True
_pending_sids = set()  # conversation ids queued or uploading to R2, carried across SIGUSR1 in-place restarts
_lock = threading.Lock()
_artifacts_lock = threading.Lock()
_artifacts_queued = set()
_org_blob = None  # the chat list's organization (archived, pinned, sections) still to be written to R2
_artifacts_restore_in_progress = False
_artifacts_restore_thread = None
_artifacts_restored = threading.Event()
_deferred_saves = set()  # interrupted uploads from a restart that still needs recovery
_worker_started = False
_stopping = threading.Event()
_versions = {}
# A folder is kept in R2 only once this instance has taken what R2 holds: an instance that wrote its still empty folder
# before the restore reached it replaced both Claude logins with empty archives, and then skipped them as its own newer
# write (2026-12-06, 04:28, the OAuth keepalive a minute after start while the restore ran for two).
_restored = threading.Event()
BEFORE_EXIT = []  # called on SIGTERM before the last writes (services.py stops its processes and keeps their state)


def log(*parts):
    print(time.strftime("%H:%M:%S"), "state:", *parts, flush=True)


def artifacts_dir():
    return os.path.join(HOME, "artifacts")


def _config(name):
    with open(os.path.join(HOME, ".config", "agentix", name)) as f:
        return f.read().strip()


def _request(method, key, data=None, headers=None):
    url = "%s/state/%s/%s" % (BASE, urllib.parse.quote(_config("machine")), urllib.parse.quote(key, safe="/"))
    req = urllib.request.Request(url, data=data, method=method, headers=dict({
        "Authorization": "Bearer " + _config("runner.key"), "User-Agent": "agentix-runner"}, **(headers or {})))
    return urllib.request.urlopen(req, timeout=TIMEOUT)


def _artifacts_request(method, rel="", data=None, headers=None):
    url = "%s/state/artifacts/%s" % (BASE, urllib.parse.quote(rel, safe="/"))
    req = urllib.request.Request(url, data=data, method=method, headers=dict({
        "Authorization": "Bearer " + _config("runner.key"), "User-Agent": "agentix-runner"}, **(headers or {})))
    return urllib.request.urlopen(req, timeout=TIMEOUT)


def _save_versions():
    os.makedirs(os.path.dirname(VERSIONS), exist_ok=True)
    tmp = VERSIONS + ".tmp"
    with open(tmp, "w") as f:
        json.dump(_versions, f)
    os.replace(tmp, VERSIONS)


def _put(key, blob, meta, fingerprint=None):
    """Writes one object a version above the last; an instance that fell behind takes the kept version and goes on."""
    with _lock:
        known = _versions.get(key) or {}
    if fingerprint and known.get("fingerprint") == fingerprint:
        return False
    version = int(known.get("version") or 0) + 1
    for _ in range(2):
        try:
            _request("PUT", key, blob, {"X-State-Version": str(version), "X-State-Meta": json.dumps(meta, ensure_ascii=False)[:1500],
                                        "Content-Type": "application/gzip"}).read()
            break
        except urllib.error.HTTPError as e:
            if e.code != 409 or known.get("pending"):
                raise
            version = int(json.loads(e.read() or b"{}").get("version") or version) + 1
    else:
        raise RuntimeError("%s: R2 kept refusing version %d" % (key, version))
    with _lock:
        _versions[key] = {"version": version, "fingerprint": fingerprint}
        _save_versions()
    return True


def files_key(path):
    return "files" + os.path.realpath(os.path.expanduser(path))


def _folder_fingerprint(folder, only=None):
    digest = hashlib.sha256()
    allow = set(only) if only is not None else None
    for root, dirs, files in os.walk(folder):
        dirs.sort()
        for name in sorted(files):
            if name.endswith((".tmp", ".r2tmp")):
                continue
            full = os.path.join(root, name)
            rel = os.path.relpath(full, folder)
            if allow is not None and rel not in allow:
                continue
            try:
                st = os.lstat(full)
            except OSError:
                continue
            digest.update(("%s\0%d\0%d\n" % (rel, st.st_size, st.st_mtime_ns)).encode())
    return digest.hexdigest()


def save_folder(path, only=None):
    """Keeps a services' state folder in R2 when it changed since the last write. True when it wrote.
    When `only` is given (iterable of relative paths, e.g. `{"auth.json"}`), only those files are hashed and archived."""
    folder = os.path.realpath(os.path.expanduser(path))
    if not ENABLED or not os.path.isdir(folder):
        return False
    allow = set(only) if only is not None else None
    fingerprint = _folder_fingerprint(folder, only=allow)
    with _lock:
        if (_versions.get(files_key(folder)) or {}).get("fingerprint") == fingerprint:
            return False
    if not _restored.is_set():
        log("not keeping", folder, "before the restore from R2 is done")
        return False
    out = io.BytesIO()
    kept = 0
    with tarfile.open(fileobj=out, mode="w:gz", compresslevel=6) as tar:
        for root, dirs, files in os.walk(folder):
            dirs.sort()
            for name in sorted(files):
                if name.endswith((".tmp", ".r2tmp")):
                    continue
                full = os.path.join(root, name)
                rel = os.path.relpath(full, folder)
                if allow is not None and rel not in allow:
                    continue
                try:
                    if os.path.isfile(full) and not os.path.islink(full):
                        tar.add(full, arcname="files/" + rel, recursive=False)
                        kept += 1
                except OSError:
                    continue
    if not kept:
        return False  # an empty folder never replaces what R2 keeps of it
    return _put(files_key(folder), out.getvalue(), {"path": folder}, fingerprint)


def _restore_folder(key, blob):
    """Writes a folder's files from its archive over what is there; files the archive lacks stay."""
    folder = key[len("files"):]
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
        for member in tar.getmembers():
            rel = moving._safe_rel(member.name, "files/") if member.isfile() and member.name.startswith("files/") else None
            if not rel:
                continue
            target = os.path.join(folder, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            tmp = target + ".r2tmp"
            with open(tmp, "wb") as f:
                f.write(tar.extractfile(member).read())
            if member.mode:
                try:
                    os.chmod(tmp, member.mode & 0o777)
                except OSError:
                    pass
            os.replace(tmp, target)
    return _folder_fingerprint(folder)


# Artifact single-file sync (~/artifacts/<scope>/<relPath> <-> R2 artifacts/<scope>/<relPath>) -----


def _valid_scope(name):
    return bool(name and not name.startswith(".") and name not in (".", "..") and _SCOPE_RE.fullmatch(name))


def _artifact_content_type(path):
    ext = os.path.splitext(path)[1].lower()
    if ext in _ARTIFACT_MIME:
        return _ARTIFACT_MIME[ext]
    return mimetypes.guess_type(path)[0] or "application/octet-stream"


def _file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _safe_artifact_target(root, rel):
    segs = rel.split("/")
    if len(segs) < 2 or not _valid_scope(segs[0]):
        return None
    for seg in segs[1:]:
        if not seg or seg in (".", "..") or "/" in seg or "\\" in seg or "\x00" in seg:
            return None
    real_root = os.path.realpath(root)
    candidate = os.path.realpath(os.path.join(real_root, *segs))
    if candidate == real_root or not candidate.startswith(real_root + os.sep):
        return None
    return candidate


def _iter_artifact_files(scope=None):
    root = artifacts_dir()
    if not os.path.isdir(root):
        return
    if scope is not None:
        if not _valid_scope(scope):
            return
        scopes = [scope] if os.path.isdir(os.path.join(root, scope)) else []
    else:
        try:
            scopes = sorted(d for d in os.listdir(root)
                            if _valid_scope(d) and not os.path.islink(os.path.join(root, d))
                            and os.path.isdir(os.path.join(root, d)))
        except OSError:
            return
    real_root = os.path.realpath(root)
    for sc in scopes:
        sc_dir = os.path.join(root, sc)
        if os.path.islink(sc_dir):
            continue
        for dirpath, dirnames, filenames in os.walk(sc_dir):
            dirnames[:] = sorted(d for d in dirnames
                                 if not d.startswith(".") and not os.path.islink(os.path.join(dirpath, d)))
            for name in sorted(filenames):
                if name.startswith(".") or name.endswith((".tmp", ".r2tmp")):
                    continue
                full = os.path.join(dirpath, name)
                if os.path.islink(full):
                    continue
                try:
                    real = os.path.realpath(full)
                    if not real.startswith(real_root + os.sep):
                        continue
                    st = os.stat(real)
                except OSError:
                    continue
                if not os.path.isfile(real):
                    continue
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                yield rel, real, st


def sync_artifacts_now(scope=None):
    """Incrementally syncs ~/artifacts/ (or one scope) to R2 by sha256, and soft-deletes removed files."""
    if not ENABLED:
        return {"uploaded": 0, "deleted": 0}
    if scope is not None and not _valid_scope(scope):
        return {"uploaded": 0, "deleted": 0}
    uploaded = 0
    deleted = 0
    seen = set()
    oversized = set()

    with _artifacts_lock:
        for rel, full, st in _iter_artifact_files(scope):
            vkey = "artifacts/" + rel
            if st.st_size > ARTIFACT_MAX_BYTES:
                oversized.add(vkey)
                log("artifacts skip (>50MB):", rel, st.st_size)
                continue
            seen.add(vkey)
            with _lock:
                known = _versions.get(vkey) or {}
            if (known.get("sha256") and known.get("size") == st.st_size
                    and known.get("mtime_ns") == st.st_mtime_ns):
                continue
            try:
                with open(full, "rb") as f:
                    data = f.read()
                st = os.stat(full)
            except OSError:
                continue
            if len(data) > ARTIFACT_MAX_BYTES:
                oversized.add(vkey)
                continue
            sha256 = hashlib.sha256(data).hexdigest()
            if known.get("sha256") == sha256:
                with _lock:
                    _versions[vkey] = {"sha256": sha256, "size": st.st_size, "mtime_ns": st.st_mtime_ns, "mtime": st.st_mtime}
                    _save_versions()
                continue
            headers = {
                "Content-Type": _artifact_content_type(full),
                "X-Artifact-Sha256": sha256,
                "X-Artifact-Mtime": repr(st.st_mtime),
            }
            _artifacts_request("PUT", rel, data, headers).read()
            with _lock:
                _versions[vkey] = {"sha256": sha256, "size": st.st_size, "mtime_ns": st.st_mtime_ns, "mtime": st.st_mtime}
                _save_versions()
            uploaded += 1

        # Missing files can only mean deletion after a successful inventory and download.
        if not _artifacts_restore_in_progress and _artifacts_restored.is_set():
            prefix = "artifacts/" + scope + "/" if scope is not None else "artifacts/"
            with _lock:
                stale = [k for k in list(_versions.keys())
                         if k.startswith(prefix) and k not in seen and k not in oversized]
            root = artifacts_dir()
            for vkey in stale:
                rel = vkey[len("artifacts/"):]
                target = _safe_artifact_target(root, rel)
                if target and os.path.exists(target):
                    continue
                _artifacts_request("DELETE", rel).read()
                with _lock:
                    _versions.pop(vkey, None)
                    _save_versions()
                deleted += 1

    if uploaded or deleted:
        log("artifacts synced", scope or "all", "uploaded=%d deleted=%d" % (uploaded, deleted))
    return {"uploaded": uploaded, "deleted": deleted}


def _restore_artifacts():
    """Incrementally pulls missing or newer files from R2 artifacts/ into ~/artifacts/ without blocking startup."""
    global _artifacts_restore_in_progress
    taken = 0
    try:
        if not ENABLED:
            return 0
        try:
            items = json.loads(_artifacts_request("GET", "").read())["items"]
            if not isinstance(items, list):
                raise ValueError("invalid artifact listing")
        except Exception as e:
            log("could not list artifacts R2:", e)
            return 0
        root = artifacts_dir()
        os.makedirs(root, exist_ok=True)
        failed = False
        for item in items:
            key = str(item.get("key") or "")
            remote_sha = str(item.get("sha256") or "").lower()
            remote_mtime = float(item.get("mtime") or item.get("uploaded") or 0)
            target = _safe_artifact_target(root, key)
            if not target:
                failed = True
                continue
            vkey = "artifacts/" + key
            try:
                if os.path.isfile(target):
                    st = os.stat(target)
                    with _lock:
                        known = _versions.get(vkey) or {}
                    if (known.get("sha256") and known.get("size") == st.st_size
                            and known.get("mtime_ns") == st.st_mtime_ns):
                        local_sha = known["sha256"]
                    else:
                        local_sha = _file_sha256(target)
                    if remote_sha and local_sha == remote_sha:
                        with _lock:
                            _versions[vkey] = {"sha256": local_sha, "size": st.st_size, "mtime_ns": st.st_mtime_ns, "mtime": st.st_mtime}
                            _save_versions()
                        continue
                    if remote_mtime > 0 and st.st_mtime > remote_mtime + 1.0:
                        # Local copy is strictly newer (e.g. written before an abrupt restart); let sync push it.
                        continue
                blob = _artifacts_request("GET", key).read()
                with _artifacts_lock:
                    # Re-check in case the agent wrote a newer file while we were downloading.
                    if os.path.isfile(target):
                        st_now = os.stat(target)
                        if remote_mtime > 0 and st_now.st_mtime > remote_mtime + 1.0:
                            continue
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    tmp = target + ".r2tmp"
                    with open(tmp, "wb") as f:
                        f.write(blob)
                    os.replace(tmp, target)
                    if remote_mtime > 0:
                        os.utime(target, (remote_mtime, remote_mtime))
                    st_after = os.stat(target)
                    sha = remote_sha or hashlib.sha256(blob).hexdigest()
                    with _lock:
                        _versions[vkey] = {"sha256": sha, "size": st_after.st_size, "mtime_ns": st_after.st_mtime_ns, "mtime": st_after.st_mtime}
                        _save_versions()
                taken += 1
            except Exception:
                failed = True
                log("artifacts restore failed", key, traceback.format_exc().strip().splitlines()[-1])
        if not failed:
            _artifacts_restored.set()
        if taken:
            log("restored", taken, "artifact files of", len(items), "from R2")
        return taken
    finally:
        _artifacts_restore_in_progress = False


def sync_artifacts(scope=None):
    """Queues an asynchronous incremental sync of ~/artifacts/ (or one scope) to R2."""
    global _pending
    if not ENABLED:
        return
    with _lock:
        if None in _artifacts_queued or (scope is not None and scope in _artifacts_queued):
            return
        _artifacts_queued.add(scope)
        _pending += 1
        _idle.clear()
    _jobs.put(("artifacts", scope))


# Conversation export & worker loop ------------------------------------------------------------------


def abort_waits():
    """Stop waiting on busy conversations during an in-place runner restart (the files stay on disk)."""
    _stopping.set()


def run_before_exit():
    for hook in BEFORE_EXIT:
        try:
            hook()
        except Exception:
            log("before-exit hook failed", traceback.format_exc().strip().splitlines()[-1])


def _export(s):
    """The conversation's archive once its turn has wound down: the runner may still show it at work for a moment."""
    for _ in range(30):
        try:
            return _store.export_conversation(s)
        except Exception as e:
            if "at work" not in str(e):
                raise
            if _stopping.wait(2):
                return None
    raise RuntimeError("still at work after a minute")


def _save(sid):
    try:
        s = _store.get(sid)
    except KeyError:
        # Neither the local catalog nor a successful restore has this session.
        with _lock:
            entry = _versions.get("conv/" + sid)
            if entry and entry.pop("pending", False):
                _save_versions()
        return
    if s is None or s.source not in ("claude", "cli", "codex") or type(s).__name__ == "ClaudeSubagent":
        return
    started = time.monotonic()
    blob = _export(s)
    if blob is None:
        return
    meta = moving.read_meta(blob)
    _put("conv/" + sid, blob, {"engine": meta.get("engine"), "cwd": meta.get("cwd"), "agent": meta.get("agent")})
    try:
        sync_artifacts_now()
    except Exception:
        log("artifacts sync failed", sid, traceback.format_exc().strip().splitlines()[-1])
    log("saved", sid, "in", "%.1f s" % (time.monotonic() - started))


def _work():
    global _pending, _worker_started
    _worker_started = True
    while True:
        job = _jobs.get()
        try:
            if job == ("org",):
                if not _save_org():
                    continue
            elif job[0] == "artifacts":
                scope = job[1]
                with _lock:
                    _artifacts_queued.discard(scope)
                sync_artifacts_now(scope)
            else:
                _save(job[1])
        except Exception:
            with _lock:
                _failed_writes.add(job)
            log("save failed", job, traceback.format_exc().strip().splitlines()[-1])
        else:
            with _lock:
                if job[0] == "conv":
                    _pending_sids.discard(job[1])
                if job == ("artifacts", None):
                    # A full sync covers every previously failed scope.
                    _failed_writes.difference_update({j for j in _failed_writes if j[0] == "artifacts"})
                else:
                    _failed_writes.discard(job)
        finally:
            with _lock:
                _pending -= 1
                if not _pending:
                    _idle.set()


def save(sid):
    """A turn of this conversation ended: keep it (and ~/artifacts changes) in R2, in the background."""
    global _pending
    if not ENABLED or not sid or _store is None:
        return
    if not _sync_conversations:
        return sync_artifacts()
    with _lock:
        if sid in _deferred_saves and not _restored.is_set():
            return  # never upload over an unresolved remote conversation
        _pending += 1
        _pending_sids.add(sid)
        _idle.clear()
    _jobs.put(("conv", sid))


ORG_KEY = "org"


def save_org(blob):
    """The chat list's organization changed (organize.json: archived, pinned, sections): keep it in R2 apart from
    the conversations, whose archives carry it only as it was at their last turn. A conversation archived after its
    last turn came back unarchived and pinned from them on a new disk (app-bugs#172, 2026-12-06)."""
    global _org_blob, _pending
    if not ENABLED or _store is None:
        return
    with _lock:
        queued = _org_blob is not None
        _org_blob = blob
        if queued or not _restored.is_set():
            return  # written once the restore is done, unless R2 holds a newer one
        _pending += 1
        _idle.clear()
    _jobs.put(("org",))


def _save_org():
    global _org_blob
    with _lock:
        blob, _org_blob = _org_blob, None
    if blob is not None:
        _put(ORG_KEY, blob, {}, hashlib.sha256(blob).hexdigest())
    return blob is not None


def _take_org(items):
    """After the conversations: R2's organization replaces what their archives brought, or this instance's goes up."""
    global _org_blob, _pending
    item = next((it for it in items if it["key"] == ORG_KEY), None)
    with _lock:
        have = int((_versions.get(ORG_KEY) or {}).get("version") or 0)
    if item and int(item.get("version") or 0) > have:
        blob = _request("GET", ORG_KEY).read()
        _store.restore_org(json.loads(blob))
        with _lock:
            _org_blob = None
            _versions[ORG_KEY] = {"version": int(item["version"]), "fingerprint": hashlib.sha256(blob).hexdigest()}
            _save_versions()
        return True
    blob = _store.org_blob()
    with _lock:
        _org_blob = blob
        _pending += 1
        _idle.clear()
    _jobs.put(("org",))
    return False


def mark_in_place_restart():
    """Write a short-lived one-shot local marker before exiting on SIGUSR1 so the immediately-starting
    same-machine runner can skip blocking R2 restore while preserving any interrupted conv uploads."""
    if not ENABLED:
        return False
    with _lock:
        pending_saves = sorted(_pending_sids | _deferred_saves)
    payload = {"ts": time.time(), "pid": os.getpid(), "pending_saves": pending_saves,
               "machine_restored": _restored.is_set(), "artifacts_restored": _artifacts_restored.is_set()}
    try:
        os.makedirs(os.path.dirname(IN_PLACE_MARKER), exist_ok=True)
        tmp = IN_PLACE_MARKER + ".tmp"
        with open(tmp, "w") as f:
            json.dump(payload, f)
        os.replace(tmp, IN_PLACE_MARKER)
        return True
    except OSError:
        return False


def consume_in_place_restart(max_age=IN_PLACE_MAX_AGE):
    """Consume (atomically unlink) the one-shot SIGUSR1 marker. Returns (True, pending_saves) only for
    a fresh restart with both restores complete. Keep interrupted saves on legacy markers."""
    verified, pending = _read_restart(max_age)
    if not _sync_conversations:
        pending = []
    elif ENABLED:
        # Record the recovery work before removing its only durable source.
        if defer_saves(pending):
            verified = False
    try:
        os.unlink(IN_PLACE_MARKER)
    except OSError:
        pass
    return verified, pending


def _read_restart(max_age):
    try:
        with open(IN_PLACE_MARKER) as f:
            raw = json.load(f)
    except (OSError, ValueError):
        raw = None
    if not ENABLED or not isinstance(raw, dict):
        return False, []
    try:
        age = time.time() - float(raw.get("ts") or 0.0)
    except (TypeError, ValueError):
        return False, []
    if not -5.0 <= age <= max_age:
        return False, []
    versions = os.path.isfile(VERSIONS)
    pending = raw.get("pending_saves")
    pending_saves = [s for s in pending if isinstance(s, str) and s] if isinstance(pending, list) else []
    if "machine_restored" not in raw:
        # A legacy marker cannot establish that a local session exists. The
        # version index may itself contain only interrupted saves.
        local = []
        for sid in pending_saves:
            try:
                if _store is not None and _store.get(sid) is not None:
                    local.append(sid)
            except KeyError:
                continue
        return False, local
    verified = versions and raw.get("machine_restored") is True and raw.get("artifacts_restored") is True
    return verified, pending_saves


def defer_saves(pending_saves):
    # The restart marker is one-shot. Retain unresolved saves in the version
    # index until a successful PUT or a verified newer remote copy replaces them.
    with _lock:
        _deferred_saves.update(k[5:] for k, v in _versions.items() if k.startswith("conv/") and v.get("pending"))
        unresolved = bool(_deferred_saves)
        _deferred_saves.update(pending_saves)
        for sid in pending_saves:
            _versions.setdefault("conv/" + sid, {})["pending"] = True
        if pending_saves:
            _save_versions()
        return unresolved


def skip_restore_in_place(pending_saves=()):
    """Fast path for same-machine SIGUSR1 restarts: local disk and agyhosts stayed intact, so mark R2
    restored immediately and sync any interrupted saves/org/artifacts asynchronously in the background."""
    _restored.set()
    _artifacts_restored.set()
    if not ENABLED or _store is None:
        return
    log("in-place restart, skipping blocking R2 restore")
    for sid in pending_saves or ():
        save(sid)
        with _lock:
            _deferred_saves.discard(sid)
    try:
        blob = _store.org_blob()
        fp = hashlib.sha256(blob).hexdigest()
        with _lock:
            have_fp = (_versions.get(ORG_KEY) or {}).get("fingerprint")
        if fp != have_fp:
            save_org(blob)
    except Exception:
        pass
    if _worker_started:
        sync_artifacts(None)


def flush(timeout=120):
    """Waits until every save asked for (including pending ~/artifacts changes) is written. True when it was."""
    if not ENABLED:
        return True
    deadline = time.monotonic() + timeout
    if _artifacts_restore_thread is not None:
        _artifacts_restore_thread.join(max(0, timeout))
    if not _restored.is_set() or not _artifacts_restored.is_set():
        return False
    if _worker_started:
        sync_artifacts(None)
    if not _idle.wait(max(0, deadline - time.monotonic())):
        return False
    with _lock:
        return (not _pending and not _failed_writes and _org_blob is None and not _deferred_saves
                and _restored.is_set() and _artifacts_restored.is_set())


def restore():
    """Restores conversations and service state folders synchronously from R2, and starts incremental
    ~/artifacts/ restoration in a background thread so connecting to swarmd is not blocked."""
    global _artifacts_restore_in_progress, _artifacts_restore_thread
    if not ENABLED or _store is None:
        _restored.set()
        return 0
    _artifacts_restored.clear()
    _artifacts_restore_in_progress = True
    _artifacts_restore_thread = threading.Thread(target=_restore_artifacts, daemon=True)
    _artifacts_restore_thread.start()
    return catch_up()


def catch_up():
    """Takes the conversations and folders R2 holds newer than this instance has. At start, and again once the
    instance this one replaces has let go of the machine: it goes on writing while this one restores (the fallback
    container kept three conversations' last turns in R2 after the listing, 2026-12-06)."""
    if not ENABLED or _store is None:
        return 0
    _restored.clear()
    failed = False
    try:
        items = json.loads(_request("GET", "").read())["items"]
        if not isinstance(items, list):
            raise ValueError("invalid machine state listing")
    except Exception as e:
        log("could not list R2:", e)
        return 0  # folders stay unsaved: what is on this disk may be emptier than what R2 keeps
    taken = 0
    for item in items:
        key, version = item["key"], int(item.get("version") or 0)
        if not (key.startswith("files/") or (_sync_conversations and key.startswith("conv/"))):
            continue
        with _lock:
            have = int((_versions.get(key) or {}).get("version") or 0)
        if version <= have:
            continue
        try:
            blob = _request("GET", key).read()
            keep_local = False
            if key.startswith("files/"):
                fingerprint = _restore_folder(key, blob)
            else:
                sid = key[len("conv/"):]
                with _lock:
                    pending = sid in _deferred_saves or sid in _pending_sids
                if pending:
                    try:
                        session = _store.get(sid)
                    except KeyError:
                        session = None
                    if session is not None:
                        keep_local = moving.keep_pending_archive(sid, _store.export_conversation(session), blob)
                if not keep_local:
                    _store.import_conversation(sid, blob, restore=True)
                fingerprint = None
            with _lock:
                _versions[key] = {"version": version, "fingerprint": fingerprint}
                if keep_local:
                    _versions[key]["pending"] = True
                elif key.startswith("conv/"):
                    _deferred_saves.discard(sid)
                _save_versions()
            if not keep_local:
                taken += 1
        except Exception:
            failed = True
            log("restore failed", key, traceback.format_exc().strip().splitlines()[-1])
    try:
        taken += _take_org(items)
    except Exception:
        failed = True
        log("restore failed", ORG_KEY, traceback.format_exc().strip().splitlines()[-1])
    if not failed:
        _restored.set()
        with _lock:
            pending = list(_deferred_saves)
        for sid in pending:
            save(sid)
            with _lock:
                _deferred_saves.discard(sid)
    if taken:
        log("restored", taken, "of", len(items), "from R2")
    return taken


def start(store, register_signal=True):
    """Called once by runner.py's main, before the link connects."""
    global _store, _versions, _worker_started, _sync_conversations
    _sync_conversations = getattr(shared.personal, "SYNC_CONVERSATIONS", True)
    _store = store
    _stopping.clear()
    if not ENABLED:
        return
    try:
        with open(VERSIONS) as f:
            _versions = json.load(f)
    except (OSError, ValueError):
        _versions = {}
    _worker_started = True
    threading.Thread(target=_work, daemon=True).start()

    if register_signal:
        def term(signum, frame):
            log("SIGTERM: writing what is left to R2")
            run_before_exit()
            os._exit(0 if flush(90) else 1)
        signal.signal(signal.SIGTERM, term)
