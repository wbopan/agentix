"""Runtime > Processes: what runs on this machine and what it holds (background processes and backend memory usage).

snapshot() answers {machine, cpus, load[3], memory{total, available, swap_total, swap_free}, disk{total, used},
groups:[{kind, count, rss, cpu, items:[{name, detail, count, rss, cpu, age}]}]}, every process sorted into a kind:
- runner: this runner and what it starts that belongs to no engine;
- antigravity, claude, codex: the engines' hosts (agy acp, claude, claude-agent-acp, codex app-server/exec);
- mcp: a plugin's MCP server an engine host started, by plugin;
- task: anything else an engine host started (the commands agents run);
- service: the environment's services (services.py pid files) and what they start;
- drive: the rclone mount; other: the rest.
CPU is the share of one core over SAMPLE seconds (two reads of the counters). Linux reads /proc; macOS asks `ps`,
which gives no working folder. Nothing is judged here: the page draws the numbers as they are.
Standard library only, Python 3.9.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time

HOME = os.path.expanduser("~")
SERVICES = os.path.join(HOME, ".local", "share", "agentix", "services")
SAMPLE = 1.0
def _plugin_name(cmd):
    """The plugin an MCP server belongs to: its folder under a plugins directory, else the `<name>-mcp` package."""
    m = re.search(r"/plugins/(?:cache/[^/\s]+/)?([^/\s]+)/", cmd) or re.search(r"([A-Za-z0-9_.]+)-mcp\b", cmd)
    return m.group(1).capitalize() if m else "MCP server"


def engine_of(cmd):
    if "runner/runner.py" in cmd:
        return "runner"
    if re.search(r"/agy acp|language_server", cmd):
        return "antigravity"
    if re.search(r"/claude (?:-|--)|/bin/claude$|claude-agent-acp", cmd):
        return "claude"
    if re.search(r"codex (?:app-server|exec)|codex-acp", cmd):
        return "codex"
    return None


def _short(path):
    return path.replace(HOME, "~", 1) if path and path.startswith(HOME) else (path or "")


def _base(token):
    return os.path.basename(token.rstrip("/"))


def _task_name(cmd):
    """`pytest`, `building_bench.render.cli v3.ifc`, `git push`: the program and its first word, interpreters skipped."""
    words = [w for w in cmd.split() if not w.startswith("-")]
    if not words:
        return cmd[:40]
    if re.match(r"(python[\d.]*|node|bash|sh|uv|npx|npm)$", _base(words[0])) and len(words) > 1:
        words = words[1:]
    return " ".join(_base(w) for w in words[:2])[:60]


def _services():
    out = {}
    try:
        names = os.listdir(SERVICES)
    except OSError:
        return out
    for f in names:
        if f.endswith(".pid"):
            try:
                with open(os.path.join(SERVICES, f)) as fh:
                    out[int(json.load(fh)["pid"])] = f[:-4]
            except (OSError, ValueError, KeyError, TypeError):
                pass
    return out


def _read_linux():
    """{pid: {ppid, cmd, rss, ticks, start, cwd}} from /proc; ticks and start in clock ticks."""
    out = {}
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open("/proc/%s/stat" % pid) as f:
                fields = f.read().rsplit(")", 1)[1].split()
            with open("/proc/%s/cmdline" % pid, "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode("utf-8", "replace").strip()
            rss = 0
            with open("/proc/%s/status" % pid) as f:
                for line in f:
                    if line.startswith("VmRSS:"):
                        rss = int(line.split()[1]) << 10
                        break
            try:
                cwd = os.readlink("/proc/%s/cwd" % pid)
            except OSError:
                cwd = ""
            out[int(pid)] = {"ppid": int(fields[1]), "cmd": cmd, "rss": rss, "ticks": int(fields[11]) + int(fields[12]),
                             "start": int(fields[19]), "cwd": cwd}
        except (OSError, ValueError, IndexError):
            continue
    return out


def _linux():
    hz = os.sysconf("SC_CLK_TCK")
    first = _read_linux()
    time.sleep(SAMPLE)
    procs = _read_linux()
    with open("/proc/uptime") as f:
        up = float(f.read().split()[0])
    for pid, p in procs.items():
        before = first.get(pid)
        p["cpu"] = (p["ticks"] - before["ticks"]) / hz / SAMPLE * 100 if before and before["start"] == p["start"] else 0.0
        p["age"] = max(0, up - p["start"] / hz)
    mem = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, _, v = line.partition(":")
            if v.strip():
                mem[k] = int(v.split()[0]) << 10
    memory = {"total": mem.get("MemTotal", 0), "available": mem.get("MemAvailable", 0),
              "swap_total": mem.get("SwapTotal", 0), "swap_free": mem.get("SwapFree", 0)}
    return procs, memory


def _etime(text):
    """ps's elapsed time ([[dd-]hh:]mm:ss) in seconds."""
    days, _, rest = text.strip().rpartition("-")
    parts = [int(x) for x in rest.split(":")]
    while len(parts) < 3:
        parts.insert(0, 0)
    return (int(days) if days else 0) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]


