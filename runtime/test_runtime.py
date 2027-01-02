"""Start the actual Hub with the embedded Node runner with no credentials or external engines."""
import argparse
from contextlib import closing
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import shutil
import signal
import socket
import sqlite3
import subprocess
import tempfile
import time
import threading
import unittest
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


class LanguageTest(unittest.TestCase):
    """Which language `up` picks, and when it stops following the system."""

    def setUp(self):
        loader = importlib.machinery.SourceFileLoader("agentix_launcher", str(Path(__file__).parent.parent / "agentix"))
        self.launcher = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(self.launcher)
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.launcher.PERSON = os.path.join(home.name, "person")
        self.launcher.system_lang = lambda: "ja"

    def pick(self, lang=None, saved=None):
        if saved is not None:
            Path(self.launcher.PERSON).write_text(json.dumps(saved))
        who = self.launcher.person(argparse.Namespace(user=None, name=None, pronoun=None, lang=lang))
        return who["lang"], who["lang_auto"]

    def test_detected_until_chosen(self):
        self.assertEqual(self.pick(), ("ja", True))
        self.assertEqual(self.pick(saved={"lang": "de", "lang_auto": True}), ("ja", True))
        self.assertEqual(self.pick("fr"), ("fr", False))
        self.assertEqual(self.pick(saved={"lang": "fr", "lang_auto": False}), ("fr", False))
        self.assertEqual(self.pick("auto"), ("ja", True))

    def test_language_saved_before_detection_stays(self):
        self.assertEqual(self.pick(saved={"lang": "zh"}), ("zh", False))


class RuntimeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="agentix test ")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        for name in ("node", "npm", "sh", "cat", "dirname", "ps", "python3", "git", "perl", "sleep"):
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

    def test_progress_install(self):
        agy = self.home / ".gemini/config/hooks.json"
        claude = self.home / ".claude/settings.json"
        agy.parent.mkdir(parents=True)
        claude.parent.mkdir(parents=True)
        agy.write_text('{"other":{}}')
        claude.write_text('{"hooks":{"PostToolUse":[{"matcher":"Read","hooks":[]}]}}')
        for _ in range(2):
            self.cli("python3", "runtime/plugin.py", "--install-progress-hooks")
        self.assertEqual(json.loads(agy.read_text())["other"], {})
        groups = json.loads(claude.read_text())["hooks"]["PostToolUse"]
        self.assertEqual(len(groups), 2)
        self.assertEqual(groups[0]["matcher"], "Read")
        command = groups[1]["hooks"][0]["command"]
        self.assertEqual(json.loads(self.cli("sh", "-c", command, data="{}")), {})
        large = json.dumps({"tool_response": "x" * 1_048_576})
        self.assertEqual(json.loads(self.cli("sh", "-c", command, data=large)), {})
        saved = claude.read_text()
        agy.write_text('{"agentix-progress":{}}')
        self.cli("python3", "runtime/plugin.py", "--install-progress-hooks", ok=False)
        self.assertEqual(claude.read_text(), saved)

    def test_progress_upgrade(self):
        script = self.home / ".gemini/bin/agentix-progress"
        script.parent.mkdir(parents=True)
        source = (ROOT / "runtime/progress_hook.py").read_text()
        script.write_text(source.replace("request_decision|post_widget|", ""))
        self.cli("python3", "runtime/plugin.py", "--install-progress-hooks")
        self.assertEqual(script.read_text(), source)
        script.write_text("# Local hook")
        self.cli("python3", "runtime/plugin.py", "--install-progress-hooks", ok=False)
        self.assertEqual(script.read_text(), "# Local hook")

    def test_progress_invalid_settings(self):
        claude = self.home / ".claude/settings.json"
        claude.parent.mkdir(parents=True)
        for hooks in [None, {"PostToolUse": None}, {"PostToolUse": [{"hooks": [
                {"type": "command", "command": "agentix-progress old"}]}]}]:
            with self.subTest(hooks=hooks):
                original = json.dumps({"hooks": hooks})
                claude.write_text(original)
                result = subprocess.run(["python3", "runtime/plugin.py", "--install-progress-hooks"],
                                        env=self.env, cwd=ROOT, text=True, capture_output=True, timeout=10)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("Traceback", result.stderr)
                self.assertEqual(claude.read_text(), original)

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

    def test_launcher_ownership(self):
        data = self.home / ".agentix"
        data.mkdir()
        hub_pid = data / "hub.pid"
        runner_pid = data / "runner.pid"
        unrelated = subprocess.Popen(["sleep", "90"], env=self.env, start_new_session=True)
        try:
            for path in (hub_pid, runner_pid):
                path.write_text(str(unrelated.pid))
            self.cli("./agentix", "up", "--port", self.port)
            self.assertIsNone(unrelated.poll())
            original = hub_pid.read_text()
            hub_pid.rename(data / "missing")
            try:
                self.cli("./agentix", "up", "--port", self.env["RUNNER_PORT"], ok=False)
                self.assertEqual((self.home / ".config/agentix/hub").read_text().strip(),
                                 "http://127.0.0.1:" + self.port)
                self.assertIn("engine state in use", self.cli("./agentix", "status"))
            finally:
                (data / "missing").rename(hub_pid)
            self.assertEqual(hub_pid.read_text(), original)
            runner_pid.write_text(str(unrelated.pid))
            self.cli("./agentix", "down")
            self.assertIsNone(unrelated.poll())
        finally:
            unrelated.terminate()
            unrelated.wait(timeout=5)
            self.cli("./agentix", "down")

    def test_launcher_stops_unresponsive_legacy_runner(self):
        try:
            self.cli("./agentix", "up", "--port", self.port)
        finally:
            self.cli("./agentix", "down")
        runner = subprocess.Popen(["node", str(ROOT / "runner-ts/dist/runner.mjs")], cwd=ROOT, env=self.env,
                                  start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        pid = self.home / ".agentix/runner.pid"
        pid.write_text(str(runner.pid))
        try:
            url = "http://127.0.0.1:" + self.env["RUNNER_PORT"] + "/v1/sessions"

            def ready():
                with urllib.request.urlopen(url, timeout=2) as reply:
                    return reply.status == 200

            self.wait(runner, ready)
            runner.send_signal(signal.SIGSTOP)
            self.cli("./agentix", "down")
            self.assertIsNotNone(runner.poll(), "down reported success while the old runner was still alive")
            self.assertFalse(pid.exists())
            with socket.socket() as client:
                self.assertNotEqual(client.connect_ex(("127.0.0.1", int(self.env["RUNNER_PORT"]))), 0)
        finally:
            if runner.poll() is None:
                runner.kill()
            self.stop(runner)

    def test_launcher_overlap_and_interruption(self):
        pid = self.home / ".agentix/hub.pid"
        for sig in (signal.SIGTERM, signal.SIGINT):
            starting = self.start("./agentix", "up", "--port", self.port)
            try:
                self.wait(starting, lambda: pid.exists() and pid.read_text().strip())
                starting.send_signal(signal.SIGSTOP)
                try:
                    original = pid.read_text()
                    self.cli("./agentix", "up", "--port", self.port, ok=False)
                    self.cli("./agentix", "down", ok=False)
                    self.assertEqual(pid.read_text(), original)
                    starting.send_signal(sig)
                finally:
                    starting.send_signal(signal.SIGCONT)
                self.assertNotEqual(starting.wait(timeout=15), 0)
                self.assertFalse(pid.exists())
                self.assertIn("(stopped)", self.cli("./agentix", "status"))
            finally:
                self.stop(starting)
                self.cli("./agentix", "down")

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
        token = self.home / ".agentix/hub/token"
        token.parent.mkdir(parents=True, exist_ok=True)
        token.write_text((cfg / "runner.key").read_text())
        result = subprocess.run(["python3", "runtime/bootstrap.py", "local"], env=self.env, cwd=ROOT,
                                capture_output=True, text=True, timeout=15)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(bad_backend, result.stderr.lower())

        # ./agentix status --show-token prints a QR code via runtime/qr.py when an address is exposed.
        data = self.home / ".agentix"
        (data / "hub").mkdir(parents=True, exist_ok=True)
        (data / "hub/token").write_text("t" * 32 + "\n")
        (data / "hub.pid").write_text(f"{os.getpid()}\n")
        (data / "expose.json").write_text(json.dumps({"addresses": [{"kind": "lan", "url": "http://192.0.2.10:41100"}]}))
        out = self.cli("./agentix", "status", "--show-token")
        self.assertIn("http://192.0.2.10:41100/?token=" + "t" * 32, out)
        self.assertIn("\033[30;107m", out)

    def test_down_preserves_symlinked_state_and_removes_only_temp_socket_root(self):
        # 1. Symlinked HOME whose realpath(STATE) is <= 60 bytes must NEVER be deleted by `./agentix down`.
        short_base = Path(tempfile.mkdtemp(prefix="ax-", dir="/tmp"))
        self.addCleanup(shutil.rmtree, short_base, True)
        real_home = short_base / "r"
        link_home = short_base / "l"
        real_state = real_home / ".local/share/agentix"
        real_state.mkdir(parents=True)
        sentinel = real_state / "board.json"
        sentinel.write_text('{"keep": true}\n')
        link_home.symlink_to(real_home)
        self.assertLessEqual(len(os.path.realpath(str(link_home / ".local/share/agentix")).encode("utf-8")), 60)
        res = subprocess.run(
            ["./agentix", "down"],
            cwd=ROOT,
            env={**self.env, "HOME": str(link_home), "TMPDIR": str(short_base)},
            capture_output=True, text=True, timeout=30, check=True,
        )
        self.assertIn("Nothing was running", res.stdout)
        self.assertTrue(real_state.is_dir())
        self.assertEqual(sentinel.read_text(), '{"keep": true}\n')

        # 2. Symlinked .local/share/agentix under a non-symlink HOME must also survive `./agentix down`.
        plain_home = short_base / "p"
        target_state = short_base / "s"
        target_state.mkdir(parents=True)
        (target_state / "pending.json").write_text("{}\n")
        (plain_home / ".local/share").mkdir(parents=True)
        (plain_home / ".local/share/agentix").symlink_to(target_state)
        subprocess.run(
            ["./agentix", "down"],
            cwd=ROOT,
            env={**self.env, "HOME": str(plain_home), "TMPDIR": str(short_base)},
            capture_output=True, text=True, timeout=30, check=True,
        )
        self.assertTrue(target_state.is_dir())
        self.assertEqual((target_state / "pending.json").read_text(), "{}\n")

        # 3. Long-path HOME (> 60 bytes): `./agentix down` cleans only the generated agx-<hash> temp dir.
        long_home = short_base / ("very-long-home-directory-name-" * 2)
        long_state = long_home / ".local/share/agentix"
        long_state.mkdir(parents=True)
        (long_state / "board.json").write_text('{"safe": true}\n')
        real_long_state = os.path.realpath(str(long_state))
        self.assertGreater(len(real_long_state.encode("utf-8")), 60)
        tag = hashlib.sha256(real_long_state.encode("utf-8")).hexdigest()[:12]
        tmp_sock = short_base / f"agx-{tag}"
        tmp_sock.mkdir()
        (tmp_sock / "stale.sock").write_text("")
        subprocess.run(
            ["./agentix", "down"],
            cwd=ROOT,
            env={**self.env, "HOME": str(long_home), "TMPDIR": str(short_base)},
            capture_output=True, text=True, timeout=30, check=True,
        )
        self.assertFalse(tmp_sock.exists())
        self.assertTrue(long_state.is_dir())
        self.assertEqual((long_state / "board.json").read_text(), '{"safe": true}\n')

        # 4. Long symlink (> 60 bytes) pointing to a short real state dir (<= 60 bytes):
        #    cleans the transitional agx-<hash> temp dir without touching the short real state dir.
        long_link_home = short_base / ("very-long-symlink-home-directory-" * 2)
        long_link_home.symlink_to(real_home)
        self.assertGreater(len(str(long_link_home / ".local/share/agentix").encode("utf-8")), 60)
        self.assertLessEqual(len(os.path.realpath(str(long_link_home / ".local/share/agentix")).encode("utf-8")), 60)
        real_tag = hashlib.sha256(os.path.realpath(str(real_state)).encode("utf-8")).hexdigest()[:12]
        trans_tmp = short_base / f"agx-{real_tag}"
        trans_tmp.mkdir()
        (trans_tmp / "legacy.sock").write_text("")
        subprocess.run(
            ["./agentix", "down"],
            cwd=ROOT,
            env={**self.env, "HOME": str(long_link_home), "TMPDIR": str(short_base)},
            capture_output=True, text=True, timeout=30, check=True,
        )
        self.assertFalse(trans_tmp.exists())
        self.assertTrue(real_state.is_dir())
        self.assertEqual(sentinel.read_text(), '{"keep": true}\n')

    def test_bootstrap_refuses_split_services(self):
        for args in (("hub",), ("runner",), ("local", "--runner", "node"), ("watch", "--runner", "python"),
                     ("--refresh",), ("watch", "--refresh")):
            with self.subTest(args=args):
                res = subprocess.run(["python3", "runtime/bootstrap.py", *args], cwd=ROOT, env=self.env,
                                     capture_output=True, text=True, timeout=10)
                self.assertEqual(res.returncode, 2, res.stderr)
        self.cli("runtime/keep.sh", "runner", ok=False)
        (self.home / ".agentix").mkdir(exist_ok=True)
        (self.home / ".agentix/watch.pid").write_text(f"{os.getpid()}\n")
        res = subprocess.run(["python3", "runtime/bootstrap.py", "watch"], cwd=ROOT, env=self.env,
                             capture_output=True, text=True, timeout=10)
        self.assertIn("launcher already running", res.stderr)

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

    def test_local_service(self):
        try:
            self.cli("./agentix", "up", "--port", self.port)
            self.cli("runtime/install.sh", ok=False)
        finally:
            self.cli("./agentix", "down")
        units = self.home / ".config/systemd/user"
        agents = self.home / "Library/LaunchAgents"
        token = (self.home / ".agentix/hub/token").read_text().strip()
        url = f"http://127.0.0.1:{self.port}"
        headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}

        def api(path, body=None):
            req = urllib.request.Request(url + path, headers=headers)
            if body is not None:
                req.method = "PUT"
                req.data = json.dumps(body).encode()
            with urllib.request.urlopen(req, timeout=3) as response:
                return json.load(response)

        self.cli("runtime/install.sh", "--manager", "systemd")
        self.assertEqual([p.name for p in units.glob("*.service")], ["agentix-hub.service"])
        unit = (units / "agentix-hub.service").read_text()
        self.assertNotIn(token, unit)
        if shutil.which("systemd-analyze"):
            subprocess.run(["systemd-analyze", "verify", units / "agentix-hub.service"], check=True, timeout=15,
                           env={**os.environ, "SYSTEMD_UNIT_PATH": f"{units}:/usr/lib/systemd/system"})
        line = next(s for s in unit.splitlines() if s.startswith("ExecStart="))
        args = shlex.split(line.split("=", 1)[1])
        self.cli("runtime/install.sh", "--manager", "launchd")
        self.assertEqual([p.name for p in agents.glob("*.plist")], ["org.agentix.hub.plist"])
        plist = plistlib.loads((agents / "org.agentix.hub.plist").read_bytes())
        self.assertEqual(plist["ProgramArguments"], args)
        self.assertNotIn(token, str(plist))
        hub = self.start(*args)
        self.wait(hub, lambda: api("/v1/sessions")["home_agent"] == "everything")
        boot = api("/v1/sessions")["boot"]
        with urllib.request.urlopen("http://127.0.0.1:" + self.env["RUNNER_PORT"] + "/v1/meta", timeout=3) as reply:
            self.assertIn("engines", json.load(reply))
        lock = self.home / ".local/share/agentix/runner.lock"
        self.assertEqual(int(lock.read_text()), hub.pid)
        for name in ("hub", "runner"):
            with (self.home / ".agentix" / (name + ".lock")).open("r+") as held:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        duplicate = subprocess.run(["python3", "runtime/bootstrap.py", "local"], env=self.env, cwd=ROOT,
                                   capture_output=True, text=True, timeout=15)
        self.assertNotEqual(duplicate.returncode, 0)
        self.assertIn("another launcher owns this installation", duplicate.stderr)
        self.assertIn("you", json.loads(self.cli("agentix-board", "--session", "test", "-o", "json", "agents"))["text"])
        repo, origin = self.home / "projects/sample", self.home / "sample.git"
        self.cli("git", "init", "--bare", origin)
        self.cli("git", "clone", origin, repo)
        api("/v1/configs/environment", {"body": {"repos": [{"name": "sample", "url": str(origin)}]}})
        self.wait(hub, lambda: (repo / ".git/FETCH_HEAD").exists())
        self.assertIn("refreshed", self.cli("python3", "runtime/bootstrap.py", "local", "--refresh"))
        self.stop(hub)
        restarted = self.start(*plist["ProgramArguments"])
        self.wait(restarted, lambda: api("/v1/sessions")["boot"] == boot)
        self.assertEqual(int(lock.read_text()), restarted.pid)
        self.cli("./agentix", "up", "--port", self.env["RUNNER_PORT"], ok=False)
        self.assertEqual((self.home / ".config/agentix/hub").read_text().strip(), url)
        self.cli("./agentix", "down", ok=False)
        self.assertEqual(api("/v1/sessions")["boot"], boot)
        self.stop(restarted)
        self.cli("runtime/install.sh", "--manager", "none")
        keep = self.start("runtime/keep.sh", "local")
        self.wait(keep, lambda: api("/v1/sessions")["boot"] == boot)
        self.stop(keep)

    def test_runner_only_preserves_local_service(self):
        try:
            self.cli("./agentix", "up", "--port", self.port)
        finally:
            self.cli("./agentix", "down")
        for manager, directory in (("systemd", ".config/systemd/user"), ("launchd", "Library/LaunchAgents")):
            with self.subTest(manager=manager):
                self.cli("runtime/install.sh", "--manager", manager)
                units = self.home / directory
                before = {p.name: p.read_bytes() for p in units.iterdir()}
                self.cli("runtime/install.sh", "--manager", manager, "--runner-only", ok=False)
                self.assertEqual({p.name: p.read_bytes() for p in units.iterdir()}, before)
                self.cli("runtime/install.sh", "--manager", manager, "--runner", "node", ok=False)
                self.assertEqual({p.name: p.read_bytes() for p in units.iterdir()}, before)

    def test_local_refresh_requires_matching_hub_and_key(self):
        try:
            self.cli("./agentix", "up", "--port", self.port)
            cfg = self.home / ".config/agentix"
            self.cli("python3", "runtime/local_refresh.py", "--refresh")
            for name, value in (("hub", "https://hub.test"), ("runner.key", "other-key")):
                with self.subTest(name=name):
                    path = cfg / name
                    original = path.read_text()
                    path.write_text(value)
                    try:
                        result = subprocess.run(["python3", "runtime/local_refresh.py", "--refresh"],
                                                env=self.env, cwd=ROOT, text=True, capture_output=True, timeout=10)
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn("Refresh requires the configured local Hub", result.stderr)
                    finally:
                        path.write_text(original)
        finally:
            self.cli("./agentix", "down")

    def test_local_service_preserves_split_installation(self):
        try:
            self.cli("./agentix", "up", "--port", self.port)
        finally:
            self.cli("./agentix", "down")
        for manager, directory in (("systemd", ".config/systemd/user"), ("launchd", "Library/LaunchAgents")):
            self.cli("runtime/install.sh", "--manager", manager)
            units = self.home / directory
            legacy = units / ("agentix-runner.service" if manager == "systemd" else "org.agentix.runner.plist")
            legacy.write_text("Generated by Agentix runtime/install.sh")
            before = {p.name: p.read_bytes() for p in units.iterdir()}
            self.assertEqual(len(before), 2)
            self.cli("runtime/install.sh", "--manager", manager, ok=False)
            self.assertEqual({p.name: p.read_bytes() for p in units.iterdir()}, before)

    def test_launcher_memory(self):
        self.addCleanup(self.cli, "./agentix", "down")
        self.cli("./agentix", "up", "--port", self.port)
        state = self.home / ".local/state/memory-maintainer/watch.json"
        token = (self.home / ".agentix/hub/token").read_text().strip()

        def status():
            req = urllib.request.Request(f"http://127.0.0.1:{self.port}/v1/configs/policies",
                                         headers={"Authorization": "Bearer " + token})
            with urllib.request.urlopen(req, timeout=3) as response:
                return json.load(response)["memoryWatcherState"]

        self.assertEqual(status(), "unavailable")
        self.assertFalse(state.exists())
        self.cli("./agentix", "down")
        machine = (self.home / ".config/agentix/machine").read_text().strip()
        # A saved conversation on disk exercises real runner pagination without a paid engine.
        project = self.home / ".claude/projects" / re.sub("[^A-Za-z0-9]", "-", str(self.home))
        project.mkdir(parents=True)
        (self.home / ".local/share/agentix/claude.json").write_text(json.dumps({"chat": {"cwd": str(self.home)}}))
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        (project / "chat.jsonl").write_text("".join(json.dumps({
            "type": "user", "uuid": str(i), "timestamp": stamp, "message": {"content": f"question {i}"}
        }) + "\n" for i in range(7)))
        with closing(sqlite3.connect(self.home / ".agentix/hub/hub.db")) as db, db:
            for name, session in [("memory-maintainer", "maintainer-session"), ("sample", "chat")]:
                db.execute("""INSERT INTO agents
                    (name,token,channel,machine,cwd,engine,model,session_id,delivered,created)
                    VALUES (?,?,?,?,'~/workspace','test','test',?,0,?)""",
                           (name, name, name, machine, session, int(time.time() * 1000)))
            db.execute("""INSERT INTO posts (channel,n,sender,text,ts)
                VALUES ('memory-maintainer',1,'memory-maintainer','Ready',?)""", (int(time.time() * 1000),))
        self.cli("./agentix", "up", "--port", self.port)
        deadline = time.monotonic() + 10
        while status() == "starting" and time.monotonic() < deadline:
            time.sleep(.1)
        self.assertEqual(status(), "waiting")
        self.assertEqual(json.loads(state.read_text())["pending"]["sample"]["count"], 7)
        log = (self.home / ".agentix/logs/hub.log").read_text()
        self.assertNotIn("maintainer is not on this runner", log)
        self.assertNotIn("Memory scan failed", log)

        # A legacy watcher has no batch ID. Stop before it can clear the seven
        # messages, then append a new one that must survive the handover.
        def post(session, **args):
            if session == "watch-memory":
                self.cli("python3", "runtime/board.py", "--session", session, "agents", "--json",
                         '{"channel":"memory-maintainer","all":true}')
            return self.cli("python3", "runtime/board.py", "--session", session, "post", "--json",
                            json.dumps({"channel": "memory-maintainer", "to": ["memory-maintainer"], **args}))

        post("maintainer-session", at="2099-01-01T00:00:00Z", title="Dream", text="Dream")
        batch = {"title": "Memory catch-up for 7 messages in 1 threads", "text": "Catch up"}
        receipt = post("watch-memory", **batch)
        self.assertIn("Posted memory-maintainer#", receipt)
        self.assertEqual(post("watch-memory", **batch), receipt)
        # A restarted standalone daemon checkpoints again before retrying.
        retry = json.loads(state.read_text())
        retry["through"] += 1
        state.write_text(json.dumps(retry))
        self.assertEqual(post("watch-memory", **batch), receipt)
        self.cli("./agentix", "down")
        with (project / "chat.jsonl").open("a") as transcript:
            transcript.write(json.dumps({"type": "user", "uuid": "7", "timestamp": stamp,
                                         "message": {"content": "new question"}}) + "\n")
        self.cli("./agentix", "up", "--port", self.port)
        deadline = time.monotonic() + 10
        while status() == "starting" and time.monotonic() < deadline:
            time.sleep(.1)
        self.assertEqual(status(), "active")
        self.assertEqual(json.loads(state.read_text())["pending"]["sample"]["count"], 1)
        with closing(sqlite3.connect(self.home / ".agentix/hub/hub.db")) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM posts WHERE title=?", (batch["title"],)).fetchone()[0], 1)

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
        self.assertFalse((units / "agentix-watch.service").exists())
        self.assertIn("Restart=always", (units / "agentix-hub.service").read_text())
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

        self.cli("runtime/install.sh", "--manager", "launchd", "--watch-memory")
        plist = self.home / "Library/LaunchAgents/org.agentix.hub.plist"
        args = plistlib.loads(plist.read_bytes())["ProgramArguments"]
        self.assertEqual(args[-1], "local")
        self.assertIn("list", self.cli("agentix-acct", "-h"))
        self.cli("agentix-headless", "-h")
        self.wait(hub, online)
        self.cli("python3", "runtime/bootstrap.py", "local", ok=False)
        self.assertIn("sessions", api("/v1/sessions"))
        self.assertFalse((plist.parent / "org.agentix.watch.plist").exists())
        policies = "/v1/configs/policies"
        self.assertEqual(api(policies)["memoryWatcherState"], "unavailable")
        self.assertEqual(json.loads(self.cli("python3", "runtime/watch_memory.py", "--preview")),
                         {"due": False, "unavailable": True})
        self.assertFalse((self.home / ".local/state/memory-maintainer/watch.json").exists())
        repo = self.home / "projects" / "node"
        origin = self.home / "node.git"
        self.cli("git", "init", "--bare", origin)
        self.cli("git", "clone", origin, repo)
        api("/v1/configs/environment", {"body": {"repos": [{"name": "node", "url": str(origin)}]}})
        self.wait(hub, lambda: (repo / ".git/FETCH_HEAD").exists())
        self.stop(hub)
        self.assertEqual(hub.returncode, 0)
        with self.assertRaises(OSError):
            online()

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
            # No engine transcript in this fixture. The Hub reads unread state from the session summary.
            db.execute("""INSERT INTO sessions (id,machine,summary,detail,archived,worker,sort,stamp)
                VALUES ('maintainer-session',?,?,'{}',0,0,0,'')""",
                       (machine, json.dumps({"unread_at": time.time()})))
        keep = self.start("runtime/keep.sh", "local")
        self.wait(keep, online)
        self.wait(keep, lambda: api(policies)["memoryWatcherState"] == "waiting")
        state = self.home / ".local/state/memory-maintainer/watch.json"
        state.parent.mkdir(parents=True, exist_ok=True)
        state.write_text(json.dumps({"pending": {"sample": {"count": 10, "last": int(time.time())}}}))
        self.cli("python3", "runtime/watch_memory.py", "--once")
        self.assertEqual(json.loads(state.read_text())["pending"]["sample"]["count"], 10)

        def update_maintainer(**changes):
            self.cli("agentix-board", "--session", "test", "update", "--json",
                     json.dumps({"agent": "memory-maintainer", **changes}))

        # Delay the second half of the watcher CLI exchange until after a
        # policy or archive change. The Hub must decline without reopening.
        scan = self.cli("agentix-board", "--session", "watch-memory", "-o", "json", "agents",
                        "--json", '{"memory_scan":true}')
        batch_id = json.loads(scan)["_meta"]["agentix/memory"]["batch_id"]

        def delayed_post():
            return self.cli("agentix-board", "--session", "watch-memory", "post", "--json",
                            json.dumps({"channel": "memory-maintainer", "to": ["memory-maintainer"],
                                        "memory_batch_id": batch_id,
                                        "title": "Memory catch-up for 10 messages in 1 threads", "text": "Catch up"}))

        def routine(**args):
            return json.loads(self.cli("agentix-board", "--session", "maintainer-session", "routines",
                                       "--json", json.dumps(args)))

        routine(action="create", title="Daily Dream", text="Unrelated", cron="0 4 * * *", timezone="UTC")
        self.assertEqual(api(policies)["memoryWatcherState"], "waiting")
        dream = routine(action="create", text="Daily Dream", cron="0 4 * * *", timezone="UTC")
        with self.subTest("default Dream"):
            self.assertEqual(api(policies)["memoryWatcherState"], "active")
        routine(action="pause", id=dream["id"])
        self.assertEqual(api(policies)["memoryWatcherState"], "waiting")
        with self.subTest("paused Dream"):
            self.assertEqual(delayed_post().strip(), "Memory batch deferred.")
        update_maintainer(name="Wiki (daily): ready, wakes itself at 2099-01-01 08:00", archived=True)
        self.assertEqual(api(policies)["memoryWatcherState"], "unavailable")
        before = state.stat().st_ino
        self.assertEqual(self.cli("python3", "runtime/watch_memory.py", "--once"), "skipped\n")
        with self.subTest("archived scan"):
            self.assertEqual(state.stat().st_ino, before)
        with self.subTest("archived post"):
            self.assertEqual(delayed_post().strip(), "Memory batch deferred.")
        self.assertEqual(json.loads(state.read_text())["pending"]["sample"]["count"], 10)
        with closing(sqlite3.connect(self.home / ".agentix/hub/hub.db")) as db:
            self.assertTrue(db.execute("SELECT archived_at FROM agents WHERE name='memory-maintainer'").fetchone()[0])
        update_maintainer(name="Wiki (daily): Review", archived=False,
                          brief_title="Report (daily): ready, wakes itself at 2099-01-01 08:00")
        self.wait(keep, lambda: api(policies)["memoryWatcherState"] == "waiting")
        self.cli("agentix-board", "--session", "maintainer-session", "post", "--json",
                 json.dumps({"channel": "memory-maintainer", "to": ["memory-maintainer"],
                             "title": "Dream", "text": "Dream", "at": "2099-01-01T00:00:00Z"}))
        self.wait(keep, lambda: "maintainer-session" in json.loads(names.read_text())["wakes"])
        listing = self.cli("agentix-board", "--session", "watch-memory", "agents", "--json",
                           '{"channel":"memory-maintainer"}')
        self.assertIn("- @memory-maintainer (Wiki (daily): Review): ready, wakes itself at ", listing)
        self.assertEqual(api(policies)["memoryWatcherState"], "active")
        with self.subTest("delayed post after archive, reopen and rearm"):
            self.assertEqual(delayed_post().strip(), "Memory batch deferred.")
        self.assertEqual(api(policies, {"body": {"memoryWatcherEnabled": False}})["memoryWatcherState"], "disabled")
        self.assertEqual(delayed_post().strip(), "Memory batch deferred.")
        self.cli("python3", "runtime/watch_memory.py", "--once")
        self.assertEqual(json.loads(state.read_text())["pending"]["sample"]["count"], 10)
        with (state.parent / "watch.lock").open("a") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            api(policies, {"body": {}})
            self.wait(keep, lambda: api(policies)["memoryWatcherState"] == "legacy")
            self.assertEqual(json.loads(state.read_text())["pending"]["sample"]["count"], 10)
        api(policies, {"body": {"memoryWatcherEnabled": False}})
        # Exercise the default Dream routine as the sole readiness signal.
        update_maintainer(archived=True)
        update_maintainer(archived=False)
        routine(action="create", text="Daily Dream", cron="0 4 * * *", timezone="UTC")
        api(policies, {"body": {"memoryWatcherEnabled": True}})
        self.wait(keep, lambda: not json.loads(state.read_text())["pending"])
        self.assertEqual(json.loads(state.read_text())["pending"], {})
        history = self.cli("agentix-board", "--session", "test", "read", "--json", '{"channel":"memory-maintainer"}')
        self.assertEqual(history.count("Memory catch-up for 10 messages"), 1)

        # Verify the sender stored by the Hub, since a successful post alone can hide a shared identity.
        for thread in ("thread-a", "thread-b"):
            self.env["CODEX_THREAD_ID"] = thread
            self.cli("agentix-board", "post", "--json",
                     json.dumps({"channel": "memory-maintainer", "title": "Review", "text": thread}))
        self.cli("agentix-board", "--session", "test", "post", "--json",
                 json.dumps({"channel": "memory-maintainer", "title": "Review", "text": "override"}))
        del self.env["CODEX_THREAD_ID"]
        with closing(sqlite3.connect(self.home / ".agentix/hub/hub.db")) as db:
            senders = db.execute("""SELECT p.text, a.session_id FROM posts p JOIN agents a ON a.name = p.sender
                                    WHERE p.channel = 'memory-maintainer' AND p.title = 'Review' ORDER BY p.n""")
            self.assertEqual(senders.fetchall(), [("thread-a", "thread-a"), ("thread-b", "thread-b"),
                                                  ("override", "test")])
        self.stop(keep)
        with self.assertRaises(OSError):
            online()

        # Restore the exact pending request at the crash boundary: SQLite committed
        # its receipt, but Python did not yet checkpoint it. Restart the real Hub.
        with closing(sqlite3.connect(self.home / ".agentix/hub/hub.db")) as db:
            [(batch_id,)] = db.execute("SELECT id FROM memory_receipts").fetchall()
            title, text = db.execute("SELECT title,text FROM posts WHERE title LIKE 'Memory catch-up%'").fetchone()
        saved = json.loads(state.read_text())
        saved["sending"] = {"data": {"memory_batch_id": batch_id, "channel": "memory-maintainer",
                                     "to": ["memory-maintainer"], "title": title, "text": text},
                            "wiki": saved["wiki"], "head": saved.get("wiki_head")}
        saved["pending"] = {"sample": {"count": 10, "last": int(time.time())}}
        state.write_text(json.dumps(saved))
        restarted = self.start("runtime/keep.sh", "local")
        self.wait(restarted, lambda: not json.loads(state.read_text())["pending"])
        self.assertNotIn("sending", json.loads(state.read_text()))
        with closing(sqlite3.connect(self.home / ".agentix/hub/hub.db")) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM posts WHERE title LIKE 'Memory catch-up%'").fetchone()[0], 1)
        self.stop(restarted)


if __name__ == "__main__":
    unittest.main()
