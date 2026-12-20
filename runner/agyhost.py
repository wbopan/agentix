#!/usr/bin/env python3
"""Keeps one `agy acp` process running for the runner, outside the runner, so restarting the runner does not
end running turns.

    agyhost.py <folder> <socket> [command ...]

Starts `agy acp` (or the given ACP agent command, such as claude-agent-acp) in <folder> and relays its stdio (newline-delimited JSON-RPC) to whoever is
connected to the Unix socket <socket>: one client at a time, a new connection replaces the old.
The runner starts it detached (its own session), connects, and reconnects after a restart. The host
lives exactly as long as agy: it exits when agy does, and SIGTERM stops agy.

What makes a reconnect seamless:
- Every connection first gets one line, {"agyhost": {...}}: agy's and its own pid, folder, binary, the
  `initialize` result (so a new client skips the handshake), and every conversation agy has
  created or loaded with its last load result and model (so the client need not load it again).
- Client request ids are renumbered, so a new client's ids never meet an old client's answers;
  the next runner receives prompt completion events and steering outcomes by delivery ID.
- agy's own requests (a permission prompt, ask_question) that no client answered yet are sent
  again to each new connection.
- Notifications while nobody is connected are dropped: The runner reads the transcripts from agy's
  files anyway.
"""

import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time

HOME = os.path.expanduser("~")
AGY = [os.path.join(HOME, ".local", "bin", "agy"), "acp", "--dangerously-skip-permissions"]
ENV = dict(os.environ, PATH="/opt/homebrew/bin:%s/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" % HOME)


def binary():
    try:
        st = os.stat(AGY[0])
        return [st.st_mtime, st.st_size]
    except OSError:
        return None


