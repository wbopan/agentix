import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agyhost  # noqa: E402

# A stand-in for `agy acp`: answers initialize and session/load at once, a prompt after a pause,
# and asks the client a question when told to.
FAKE_AGY = r'''
import json, sys, threading, time
def out(obj):
    sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()
def answer(msg):
    m = msg["method"]
    if m == "session/prompt":
        time.sleep(0.5)
        out({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
    elif m == "session/load":
        out({"jsonrpc": "2.0", "id": msg["id"], "result": {"models": {"currentModelId": "m1"}}})
    elif m == "session/new":
        out({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "c1", "configOptions": [{"id": "model", "currentValue": "opus"}]}})
    elif m == "session/set_config_option":
        val = (msg.get("params") or {}).get("value")
        out({"jsonrpc": "2.0", "id": msg["id"], "result": {"configOptions": [{"id": "model", "currentValue": val}]}})
    elif m == "fallback":
        out({"jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": "c1", "update": {"sessionUpdate": "config_option_update",
                                          "configOptions": [{"id": "model", "currentValue": "claude-opus-5"}]}}})
        out({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
    elif m == "ask":
        out({"jsonrpc": "2.0", "id": 900, "method": "session/request_permission", "params": {}})
        out({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
    else:
        out({"jsonrpc": "2.0", "id": msg["id"], "result": {"method": m}})
for line in sys.stdin:
    msg = json.loads(line)
    if "method" in msg and "id" in msg:
        threading.Thread(target=answer, args=(msg,)).start()
    elif "id" in msg:
        out({"jsonrpc": "2.0", "method": "answered", "params": msg})
'''


class Client:
    def __init__(self, path):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        for _ in range(50):
            try:
                self.sock.connect(path)
                break
            except OSError:
                time.sleep(0.1)
        self.sock.settimeout(5)
        self.f = self.sock.makefile("rb")
        self.hello = json.loads(self.f.readline())["agyhost"]

    def send(self, obj):
        self.sock.sendall((json.dumps(obj) + "\n").encode())

    def recv(self):
        return json.loads(self.f.readline())

    def close(self):
        self.sock.close()


