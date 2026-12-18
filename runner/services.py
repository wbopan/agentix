"""The long-running processes of an environment's container: the `services` of the environment config.

  services: [{name, command, state?}]   command runs in bash from ~, with ~/.env loaded; state is a folder kept in R2

Only a runner that is one instance of an environment (AGENTIX_INSTANCE set) runs them, and only while it is the one
swarmd lets in: they start once the link has been up for START_AFTER seconds and stop once it has been down for
STOP_AFTER seconds, before swarmd (3 minutes) starts the stand-by instance in Cloudflare. A hand-off or SIGTERM stops
them too. So two instances never run them at once, and the one that takes over finds their state folders as the other
left them (state.save_folder every SAVE_EVERY seconds and when they stop; state.restore at start).

A process that exits is started again, after a pause that grows while it keeps failing. A runner that restarts takes
over the processes its predecessor started (pid files in ~/.local/share/agentix/services) instead of starting more.
Their output goes to ~/.local/share/agentix/services/<name>.log.
"""

import json
import os
import shutil
import signal
import subprocess
import threading
import time
import traceback

import state

ENABLED = bool(os.environ.get("AGENTIX_INSTANCE"))
HOME = os.path.expanduser("~")
CONFIG = os.path.join(HOME, ".config", "agentix", "environment.json")
DIR = os.path.join(HOME, ".local", "share", "agentix", "services")
DRIVE_PID = None  # override in tests; defaults to <dirname(DIR)>/rclone-drive.pid
PROC_MOUNTS = "/proc/mounts"
DRIVE_UNMOUNT_TIMEOUT = 25
START_AFTER = 30
STOP_AFTER = 120
SAVE_EVERY = 60
TICK = 5
LOG_LIMIT = 5 << 20
PATH = ":".join([os.path.join(HOME, ".local", "bin"), os.path.join(HOME, ".gemini", "bin"),
                 "/usr/local/bin", "/usr/bin", "/bin"])


def log(*parts):
    print(time.strftime("%H:%M:%S"), "services:", *parts, flush=True)


