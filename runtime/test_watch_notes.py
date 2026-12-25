import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import watch_notes as w


def item(ts, kind="user", text="", **fields):
    return dict(id=str(ts), ts=ts, kind=kind, text=text, **fields)


def tool(ts, name="read", status="done", summary="file.py", **kwargs):
    return item(ts, "tool", tool=dict(name=name, status=status, summary=summary, **kwargs))


def work(ts):
    return [item(ts), tool(ts + 1), tool(ts + 2), tool(ts + 3, "node_exec")]


def session(sid, **kwargs):
    return dict(dict(id=sid, name=sid, repo="demo", updated=1, working=False,
                     engine="test", cwd="/worktrees/topic/demo/src"), **kwargs)


def page(items, older=False):
    return dict(session=dict(items=items), has_older=older, oldest_id=items[0]["id"])


class BurstTests(unittest.TestCase):
    def test_boundaries_and_totals(self):
        items = [tool(0), item(1), tool(2, "Edit"), item(601, "inbox"),
                 tool(602, status="failed"), tool(603, "Bash"), item(1203), item(1204, "note")]
        turns = w.group_turns(items)
        self.assertEqual([(t.start_ts, t.end_ts) for t in turns], [(1, 2), (601, 603), (1203, 1204)])
        first, second = w.coalesce(turns)
        self.assertEqual((first.turns, first.tools, first.writes_or_exec, first.failed), (2, 3, 2, 1))
        self.assertEqual(first.items, items[1:6])
        self.assertEqual(second.items, items[6:])
        self.assertEqual(len(w.coalesce(turns, 601)), 1)

    def test_gate(self):
        for n, name, status, expected in [
                (2, "apply_patch", "failed", False), (3, "read", "error", True),
                (3, "write_file", "done", True), (3, "run_command", "done", True),
                (7, "read", "done", False), (8, "read", "done", True)]:
            with self.subTest(n=n, name=name):
                b, = w.group_turns([item(0)] + [tool(i, name, status) for i in range(1, n + 1)])
                self.assertEqual(w.is_substantive_burst(b), expected)

    def test_redaction_and_causal_boundary(self):
        prompt = ('{"api_key":"hidden1"} Bearer hidden2 ?X-Amz-Signature=hidden3&more=1 '
                  '-----BEGIN RSA PRIVATE KEY-----\nhidden4\n-----END RSA PRIVATE KEY-----')
        items = [item(1, text=prompt), tool(2), tool(3), tool(4, "shell", "error", "sigtest"),
                 item(5, "thought", "hidden5"), item(6, "note", "result"),
                 item(700, "inbox", "hidden6"), tool(701, summary="hidden7")]
        first, _ = w.coalesce(w.group_turns(items))
        digest = w.render_burst_digest(session("example"), 1, first)
        self.assertNotIn("hidden", digest)
        self.assertEqual(digest.count("file.py"), 1)
        self.assertIn("result", digest)
        self.assertIn("shell sigtest", digest)
        self.assertIn("failed 1", digest)

    def test_byte_budget_and_runner_message(self):
        long = "𝄞" * 2000
        b, = w.group_turns([item(1, text=long)] +
                           [tool(i, "write", "failed", str(i) + long) for i in range(2, 30)] +
                           [tool(30, "post_message", detail="status " + long)])
        digest = w.render_burst_digest(session(long, repo=long, engine=long), 11, b)
        self.assertLess(len(digest.encode()), 3000)
        self.assertIn("Final reply/note: status", digest)
        self.assertEqual(digest.count("\n- "), 15 + 8)


class WatchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.board = self.root / "board.json"
        paths = patch.multiple(w, STATE=self.root, BOARD=self.board)
        paths.start()
        self.addCleanup(paths.stop)
        self.args = SimpleNamespace(repo_map={}, exclude=[], quiet=600, preview=False,
                                    repo="demo", replay_last=2)

    @patch.object(w, "runner")
    def test_discovery(self, runner):
        ids = ["demo-notes", "demo-notes-replay", "memory-maintainer", "swarm-maintainer",
               "ignore", "sub", "workspace", "project", "tree"]
        self.board.write_text(json.dumps({"agents": {x: x for x in ids}}))
        runner.return_value = dict(sessions=[session(x) for x in ids[:5]] +
                                     [session("sub", subagent=True), session("workspace", cwd="/workspace"),
                                      session("project", cwd="/projects/demo"), session("tree"), session("unknown")])
        targets, found = w.discover({"workspace": "other", "tree": "other"}, ["ignore"])
        self.assertEqual(targets, {"demo"})
        self.assertEqual({s["name"]: s["repo"] for s in found},
                         dict(workspace="other", project="demo", tree="demo"))

    @patch.object(w, "runner")
    def test_cursor_and_pagination(self, runner):
        runner.side_effect = [page([item(4), item(5)], True), page([item(2), item(3)], True)]
        self.assertEqual(w.read_items("one/two", "2"), [item(3), item(4), item(5)])
        runner.assert_called_with("sessions/one%2Ftwo?limit=100&before=4")
        runner.side_effect = [page([item(4)], True)] * 2
        with self.assertRaisesRegex(RuntimeError, "stalled"):
            w.read_items("one")
        runner.side_effect = [page([item(4)])]
        with self.assertRaisesRegex(RuntimeError, "Missing cursor"):
            w.read_items("one", "1")

    @patch.object(w, "board")
    def test_idle_only(self, board):
        for line, expected in [("- @demo-notes: idle.", True), ("- @demo-notes (Notes): idle, quiet", True),
                               ("- @demo-notes: working. Last: idle.", False),
                               ("- @demo-notes-copy: idle.", False), ("- @demo-notes: offline.", False)]:
            board.return_value = line
            self.assertEqual(w.idle("demo-notes"), expected)

    @patch.object(w.time, "time", return_value=2000)
    @patch.object(w, "runner")
    @patch.object(w, "board")
    def test_tick_busy_filtered_retry_and_batch(self, board, runner, now):
        data = dict(first=work(1), second=work(2), trivial=[item(4)], recent=work(1399))
        names = list(data) + ["active", "new", "demo-notes"]
        self.board.write_text(json.dumps({"agents": {x: x for x in names}}))
        sessions = [session(x) for x in data] + [session("active", working=True), session("new", updated=1500)]

        def fetch(path):
            if path == "sessions?all=1":
                return dict(sessions=sessions)
            return page(data[path.split("/")[1].split("?")[0]])

        runner.side_effect = fetch
        state = self.root / "state.json"
        self.args.preview = True
        with redirect_stdout(io.StringIO()):
            w.tick(self.args)
        board.assert_not_called()
        self.assertFalse(state.exists())
        self.args.preview = False
        board.return_value = "- @demo-notes: working."
        w.tick(self.args)
        self.assertEqual(json.loads(state.read_text()), {
            "trivial": dict(cursor_item_id="4", bursts=1, filtered=1, updated=1)})
        board.side_effect = ["- @demo-notes: idle.", "Posted demo-notes#1. @demo-notes was idle and is woken now."]
        with redirect_stdout(io.StringIO()):
            w.tick(self.args)
        self.assertEqual(board.call_args.kwargs["to"], ["demo-notes"])
        path = Path(board.call_args.kwargs["text"].splitlines()[-1])
        self.assertEqual(path.read_text().count("/ burst 1"), 2)
        board.reset_mock()
        w.tick(self.args)
        board.assert_not_called()
        self.assertEqual(set(json.loads(state.read_text())), {"first", "second", "trivial"})
        data["first"] += [item(900)]
        sessions[0]["updated"] = 900
        w.tick(self.args)
        board.assert_not_called()
        self.assertEqual(json.loads(state.read_text())["first"], dict(
            cursor_item_id="900", updated=900, bursts=2, filtered=1))

    @patch.object(w, "board")
    @patch.object(w, "runner")
    def test_resumed_during_scan(self, runner, board):
        self.board.write_text(json.dumps({"agents": {"one": "one", "two": "demo-notes"}}))
        runner.side_effect = [dict(sessions=[session("one")]), page(work(1)),
                              dict(sessions=[session("one", working=True)])]
        w.tick(self.args)
        board.assert_not_called()
        self.assertEqual(json.loads((self.root / "state.json").read_text()), {})

    @patch.object(w, "board")
    @patch.object(w.time, "sleep")
    def test_serial_replay_and_cap(self, sleep, board):
        self.args.target = "demo-notes-replay"
        self.args.worktree = Path(__file__).resolve().parents[1]
        self.args.max_wakes = 1
        self.args.wake_timeout = 240
        idle = "- @demo-notes-replay: idle."
        board.side_effect = [idle, "Posted demo-notes-replay#1. @demo-notes-replay was idle.",
                             "- @demo-notes-replay: working.", idle]
        items = [item(1)] + work(800) + work(1600)
        events = [(session("topic"), j, b) for j, b in enumerate(w.coalesce(w.group_turns(items)), 1)]
        with redirect_stdout(io.StringIO()):
            w.replay(self.args, events)
        report, = self.root.glob("replay/*/report.jsonl")
        row = json.loads(report.read_text())
        self.assertEqual(row["burst_idx"], 2)
        self.assertFalse(row["timed_out"])
        self.assertFalse(row["commit_changed"])
        self.assertTrue(row["commit_sha"])
        self.assertEqual(sleep.call_count, 2)
        sleep.assert_called_with(5)

    @patch.object(w, "discover")
    @patch.object(w, "runner")
    def test_interleave_latest_copies_and_dry_run(self, runner, discover):
        discover.return_value = set(), [session("new", name="first"), session("old", name="first"),
                                        session("second"), session("third")]
        runner.side_effect = [page(work(1) + [item(800)]), page(work(100) + work(1000))]
        chosen, events = w.timeline(self.args)
        self.assertEqual([s["id"] for s in chosen], ["new", "second"])
        self.assertEqual([b.end_ts for _, _, b in events], [4, 103, 800, 1003])
        with redirect_stdout(io.StringIO()) as out:
            w.describe(chosen, events, True)
        result = json.loads(out.getvalue())
        self.assertEqual([r["passed"] for r in result["timeline"]], [True, True, False, True])
        self.assertEqual(result["totals"], dict(sessions=2, raw_turns=4, quiet_bursts=4,
                                                substantive_bursts=3, filtered_bursts=1, compression_ratio=4 / 3))
        self.assertEqual(list(self.root.iterdir()), [])

    @patch.object(w, "board")
    def test_timeout_stops_replay(self, board):
        self.args.target = "demo-notes-replay"
        self.args.worktree = None
        self.args.max_wakes = 2
        self.args.wake_timeout = 1
        board.side_effect = ["- @demo-notes-replay: idle.", "Posted demo-notes-replay#1. @demo-notes-replay was idle."]
        events = [(session("topic"), j, b) for j, b in enumerate(w.coalesce(w.group_turns(work(1) + work(800))), 1)]
        with self.assertRaises(TimeoutError), redirect_stdout(io.StringIO()):
            w.replay(self.args, events)
        report, = self.root.glob("replay/*/report.jsonl")
        self.assertTrue(json.loads(report.read_text())["timed_out"])
        self.assertEqual(board.call_count, 2)
        self.assertEqual(board.call_args.args, ("watch-notes-replay", "post"))
        self.assertIn("wake-001.md", board.call_args.kwargs["text"])
        self.assertFalse((report.parent / "wake-002.md").exists())
