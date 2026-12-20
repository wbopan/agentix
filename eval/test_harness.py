"""The parts of the benchmark harness that must not quietly lie: which turn a model call belongs to, what it reports
as unmeasured, that a wait on a stuck agent fails instead of returning, and that losing the hub and bringing it back
really kills a process and really starts the same one again."""
from contextlib import closing
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import harness
import board_stats


class FakeBoard(harness.Board):
    """A board whose HTTP is a fixture, so the bucketing is tested without an engine."""

    def __init__(self, agents, steps, calls):
        super().__init__()
        self._agents, self._steps, self._calls = agents, steps, calls

    def agents(self):
        return self._agents

    def steps(self, agent):
        return self._steps.get(agent, [])

    def api(self, path, body=None, method=None, timeout=60, hub=True):
        session = path.split("/")[3]
        if session not in self._calls:
            raise OSError("no such conversation")
        return {"calls": self._calls[session]}


def step(n, role, ts):
    return {"step": n, "role": role, "tool": None, "text": "", "ts": ts * 1000}


class UsageTest(unittest.TestCase):
    def board(self, calls, session="S1"):
        agents = {"peer": {"engine": "claude-code", "model": "opus", "session_id": session, "state": "idle"}}
        steps = {"peer": [step(1, "user", 100), step(2, "tool", 110), step(3, "assistant", 120),
                          step(4, "user", 200), step(5, "assistant", 240)]}
        return FakeBoard(agents, steps, {"S1": calls})

    def test_calls_grouped_by_turn(self):
        usage = self.board([
            {"at": 105, "input": 10, "cached": 5, "output": 1, "cost": 0.01},
            {"at": 119, "input": 20, "cached": 0, "output": 2, "cost": 0.02},
            {"at": 230, "input": 30, "cached": 1, "output": 3, "cost": 0.03},
        ]).usage()
        first, second = usage["agents"]["peer"]["turns"]
        self.assertEqual((first["calls"], first["input"], first["cached"], first["output"]), (2, 30, 5, 3))
        self.assertEqual((second["calls"], second["input"], second["output"]), (1, 30, 3))
        self.assertEqual((first["seconds"], second["seconds"]), (20.0, 40.0))
        self.assertEqual(usage["totals"], {"turns": 2, "input": 60, "cached": 6, "output": 6, "cost": 0.06, "seconds": 60.0})
        self.assertEqual(usage["missing"], [])

    def test_unplaced_calls_reported(self):
        usage = self.board([{"at": 50, "input": 9, "output": 9, "cost": 9.0}]).usage()
        self.assertEqual(usage["totals"]["input"], 0)
        self.assertEqual(usage["missing"], [{"agent": "peer", "why": "1 call(s) outside every turn"}])

    def test_missing_metrics_and_retired_sessions(self):
        board = self.board([{"at": 119, "input": 2}])
        board._agents["peer"]["retired"] = ["older"]
        board._calls["older"] = [{"at": 110, "input": 3, "cached": 0, "output": 2, "cost": 0.1}]
        usage = board.usage()
        self.assertEqual(usage["totals"]["input"], 5)
        self.assertEqual(usage["missing"], [{"agent": "peer", "why": "unreported: cached, output, cost"}])

    def test_lost_conversation_reported(self):
        board = self.board([], session="GONE")
        usage = board.usage()
        self.assertEqual(usage["totals"]["turns"], 2)
        self.assertEqual(usage["totals"]["input"], 0)
        self.assertIn("no such conversation", usage["missing"][0]["why"])

    def test_no_conversation_reported(self):
        agents = {"peer": {"engine": "claude-code", "model": "opus", "session_id": None, "state": "idle"}}
        board = FakeBoard(agents, {"peer": [step(1, "user", 100)]}, {})
        self.assertEqual(board.usage()["missing"], [{"agent": "peer", "why": "no conversation on the runner"}])


class WaitTest(unittest.TestCase):
    def test_a_stuck_agent_times_out_by_name(self):
        agents = {"a": {"state": "working", "engine": "", "model": "", "session_id": None},
                  "b": {"state": "idle", "engine": "", "model": "", "session_id": None}}
        board = FakeBoard(agents, {}, {})
        with mock.patch.object(harness.time, "sleep"):
            with self.assertRaises(harness.Timeout) as caught:
                board.wait_idle(timeout=0.01, every=0.001)
        self.assertIn("still working", str(caught.exception))
        self.assertIn("a", str(caught.exception))
        self.assertNotIn("b", str(caught.exception).replace("board", ""))

    def test_waiting_for_a_post_that_never_comes_fails(self):
        board = FakeBoard({}, {}, {})
        board.posts = lambda since=0: [{"channel": "bench", "title": "x", "text": "no"}]
        with mock.patch.object(harness.time, "sleep"):
            with self.assertRaises(harness.Timeout) as caught:
                board.wait_post("bench", "yes", timeout=0.01, every=0.001)
        self.assertIn("1 posts arrived", str(caught.exception))

    def test_missing_and_offline_agents_are_not_idle(self):
        board = FakeBoard({"offline": {"state": "offline"}}, {}, {})
        with self.assertRaisesRegex(harness.Timeout, "missing, offline"):
            board.wait_idle(agents=["offline", "missing"], timeout=0.01)

    def test_an_idle_board_returns_at_once(self):
        board = FakeBoard({"a": {"state": "idle", "engine": "", "model": "", "session_id": None}}, {}, {})
        board.wait_idle(timeout=0.01)


