"""Run an isolated local board, drive its HTTP and MCP interfaces and measure calls."""
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

CORE = Path(__file__).resolve().parents[1]
LOCAL = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class Timeout(RuntimeError):
    pass


class Board:
    """Use a dedicated temporary home under the given parent directory."""

    def __init__(self, root=None, *, ablate=(), port=0, runner_port=0, user="user", name="User",
                 pronoun="they", lang="en", keep=False):
        self.parent, self.keep = root, keep
        self.port, self.runner_port = port, runner_port
        self.who = {"user": user, "name": name, "pronoun": pronoun, "lang": lang}
        self.ablate = list(ablate)
        self.home = self._hub_cmd = self._hub_proc = None
        self._launched = False
        self.seq = 0
        self.session_id = "eval-client"

    def __enter__(self):
        return self.start()

    def __exit__(self, *_):
        self.stop()

    def _env(self):
        return {"PATH": str(self.home / ".local/bin"), "HOME": str(self.home),
                "RUNNER_PORT": str(self.runner_port), "LANG": "C.UTF-8", "DISABLE_AUTOUPDATER": "1"}

    def _run(self, *args, timeout=180):
        proc = subprocess.run([sys.executable, str(CORE / "agentix"), *args], env=self._env(), cwd=CORE,
                              capture_output=True, text=True, timeout=timeout)
        if proc.returncode:
            raise RuntimeError(f"agentix {args[0]} failed (exit {proc.returncode}): {proc.stderr[-1000:]}")

    def start(self, prepare=None):
        """Optional prepare(home) can provision dedicated test engines before the launcher runs."""
        if self.home is not None:
            raise RuntimeError("use a new Board for each run")
        with socket.socket() as hub, socket.socket() as runner:
            hub.bind(("127.0.0.1", self.port))
            runner.bind(("127.0.0.1", self.runner_port))
            self.port, self.runner_port = hub.getsockname()[1], runner.getsockname()[1]
        self.home = Path(tempfile.mkdtemp(dir=self.parent, prefix="agentix-eval-")).resolve()
        self._owned = self.home.stat()
        try:
            tools = self.home / ".local/bin"
            tools.mkdir(parents=True)
            for binary in ("node", "npm", "sh", "dirname", "ps", "python3", "git", "perl", "sleep"):
                source = shutil.which(binary)
                if not source:
                    raise RuntimeError(f"missing tool: {binary}")
                (tools / binary).symlink_to(Path(source).absolute())
            if prepare:
                prepare(self.home)
            self._launched = True
            flags = [part for key, value in self.who.items() for part in ("--" + key, value)]
            self._run("up", "--port", str(self.port), *flags, "--ablate", ",".join(self.ablate))
            self.token = (self.home / ".agentix/hub/token").read_text().strip()
            return self
        except BaseException:
            self.stop()
            raise

    def stop(self):
        if self.home is None or self._owned is None:
            return
        if not os.path.samestat(self._owned, self.home.lstat()):
            raise RuntimeError("evaluation directory changed")
        if self._hub_proc and self._hub_proc.poll() is None:
            self._hub_proc.terminate()
            self._hub_proc.wait(timeout=10)
        if self._launched:
            self._run("down", timeout=120)
        if not self.keep:
            shutil.rmtree(self.home)
        self._owned = None

    def _hub_answers(self):
        try:
            self.api("/api/machines", timeout=2)
            return True
        except (urllib.error.URLError, OSError):
            return False

    def kill_hub(self, timeout=20):
        """Crash only this Linux test hub, leaving the runner and its sessions intact."""
        pidfile = self.home / ".agentix/hub.pid"
        if not pidfile.exists():
            raise RuntimeError("the hub is not running")
        pid = int(pidfile.read_text())
        cmd = Path(f"/proc/{pid}/cmdline").read_bytes().decode().rstrip("\0").split("\0")
        pairs = zip(cmd, cmd[1:])
        if (cmd[1:2] != [str(CORE / "hub/dist/hub-node.cjs")]
                or ("--data", str(self.home / ".agentix/hub")) not in pairs):
            raise RuntimeError("unexpected hub process")
        os.kill(pid, signal.SIGKILL)
        deadline = time.monotonic() + timeout
        while self._hub_answers():
            if time.monotonic() > deadline:
                raise Timeout("hub still responding")
            time.sleep(.1)
        if self._hub_proc:
            self._hub_proc.wait(timeout=timeout)
        self._hub_cmd = cmd
        pidfile.unlink()
        return pid

    def start_hub(self, timeout=30):
        """Restart on the same port and data after kill_hub()."""
        pidfile = self.home / ".agentix/hub.pid"
        if not self._hub_cmd or pidfile.exists():
            raise RuntimeError("kill this board's hub before restarting it")
        with (self.home / ".agentix/logs/hub.log").open("a") as log:
            proc = subprocess.Popen(self._hub_cmd, cwd=CORE / "hub", env=self._env(), stdout=log,
                                    stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
        self._hub_proc = proc
        pidfile.write_text(str(proc.pid))
        deadline = time.monotonic() + timeout
        while not self._hub_answers():
            if proc.poll() is not None:
                pidfile.unlink(missing_ok=True)
                raise RuntimeError(f"the hub exited with {proc.returncode}")
            if time.monotonic() > deadline:
                raise Timeout("hub restart timed out")
            time.sleep(.1)
        return proc.pid

    def api(self, path, body=None, method=None, timeout=60, hub=True):
        if not path.startswith("/"):
            raise ValueError("expected an absolute API path")
        url = f"http://127.0.0.1:{self.port if hub else self.runner_port}{path}"
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"}
        if hub:
            headers["Authorization"] = "Bearer " + self.token
        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        with LOCAL.open(request, timeout=timeout) as answer:
            return json.load(answer)

    def tool(self, name, args, timeout=120):
        self.seq += 1
        payload = self.api("/mcp/" + self.token, {
            "jsonrpc": "2.0", "id": self.seq, "method": "tools/call",
            "params": {"name": name, "arguments": args, "_meta": {"agentix/session_id": self.session_id}},
        }, timeout=timeout)
        if "error" in payload:
            raise RuntimeError(payload["error"]["message"])
        result = payload["result"]
        text = "\n".join(c["text"] for c in result["content"] if c["type"] == "text")
        if result.get("isError"):
            raise RuntimeError(f"board {name} refused: {text}")
        return text

    def spawn(self, agent_id, name, *, channel, brief, repo="none", model=None, brief_title=None,
              context_message_ids=()):
        args = {"id": agent_id, "name": name, "channel": channel, "brief": brief, "repo": repo,
                "brief_title": brief_title or name, "context_message_ids": list(context_message_ids)}
        if model:
            args["model"] = model
        return self.tool("spawn", args)

    def post(self, channel, title, text, to=(), context_message_ids=()):
        return self.tool("post", {"channel": channel, "title": title, "text": text, "to": list(to),
                                  "context_message_ids": list(context_message_ids)})

    def say(self, agent, text):
        return self.api("/api/agents/%s/messages" % urllib.parse.quote(agent, safe=""), {"text": text})

    def agents(self):
        agents = self.api("/api/agents")
        for agent in agents:
            agent.pop("token", None)
        return {a["name"]: a for a in agents}

    def posts(self, since=0):
        return self.api("/api/posts?since=%d&person=1" % since)

    def steps(self, agent):
        return self.api("/api/agents/%s/steps" % urllib.parse.quote(agent, safe=""))

    def wait_idle(self, timeout=600, every=2.0, agents=None):
        """Until no agent is working. Raises Timeout naming who was still busy, so a hung run fails as a failure."""
        deadline = time.monotonic() + timeout
        while True:
            roster = self.agents()
            targets = set(agents) if agents is not None else {
                n for n, a in roster.items() if a.get("machine") != "external"}
            busy = [n for n in targets if n not in roster or roster[n]["state"] != "idle"]
            if not busy:
                return
            if time.monotonic() > deadline:
                raise Timeout("still working or offline after %ds: %s" % (timeout, ", ".join(sorted(busy))))
            time.sleep(min(every, max(0, deadline - time.monotonic())))

    def wait_post(self, channel, match, timeout=600, every=2.0, since=0):
        """Until a post in `channel` contains `match`. Returns it; raises Timeout with what did arrive."""
        deadline = time.monotonic() + timeout
        seen = []
        while True:
            seen = [p for p in self.posts(since) if p["channel"] == channel]
            found = next((p for p in seen if match in p["text"] or match in p.get("title", "")), None)
            if found:
                return found
            if time.monotonic() > deadline:
                raise Timeout("no post matching %r in %s after %ds (%d posts arrived)" % (match, channel, timeout, len(seen)))
            time.sleep(min(every, max(0, deadline - time.monotonic())))

    def usage(self):
        """Per agent and per turn: input, cached input, output tokens, dollars, and how long the turn took.

        A turn starts at a step the agent was given (`user`) and runs to the step before the next one. Model calls
        come from the runner (`/v1/sessions/<id>/calls`, any engine) and fall into the turn whose step range holds
        them. Calls the runner has no record of (an engine that keeps none, a conversation it has dropped) are
        counted in `missing`, never as zero.
        """
        out = {"agents": {}, "totals": {"turns": 0, "input": 0, "cached": 0, "output": 0, "cost": 0.0, "seconds": 0.0},
               "missing": []}
        for name, a in self.agents().items():
            steps = self.steps(name)
            if not steps:
                continue
            turns = []
            for s in steps:
                if s["role"] == "user":
                    turns.append({"step": s["step"], "from": s["ts"] / 1000, "to": s["ts"] / 1000,
                                  "input": 0, "cached": 0, "output": 0, "cost": 0.0, "calls": 0})
                elif turns:
                    turns[-1]["to"] = s["ts"] / 1000
            calls = []
            sessions = list(dict.fromkeys(filter(None, [a["session_id"], *a.get("retired", [])])))
            if not sessions and turns:
                out["missing"].append({"agent": name, "why": "no conversation on the runner"})
            for sid in sessions:
                try:
                    rows = self.api("/v1/sessions/%s/calls" % urllib.parse.quote(sid, safe=""),
                                    hub=False, timeout=120)["calls"]
                    if not rows and turns:
                        out["missing"].append({"agent": name, "why": "no recorded calls"})
                    calls.extend(rows)
                except (urllib.error.URLError, OSError, KeyError) as e:
                    out["missing"].append({"agent": name, "why": "%s: %s" % (type(e).__name__, e)})
            unplaced = 0
            for c in calls:
                at = c.get("at")
                turn = next((t for t in reversed(turns) if at is not None and t["from"] <= at <= t["to"]), None)
                if turn is None:
                    unplaced += 1
                    continue
                turn["calls"] += 1
                absent = [key for key in ("input", "cached", "output", "cost") if c.get(key) is None]
                if absent:
                    out["missing"].append({"agent": name, "why": "unreported: " + ", ".join(absent)})
                for k in ("input", "cached", "output"):
                    turn[k] += int(c.get(k) or 0)
                turn["cost"] += float(c.get("cost") or 0)
            if unplaced:
                out["missing"].append({"agent": name, "why": "%d call(s) outside every turn" % unplaced})
            for t in turns:
                t["seconds"] = round(t["to"] - t["from"], 2)
                t["cost"] = round(t["cost"], 6)
            out["agents"][name] = {"engine": a["engine"], "model": a["model"], "turns": turns}
            total = out["totals"]
            total["turns"] += len(turns)
            for t in turns:
                for k in ("input", "cached", "output"):
                    total[k] += t[k]
                total["cost"] += t["cost"]
                total["seconds"] += t["seconds"]
        out["totals"]["cost"] = round(out["totals"]["cost"], 6)
        out["totals"]["seconds"] = round(out["totals"]["seconds"], 2)
        return out
