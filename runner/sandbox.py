#!/usr/bin/env python3
"""A thin sandbox around engine processes: bubblewrap on Linux, Seatbelt (sandbox-exec) on macOS, or none.

Each engine process runs in the sandbox of its thread: the folder it starts in, or the whole
~/worktrees/<agent>/ when that folder is one of an agent's worktrees. Inside it:

- the system and everything outside the home folder are read-only;
- the home folder stays writable (engine logins, caches, toolchains, the shared drive and artifacts), except
  ~/worktrees, where only the thread's own folder can be seen at all;
- /tmp is the thread's own folder (~/.cache/agentix-sandbox/<key>/tmp, on disk, kept between runs). On macOS
  only TMPDIR points there: Seatbelt cannot remount /tmp, so a tool that writes to a hard-coded /tmp lands in the
  host's shared /private/tmp;
- the sandbox's own switches stay read-only inside: the shims in ~/.local/share/agentix/sandbox and the choice
  in ~/.config/agentix/sandbox;
- the network is the host's: no proxy per sandbox, the host's own egress is used as is;
- every process the engine starts ends with it, also the ones that left its process group (setsid, a double
  fork): on Linux the sandbox has its own PID namespace, on macOS each run is tagged in its environment and the
  supervising parent kills what carries the tag once the engine is gone.

Engine logins are shared in place (the same files at the same paths, never a copy), so a token refresh is
written back to the one slot exactly as without a sandbox.

The choice is made on each machine with `agentix up --sandbox auto|bwrap|seatbelt|direct`, kept in
~/.config/agentix/sandbox; `direct` (no sandbox) is the default.

    python3 sandbox.py exec --backend bwrap -- <argv...>   run argv in the sandbox of the current folder
    python3 sandbox.py reclaim [--dry-run]                 free disk: dependencies of idle threads, then
                                                            clean and pushed worktrees (never a dirty one)
    python3 sandbox.py sweep                               kill what is left of runs whose supervisor died
    python3 sandbox.py status                              the configured and the usable backend
"""

import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

_HERE = os.path.dirname(os.path.abspath(__file__))
_RUNTIME = os.path.join(_HERE, "..", "runtime")
for _p in (_HERE, _RUNTIME):
    if os.path.isdir(_p) and _p not in sys.path:
        sys.path.append(_p)
import accounts

try:
    import worktrees
except ImportError:  # a runner copied without its worktree helpers: reclaim only clears dependencies
    worktrees = None

CHOICES = ("direct", "auto", "bwrap", "seatbelt")
BACKENDS = ("direct", "bwrap", "seatbelt")
RUN_TAG = "AGENTIX_SANDBOX_RUN"
BACKEND_ENV = "AGENTIX_SANDBOX"  # set for agyhost: the backend it starts agy in
SANDBOX_EXEC = "/usr/bin/sandbox-exec"
# Folders an engine or a build makes again on its own. Removed only when git ignores them.
REGENERABLE = frozenset({
    "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
    ".next", ".turbo", ".parcel-cache", ".gradle", "DerivedData",
})
DEPS_IDLE = 12 * 3600  # a thread untouched this long loses its regenerable folders
EXPIRE_IDLE = 14 * 86400  # a clean, pushed worktree untouched this long is removed
DISK_HIGH = 0.75  # above this share of the disk used, clean and pushed worktrees go oldest first
DISK_MIN_IDLE = 86400  # ... but only ones untouched at least this long


class SandboxError(RuntimeError):
    pass


def home():
    """The user's real home folder, also when $HOME points into an Antigravity account folder under it."""
    return os.path.realpath(accounts.real_home())


def config_path(h=None):
    return os.path.join(h or home(), ".config", "agentix", "sandbox")


def configured(h=None):
    """The choice `agentix up --sandbox` wrote for this machine, else direct."""
    try:
        with open(config_path(h), encoding="utf-8") as f:
            choice = f.read().strip()
    except OSError:
        return "direct"
    return choice if choice in CHOICES else "direct"