class LocalBoardTest(unittest.TestCase):
    def test_real_launcher_and_mcp(self):
        with tempfile.TemporaryDirectory() as parent:
            marker = Path(parent) / "keep"
            marker.write_text("untouched")
            with harness.Board(parent, ablate=["fresh"]) as board:
                self.assertFalse((board.home / ".env").exists())
                self.assertNotIn("AGENTIX_HUB_KEY", board._env())
                for rel in (".codex/auth.json", ".claude/.credentials.json", ".local/bin/agentix",
                            ".gemini/antigravity-cli/antigravity-oauth-token"):
                    self.assertFalse(os.path.lexists(board.home / rel))
                self.assertIn("you", board.tool("agents", {}))
                client = next(a for a in board.agents().values() if a["session_id"] == "eval-client")
                channel = client["channel"] or client["name"]
                board.tool("send_message", {"text": "Ready", "last_message": True})
                self.assertIn("Posted", board.post(channel, "Example", "First post"))
                self.assertEqual(board.wait_post(channel, "First post", timeout=2)["text"], "First post")
                with self.assertRaises(RuntimeError):
                    board.post(channel, "Missing", "", context_message_ids=[channel + "#999"])
                board.say(client["name"], "Private test body")
                direct = board.wait_post(channel, "Private test body", timeout=2)
                board.session_id = "second-client"
                board.tool("agents", {})
                peer = next(a["name"] for a in board.agents().values() if a["session_id"] == "second-client")
                board.session_id = "eval-client"
                board.post(channel, "Relay", "See context", [peer], [f"{channel}#{direct['n']}"])
                snapshot = Path(parent) / "snapshot"
                cmd = [sys.executable, str(Path(__file__).with_name("board_stats.py"))]
                result = subprocess.run([*cmd, "fetch", f"http://127.0.0.1:{board.port}", snapshot],
                                        env={"AGENTIX_HUB_KEY": board.token}, capture_output=True, text=True,
                                        check=True, timeout=15)
                self.assertEqual(json.loads(result.stdout)["failed"], 0)
                raw = (snapshot / "board.json").read_text()
                self.assertNotIn("Private test body", raw)
                self.assertNotIn("token", client)
                self.assertFalse(board.token in raw or '"token"' in raw)
                report = json.loads(subprocess.check_output([*cmd, "stats", snapshot], timeout=10))
                self.assertEqual(report["scale"]["posts_with_context_message_ids"], 1)
                self.assertEqual(report["scale"]["user_posts"], 1)
                self.assertEqual(report["scale"]["posts_to_user"], 1)
                if sys.platform.startswith("linux"):
                    with self.assertRaises(RuntimeError):
                        board.start_hub()
                    first = board.kill_hub()
                    with self.assertRaises(RuntimeError):
                        board.kill_hub()
                    previous = board._hub_cmd
                    board._hub_cmd = [sys.executable, "-c", "raise SystemExit(1)"]
                    with self.assertRaisesRegex(RuntimeError, "exited with 1"):
                        board.start_hub()
                    board._hub_cmd = previous
                    self.assertNotEqual(first, board.start_hub())
                    self.assertEqual(board.wait_post(channel, "First post", timeout=2)["text"], "First post")
                    self.assertIn("you", board.tool("agents", {}))
            self.assertFalse(board.home.exists())
            self.assertEqual(marker.read_text(), "untouched")

    def test_runner_message_names_reach_stats(self):
        sid = "transcript"

        def prepare(home):
            sessions = home / ".local/share/agentix/claude.json"
            sessions.parent.mkdir(parents=True)
            sessions.write_text(json.dumps({sid: {"cwd": str(home), "created": 1}}))
            transcript = home / ".claude/projects/example" / (sid + ".jsonl")
            transcript.parent.mkdir(parents=True)
            rows = []
            for i, name in enumerate(("send_message", "no_reply_needed")):
                args = {"text": "Interim"} if i == 0 else {"reason": "nothing_to_add"}
                block = {"type": "tool_use", "id": str(i), "name": "mcp__agentix__" + name, "input": args}
                rows.append({"type": "assistant", "timestamp": f"2026-01-01T00:00:0{i}Z",
                             "message": {"role": "assistant", "content": [block]}})
            transcript.write_text("".join(json.dumps(row) + "\n" for row in rows))

        with tempfile.TemporaryDirectory() as parent:
            board = harness.Board(parent)
            try:
                board.start(prepare)
                items = board.api(f"/v1/sessions/{sid}", hub=False)["session"]["items"]
                names = [item["tool"]["name"] for item in items if item["kind"] == "tool"]
                self.assertEqual(names, ["user_message", "no_reply_needed"])
                board.tool("agents", {})
                agent = next(a["name"] for a in board.agents().values() if a["session_id"] == board.session_id)
                # Replay the runner's names into the test hub without a live engine.
                steps = [("tool", "update_message"), ("user", None), ("tool", names[0]),
                         ("user", None), ("tool", names[0]), ("tool", names[1]),
                         ("user", None), ("tool", names[1]), ("user", None), ("system", None), ("tool", names[1])]
                with closing(sqlite3.connect(board.home / ".agentix/hub/hub.db")) as db, db:
                    db.executemany("INSERT INTO steps(agent, step, role, tool, text, ts) VALUES (?, ?, ?, ?, ?, ?)",
                                   [(agent, n, role, tool, "sample", n * 1000)
                                    for n, (role, tool) in enumerate(steps, 1)])
                snapshot = Path(parent) / "snapshot"
                cli = [sys.executable, str(Path(__file__).with_name("board_stats.py"))]
                subprocess.check_output([*cli, "fetch", f"http://127.0.0.1:{board.port}", snapshot],
                                        env={"AGENTIX_HUB_KEY": board.token}, timeout=15)
                report = json.loads(subprocess.check_output([*cli, "stats", snapshot], timeout=10))
                self.assertEqual(report["turns"], {"total": 4, "with_send": 2, "no_reply_without_send": 2,
                                                   "neither_observed": 0})
                self.assertEqual(report["recorded_tool_steps"],
                                 {"send_message": 2, "no_reply_needed": 3, "update_message": 1})
            finally:
                board.stop()

    def test_keep_only_preserves_the_child_directory(self):
        with tempfile.TemporaryDirectory() as parent:
            board = harness.Board(parent, keep=True)
            with board:
                self.assertTrue(board._hub_answers())
            self.assertTrue(board.home.is_dir())
            self.assertFalse(board._hub_answers())
            board.stop()

    def test_failed_prepare_preserves_parent(self):
        with tempfile.TemporaryDirectory() as parent:
            def fail_prepare(home):
                raise RuntimeError("prepare failed")

            with self.assertRaisesRegex(RuntimeError, "prepare"):
                harness.Board(parent).start(fail_prepare)
            self.assertEqual(list(Path(parent).iterdir()), [])