class Host:
    def __init__(self, cwd, path, cmd=None):
        self.cwd = cwd
        self.path = path
        self.cmd = cmd or AGY
        self.lock = threading.Lock()  # guards everything below and writes to the client
        self.agy_lock = threading.Lock()  # writes to agy
        self.client = None
        self.gen = 0  # connection generation
        self.next_id = 0
        self.prompt_receipts = {}  # session -> last delivery accepted, even after completion
        self.activity = {}  # session -> last engine activity, including between runner connections
        self.steering_receipts = {}  # delivery -> pending, injected or promptRequired
        self.calls = {}  # host id -> (gen, client id, method, params, started, steer)
        self.asks = {}  # agy request id -> raw line, until a client answers it
        self.init = None
        self.sessions = {}  # conversation id -> last session/new or session/load result
        self.touched = set()  # every conversation id ever created/loaded in this agy process (survives session/close)
        self.proc = None
        self.started = time.time()
        self.binary = binary() if self.cmd is AGY else None
        self.codex_auth_mtime = 0.0
        codex_home = os.environ.get("CODEX_HOME") or ""
        if codex_home:
            try:
                self.codex_auth_mtime = os.path.getmtime(os.path.join(codex_home, "auth.json"))
            except OSError:
                pass

    # agy -> client ------------------------------------------------------------------------

    def run(self):
        try:
            os.unlink(self.path)
        except OSError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(self.path)
        os.chmod(self.path, 0o600)
        srv.listen(4)
        spawn_cwd = self.cwd if os.path.isdir(self.cwd) else HOME
        cmd = self.cmd
        backend = ENV.get("AGENTIX_SANDBOX") or "direct"
        if self.cmd is AGY and backend != "direct":  # agy in the sandbox of its folder (runner/sandbox.py)
            import sandbox
            cmd = sandbox.prefix(backend) + cmd
        self.proc = subprocess.Popen(cmd, cwd=spawn_cwd, env=ENV, stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
        threading.Thread(target=self._accept, args=(srv,), daemon=True).start()
        for line in self.proc.stdout:
            self._from_agy(line)
        code = self.proc.wait()
        try:
            os.unlink(self.path)
        except OSError:
            pass
        with self.lock:
            if self.client:
                self._drop(self.client)
        return code

    def _from_agy(self, line):
        try:
            msg = json.loads(line)
        except ValueError:
            return
        with self.lock:
            if "method" in msg and ("id" in msg or msg["method"] == "session/update"):
                sid = (msg.get("params") or {}).get("sessionId")
                if sid:
                    self.activity[sid] = time.time()
            if "method" in msg and "id" in msg:
                self.asks[msg["id"]] = line
                self._to_client(line)
            elif "method" in msg:
                if msg["method"] == "session/update":
                    self._track_update(msg.get("params") or {})
                self._to_client(line)
            elif "id" in msg:
                call = self.calls.pop(msg["id"], None)
                if call is None:
                    return
                gen, cid, method, params, _, steer = call
                if steer:
                    result = msg.get("result")
                    injected = isinstance(result, dict) and result.get("outcome") == "injected"
                    outcome = "injected" if injected else "promptRequired"
                    self.steering_receipts[steer] = outcome
                    ev = {"agyhost_event": "steering_done", "delivery": steer, "outcome": outcome}
                    self._to_client((json.dumps(ev) + "\n").encode())
                if "result" in msg:
                    self._track(method, params, msg.get("result"))
                if gen == self.gen:
                    msg["id"] = cid
                    self._to_client((json.dumps(msg, ensure_ascii=False) + "\n").encode())
                elif method == "session/prompt":
                    sid = params.get("sessionId")
                    if sid and sid not in self._active_prompts(inherited_only=True):
                        ev = {"agyhost_event": "prompt_done", "sessionId": sid}
                        if "error" in msg:
                            ev["error"] = msg["error"]
                        self._to_client((json.dumps(ev, ensure_ascii=False) + "\n").encode())

    def _active_prompts(self, inherited_only=False):
        out = {}
        for gen, _, method, params, started, _ in self.calls.values():
            if inherited_only and gen == self.gen:
                continue
            if method == "session/prompt":
                sid = params.get("sessionId")
                if sid:
                    out[sid] = min(out[sid], started) if sid in out else started
        return out

    def _track(self, method, params, result):
        result = result or {}
        if method == "initialize":
            self.init = result
        elif method == "session/new" and result.get("sessionId"):
            self.sessions[result["sessionId"]] = result
            self.touched.add(result["sessionId"])
        elif method in ("session/load", "session/resume") and params.get("sessionId"):
            self.sessions[params["sessionId"]] = result
            self.touched.add(params["sessionId"])
        elif method == "session/close" and params.get("sessionId"):
            self.sessions.pop(params["sessionId"], None)
        elif method == "session/set_model" and params.get("sessionId") in self.sessions:
            r = self.sessions[params["sessionId"]]
            models = dict(r.get("models") or {}, currentModelId=params.get("modelId"))
            self.sessions[params["sessionId"]] = dict(r, models=models)
        elif method == "session/set_config_option" and params.get("sessionId") in self.sessions and result.get("configOptions"):
            self.sessions[params["sessionId"]] = dict(self.sessions[params["sessionId"]], configOptions=result["configOptions"])

    def _track_update(self, params):
        sid = params.get("sessionId")
        if sid not in self.sessions:
            return
        update = params.get("update") or {}
        if update.get("sessionUpdate") == "config_option_update" and update.get("configOptions"):
            self.sessions[sid] = dict(self.sessions[sid], configOptions=update["configOptions"])
        elif update.get("sessionUpdate") == "current_model_update" and update.get("modelId"):
            r = self.sessions[sid]
            models = dict(r.get("models") or {}, currentModelId=update["modelId"])
            self.sessions[sid] = dict(r, models=models)

    def _to_client(self, data):
        if self.client is None:
            return
        try:
            self.client.sendall(data)
        except OSError:
            self._drop(self.client)

    def _drop(self, conn):
        if self.client is conn:
            self.client = None
        try:
            conn.shutdown(socket.SHUT_RDWR)  # the reader's makefile keeps the fd open past close()
        except OSError:
            pass
        try:
            conn.close()
        except OSError:
            pass

    # client -> agy ------------------------------------------------------------------------

    def _accept(self, srv):
        while True:
            conn, _ = srv.accept()
            with self.lock:
                if self.client is not None:
                    old = self.client
                    try:
                        old.sendall(b'{"agyhost_event": "replaced"}\n')
                    except OSError:
                        pass
                    self._drop(old)
                self.client = conn
                self.gen += 1
                gen = self.gen
                hello = {"agyhost": {"pid": self.proc.pid, "host": os.getpid(), "cwd": self.cwd, "binary": self.binary,
                                     "started": self.started, "init": self.init, "sessions": self.sessions,
                                     "touched": sorted(self.touched),
                                     "active_prompts": self._active_prompts(), "inherited_prompt_done": True,
                                     "guarded_cancel": True,
                                     "prompt_receipts": self.prompt_receipts,
                                     "steering_receipts": self.steering_receipts,
                                     # The account it signs in with, which the runner checks against its list: the
                                     # Claude keychain slot, and for agy the HOME holding the Google login.
                                     "account_dir": os.environ.get("CLAUDE_SECURESTORAGE_CONFIG_DIR") or "",
                                     "codex_home": os.environ.get("CODEX_HOME") or "",
                                     "codex_auth_mtime": self.codex_auth_mtime,
                                     "codex_mcp_override": os.environ.get("DISABLE_MCP_CONFIG_FILTERING") == "true",
                                     "home": HOME,
                                     # The sandbox mode it was started in (runner/sandbox.py), which the runner
                                     # checks against its own.
                                     "sandbox": ENV.get("AGENTIX_SANDBOX") or "direct"}}
                self._to_client((json.dumps(hello, ensure_ascii=False) + "\n").encode())
                for line in list(self.asks.values()):
                    self._to_client(line)
            threading.Thread(target=self._from_client, args=(conn, gen), daemon=True).start()

    def _from_client(self, conn, gen):
        f = conn.makefile("rb")
        try:
            for line in f:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                with self.lock:
                    if gen != self.gen:
                        break
                    if isinstance(msg.get("agyhost_forget"), str):
                        self.steering_receipts.pop(msg["agyhost_forget"], None)
                        continue
                    if "method" in msg and "id" in msg:
                        if msg["method"] == "agentix/cancel_idle":
                            params = msg.get("params") or {}
                            sid, idle = params.get("sessionId"), params.get("idle")
                            prompts = [started for _, _, method, p, started, _ in self.calls.values()
                                       if method == "session/prompt" and p.get("sessionId") == sid]
                            sent = bool(sid and isinstance(idle, (int, float)) and len(prompts) == 1
                                        and prompts[0] <= idle and self.activity.get(sid, 0) < idle)
                            if sent:
                                self.activity[sid] = time.time()
                                cancel = {"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}}
                                self._to_agy((json.dumps(cancel) + "\n").encode())
                            reply = {"jsonrpc": "2.0", "id": msg["id"], "result": {"sent": sent}}
                            self._to_client((json.dumps(reply) + "\n").encode())
                            continue
                        receipt = msg.pop("agyhost_delivery", None)
                        if receipt and msg["method"] == "session/prompt":
                            self.prompt_receipts[msg["params"]["sessionId"]] = receipt
                            self._to_client((json.dumps({"agyhost_event": "accepted", "id": msg["id"]}) + "\n").encode())
                        steer = receipt if msg["method"] == "_session/steering" else None
                        if steer:
                            self.steering_receipts[steer] = "pending"
                        self.next_id += 1
                        self.calls[self.next_id] = (gen, msg["id"], msg["method"], msg.get("params") or {}, time.time(), steer)
                        msg["id"] = self.next_id
                        line = (json.dumps(msg, ensure_ascii=False) + "\n").encode()
                    elif "id" in msg:
                        self.asks.pop(msg["id"], None)
                self._to_agy(line)
        except OSError:
            pass
        with self.lock:
            if self.client is conn:
                self._drop(conn)

    def _to_agy(self, data):
        with self.agy_lock:
            try:
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
            except (OSError, ValueError):
                pass


def main():
    cwd, path = sys.argv[1], sys.argv[2]
    host = Host(cwd, path, sys.argv[3:] or None)
    signal.signal(signal.SIGTERM, lambda *_: host.proc and host.proc.terminate())
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    sys.exit(host.run())


if __name__ == "__main__":
    main()