def _bwrap():
    return shutil.which("bwrap") or ""


_WORKS = {}


def available(backend):
    """The backend is installed and actually starts a sandbox here (inside an unprivileged container bwrap is
    installed but cannot mount: `pivot_root: Operation not permitted`)."""
    if backend == "direct":
        return True
    if backend not in _WORKS:
        probe = None
        if backend == "bwrap" and sys.platform.startswith("linux") and _bwrap():
            probe = [_bwrap(), "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid",
                     "--die-with-parent", "--", "/bin/true"]
        elif backend == "seatbelt" and sys.platform == "darwin" and os.access(SANDBOX_EXEC, os.X_OK):
            probe = [SANDBOX_EXEC, "-p", "(version 1)(allow default)", "/usr/bin/true"]
        ok = False
        if probe:
            try:
                ok = subprocess.run(probe, capture_output=True, timeout=10, check=False).returncode == 0
            except (OSError, subprocess.TimeoutExpired):
                ok = False
        _WORKS[backend] = ok
    return _WORKS[backend]


def resolve(choice=None, h=None):
    """The backend to run engines with. `auto` takes the platform's own; a named one that is missing fails."""
    choice = choice or configured(h)
    if choice not in CHOICES:
        raise SandboxError("unknown sandbox %r (choose %s)" % (choice, ", ".join(CHOICES)))
    if choice == "auto":
        for backend in ("bwrap", "seatbelt"):
            if available(backend):
                return backend
        return "direct"
    if not available(choice):
        raise SandboxError("sandbox %s is not available on this machine" % choice)
    return choice


def thread_root(cwd, h=None):
    """What a process started in cwd may see and write of the threads: the agent's whole folder under
    ~/worktrees for one of its worktrees, else cwd itself."""
    h = h or home()
    cwd = os.path.realpath(cwd)
    wt = os.path.join(h, "worktrees")
    rel = os.path.relpath(cwd, wt)
    if rel == "." or rel.startswith(".."):
        return cwd
    return os.path.join(wt, rel.split(os.sep)[0])


def thread_key(root):
    return hashlib.sha256(root.encode("utf-8")).hexdigest()[:12]


def scratch_root(h=None):
    return os.path.join(h or home(), ".cache", "agentix-sandbox")


def scratch(root, h=None):
    """The thread's own /tmp, on disk."""
    path = os.path.join(scratch_root(h), thread_key(root), "tmp")
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def _project_admin_dirs(h):
    """All other threads disappear inside the sandbox, even in projects this thread doesn't use."""
    projects = os.path.join(h, "projects")
    shared = set()
    if os.path.islink(projects) or not os.path.isdir(projects):
        return shared
    with os.scandir(projects) as entries:
        for entry in entries:
            if not entry.is_dir(follow_symlinks=False):
                continue
            git = os.path.join(entry.path, ".git")
            admin = os.path.join(git, "worktrees")
            if not os.path.islink(git) and not os.path.islink(admin) and os.path.isdir(admin):
                shared.add(admin)
    return shared


def git_admin_dirs(root, h=None):
    """The worktrees under root: [(<repo>/.git/worktrees, <repo>/.git/worktrees/<name>)]. Git keeps every
    worktree's admin folder side by side in the base repository; a sandbox sees the other worktrees as
    missing, and `git worktree prune` run in it would drop their entries. So that folder is read-only inside,
    except the thread's own entries (commits still write objects and refs to the base repository).

    A `.git` file is written by whoever runs in the thread, so it is trusted only when both ends agree: the
    admin folder is really <base>/.git/worktrees/<name> under ~/projects, and its `gitdir` points back at
    this very `.git` file. Anything else (a forged pointer at another thread or another admin entry) is ignored."""
    return _own_admin_dirs(root, _project_admin_dirs(h or home()))


