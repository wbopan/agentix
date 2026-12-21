#!/usr/bin/env python3
"""Foreground entry points for user services. The service manager owns restart policy."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import urllib.error
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from common import board_mcp_url, hub_address, swarmd
import worktrees

CONFIG = Path.home() / ".config/agentix"
DATA = Path.home() / ".agentix"
LAUNCH = runpy.run_path(str(ROOT / "agentix"))


def read(name):
    return (CONFIG / name).read_text().strip()


def person():
    return json.loads(read("person")) if (CONFIG / "person").exists() else LAUNCH["PERSON_DEFAULTS"]


def refresh():
    """Fetch registered local origins. Never let a remote setting select a command or a new URL."""
    try:
        config = swarmd("configs/environment", retries=0, timeout=15)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return
        raise
    failures = []
    for repo in config["body"].get("repos", []):
        if not isinstance(repo, dict):
            continue
        name = repo.get("name") or str(repo.get("url", "")).rstrip("/").split("/")[-1].removesuffix(".git")
        if not isinstance(name, str) or not worktrees.VALID_NAME_RE.fullmatch(name) or name in (".", ".."):
            continue
        dest = Path.home() / "projects" / name
        if dest.is_symlink() or not (dest / ".git").is_dir():
            continue
        try:
            origin = worktrees.run_git(dest, "remote", "get-url", "origin").stdout.strip()
            if origin == repo.get("url"):
                worktrees.run_git(dest, "fetch", "--prune", "origin", timeout=90)
        except worktrees.WorktreeError:
            failures.append(name)
    if failures:
        raise SystemExit("Could not refresh: " + ", ".join(failures))
    print("Registered repositories refreshed")


def verify_sandbox():
    proc = subprocess.run(["node", LAUNCH["RUNNER"], "sandbox", "status"],
                          capture_output=True, text=True, timeout=30)
    if proc.returncode:
        raise SystemExit((proc.stderr or proc.stdout).strip() or "Could not verify sandbox")
    info = json.loads(proc.stdout)
    backend = info.get("backend", "")
    if backend.startswith("unavailable:"):
        raise SystemExit(backend.removeprefix("unavailable:").strip())


def command(component, engine="node"):
    if component == "watch":
        return [sys.executable, str(ROOT / "runtime/watch_memory.py")]
    if component == "hub":
        url = urlsplit(read("hub"))
        if url.scheme != "http" or url.hostname not in LAUNCH["LOOPBACK"] or not url.port:
            raise SystemExit("Local service requires the loopback hub from ./agentix up")
        if read("runner.key") != (DATA / "hub/token").read_text().strip():
            raise SystemExit("Local hub and runner keys differ")
        args = ["node", LAUNCH["BUNDLE"], "--port", str(url.port), "--host", url.hostname,
                "--data", LAUNCH["HUB_DATA"], "--ablate", LAUNCH["read"](LAUNCH["ABLATE"])]
        who = person()
        for key in LAUNCH["PERSON_DEFAULTS"]:
            args.extend(["--" + key, who[key]])
        return args
    if not read("machine") or not read("runner.key") or not read("hub"):
        raise SystemExit("Configure machine, runner.key and hub first")
    if not Path(LAUNCH["RUNNER"]).is_file():
        raise SystemExit(
            f"Missing Node runner bundle: {LAUNCH['RUNNER']} (run runtime/install.sh or npm run build -w runner-ts)"
        )
    verify_sandbox()
    if urlsplit(hub_address()).hostname in LAUNCH["LOOPBACK"]:
        os.environ["AGENTIX_MCP_URL"] = board_mcp_url()
    os.environ["AGENTIX_BOOTSTRAP_SCRIPT"] = str(Path(__file__).resolve())
    return ["node", LAUNCH["RUNNER"]]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("component", nargs="?", choices=("hub", "runner", "watch"))
    parser.add_argument("--runner", choices=("node", "python"), default="node")
    parser.add_argument("--refresh", action="store_true")
    args = parser.parse_args()
    if args.refresh:
        return refresh()
    if not args.component:
        parser.error("choose a component")
    if args.runner == "python":
        print(
            "bootstrap.py: --runner python is deprecated; using the Node runner "
            "(re-run runtime/install.sh to update service files)",
            file=sys.stderr,
        )
    if LAUNCH["pid_of"](args.component):
        parser.error("launcher already running, stop it with ./agentix down")
    DATA.mkdir(exist_ok=True)
    with (DATA / (args.component + ".lock")).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.error("service already running")
        os.set_inheritable(lock.fileno(), True)
        cmd = command(args.component, args.runner)
        os.chdir(ROOT)
        os.execvp(cmd[0], cmd)


if __name__ == "__main__":
    main()
