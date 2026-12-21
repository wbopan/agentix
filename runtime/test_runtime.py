"""Start the actual local hub and Node runner with no credentials or external engines."""
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import plistlib
import shlex
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import threading
import unittest
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


class RuntimeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="agentix test ")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        for name in ("node", "npm", "sh", "dirname", "ps", "python3", "git", "perl", "sleep"):
            (self.bin / name).symlink_to(shutil.which(name))
        with socket.socket() as hub, socket.socket() as runner:
            hub.bind(("127.0.0.1", 0))
            runner.bind(("127.0.0.1", 0))
            self.port = str(hub.getsockname()[1])
            self.env = {"HOME": str(self.home), "PATH": str(self.bin), "RUNNER_PORT": str(runner.getsockname()[1])}

    def cli(self, *args, data="", ok=True):
        r = subprocess.run(args, env=self.env, cwd=ROOT, input=data, capture_output=True, text=True, timeout=90)
        if ok:
            self.assertEqual(r.returncode, 0, r.stderr)
        else:
            self.assertNotEqual(r.returncode, 0)
        return r.stdout

    def test_hooks(self):
        config = self.home / ".gemini/config/hooks.json"
        config.parent.mkdir(parents=True)
        config.write_text('{"other":{}}')
        for _ in range(2):
            self.cli("python3", "runtime/plugin.py", "--install-hooks")
        hooks = json.loads(config.read_text())
        self.assertEqual(hooks["other"], {})
        command = hooks["agentix"]["PreToolUse"][0]["hooks"][0]["command"]
        for name in ("swarm", "schedule", "read"):
            response = json.loads(self.cli("sh", "-c", command, data=json.dumps({"toolCall": {"name": name}})))
            self.assertEqual(response.get("decision"), None if name == "read" else "deny")
        self.assertEqual(json.loads(self.cli("sh", "-c", command, data="broken")), {})
        target = self.home / "plugin"
        self.cli("python3", "runtime/plugin.py", "--build", target)
        self.assertEqual(json.loads((target / ".mcp.json").read_text())["mcpServers"]["agentix"]["url"],
                         "${AGENTIX_MCP_URL}")

    def test_long_lived_instructions(self):
        stop = threading.Event()

        class Events(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                try:
                    if self.path == "/result":
                        self.wfile.write(b'data: {"id":2,"result":{}}\n\n')
                        self.wfile.write(b'data: {"id":1,\ndata: "result":{"instructions":"streamed"}}\n\n')
                    while not stop.wait(.2):
                        self.wfile.write(b": heartbeat\n\n")
                except OSError:
                    pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Events) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            config = self.home / ".gemini/config/mcp_config.json"
            config.parent.mkdir(parents=True)
            base = f"http://127.0.0.1:{server.server_port}"
            config.write_text(json.dumps({"mcpServers": {key: {"url": base + "/" + key}
                                                        for key in ("result", "heartbeat")}}))
            try:
                result = subprocess.run(["python3", "runtime/_mcp_instructions_hook.py"], cwd=ROOT,
                                        env=self.env, input="{}", text=True, capture_output=True, timeout=7, check=True)
                self.assertIn("streamed", json.loads(result.stdout)["injectSteps"][0]["systemMessage"]["systemMessage"])
            finally:
                stop.set()
                server.shutdown()

    def test_conflicts(self):
        other = self.bin / "agentix-acct"
        other.write_text("mine")
        self.cli("runtime/install.sh", "--commands-only", ok=False)
        self.assertEqual(other.read_text(), "mine")
        self.assertFalse((self.bin / "agentix-board").exists())

    def test_commands_only_and_qr_and_sandbox_validation(self):
        self.cli("runtime/install.sh", "--commands-only")
        self.assertIn("list", self.cli("agentix-acct", "-h"))
        self.cli("agentix-headless", "-h")
        self.assertIn("runner-ts/dist/runner.mjs", (self.bin / "agentix-acct").read_text())

        # Unavailable platform backend is rejected by both ./agentix and runtime/bootstrap.py.
        bad_backend = "bwrap" if os.uname().sysname == "Darwin" else "seatbelt"
        self.cli("./agentix", "up", "--port", self.port, "--sandbox", bad_backend, ok=False)
        cfg = self.home / ".config/agentix"
        cfg.mkdir(parents=True, exist_ok=True)
        (cfg / "machine").write_text("test-box\n")
        (cfg / "runner.key").write_text("k" * 32 + "\n")
        (cfg / "hub").write_text(f"http://127.0.0.1:{self.port}\n")
        (cfg / "sandbox").write_text(bad_backend + "\n")
        self.cli("python3", "runtime/bootstrap.py", "runner", ok=False)

        # ./agentix status --show-token prints a QR code via runtime/qr.py when an address is exposed.
        data = self.home / ".agentix"
        (data / "hub").mkdir(parents=True, exist_ok=True)
        (data / "hub/token").write_text("t" * 32 + "\n")
        (data / "hub.pid").write_text(f"{os.getpid()}\n")
        (data / "expose.json").write_text(json.dumps({"addresses": [{"kind": "lan", "url": "http://192.0.2.10:41100"}]}))
        out = self.cli("./agentix", "status", "--show-token")
        self.assertIn("http://192.0.2.10:41100/?token=" + "t" * 32, out)
        self.assertIn("\033[30;107m", out)

    def start(self, *cmd):
        proc = subprocess.Popen(cmd, cwd=ROOT, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.addCleanup(self.stop, proc)
        return proc

    @staticmethod
    def stop(proc):
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=15)
        proc.stdout.close()

    def wait(self, proc, check):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                self.fail(f"Process exited {proc.returncode}: {proc.stdout.read().decode()}")
            try:
                if check():
                    return
            except OSError:
                pass
            time.sleep(.1)
        proc.terminate()
        self.fail("Service readiness timeout: " + proc.communicate(timeout=10)[0].decode())

    def test_service(self):
        try:
            self.cli("./agentix", "up", "--port", self.port)
            self.cli("runtime/install.sh", ok=False)
        finally:
            self.cli("./agentix", "down")
        url = f"http://127.0.0.1:{self.port}"
        token = (self.home / ".agentix/hub/token").read_text().strip()

        def api(path, body=None):
            request = urllib.request.Request(url + path, headers={"Authorization": "Bearer " + token})
            if body is not None:
                request.method = "PUT"
                request.data = json.dumps(body).encode()
                request.add_header("Content-Type", "application/json")
            with urllib.request.urlopen(request, timeout=3) as response:
                return json.load(response)

        self.cli("runtime/install.sh", "--manager", "systemd", "--watch-memory")
        units = self.home / ".config/systemd/user"
        if shutil.which("systemd-analyze"):
            subprocess.run(["systemd-analyze", "verify", *units.glob("*.service")], check=True, timeout=15,
                           env={**os.environ, "SYSTEMD_UNIT_PATH": f"{units}:/usr/lib/systemd/system"})
        self.assertIn("Restart=always", (units / "agentix-watch.service").read_text())
        line = next(s for s in (units / "agentix-hub.service").read_text().splitlines() if s.startswith("ExecStart="))
        hub = self.start(*shlex.split(line.split("=", 1)[1]))
        self.wait(hub, lambda: api("/api/machines") is not None)
        self.assertIn("post", self.cli("agentix-board", "list").splitlines())
        self.cli("agentix-board", "agents", ok=False)
        self.cli("agentix-board", "--session", "test", "agents", "--json", "[]", ok=False)
        self.cli("agentix-board", "--session", "test", "missing-tool", ok=False)
        result = self.cli("agentix-board", "--session", "test", "-o", "json", "agents")
        self.assertIn("you", json.loads(result)["text"])
        self.env["AGENTIX_MCP_URL"] = url + "/mcp/" + token
        result = self.cli("python3", "runtime/_mcp_instructions_hook.py", data='{"conversationId":"test"}')
        self.assertIn("injectSteps", json.loads(result))
        del self.env["AGENTIX_MCP_URL"]
        machine = (self.home / ".config/agentix/machine").read_text().strip()

        def online():
            return any(row["machine"] == machine for row in api("/v1/processes")["machines"])

        self.cli("runtime/install.sh", "--manager", "launchd", "--runner", "node")
        plist = self.home / "Library/LaunchAgents/org.agentix.runner.plist"
        args = plistlib.loads(plist.read_bytes())["ProgramArguments"]
        self.assertEqual(args[-1], "node")
        self.assertIn("list", self.cli("agentix-acct", "-h"))
        self.cli("agentix-headless", "-h")
        runner = self.start(*args)
        try:
            self.wait(runner, online)
            self.cli("python3", "runtime/bootstrap.py", "runner", ok=False)
            self.assertIn("sessions", api("/v1/sessions"))
            self.cli("python3", "runtime/watch_memory.py", "--preview", ok=False)
            self.assertFalse((self.home / ".local/state/memory-maintainer/watch.json").exists())
            repo = self.home / "projects" / "node"
            origin = self.home / "node.git"
            self.cli("git", "init", "--bare", origin)
            self.cli("git", "clone", origin, repo)
            api("/v1/configs/environment", {"body": {"repos": [{"name": "node", "url": str(origin)}]}})
            self.wait(runner, lambda: (repo / ".git/FETCH_HEAD").exists())
        finally:
            self.stop(runner)
        self.wait(hub, lambda: not online())

        # Seed a registered conversation and a batch awaiting delivery. The real
        # runner receives the names update, and the real board must record the post.
        names = self.home / ".local/share/agentix/board.json"
        names.write_text(json.dumps({"agents": {"maintainer-session": "memory-maintainer"}}))
        wiki = self.home / "personal-wiki/MEMORY.md"
        wiki.parent.mkdir(exist_ok=True)
        wiki.touch()
        with closing(sqlite3.connect(self.home / ".agentix/hub/hub.db")) as db, db:
            db.execute("""INSERT INTO agents
                (name,token,channel,machine,cwd,engine,model,session_id,delivered,created)
                VALUES ('memory-maintainer','fixture','memory-maintainer',?,'~/workspace',
                        'test','test','maintainer-session',0,?)""", (machine, int(time.time() * 1000)))
            db.execute("""INSERT INTO posts (channel,n,sender,text,ts)
                VALUES ('memory-maintainer',1,'memory-maintainer','Ready',?)""", (int(time.time() * 1000),))
        keep = self.start("runtime/keep.sh", "runner")
        self.wait(keep, online)
        state = self.home / ".local/state/memory-maintainer/watch.json"
        state.parent.mkdir(parents=True, exist_ok=True)
        state.write_text(json.dumps({"pending": {"sample": {"count": 10, "last": int(time.time())}}}))
        self.cli("python3", "runtime/watch_memory.py", "--once")
        self.assertEqual(json.loads(state.read_text())["pending"]["sample"]["count"], 10)
        self.cli("agentix-board", "--session", "maintainer-session", "post", "--json",
                 json.dumps({"channel": "memory-maintainer", "to": ["memory-maintainer"],
                             "title": "Dream", "text": "Dream", "at": "2099-01-01T00:00:00Z"}))
        self.wait(keep, lambda: "maintainer-session" in json.loads(names.read_text())["wakes"])
        self.assertIn("Posted memory-maintainer#", self.cli("python3", "runtime/watch_memory.py", "--once"))
        self.assertEqual(json.loads(state.read_text())["pending"], {})
        history = self.cli("agentix-board", "--session", "test", "read", "--json", '{"channel":"memory-maintainer"}')
        self.assertIn("Memory catch-up for 10 messages", history)
        self.stop(keep)
        self.wait(hub, lambda: not online())


if __name__ == "__main__":
    unittest.main()