def _mac():
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,rss=,%cpu=,etime=,command="], capture_output=True, text=True,
                         timeout=20).stdout
    procs = {}
    for line in out.splitlines():
        f = line.split(None, 5)
        if len(f) < 6:
            continue
        try:
            procs[int(f[0])] = {"ppid": int(f[1]), "rss": int(f[2]) << 10, "cpu": float(f[3]), "age": _etime(f[4]),
                                "cmd": f[5], "cwd": ""}
        except ValueError:
            continue

    def sysctl(name):
        try:
            return subprocess.run(["sysctl", "-n", name], capture_output=True, text=True, timeout=5).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            return ""

    total = int(sysctl("hw.memsize") or 0)
    page = int(sysctl("hw.pagesize") or 4096)
    free = 0
    try:
        vm = subprocess.run(["vm_stat"], capture_output=True, text=True, timeout=5).stdout
        pages = {k.strip(): int(v.strip().rstrip(".")) for k, v in (l.split(":", 1) for l in vm.splitlines()[1:] if ":" in l)
                 if v.strip().rstrip(".").isdigit()}
        free = (pages.get("Pages free", 0) + pages.get("Pages inactive", 0) + pages.get("Pages speculative", 0)
                + pages.get("Pages purgeable", 0)) * page
    except (OSError, subprocess.SubprocessError):
        pass
    swap = re.findall(r"(total|free) = ([\d.]+)M", sysctl("vm.swapusage"))
    sw = {k: int(float(v) * (1 << 20)) for k, v in swap}
    return procs, {"total": total, "available": free, "swap_total": sw.get("total", 0), "swap_free": sw.get("free", 0)}


def classify(procs, services, me=None):
    """(kind, name, detail) of every pid."""
    kinds = {}
    for pid, p in procs.items():
        kinds[pid] = engine_of(p["cmd"])
    out = {}
    for pid, p in procs.items():
        cmd = p["cmd"]
        own = kinds[pid]
        if pid == me or own == "runner":
            out[pid] = ("runner", "Agentix runner", "")
            continue
        if own == "antigravity":
            acct = re.search(r"agy-accounts/([^/\s]+)", cmd)
            out[pid] = ("antigravity", "agy acp", " ".join(x for x in ((acct.group(1) if acct else ""), _short(p["cwd"])) if x))
            continue
        if own == "claude":
            out[pid] = ("claude", "claude-agent-acp" if "claude-agent-acp" in cmd else "claude", _short(p["cwd"]))
            continue
        if own == "codex":
            what = "app-server" if "app-server" in cmd else "exec" if " exec" in cmd else "acp"
            out[pid] = ("codex", "codex " + what, _short(p["cwd"]))
            continue
        # Who started it: the nearest service, engine host or runner above it.
        q, seen, up = p["ppid"], 0, None
        while q in procs and q > 1 and seen < 64:
            if q in services:
                up = ("service", services[q])
                break
            k = kinds.get(q)
            if k and k != "runner":
                up = ("engine", k)
                break
            if k == "runner" or q == me:
                up = ("runner", None)
                break
            q, seen = procs[q]["ppid"], seen + 1
        if pid in services:
            out[pid] = ("service", services[pid], "")
        elif up and up[0] == "service":
            out[pid] = ("service", up[1], "")
        elif up and up[0] == "engine":
            if re.search(r"mcp|npm exec|uvx|/plugins/", cmd, re.I):
                out[pid] = ("mcp", _plugin_name(cmd), "")
            else:
                out[pid] = ("task", _task_name(cmd), _short(p["cwd"]))
        elif "rclone" in cmd:
            out[pid] = ("drive", "rclone mount", "")
        elif up and up[0] == "runner":
            out[pid] = ("runner", "Agentix runner", "")
        else:
            app = re.match(r".*/([^/]+)\.app/", cmd)  # macOS: the app, as paths there hold spaces
            words = cmd.split()
            name = "Simulator" if ".simruntime/" in cmd else app.group(1) if app else _base(words[0]) if words else "?"
            out[pid] = ("other", name, "")
    return out


def snapshot(machine="", me=None):
    procs, memory = _mac() if sys.platform == "darwin" else _linux()
    labels = classify(procs, _services(), me if me is not None else os.getpid())
    groups = {}
    for pid, p in procs.items():
        kind, name, detail = labels[pid]
        g = groups.setdefault(kind, {"kind": kind, "count": 0, "rss": 0, "cpu": 0.0, "items": {}})
        g["count"] += 1
        g["rss"] += p["rss"]
        g["cpu"] += p["cpu"]
        key = (name, "" if kind == "mcp" else detail)
        it = g["items"].setdefault(key, {"name": name, "detail": key[1], "count": 0, "rss": 0, "cpu": 0.0, "age": 0})
        it["count"] += 1
        it["rss"] += p["rss"]
        it["cpu"] += p["cpu"]
        it["age"] = max(it["age"], int(p.get("age") or 0))
    out = []
    for g in groups.values():
        items = sorted(g["items"].values(), key=lambda i: -i["rss"])
        for i in items:
            i["cpu"] = round(i["cpu"], 1)
        out.append(dict(g, cpu=round(g["cpu"], 1), items=items))
    out.sort(key=lambda g: -g["rss"])
    try:
        du = shutil.disk_usage(HOME)
        disk = {"total": du.total, "used": du.used}
    except OSError:
        disk = None
    try:
        load = [round(x, 2) for x in os.getloadavg()]
    except OSError:
        load = None
    return {"machine": machine, "cpus": os.cpu_count(), "load": load, "memory": memory, "disk": disk,
            "groups": out, "at": time.time()}