class StatsTest(unittest.TestCase):
    def test_reuse_starts_with_second_user_step(self):
        rows = [{"role": "tool", "tool": "update_message", "ts": 1000},
                {"role": "user", "trigger": "peer", "ts": 2000}]
        snapshot = {"agents": [{"name": "worker", "created": 0, "engine": "test", "spawned_by": None}],
                    "steps": {"worker": rows}, "posts": [], "errors": {}}
        with tempfile.TemporaryDirectory() as folder:
            def report():
                (Path(folder) / "board.json").write_text(json.dumps(snapshot))
                cmd = [sys.executable, str(Path(__file__).with_name("board_stats.py")), "stats", folder]
                return json.loads(subprocess.check_output(cmd, timeout=10))

            first = report()
            self.assertEqual(first["recorded_tool_steps"], {"update_message": 1})
            self.assertEqual(first["reuse"], {"agents_with_repeated_turns": 0, "longest_gap_seconds_per_agent": []})
            rows.extend([{"role": "assistant", "ts": 4000},
                         {"role": "user", "trigger": "peer", "ts": 4500}])
            self.assertEqual(report()["reuse"], {"agents_with_repeated_turns": 1,
                                                 "longest_gap_seconds_per_agent": [0.5]})

    def test_explicit_tool_steps_only(self):
        wake = "New posts for you on the board, worker. [Message from other agent(s)]"
        rows = [("user", wake, None), ("tool", "", "mcp__agentix__no_reply_needed"),
                ("user", "hello", None), ("tool", "", "send_message"), ("tool", "", "no_reply_needed"),
                ("user", "again", None), ("assistant", "NO_REPLY", None)]
        steps = [board_stats.step_metadata(dict(step(i, role, i), text=text, tool=tool))
                 for i, (role, text, tool) in enumerate(rows)]
        snapshot = {"agents": [{"name": "worker", "created": 0, "engine": "test", "spawned_by": None}],
                    "steps": {"worker": steps}, "posts": [], "errors": {}}
        report = board_stats.stats(snapshot)
        self.assertEqual(report["turns"], {"total": 3, "with_send": 1, "no_reply_without_send": 1,
                                           "neither_observed": 1})
        self.assertEqual(report["by_trigger"]["peer"]["no_reply_without_send"], 1)
        self.assertEqual(board_stats.stats(snapshot, until="1969-12-31")["turns"]["total"], 0)

    def test_reject_plaintext_remote(self):
        with self.assertRaises(ValueError):
            board_stats.fetch("http://hub.test", "unused")
