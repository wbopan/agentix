#!/usr/bin/env python3
"""Foreground entry points for user services. The service manager owns restart policy."""
import argparse
from contextlib import ExitStack
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import urllib.error
from urllib.parse import quote, urlsplit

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


def local_environment_config():
    # A local Hub has no /sync endpoint. Use the authenticated board API
    # directly, without following redirects or forwarding the key to a proxy.
    url = urlsplit(hub_address())
    token = DATA / "hub/token"
    key = read("runner.key")
    if (url.scheme != "http" or url.hostname not in LAUNCH["LOOPBACK"] or not url.port
            or not key or key != token.read_text().strip() or hub_address() != read("hub").rstrip("/")):
        raise SystemExit("Refresh requires the configured local Hub")
    connection = HTTPConnection(url.hostname, url.port, timeout=15)
    try:
        connection.request("GET", "/v1/configs/environment", headers={"Authorization": "Bearer " + key})
        response = connection.getresponse()
        if response.status == 404:
            return None
        if response.status != 200:
            raise SystemExit(f"Hub environment request failed (HTTP {response.status})")
        return json.load(response)
    finally:
        connection.close()


def refresh(*, local=False):
    """Fetch registered local origins. Never let a remote setting select a command or a new URL."""
    try:
        config = local_environment_config() if local else swarmd("configs/environment", retries=0, timeout=15)
        if config is None:
            return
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
    if component in ("hub", "local"):
        url = urlsplit(read("hub"))
        if (url.scheme != "http" or url.hostname not in LAUNCH["LOOPBACK"] or not url.port
                or url.username is not None or url.path not in ("", "/") or url.query or url.fragment):
            raise SystemExit("Local service requires the loopback hub from ./agentix up")
        if read("runner.key") != (DATA / "hub/token").read_text().strip():
            raise SystemExit("Local hub and runner keys differ")
        args = ["node", LAUNCH["BUNDLE"], "--port", str(url.port), "--host", url.hostname,
                "--data", LAUNCH["HUB_DATA"], "--ablate", LAUNCH["read"](LAUNCH["ABLATE"])]
        who = person()
        for key in LAUNCH["PERSON_DEFAULTS"]:
            args.extend(["--" + key, who[key]])
        if component == "local":
            if os.environ.get("AGENTIX_STATE") == "r2" or os.environ.get("RUNNER_NO_AGY"):
                raise SystemExit("The local Hub needs writable local state")
            if not read("machine") or not read("runner.key") or not Path(LAUNCH["LOCAL"]).is_file():
                raise SystemExit("Configure the local identity and build the engine runtime with ./agentix up")
            if hub_address() != read("hub").rstrip("/"):
                raise SystemExit("The service requires the configured local Hub address")
            verify_sandbox()
            os.environ["AGENTIX_MCP_URL"] = hub_address() + "/mcp/" + quote(read("runner.key"), safe="")
            os.environ["AGENTIX_BOOTSTRAP_SCRIPT"] = str(HERE / "local_refresh.py")
            args.append("--local")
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
    parser.add_argument("component", nargs="?", choices=("local", "hub", "runner", "watch"))
    parser.add_argument("--runner", choices=("node", "python"), default="node")
    parser.add_argument("--refresh", action="store_true")
    args = parser.parse_args()
    if args.refresh:
        return refresh(local=args.component == "local")
    if not args.component:
        parser.error("choose a component")
    if args.runner == "python":
        print(
            "bootstrap.py: --runner python is deprecated; using the Node runner "
            "(re-run runtime/install.sh to update service files)",
            file=sys.stderr,
        )
    components = ("hub", "runner") if args.component == "local" else (args.component,)
    with ExitStack() as stack:
        for component in components:
            lock = stack.enter_context(LAUNCH["service_lock"](component))
            if LAUNCH["pid_of"](component):
                parser.error("launcher already running, stop it with ./agentix down")
            os.set_inheritable(lock, True)
        cmd = command(args.component, args.runner)
        os.chdir(ROOT)
        os.execvp(cmd[0], cmd)


if __name__ == "__main__":
    main()