def _own_admin_dirs(root, allowed):
    out = []
    if os.path.islink(root) or not os.path.isdir(root):
        return out
    for name in sorted(os.listdir(root)):
        wt_path = os.path.join(root, name)
        dot = os.path.join(wt_path, ".git")
        if os.path.islink(wt_path) or os.path.islink(dot) or not os.path.isfile(dot):
            continue
        try:
            with open(dot, encoding="utf-8") as f:
                line = f.read().strip()
        except OSError:
            continue
        if not line.startswith("gitdir:"):
            continue
        admin = os.path.abspath(os.path.join(wt_path, line[7:].strip()))
        shared = os.path.dirname(admin)
        if shared not in allowed or os.path.islink(admin) or not os.path.isdir(admin):
            continue
        gitdir = os.path.join(admin, "gitdir")
        if os.path.islink(gitdir) or not os.path.isfile(gitdir):
            continue
        try:
            with open(gitdir, encoding="utf-8") as f:
                back = f.read().strip()
        except OSError:
            continue
        if os.path.abspath(os.path.join(admin, back)) != dot:
            continue
        out.append((shared, admin))
    return out


def _admin_rules(root, h):
    """Every shared admin folder once, then every own entry: the own entries must come last, or a second
    worktree of the same repository would close the first one's entry again."""
    shared = _project_admin_dirs(h)
    pairs = _own_admin_dirs(root, shared)
    own = sorted({o for _, o in pairs})
    return sorted(shared), own


def protected(h):
    """The sandbox's own switches, read-only inside: the shims and the saved choice."""
    return [p for p in (os.path.join(h, ".local", "share", "agentix", "sandbox"), config_path(h))
            if os.path.lexists(p)]


# Engine login folders the runner may point outside the home folder; they stay writable so a token refresh lands.
LOGIN_DIRS = ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR")


def login_dirs(h, env=None):
    env = os.environ if env is None else env
    out = []
    for name in LOGIN_DIRS:
        path = os.path.realpath(env.get(name) or "") if env.get(name) else ""
        if path and os.path.isdir(path) and path != h and not path.startswith(h + os.sep) and path not in out:
            out.append(path)
    return out


def bwrap_argv(argv, cwd, run_id, h=None, env=None):
    h = h or home()
    root = thread_root(cwd, h)
    tmp = scratch(root, h)
    wt = os.path.join(h, "worktrees")
    # /tmp first: a home (or a test's) under /tmp is bound again on top of it.
    args = [_bwrap() or "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
            "--tmpfs", "/dev/shm", "--bind", tmp, "/tmp", "--bind", h, h]
    for d in login_dirs(h, env):
        args += ["--bind", d, d]
    if root.startswith(wt + os.sep):
        args += ["--tmpfs", wt, "--bind", root, root]  # every other thread's folder disappears
        shared, own = _admin_rules(root, h)
        for d in shared:
            args += ["--ro-bind", d, d]
        for d in own:
            args += ["--bind", d, d]
    for p in protected(h):
        args += ["--ro-bind", p, p]
    sr = scratch_root(h)
    args += ["--tmpfs", sr, "--bind", tmp, tmp,
             "--unshare-pid", "--die-with-parent", "--chdir", os.path.realpath(cwd),
             "--setenv", RUN_TAG, run_id, "--setenv", "TMPDIR", "/tmp", "--"]
    return args + list(argv)


SEATBELT_PROFILE = """(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "HOME")) (subpath "/private/tmp") (subpath "/private/var/folders")
       (subpath "/dev"))
(deny file-read* file-write* (subpath (param "SCRATCH_ROOT")))
(allow file-read* file-write* (subpath (param "SCRATCH")))
(allow file-read* (literal (param "SCRATCH_ROOT")))
"""
# Only for a process inside one of an agent's worktrees, as with bwrap: every other thread's folder disappears.
SEATBELT_WORKTREE = """(deny file-read* file-write* (subpath (param "WORKTREES")))
(allow file-read* file-write* (subpath (param "ROOT")))
(allow file-read* (literal (param "WORKTREES")))
"""


