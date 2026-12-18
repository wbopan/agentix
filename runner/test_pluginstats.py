import json
import os
import sqlite3
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pluginstats as P
import runner

# A plugin of the tests' own, checked the way a deployment registers its checks (personal.py for the owner's).
P.CANARIES["acme-fleet"] = ("nodes_list", {}, P._matches(r"\b[1-9]\d* nodes\b", "no nodes"), P.CHECK_EVERY)


def step(tool, server, text, status=3, start=None, end=None, error=""):
    """A step_type 132 payload as agy writes it for call_mcp_tool."""
    import time
    start = start or int(time.time()) - 60
    end = end or start + 2
    def f(n, v):
        if isinstance(v, int):
            out, key = b"", n << 3
        else:
            key = (n << 3) | 2
        def var(x):
            b = b""
            while True:
                c = x & 0x7F
                x >>= 7
                if x:
                    b += bytes([c | 0x80])
                else:
                    return b + bytes([c])
        if isinstance(v, int):
            return var(key) + var(v)
        return var(key) + var(len(v)) + v
    call = f(2, b"call_mcp_tool") + f(3, json.dumps({"ServerName": server, "ToolName": tool,
                                                      "Arguments": {"q": 1}}).encode())
    five = f(4, call) + f(6, f(1, start)) + f(8, f(1, end))
    p = f(5, five) + f(140, f(2, f(1, ("Created At: x\nCompleted At: y\n" + text).encode())))
    if error:
        p += f(31, f(2, error.encode()))
    return p


class Mcp(BaseHTTPRequestHandler):
    log_message = lambda *a: None
    answer = "1 nodes"
    required_auth = None

    def do_POST(self):
        if Mcp.required_auth and self.headers.get("Authorization") != Mcp.required_auth:
            self.send_response(401)
            self.send_header("Content-Length", "12")
            self.end_headers()
            self.wfile.write(b"unauthorized")
            return
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if "id" not in req:
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        res = {"initialize": {"protocolVersion": "2025-06-18"},
               "tools/list": {"tools": [{"name": "nodes_list", "description": "List nodes"}]},
               "tools/call": {"content": [{"type": "text", "text": Mcp.answer}]}}[req["method"]]
        body = ("event: message\ndata: %s\n\n" % json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": res})).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Mcp-Session-Id", "s1")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def calls(stats, plugin):
    """The stored calls of a plugin, newest first: only numbers, nothing an agent sent or got back."""
    db = sqlite3.connect(stats.path)
    db.row_factory = sqlite3.Row
    rows = [dict(r) for r in db.execute("SELECT * FROM calls WHERE plugin = ? ORDER BY ts DESC", (plugin,))]
    db.close()
    return rows


class PluginStatsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        P.PLUGINS_DIR = os.path.join(self.tmp, "plugins")
        P.HOOKS_FILE = os.path.join(self.tmp, "hooks.json")
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Mcp)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        root = os.path.join(P.PLUGINS_DIR, "acme-fleet")
        os.makedirs(os.path.join(root, "skills", "fleet", "scripts"))
        json.dump({"displayName": "Fleet", "version": "1.0.0"}, open(os.path.join(root, "plugin.json"), "w"))
        json.dump({"mcpServers": {"fleet": {"url": "http://127.0.0.1:%d/mcp" % self.srv.server_port}}},
                  open(os.path.join(root, "mcp_config.json"), "w"))
        open(os.path.join(root, "skills", "fleet", "SKILL.md"), "w").write("---\nname: fleet\ndescription: Nodes\n---\n")
        cli = os.path.join(root, "skills", "fleet", "scripts", "fleet")
        open(cli, "w").write("#!/bin/sh\n")
        os.chmod(cli, 0o755)
        json.dump({"acme-fleet": {"SessionStart": []}}, open(P.HOOKS_FILE, "w"))
        conv = os.path.join(self.tmp, "cli", "conversations")
        os.makedirs(conv)
        db = sqlite3.connect(os.path.join(conv, "c1.db"))
        db.execute("CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB)")
        db.executemany("INSERT INTO steps VALUES (?,?,?,?)", [
            (1, 132, 3, step("nodes_list", "acme-fleet_fleet", "16 nodes 机器")),
            (2, 132, 7, step("node_exec", "acme-fleet_fleet", "", status=7, error="timeout")),
            (3, 132, 2, step("node_exec", "acme-fleet_fleet", "")),  # still running
        ])
        db.commit()
        db.close()
        self.stats = P.PluginStats(os.path.join(self.tmp, "state", "plugins.db"), [os.path.join(self.tmp, "cli")],
                                   runner.with_db, runner.Msg)

    def tearDown(self):
        self.srv.shutdown()

    def test_inventory(self):
        p = P.inventory()[0]
        self.assertEqual((p["name"], p["server"], p["clis"], p["hooks"]), ("acme-fleet", "fleet", ["fleet"], ["SessionStart"]))
        self.assertEqual(p["skills"], [{"name": "fleet", "description": "Nodes"}])

    def test_check_judges_the_result(self):
        Mcp.answer = "16 nodes, 14 GPUs"
        c = self.stats.check("acme-fleet")
        self.assertTrue(c["ok"], c)
        Mcp.answer = "0 nodes"
        self.assertEqual(self.stats.check("acme-fleet")["error"], "no nodes")
        Mcp.answer = "Error: hub unreachable"
        self.assertFalse(self.stats.check("acme-fleet")["ok"])
        d = self.stats.detail("acme-fleet")
        self.assertEqual([c["ok"] for c in d["checks"]], [True, False, False])

    def test_scan_and_stats(self):
        self.stats.scan()
        got = calls(self.stats, "acme-fleet")
        self.assertEqual([(c["tool"], c["ok"]) for c in got], [("node_exec", 0), ("nodes_list", 1)])
        self.assertEqual(got[1]["secs"], 2)
        self.assertEqual(got[1]["tokens"], P.tokens_of("16 nodes 机器"))
        self.assertEqual(set(got[0]), {"conv", "idx", "ts", "plugin", "tool", "secs", "ok", "tokens"})
        Mcp.answer = "16 nodes"
        self.stats.check("acme-fleet")
        d = self.stats.detail("acme-fleet")
        by = {t["name"]: t for t in d["tools"]}
        self.assertEqual((by["nodes_list"]["calls"], by["node_exec"]["fails"]), (1, 1))
        self.assertFalse(by["node_exec"]["offered"])
        # The running step is read once it finishes.
        db = sqlite3.connect(os.path.join(self.tmp, "cli", "conversations", "c1.db"))
        db.execute("UPDATE steps SET status = 3, step_payload = ? WHERE idx = 3",
                   (step("node_exec", "acme-fleet_fleet", "ok"),))
        db.commit()
        db.close()
        os.utime(os.path.join(self.tmp, "cli", "conversations", "c1.db"), (2e9, 2e9))
        self.stats.scan()
        self.assertEqual(len(calls(self.stats, "acme-fleet")), 3)

    def test_claude_code_calls(self):
        # 2026-12-03: only agy conversations were counted, so the Tools page never showed a Claude Code agent's calls
        # (every agent on the cloud machine).
        proj = os.path.join(self.tmp, "claude", "-home-x")
        os.makedirs(proj)
        path = os.path.join(proj, "s1.jsonl")

        def use(i, name, ts):
            return {"type": "assistant", "timestamp": ts, "message": {"content": [
                {"type": "tool_use", "id": "t%d" % i, "name": name, "input": {"n": i}}]}}

        def result(i, ts, text, error=False):
            return {"type": "user", "timestamp": ts, "message": {"content": [
                {"type": "tool_result", "tool_use_id": "t%d" % i, "content": [{"type": "text", "text": text}], "is_error": error}]}}

        from datetime import datetime, timedelta, timezone
        base = (datetime.now(timezone.utc) - timedelta(hours=1)).replace(microsecond=0)
        def iso(secs):
            return (base + timedelta(seconds=secs)).isoformat().replace("+00:00", "Z")

        lines = [use(1, "mcp__claude_ai_fleet__nodes_list", iso(0)),
                 result(1, iso(2.5), "16 nodes"),
                 use(2, "mcp__plugin_acme-fleet_fleet__node_exec", iso(60)),
                 result(2, iso(61), "boom", error=True),
                 use(3, "mcp__claude_ai_Notion__notion-search", iso(120)),
                 result(3, iso(121), "x"),
                 use(4, "mcp__fleet__node_exec", iso(180))]
        with open(path, "w") as f:
            f.write("".join(json.dumps(l) + "\n" for l in lines))
        stats = P.PluginStats(os.path.join(self.tmp, "state", "c.db"), [], runner.with_db, runner.Msg,
                              claude_dir=os.path.join(self.tmp, "claude"))
        stats.scan_claude()
        self.assertEqual([(c["tool"], c["ok"], c["secs"]) for c in calls(stats, "acme-fleet")],
                         [("node_exec", 0, 1.0), ("nodes_list", 1, 2.5)])
        # The call still waiting is read once its result is written.
        with open(path, "a") as f:
            f.write(json.dumps(result(4, iso(184), "ok")) + "\n")
        os.utime(path, (2e9, 2e9))
        stats.scan_claude()
        self.assertEqual([c["secs"] for c in calls(stats, "acme-fleet")], [4.0, 1.0, 2.5])
        self.assertEqual(stats.overview()[0]["calls"], 3)

    def test_codex_calls(self):
        # 2026-12-15: Codex transcripts were not scanned, so every Codex agent's calls were missing from the counts.
        day = os.path.join(self.tmp, "codex", "2026", "12", "15")
        os.makedirs(day)
        path = os.path.join(day, "rollout-2026-12-15T10-00-00-abc.jsonl")
        import time
        now = int(time.time() * 1000) - 3600 * 1000

        def done(server, tool, at, status="completed", text="16 nodes", error=False):
            return {"timestamp": "2026-12-15T02:00:00Z", "type": "event_msg", "payload": {
                "type": "item_completed", "started_at_ms": now + at, "completed_at_ms": now + at + 1500, "item": {
                    "type": "McpToolCall", "server": server, "tool": tool, "arguments": {"secret": "x"},
                    "status": status, "result": {"content": [{"type": "text", "text": text}], "isError": error},
                    "duration": {"secs": 1, "nanos": 500000000}}}}

        lines = [done("fleet", "nodes_list", 0),
                 {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "exec"}},
                 done("fleet", "node_exec", 1000, status="failed", text="timeout_seconds must be an integer", error=True),
                 done("Notion", "search", 2000)]
        with open(path, "w") as f:
            f.write("".join(json.dumps(l) + "\n" for l in lines))
            f.write(json.dumps(done("fleet", "node_exec", 3000))[:40])  # still being written
        stats = P.PluginStats(os.path.join(self.tmp, "state", "x.db"), [], runner.with_db, runner.Msg, claude_dir=None,
                              codex_dir=os.path.join(self.tmp, "codex"))
        stats.scan_codex()
        self.assertEqual([(c["tool"], c["ok"], c["secs"]) for c in calls(stats, "acme-fleet")],
                         [("node_exec", 0, 1.5), ("nodes_list", 1, 1.5)])
        # The line being written is read once it is whole, and nothing is read twice.
        with open(path, "w") as f:
            f.write("".join(json.dumps(l) + "\n" for l in lines + [done("fleet", "node_exec", 3000)]))
        os.utime(path, (2e9, 2e9))
        stats.scan_codex()
        self.assertEqual(len(calls(stats, "acme-fleet")), 3)
        self.assertEqual(stats.overview()[0]["calls"], 3)

    def test_slims_an_old_database(self):
        path = os.path.join(self.tmp, "state", "old.db")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        db = sqlite3.connect(path)
        db.executescript("""
CREATE TABLE calls (conv TEXT, idx INTEGER, ts REAL, plugin TEXT, tool TEXT, secs REAL,
  ok INTEGER, tokens INTEGER, args TEXT, preview TEXT, error TEXT, PRIMARY KEY (conv, idx));
CREATE INDEX calls_plugin ON calls (plugin, ts);
CREATE TABLE checks (plugin TEXT, ts REAL, ok INTEGER, secs REAL, tool TEXT, text TEXT, error TEXT);
""")
        import time
        db.execute("INSERT INTO calls VALUES ('c', 1, ?, 'acme-fleet', 'nodes_list', 1.0, 1, 20, '{}', ?, '')",
                   (time.time() - 60, "x" * 6000))
        db.execute("INSERT INTO checks VALUES ('acme-fleet', 1, 1, 0.5, 'nodes_list', ?, '')", ("y" * 6000,))
        db.commit()
        db.close()
        stats = P.PluginStats(path, [], runner.with_db, runner.Msg, claude_dir=None, codex_dir=None)
        self.assertEqual(stats.overview()[0]["calls"], 1)
        got = calls(stats, "acme-fleet")
        self.assertEqual((got[0]["tool"], got[0]["tokens"]), ("nodes_list", 20))
        self.assertNotIn("preview", got[0])
        self.assertEqual(len(stats.last_check("acme-fleet")["text"]), P.CHECK_TEXT_MAX)

    def test_tokens(self):
        self.assertEqual(P.tokens_of("机器学习"), 4)
        self.assertEqual(P.tokens_of("abcdefgh"), 2)

    def test_probe_passes_headers_and_supports_tools_list_only_canary(self):
        root = os.path.join(P.PLUGINS_DIR, "acme-gym")
        os.makedirs(root, exist_ok=True)
        with open(os.path.join(root, "plugin.json"), "w") as f:
            json.dump({"displayName": "Gym", "version": "1.0.0"}, f)
        with open(os.path.join(root, "mcp_config.json"), "w") as f:
            json.dump(
                {
                    "mcpServers": {
                        "gym": {
                            "url": "http://127.0.0.1:%d/mcp" % self.srv.server_port,
                            "headers": {"Authorization": "Bearer gym-secret"},
                        }
                    }
                },
                f,
            )
        Mcp.required_auth = "Bearer gym-secret"
        try:
            c = self.stats.check("acme-gym")
            self.assertTrue(c["ok"], c)
            self.assertEqual(c["tool"], "tools/list")
            # Missing or wrong header fails.
            Mcp.required_auth = "Bearer wrong"
            c2 = self.stats.check("acme-gym")
            self.assertFalse(c2["ok"], c2)
        finally:
            Mcp.required_auth = None