class AgyHost(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        script = os.path.join(self.tmp, "agy.py")
        with open(script, "w") as f:
            f.write(FAKE_AGY)
        self.path = os.path.join(self.tmp, "h.sock")
        self.host = agyhost.Host(self.tmp, self.path, cmd=[sys.executable, script])
        self.code = []
        self.t = threading.Thread(target=lambda: self.code.append(self.host.run()), daemon=True)
        self.t.start()

    def tearDown(self):
        if self.host.proc:
            self.host.proc.terminate()
        self.t.join(5)

    def test_survives_a_client_and_hands_over_state(self):
        a = Client(self.path)
        self.assertIsNone(a.hello["init"])
        a.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertEqual(a.recv(), {"jsonrpc": "2.0", "id": 1, "result": {"method": "initialize"}})
        a.send({"jsonrpc": "2.0", "id": 2, "method": "session/load", "params": {"sessionId": "s1"}})
        self.assertEqual(a.recv()["id"], 2)
        a.send({"jsonrpc": "2.0", "id": 3, "method": "session/set_model",
                "params": {"sessionId": "s1", "modelId": "m2"}})
        a.recv()
        a.send({"jsonrpc": "2.0", "id": 4, "method": "session/prompt", "params": {"sessionId": "s1"}})
        # Confirm the host has read the prompt before another client takes
        # over. The next request on this socket completes during the prompt.
        a.send({"jsonrpc": "2.0", "id": 5, "method": "ping", "params": {}})
        self.assertEqual(a.recv(), {"jsonrpc": "2.0", "id": 5, "result": {"method": "ping"}})
        a.close()  # the runner restarts mid-turn

        b = Client(self.path)
        self.assertEqual(b.hello["init"], {"method": "initialize"})
        self.assertEqual(b.hello["sessions"]["s1"]["models"]["currentModelId"], "m2")
        self.assertEqual(b.hello["pid"], self.host.proc.pid)
        self.assertIn("s1", b.hello["active_prompts"])
        # The new client's id 1 must get its own answer, not the old prompt's (old id 4, dropped).
        b.send({"jsonrpc": "2.0", "id": 4, "method": "other", "params": {}})
        self.assertEqual(b.recv(), {"jsonrpc": "2.0", "id": 4, "result": {"method": "other"}})
        # When the inherited session/prompt finishes, agyhost notifies the new client with prompt_done.
        self.assertEqual(b.recv(), {"agyhost_event": "prompt_done", "sessionId": "s1"})
        b.send({"jsonrpc": "2.0", "id": 5, "method": "other2", "params": {}})
        self.assertEqual(b.recv()["result"], {"method": "other2"})
        self.assertIsNone(self.host.proc.poll())
        b.close()

    def test_broken_write_reconnects_without_killing_the_engine_or_replaying(self):
        import runner

        first = Client(self.path)
        first.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertEqual(first.recv()["id"], 1)
        first.f.close()
        first.close()
        acp = runner.Acp(lambda *_: None, lambda *_: {}, cwd=self.tmp, socket_path=self.path)
        with mock.patch.object(runner, "TELEMETRY", runner.Telemetry(os.path.join(self.tmp, "events.db"))):
            try:
                acp.start()
                self.assertTrue(acp.ready.wait(5))
                pid = self.host.proc.pid
                self.assertEqual(acp.pid, pid)
                # Keep the host from closing its side until after the failed write.
                # Otherwise EOF alone could make the test pass.
                with self.host.lock:
                    sent = self.host.next_id
                    acp.sock.shutdown(socket.SHUT_WR)
                    with self.assertRaises(runner.AcpError) as failure:
                        acp.call("session/prompt", {"sessionId": "broken"}, timeout=2)
                    self.assertIsInstance(failure.exception.__context__, BrokenPipeError)
                    self.assertFalse(acp.ready.is_set())
                    self.assertIsNone(acp.sock)
                    self.assertEqual(acp.pending, {})
                self.assertTrue(acp.ready.wait(6))
                self.assertEqual(acp.generation, 2)
                self.assertEqual(acp.pid, pid)
                self.assertEqual(acp.call("ping", {}, timeout=2), {"method": "ping"})
                self.assertEqual(self.host.next_id, sent + 1)
            finally:
                acp.detach()

    def test_replacing_client_notifies_old_client_without_stopping_engine(self):
        a = Client(self.path)
        pid = a.hello["pid"]
        a.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        a.recv()
        # A second client connects while `a` is still open: `a` gets a replaced event and EOF,
        # while the underlying engine process stays alive for `b`.
        b = Client(self.path)
        self.assertEqual(b.hello["pid"], pid)
        self.assertEqual(a.recv(), {"agyhost_event": "replaced"})
        self.assertEqual(a.f.readline(), b"")
        self.assertIsNone(self.host.proc.poll())
        b.send({"jsonrpc": "2.0", "id": 1, "method": "ping", "params": {}})
        self.assertEqual(b.recv(), {"jsonrpc": "2.0", "id": 1, "result": {"method": "ping"}})
        a.close()
        b.close()

    def test_unanswered_agy_request_goes_to_the_next_client(self):
        a = Client(self.path)
        a.send({"jsonrpc": "2.0", "id": 1, "method": "ask", "params": {}})
        first = a.recv()
        self.assertEqual(first["method"], "session/request_permission")
        a.recv()
        a.close()
        b = Client(self.path)
        self.assertEqual(b.recv()["id"], 900)
        b.send({"jsonrpc": "2.0", "id": 900, "result": {"outcome": "x"}})
        self.assertEqual(b.recv()["method"], "answered")
        b.close()
        c = Client(self.path)
        c.send({"jsonrpc": "2.0", "id": 1, "method": "ping", "params": {}})
        self.assertEqual(c.recv()["id"], 1)  # the answered question is not sent again

    def test_tracks_claude_config_options_across_reconnect(self):
        a = Client(self.path)
        a.send({"jsonrpc": "2.0", "id": 1, "method": "session/new", "params": {}})
        self.assertEqual(a.recv()["result"]["sessionId"], "c1")
        a.send({"jsonrpc": "2.0", "id": 2, "method": "session/set_config_option",
                "params": {"sessionId": "c1", "configId": "model", "value": "haiku"}})
        a.recv()
        a.close()

        b = Client(self.path)
        self.assertEqual(b.hello["sessions"]["c1"]["configOptions"], [{"id": "model", "currentValue": "haiku"}])
        b.send({"jsonrpc": "2.0", "id": 1, "method": "fallback", "params": {}})
        b.recv()
        b.recv()
        b.close()

        c = Client(self.path)
        self.assertEqual(c.hello["sessions"]["c1"]["configOptions"], [{"id": "model", "currentValue": "claude-opus-5"}])
        c.close()

    def test_hello_reports_touched_sessions_even_after_session_close(self):
        a = Client(self.path)
        a.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        a.recv()
        a.send({"jsonrpc": "2.0", "id": 2, "method": "session/load", "params": {"sessionId": "s1"}})
        a.recv()
        a.send({"jsonrpc": "2.0", "id": 3, "method": "session/close", "params": {"sessionId": "s1"}})
        a.recv()
        a.close()

        b = Client(self.path)
        self.assertNotIn("s1", b.hello["sessions"])
        self.assertIn("s1", b.hello["touched"])
        b.close()

    def test_exits_with_agy(self):
        a = Client(self.path)
        self.host.proc.terminate()
        self.t.join(5)
        self.assertFalse(self.t.is_alive())
        self.assertEqual(a.f.readline(), b"")
        self.assertFalse(os.path.exists(self.path))


if __name__ == "__main__":
    unittest.main()