def seatbelt_argv(argv, cwd, h=None, env=None):
    """Seatbelt keeps the last rule that matches, so what is opened again comes after what it opens inside.
    Network, processes and the keychain stay as without a sandbox."""
    h = h or home()
    root = thread_root(cwd, h)
    tmp = scratch(root, h)
    wt = os.path.join(h, "worktrees")
    params = {"HOME": h, "SCRATCH_ROOT": scratch_root(h), "SCRATCH": tmp}
    profile = SEATBELT_PROFILE
    if root.startswith(wt + os.sep):
        params.update(WORKTREES=wt, ROOT=root)
        profile += SEATBELT_WORKTREE
        shared, own = _admin_rules(root, h)
        profile += "".join('(deny file-write* (subpath "%s"))\n' % _sbpl(d) for d in shared)
        profile += "".join('(allow file-write* (subpath "%s"))\n' % _sbpl(d) for d in own)
    for d in login_dirs(h, env):
        profile += '(allow file-write* (subpath "%s"))\n' % _sbpl(d)
    for p in protected(h):
        profile += '(deny file-write* (%s "%s"))\n' % ("subpath" if os.path.isdir(p) else "literal", _sbpl(p))
    args = [SANDBOX_EXEC]
    for k, v in params.items():
        args += ["-D", "%s=%s" % (k, v)]
    return args + ["-p", profile, "/usr/bin/env", "TMPDIR=" + tmp] + list(argv)


def _sbpl(path):
    return path.replace("\\", "\\\\").replace('"', '\\"')


def wrap(argv, backend, cwd, run_id, h=None, env=None):
    if backend == "bwrap":
        return bwrap_argv(argv, cwd, run_id, h, env)
    if backend == "seatbelt":
        return seatbelt_argv(argv, cwd, h, env)
    return list(argv)


def _darwin_env(pid):
    """A process's environment on macOS, read with sysctl KERN_PROCARGS2 (exec path, argv, then envp), so an
    argument that merely contains the tag is never taken for it."""
    import ctypes
    import ctypes.util
    libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
    argmax = ctypes.c_int(0)
    size = ctypes.c_size_t(ctypes.sizeof(argmax))
    if libc.sysctl((ctypes.c_int * 2)(1, 8), 2, ctypes.byref(argmax), ctypes.byref(size), None, 0) != 0:
        return []
    buf = ctypes.create_string_buffer(argmax.value)
    size = ctypes.c_size_t(argmax.value)
    if libc.sysctl((ctypes.c_int * 3)(1, 49, pid), 3, buf, ctypes.byref(size), None, 0) != 0:
        return []
    data = buf.raw[:size.value]
    argc = int.from_bytes(data[:4], sys.byteorder)
    rest = data[4:]
    i = rest.find(b"\0")  # the exec path, then NUL padding
    while 0 <= i < len(rest) and rest[i:i + 1] == b"\0":
        i += 1
    parts = rest[i:].split(b"\0") if i >= 0 else []
    env = []
    for item in parts[argc:]:
        if not item:
            break
        env.append(item)
    return env


def _environ(pid):
    if os.path.isdir("/proc/self"):
        try:
            with open("/proc/%d/environ" % pid, "rb") as f:
                return f.read().split(b"\0")
        except OSError:
            return []
    return _darwin_env(pid)


def _pids():
    if os.path.isdir("/proc/self"):
        return [int(n) for n in os.listdir("/proc") if n.isdigit()]
    out = subprocess.run(["ps", "-axo", "pid="], capture_output=True, text=True, timeout=10, check=False).stdout
    return [int(x) for x in out.split() if x.isdigit()]


def _tagged():
    """{pid: run id} of every process whose environment (not its arguments) carries a run tag."""
    found = {}
    prefix = RUN_TAG.encode() + b"="
    me = os.getpid()
    for pid in _pids():
        if pid == me:
            continue
        for item in _environ(pid):
            if item.startswith(prefix):
                found[pid] = item[len(prefix):].decode(errors="replace")
                break
    return found