if __name__ == "__main__":
    unittest.main()


class PluginListTest(unittest.TestCase):
    """The Tools page lagged while every toggle and refresh ran `agy plugin list` (1.3 s each): the runner reads
    the plugin folders and agy's config.json instead and must never spawn agy for a read."""

    def test_reads_folders_and_config_without_agy(self):
        with tempfile.TemporaryDirectory() as d:
            plugins_dir = os.path.join(d, "plugins")
            for name in ("acme-a", "acme-b", "local"):
                os.makedirs(os.path.join(plugins_dir, name, "skills", "s1"))
                with open(os.path.join(plugins_dir, name, "plugin.json"), "w") as f:
                    json.dump({"version": "1.2.3"}, f)
                open(os.path.join(plugins_dir, name, "skills", "s1", "SKILL.md"), "w").close()
            config = os.path.join(d, "config.json")
            with open(config, "w") as f:
                json.dump({"plugins": {"acme-a": {"enabled": True}, "acme-b": {"enabled": False},
                                       "local": {"installedFrom": {"id": "x"}}}}, f)
            from unittest import mock
            with mock.patch.object(runner, "PLUGINS_DIR", plugins_dir), mock.patch.object(runner, "AGY_CONFIG", config), \
                    mock.patch.object(runner.subprocess, "run", side_effect=AssertionError("spawned agy")):
                got = {p["name"]: p for p in runner.plugins()}
                self.assertEqual({n: p["enabled"] for n, p in got.items()}, {"acme-a": True, "acme-b": False, "local": True})
                self.assertEqual(got["acme-a"]["version"], "1.2.3")
                self.assertEqual(got["acme-a"]["skills"], 1)
                self.assertEqual(runner.plugins_enabled(), {"acme-a": True, "acme-b": False, "local": True})