def configured():
    """The services of the environment this container was last aligned to: {name: spec}."""
    try:
        with open(CONFIG, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    body = raw.get("body") if isinstance(raw.get("body"), dict) else raw
    items = body.get("services") or []
    return {s["name"]: s for s in items if isinstance(s, dict) and s.get("name") and s.get("command")}


def _started_at(pid):
    """The process's start time, which tells it from a reused pid: clock ticks from /proc/<pid>/stat (field 22) on
    Linux, the `ps` start time on macOS (no /proc). None when it is gone or a zombie."""
    try:
        pid = int(pid)
    except (ValueError, TypeError):
        return None
    if not os.path.isdir("/proc/self"):
        try:
            out = subprocess.run(["ps", "-o", "stat=,lstart=", "-p", str(pid)], capture_output=True, text=True,
                                 timeout=5).stdout.split(None, 1)
        except (OSError, subprocess.SubprocessError):
            return None
        return None if len(out) < 2 or out[0][0] in ("Z", "X") else " ".join(out[1].split())
    try:
        with open("/proc/%d/stat" % pid) as f:
            fields = f.read().rsplit(")", 1)[1].split()
    except (OSError, ValueError, IndexError):
        return None
    return None if fields[0] in ("Z", "X") else int(fields[19])


def _drive_pid_path():
    return DRIVE_PID or os.path.join(os.path.dirname(DIR), "rclone-drive.pid")


def _expand_home(p):
    if p == "~":
        return HOME
    if p.startswith("~/"):
        return os.path.join(HOME, p[2:])
    return os.path.expanduser(p)


def _configured_drive_mount():
    try:
        with open(CONFIG, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    body = raw.get("body") if isinstance(raw.get("body"), dict) else raw
    drive = body.get("drive") if isinstance(body, dict) else None
    if isinstance(drive, dict) and drive.get("mount"):
        return _expand_home(drive["mount"])
    return None


def _unescape_mount_path(p):
    return (
        p.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
    )


def _is_drive_mounted(mount_dir):
    target = os.path.normpath(os.path.abspath(mount_dir))
    real_target = None
    try:
        real_target = os.path.realpath(target)
    except OSError:
        pass
    try:
        with open(PROC_MOUNTS, encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) < 2:
                    continue
                mp = os.path.normpath(_unescape_mount_path(parts[1]))
                if mp == target or (real_target and mp == real_target):
                    return True
    except OSError:
        return False
    return False


def _unmount_one_drive(mount_dir, timeout):
    norm_mount = os.path.normpath(os.path.abspath(mount_dir))
    pid_path = _drive_pid_path()
    pid = None
    started = None
    pid_matches = False
    try:
        with open(pid_path, encoding="utf-8") as f:
            rec = json.load(f)
        rec_mount = os.path.normpath(os.path.abspath(rec.get("mount") or norm_mount))
        if rec_mount == norm_mount:
            pid_matches = True
            cand = rec.get("pid")
            cand_started = rec.get("started")
            if cand and cand_started is not None and _started_at(cand) == cand_started:
                pid, started = cand, cand_started
    except (OSError, ValueError, TypeError):
        pass

    mounted = _is_drive_mounted(norm_mount)
    if not mounted and pid is None:
        if pid_matches:
            try:
                os.unlink(pid_path)
            except OSError:
                pass
        return False

    log("flushing and unmounting drive:", norm_mount)
    deadline = time.monotonic() + max(timeout, 1)
    if shutil.which("sync"):
        try:
            subprocess.run(["sync"], capture_output=True, timeout=5)
        except Exception:
            pass

    # SIGTERM lets rclone flush its VFS write-back cache before detaching the FUSE mount.
    if pid is not None:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        grace_until = min(deadline, time.monotonic() + min(timeout * 0.7, 20.0))
        while time.monotonic() < grace_until:
            pid_alive = _started_at(pid) == started
            if not pid_alive and not _is_drive_mounted(norm_mount):
                break
            time.sleep(0.2)

    if _is_drive_mounted(norm_mount):
        unmount_bin = shutil.which("fusermount3") or shutil.which("fusermount") or shutil.which("umount")
        if unmount_bin:
            base = os.path.basename(unmount_bin)
            cmd = [unmount_bin, "-u", norm_mount] if base.startswith("fusermount") else [unmount_bin, norm_mount]
            rem = max(5, int(deadline - time.monotonic()))
            try:
                subprocess.run(cmd, capture_output=True, text=True, timeout=rem)
            except Exception:
                pass
            wait_until = min(deadline, time.monotonic() + 3.0)
            while time.monotonic() < wait_until and _is_drive_mounted(norm_mount):
                time.sleep(0.2)
            if _is_drive_mounted(norm_mount):
                lazy = [unmount_bin, "-u", "-z", norm_mount] if base.startswith("fusermount") else [unmount_bin, "-l", norm_mount]
                try:
                    subprocess.run(lazy, capture_output=True, text=True, timeout=5)
                except Exception:
                    pass

    if pid is not None:
        while time.monotonic() < deadline and _started_at(pid) == started:
            time.sleep(0.2)
    if pid_matches and (pid is None or _started_at(pid) != started):
        try:
            os.unlink(pid_path)
        except OSError:
            pass
    log("unmounted drive:", norm_mount)
    return True


def unmount_drive(mount_dir=None, timeout=None):
    """Gracefully flush VFS cache and unmount Google Drive FUSE mount(s); silent no-op when unmounted."""
    if timeout is None:
        timeout = DRIVE_UNMOUNT_TIMEOUT
    if mount_dir is not None:
        candidates = [_expand_home(mount_dir)]
    else:
        candidates = []
        cfg_mount = _configured_drive_mount()
        pid_mount = None
        try:
            with open(_drive_pid_path(), encoding="utf-8") as f:
                pid_mount = json.load(f).get("mount")
        except (OSError, ValueError, TypeError):
            pass
        for p in (cfg_mount, pid_mount, os.path.join(HOME, "drive")):
            if p:
                norm = os.path.normpath(os.path.abspath(p))
                if norm not in candidates:
                    candidates.append(norm)
    unmounted = []
    for cand in candidates:
        if _unmount_one_drive(cand, timeout):
            unmounted.append(cand)
    return unmounted


class Supervisor:
    def __init__(self):
        self.up_since = None
        self.down_since = time.monotonic()
        self.active = False
        self.shutdown = False
        self.procs = {}  # name -> {"pid", "started", "command", "fails", "next"}
        self.last_save = 0.0
        self.lock = threading.Lock()
        # The link calls connected()/disconnected() on its event loop, so they must never wait on `lock`, which tick()
        # holds while it stops and starts processes. A blocked loop kept the cloud runner off swarmd 20-50 s after
        # every drop (2026-12-15), while an R2 save ran under `lock`.
        self.link_lock = threading.Lock()
        self.saving = threading.Lock()
        os.makedirs(DIR, exist_ok=True)
        self._adopt()

    # The link tells it when swarmd has it and when not.
    def connected(self):
        with self.link_lock:
            if self.shutdown:
                return
            self.up_since, self.down_since = time.monotonic(), None

    def disconnected(self):
        with self.link_lock:
            if self.down_since is None:
                self.down_since = time.monotonic()
            self.up_since = None

    def _adopt(self):
        for name in os.listdir(DIR):
            if not name.endswith(".pid"):
                continue
            try:
                with open(os.path.join(DIR, name)) as f:
                    rec = json.load(f)
            except (OSError, ValueError):
                continue
            if rec.get("pid") and _started_at(rec["pid"]) == rec.get("started"):
                self.procs[name[:-4]] = dict(rec, fails=0, next=0)
                log("took over", name[:-4], "pid", rec["pid"])

    def _alive(self, name):
        rec = self.procs.get(name)
        return bool(rec) and _started_at(rec["pid"]) == rec["started"]

    def _start(self, name, spec):
        logf = os.path.join(DIR, name + ".log")
        if os.path.exists(logf) and os.path.getsize(logf) > LOG_LIMIT:
            os.replace(logf, logf + ".1")
        script = 'set -a; [ -f ~/.env ] && . ~/.env; set +a; exec ' + spec["command"]
        env = dict(os.environ, HOME=HOME, PATH=PATH, PYTHONUNBUFFERED="1")
        with open(logf, "ab") as out:
            p = subprocess.Popen(["bash", "-c", script], cwd=HOME, env=env, stdin=subprocess.DEVNULL,
                                 stdout=out, stderr=out, start_new_session=True)
        prev = self.procs.get(name) or {}
        rec = {"pid": p.pid, "started": _started_at(p.pid), "command": spec["command"], "since": time.time()}
        with open(os.path.join(DIR, name + ".pid"), "w") as f:
            json.dump(rec, f)
        self.procs[name] = dict(rec, fails=prev.get("fails", 0), next=0, child=p)
        log("started", name, "pid", p.pid)

    def _stop(self, name):
        rec = self.procs.pop(name, None)
        if rec and _started_at(rec["pid"]) == rec["started"]:
            try:
                os.killpg(rec["pid"], signal.SIGTERM)
                for _ in range(50):
                    if rec.get("child") is not None:
                        rec["child"].poll()
                    if _started_at(rec["pid"]) != rec["started"]:
                        break
                    time.sleep(0.1)
                else:
                    os.killpg(rec["pid"], signal.SIGKILL)
            except OSError:
                pass
            log("stopped", name)
        try:
            os.unlink(os.path.join(DIR, name + ".pid"))
        except OSError:
            pass

    def _save(self, specs):
        with self.saving:
            self._save_folders(specs)

    def _save_folders(self, specs):
        for folder in sorted({s["state"] for s in specs.values() if s.get("state")}):
            try:
                if state.save_folder(folder):
                    log("kept", folder, "in R2")
            except Exception:
                log("could not keep", folder, traceback.format_exc().strip().splitlines()[-1])
        self.last_save = time.monotonic()

    def halt(self, shutdown=False):
        """Stops every process, keeps their state, and gracefully unmounts ~/drive: hand-off, SIGTERM, or link down."""
        with self.lock:
            self.active = False
            with self.link_lock:
                self.up_since = None
                if shutdown:
                    self.shutdown = True
            for name in list(self.procs):
                self._stop(name)
            self._save(configured())
            try:
                unmount_drive()
            except Exception:
                log("could not unmount drive:", traceback.format_exc().strip().splitlines()[-1])

    def tick(self):
        if self.shutdown:
            return
        now = time.monotonic()
        specs = configured()
        stop_now = False
        with self.lock:
            if self.shutdown:
                return
            with self.link_lock:
                up_since, down_since = self.up_since, self.down_since
            if not self.active and up_since is not None and now - up_since >= START_AFTER and specs:
                self.active = True
                log("this instance runs the services:", ", ".join(sorted(specs)))
            elif self.active and down_since is not None and now - down_since >= STOP_AFTER:
                stop_now = True
        if stop_now:
            log("swarmd gone for %d s: stopping the services" % STOP_AFTER)
            self.halt()
            return
        if not self.active:
            return
        with self.lock:
            if self.shutdown or not self.active:
                return
            for name in list(self.procs):
                if name not in specs or specs[name]["command"] != self.procs[name]["command"]:
                    self._stop(name)
            for name, spec in specs.items():
                rec = self.procs.get(name)
                if rec and rec.get("child") is not None:
                    rec["child"].poll()  # reaps it when it exited
                if self._alive(name):
                    if time.time() - rec.get("since", 0) > 600:
                        rec["fails"] = 0
                    continue
                if rec and not rec.get("next"):
                    rec["fails"] = rec.get("fails", 0) + 1
                    rec["next"] = now + min(300, 5 * 2 ** min(rec["fails"], 6))
                    log(name, "exited; again in %d s" % (rec["next"] - now))
                if rec and now < rec["next"]:
                    continue
                self._start(name, spec)
            save_now = now - self.last_save >= SAVE_EVERY
        # An R2 save takes seconds, longer while swarmd restarts: never under `lock`.
        if save_now:
            self._save(specs)

    def loop(self):
        while True:
            try:
                self.tick()
            except Exception:
                log("tick failed", traceback.format_exc().strip().splitlines()[-1])
            time.sleep(TICK)


SUPERVISOR = None


def start():
    """Called once by the link before it connects; nothing happens outside an environment's container."""
    global SUPERVISOR
    if not ENABLED or SUPERVISOR is not None:
        return
    SUPERVISOR = Supervisor()
    state.BEFORE_EXIT.append(lambda: SUPERVISOR.halt(shutdown=True))
    threading.Thread(target=SUPERVISOR.loop, daemon=True).start()


def connected():
    if SUPERVISOR:
        SUPERVISOR.connected()


def disconnected():
    if SUPERVISOR:
        SUPERVISOR.disconnected()


def halt(shutdown=False):
    if SUPERVISOR:
        SUPERVISOR.halt(shutdown=shutdown)