def _kill(pids):
    killed = 0
    for pid in pids:
        if pid == os.getpid():
            continue
        try:
            os.kill(pid, signal.SIGKILL)
            killed += 1
        except OSError:
            pass
    return killed


def _supervising(pid):
    """The pid still belongs to a sandbox.py supervisor (and was not reused by something else)."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        pass
    out = subprocess.run(["ps", "-o", "command=", "-p", str(pid)], capture_output=True, text=True, timeout=10,
                         check=False).stdout
    return "sandbox.py" in out and " exec " in out


def reap(run_id, rounds=5):
    """Kill what is left of a run. A few rounds, so a child forked while the first round ran is caught too
    (best effort: a process that cleared its environment is not found)."""
    killed = 0
    for i in range(rounds):
        n = _kill(pid for pid, tag in _tagged().items() if tag == run_id)
        killed += n
        if not n and i:
            break
        time.sleep(0.05)
    return killed


def sweep():
    """Kill tagged processes whose supervisor is gone (it was killed with SIGKILL and could not reap its run).
    A run's tag starts with its supervisor's pid. The runner calls this now and then; on Linux the PID namespace
    has already ended such processes, so it finds nothing there."""
    alive = {}
    victims = []
    for pid, tag in _tagged().items():
        sup = tag.partition(".")[0]
        if not sup.isdigit():
            continue
        if sup not in alive:
            alive[sup] = _supervising(int(sup))
        if not alive[sup]:
            victims.append(pid)
    return _kill(victims)


def run(argv, backend, cwd=None):
    """The engine's entry: run argv in the sandbox of cwd and return its exit code."""
    cwd = cwd or os.getcwd()
    run_id = "%d.%s" % (os.getpid(), os.urandom(6).hex())
    if backend == "direct":
        os.execvp(argv[0], argv)
    wrapped = wrap(argv, backend, cwd, run_id)
    if backend == "bwrap":
        # The PID namespace ends every process of the run with bwrap, so nothing needs to wait here.
        os.execv(wrapped[0], wrapped)
    # Seatbelt has no process boundary: stay as the parent, pass signals on, and once the engine has exited kill
    # whatever of its run is left, also what left its process group.
    child = subprocess.Popen(wrapped, env=dict(os.environ, **{RUN_TAG: run_id}))

    def forward(signum, _frame):
        try:
            os.kill(child.pid, signum)
        except OSError:
            pass

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, forward)
    code = child.wait()
    reap(run_id)
    return code if code >= 0 else 128 - code


def shim(name, real, backend, state_dir):
    """An executable that runs `real` in the sandbox, for a host that takes one path to run (Claude Code's
    CLAUDE_CODE_EXECUTABLE, Codex's CODEX_PATH). Each run is sandboxed for the folder it is started in."""
    path = os.path.join(state_dir, "sandbox", "bin", "%s-%s" % (name, backend))
    text = "#!/bin/sh\nexec %s %s exec --backend %s -- %s \"$@\"\n" % (
        _sh(sys.executable), _sh(os.path.abspath(__file__)), backend, _sh(real))
    try:
        with open(path, encoding="utf-8") as f:
            if f.read() == text:
                return path
    except OSError:
        pass
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(tmp, 0o755)
    os.replace(tmp, path)
    return path


def _sh(s):
    return "'" + s.replace("'", "'\\''") + "'"


def prefix(backend):
    """The argv that runs what follows it in the sandbox of the folder it starts in (agyhost puts it in front of
    the engine it starts), or [] without a sandbox."""
    if backend == "direct":
        return []
    return [sys.executable, os.path.abspath(__file__), "exec", "--backend", backend, "--"]


# Reclaiming disk -------------------------------------------------------------------------------------------


def _ignored(repo_dir, path):
    return subprocess.run(["git", "-C", repo_dir, "check-ignore", "-q", path], capture_output=True,
                          timeout=30).returncode == 0


def regenerable(root):
    """Regenerable folders of a thread that git ignores (never a tracked file)."""
    found = []
    for dirpath, dirnames, _ in os.walk(root):
        keep = []
        for d in dirnames:
            if d == ".git":
                continue
            full = os.path.join(dirpath, d)
            if d in REGENERABLE and not os.path.islink(full):
                if _ignored(dirpath, full):
                    found.append(full)
                continue
            keep.append(d)
        dirnames[:] = keep
    return found


def _size(path):
    total = 0
    for dirpath, _, filenames in os.walk(path):
        for n in filenames:
            try:
                total += os.lstat(os.path.join(dirpath, n)).st_blocks * 512
            except OSError:
                pass
    return total


def _newest(path):
    """The latest mtime of a folder and everything in it (a thread writing in its /tmp leaves the folder above
    untouched)."""
    newest = 0.0
    for dirpath, dirnames, filenames in os.walk(path):
        for n in [dirpath] + [os.path.join(dirpath, x) for x in dirnames + filenames]:
            try:
                newest = max(newest, os.lstat(n).st_mtime)
            except OSError:
                pass
    return newest


def _proc_cwds():
    """The working folder of every process of this user right now (/proc on Linux, lsof on macOS)."""
    out = []
    if os.path.isdir("/proc/self"):
        for n in os.listdir("/proc"):
            if n.isdigit():
                try:
                    out.append(os.readlink("/proc/%s/cwd" % n))
                except OSError:
                    pass
        return out
    try:
        res = subprocess.run(["lsof", "-a", "-d", "cwd", "-u", str(os.getuid()), "-Fn"], capture_output=True,
                             text=True, timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return out
    return [line[1:] for line in res.stdout.splitlines() if line.startswith("n/")]


def reclaim(h=None, busy=(), busy_fn=None, now=None, dry_run=False, deps_idle=DEPS_IDLE, expire_idle=EXPIRE_IDLE,
            disk_high=DISK_HIGH, disk_min_idle=DISK_MIN_IDLE, used=None):
    """Two tiers. A thread idle for deps_idle loses its regenerable folders and its /tmp (its source stays).
    A worktree that is clean and pushed goes after expire_idle, or oldest first while the disk is fuller than
    disk_high. A dirty or unpushed worktree is never removed: it is listed under `kept_dirty`.

    In use, and left alone: a folder in `busy`, in what `busy_fn()` returns at that moment (the runner's live
    conversations), or the working folder of any running process. This is asked again right before each
    removal, since fetching before a worktree goes can take a while. Only real folders under ~/worktrees are
    considered; a symlink there is never followed."""
    h = h or home()
    now = now or time.time()
    wt = os.path.join(h, "worktrees")
    report = {"dry_run": dry_run, "deps": [], "removed": [], "kept_dirty": [], "errors": []}
    if worktrees is None:
        report["errors"].append("worktree helpers missing")
        return report

    def in_use():
        dirs = list(busy) + list((busy_fn() if busy_fn else None) or ()) + _proc_cwds()
        return [os.path.realpath(d) for d in dirs if d]

    def is_busy(path, dirs=None):
        # A folder in use inside the worktree, or the agent's own folder above it; a process sitting in the home
        # or ~/workspace says nothing about any one worktree.
        dirs = in_use() if dirs is None else dirs
        return any(b == path or b.startswith(path + os.sep) or (b.startswith(wt + os.sep) and path.startswith(b + os.sep))
                   for b in dirs)

    snapshot = in_use()
    infos = []
    seen = set()
    for info in worktrees.scan_worktrees(home=Path(h)):
        path = os.path.realpath(info.path)
        if os.path.islink(info.path) or not path.startswith(wt + os.sep) or path in seen:
            continue
        seen.add(path)
        infos.append((info, path))

    removable = []
    for info, path in infos:
        if is_busy(path, snapshot):
            continue
        idle = now - info.last_modified
        if info.valid and not info.dirty and not info.has_unpushed:
            removable.append((info.last_modified, path, idle, info.base_repo))
        elif idle >= expire_idle:
            report["kept_dirty"].append({"path": path, "status": "dirty" if info.dirty else info.unpushed_status})
        if info.valid and idle >= deps_idle:
            for d in regenerable(path):
                if not os.path.realpath(d).startswith(path + os.sep):
                    continue
                size = _size(d)
                if not dry_run:
                    if is_busy(path):
                        break
                    shutil.rmtree(d, ignore_errors=True)
                report["deps"].append({"path": d, "bytes": size})
    # The scratch /tmp of threads that are gone or idle.
    sr = scratch_root(h)

    def live_keys():
        dirs = in_use()
        keys = {thread_key(thread_root(i.path, h)) for i, p in infos if is_busy(p, dirs) or now - i.last_modified < deps_idle}
        return keys | {thread_key(thread_root(b, h)) for b in dirs}

    live = live_keys()
    for key in sorted(os.listdir(sr)) if os.path.isdir(sr) else []:
        full = os.path.join(sr, key)
        if key in live or os.path.islink(full) or now - _newest(full) < deps_idle:
            continue
        size = _size(full)
        if not dry_run:
            if key in live_keys():
                continue
            shutil.rmtree(full, ignore_errors=True)
        report["deps"].append({"path": full, "bytes": size})

    fill = used if used is not None else _disk_used(h)
    total = _disk_total(h)
    for _, path, idle, base in sorted(removable):
        why = "expired" if idle >= expire_idle else "disk" if fill > disk_high and idle >= disk_min_idle else ""
        if not why:
            continue
        size = _size(path)
        if not dry_run:
            if base and os.path.isdir(os.path.join(base, ".git")):  # fetch first: it can take a minute
                worktrees.run_git(Path(base), "fetch", "--prune", "origin", check=False, timeout=60)
            if is_busy(path):
                continue
            try:  # close checks again and refuses a worktree with changes or unpushed commits
                worktrees.close_worktree_path(Path(path), force=False, home=Path(h), fetch_before_check=False)
            except Exception as e:  # noqa: BLE001 - one worktree's failure must not stop the others
                report["errors"].append({"path": path, "error": str(e)})
                continue
        report["removed"].append({"path": path, "bytes": size, "why": why})
        fill -= size / total
    return report


def _disk_used(path):
    st = os.statvfs(path)
    return 1 - st.f_bavail / float(st.f_blocks or 1)


def _disk_total(path):
    st = os.statvfs(path)
    return st.f_blocks * st.f_frsize or 1


def main(argv=None):
    import argparse
    p = argparse.ArgumentParser(prog="sandbox.py")
    sub = p.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("exec")
    e.add_argument("--backend", choices=BACKENDS, required=True)
    e.add_argument("argv", nargs=argparse.REMAINDER)
    r = sub.add_parser("reclaim")
    r.add_argument("--dry-run", action="store_true")
    sub.add_parser("sweep")
    sub.add_parser("status")
    args = p.parse_args(argv)
    if args.cmd == "exec":
        cmd = args.argv[1:] if args.argv[:1] == ["--"] else args.argv
        if not cmd:
            p.error("exec needs a command after --")
        return run(cmd, args.backend)
    if args.cmd == "sweep":
        print(json.dumps({"killed": sweep()}))
        return 0
    if args.cmd == "reclaim":
        print(json.dumps(reclaim(dry_run=args.dry_run), indent=2))
        return 0
    choice = configured()
    try:
        backend = resolve(choice)
    except SandboxError as err:
        backend = "unavailable: %s" % err
    print(json.dumps({"configured": choice, "backend": backend,
                      "available": [b for b in BACKENDS if available(b)]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
