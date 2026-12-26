import io
import json
from contextlib import redirect_stderr, redirect_stdout
import subprocess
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

    def test_credentials_and_agent_reply(self):
        secrets = ['GITHUB_TOKEN=hidden', 'SECRET = "hidden text"', "PASSWORD='two hidden words'",
                   'API_KEY=hidden', 'COOKIE="hidden; abc=hidden"', 'KEY=hidden', 'Cookie: a=hidden; b=hidden',
                   'https://user:hidden@example.invalid?token=hidden&key=hidden&sig=hidden',
                   '?X-Amz-Signature=hidden', 'ghp_hidden', 'github_pat_hidden',
                   'AKIAhidden', 'ASIAhidden', 'Bearer hidden', 'TOKEN=Bearer hidden', 'ya29.hidden',
                   'export SERVICE_SECRET_KEY="demo hidden"']
        for value in secrets:
            with self.subTest(value=value):
                self.assertNotIn("hidden", w.snippet(value, 300))
        b, = w.group_turns(work(1) + [item(5, "agent", "resolved COOKIE='hidden details'")])
        digest = w.render_burst_digest(session("123456789", name="task"), 1, b)
        self.assertIn("task [12345678]", digest)
        self.assertIn("Final reply/note: resolved", digest)
        self.assertNotIn("hidden", digest)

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
                                    repo="demo", replay_last=2, backfill=True, target="demo-notes-replay",
                                    worktree=None, wake_timeout=240, max_wakes=None)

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
            "_started": {"demo": 2000}, "trivial": dict(cursor_item_id="4", bursts=1, filtered=1, updated=1)})
        board.side_effect = ["- @demo-notes: idle.", "Posts after #0; the newest is #0.", "Posted demo-notes#1. @demo-notes was idle and is woken now."]
        with redirect_stdout(io.StringIO()):
            w.tick(self.args)
        self.assertEqual(board.call_args.kwargs["to"], ["demo-notes"])
        path = Path(board.call_args.kwargs["text"].splitlines()[-1])
        self.assertEqual(path.read_text().count("/ burst 1"), 2)
        board.reset_mock()
        w.tick(self.args)
        board.assert_not_called()
        self.assertEqual(set(json.loads(state.read_text())), {"_started", "first", "second", "trivial"})
        data["first"] += [item(900)]
        sessions[0]["updated"] = 900
        w.tick(self.args)
        board.assert_not_called()
        self.assertEqual(json.loads(state.read_text())["first"], dict(
            cursor_item_id="900", updated=900, bursts=2, filtered=1))

    @patch.object(w, "board")
    @patch.object(w, "runner")
    @patch.object(w.time, "time", return_value=2000)
    def test_resumed_during_scan(self, now, runner, board):
        self.board.write_text(json.dumps({"agents": {"one": "one", "two": "demo-notes"}}))
        runner.side_effect = [dict(sessions=[session("one")]), page(work(1)),
                              dict(sessions=[session("one", working=True)])]
        w.tick(self.args)
        board.assert_not_called()
        self.assertEqual(json.loads((self.root / "state.json").read_text()), {"_started": {"demo": 2000}})

    @patch.object(w, "board")
    @patch.object(w.time, "sleep")
    def test_serial_replay_and_cap(self, sleep, board):
        self.args.target = "demo-notes-replay"
        self.args.worktree = self.root
        subprocess.run(["git", "init", "-q", self.root], check=True)
        subprocess.run(["git", "-C", self.root, "-c", "user.name=test", "-c", "user.email=test@example.invalid",
                        "commit", "-q", "--allow-empty", "-m", "Initialize"], check=True)
        self.args.max_wakes = 1
        self.args.wake_timeout = 240
        idle = "- @demo-notes-replay: idle."
        states = iter([idle, "- @demo-notes-replay: working.", idle])

        def respond(session, action, **kwargs):
            if action == "agents":
                return next(states)
            if action == "post":
                return "Posted demo-notes-replay#1. @demo-notes-replay was idle."
            self.assertEqual(action, "read")
            self.assertEqual(kwargs["since"], 1)
            if kwargs["from"] == "agentix":
                return "No posts from agentix after #1; the newest is #2."
            self.assertEqual(kwargs["from"], self.args.target)
            marker = board.call_args_list[1].kwargs["title"].split()[-1]
            return f"## #2 Done\nFrom demo-notes-replay, today\n\nNOOP {marker} no changes"

        board.side_effect = respond
        items = [item(1)] + work(800) + work(1600)
        events = [(session("topic"), j, b) for j, b in enumerate(w.coalesce(w.group_turns(items)), 1)]
        with redirect_stdout(io.StringIO()):
            w.replay(self.args, events)
        report, = self.root.glob("replay/*/report.jsonl")
        row = json.loads(report.read_text())
        self.assertEqual(row["burst_idx"], 2)
        self.assertEqual(row["status"], "NOOP")
        self.assertEqual(row["post_seq"], 1)
        self.assertFalse(row["timed_out"])
        self.assertFalse(row["commit_changed"])
        self.assertTrue(row["commit_sha"])
        self.assertEqual(sleep.call_count, 2)
        sleep.assert_called_with(5)

    @patch.object(w, "discover")
    @patch.object(w, "runner")
    def test_interleave_latest_copies_and_dry_run(self, runner, discover):
        discover.return_value = set(), [session("busy", working=True), session("new", name="first"), session("old", name="first"),
                                        session("second"), session("third")]
        runner.side_effect = [page(work(1) + [item(800)]), page(work(100) + work(1000))]
        chosen, events, omitted = w.timeline(self.args)
        self.assertEqual(omitted, dict(recycled=1, working=1, outside_limit=1))
        self.assertEqual([s["id"] for s in chosen], ["new", "second"])
        self.assertEqual([b.end_ts for _, _, b in events], [4, 103, 800, 1003])
        with redirect_stdout(io.StringIO()) as out:
            w.describe(chosen, events, omitted, True)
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

    @patch.object(w, "board")
    @patch.object(w, "runner")
    def test_baseline_and_one_bad_session(self, runner, board):
        self.args.backfill = False
        self.board.write_text(json.dumps({"agents": {"a": "a", "b": "b", "m": "demo-notes"}}))
        path = self.root / "state.json"
        path.touch()
        listing = dict(sessions=[session("a"), session("b")])
        runner.side_effect = [listing, page([item(3)]), page([item(4)])]
        w.tick(self.args)
        board.assert_not_called()
        state = json.loads(path.read_text())
        self.assertEqual(state["a"]["cursor_item_id"], "3")
        listing = dict(sessions=[session("a", updated=2), session("b", updated=2)])
        runner.side_effect = [listing, page([item(9)]), page([item(4)] + work(700)), listing]
        board.side_effect = ["- @demo-notes: idle.", "Posts after #0; the newest is #2.",
                             "Posted demo-notes#3. @demo-notes was idle."]
        with redirect_stderr(io.StringIO()) as err, redirect_stdout(io.StringIO()):
            with patch("sys.argv", ["watch_notes.py", "--once"]), self.assertRaises(SystemExit) as exit_code:
                w.main()
        self.assertEqual(exit_code.exception.code, 1)
        self.assertIn("Missing cursor for session a", err.getvalue())
        result = json.loads(path.read_text())
        self.assertEqual(result["a"], state["a"])
        self.assertEqual(result["b"]["cursor_item_id"], "703")

    @patch.object(w, "board")
    @patch.object(w, "runner")
    def test_missing_channel_does_not_block_other_repo(self, runner, board):
        self.args.repo = None
        self.board.write_text(json.dumps({"agents": {
            "a": "a", "b": "b", "x": "other-notes", "y": "demo-notes"}}))
        listing = dict(sessions=[session("a", cwd="/projects/other"), session("b")])
        runner.side_effect = [listing, page(work(1)), page(work(11)), listing, listing]
        board.side_effect = [RuntimeError("no such channel"), "- @demo-notes: idle.",
                             "Posts after #0; the newest is #2.", "Posted demo-notes#3. @demo-notes was idle."]
        with redirect_stderr(io.StringIO()) as err, redirect_stdout(io.StringIO()):
            with patch("sys.argv", ["watch_notes.py", "--once", "--backfill"]), self.assertRaises(SystemExit) as exit_code:
                w.main()
        self.assertEqual(exit_code.exception.code, 1)
        self.assertIn("other-notes: no such channel", err.getvalue())
        result = json.loads((self.root / "state.json").read_text())
        self.assertNotIn("a", result)
        self.assertEqual(result["b"]["cursor_item_id"], "14")

    @patch.object(w, "board")
    @patch.object(w, "runner")
    def test_recover_interrupted_delivery(self, runner, board):
        self.board.write_text(json.dumps({"agents": {"a": "a", "x": "demo-notes"}}))
        listing = dict(sessions=[session("a")])
        runner.side_effect = [listing, page(work(1)), listing, listing, page(work(1))]
        board.side_effect = ["- @demo-notes: idle.", "Posts after #0; the newest is #2.",
                             RuntimeError("lost response")]
        with redirect_stderr(io.StringIO()) as err:
            w.tick(self.args)
        self.assertIn("lost response", err.getvalue())
        path = self.root / "state.json"
        state = json.loads(path.read_text())
        self.assertNotIn("a", state)
        marker = state["_pending"]["demo-notes"]["id"]
        self.assertIn(marker, board.call_args.kwargs["title"])
        board.reset_mock()
        board.side_effect = [f"## #3 Engineering notes catch-up {marker}\nFrom watcher, today"]
        w.tick(self.args)
        self.assertEqual(board.call_count, 1)
        self.assertEqual(board.call_args.args[1], "read")
        self.assertEqual(board.call_args.kwargs["since"], 2)
        self.assertEqual(json.loads(path.read_text())["a"]["cursor_item_id"], "4")

    @patch.object(w.time, "sleep")
    @patch.object(w, "board")
    def test_idle_without_confirmation_stops(self, board, sleep):
        idle = "- @demo-notes-replay: idle."
        board.side_effect = [idle, "Posted demo-notes-replay#4. @demo-notes-replay was idle.",
                             idle, "No posts from demo-notes-replay after #4; the newest is #5."]
        events = [(session("topic"), j, b) for j, b in enumerate(w.coalesce(w.group_turns(work(1) + work(800))), 1)]
        with self.assertRaisesRegex(RuntimeError, "Missing confirmation"), redirect_stdout(io.StringIO()):
            w.replay(self.args, events)
        report, = self.root.glob("replay/*/report.jsonl")
        row = json.loads(report.read_text())
        self.assertEqual(row["status"], "FAILED")
        self.assertEqual(row["post_seq"], 4)
        self.assertFalse((report.parent / "wake-002.md").exists())

    @patch.object(w.time, "sleep")
    @patch.object(w, "board")
    def test_confirmation_sender_marker_and_sequence(self, board, sleep):
        for seq, sender, body in [(2, "other", "NOOP mark"), (2, "demo", "NOOP stale"),
                                  (1, "demo", "PRUNED mark"), (2, "demo", "FAILED mark")]:
            board.side_effect = ["- @demo: idle.", f"## #{seq} Done\nFrom {sender}, today\n\n{body}"]
            with self.assertRaises(RuntimeError):
                w.wait_for_reply("demo", 1, "mark", w.time.monotonic() + 10)

    @patch.object(w.time, "sleep")
    @patch.object(w, "board")
    def test_failure_after_confirmation(self, board, sleep):
        board.side_effect = ["- @demo: idle.", "## #2 Done\nFrom demo, today\n\nRECORDED mark lesson",
                             "## #3 Error\nFrom agentix, today\n\n@demo's turn failed"]
        with self.assertRaisesRegex(RuntimeError, "failed turn"):
            w.wait_for_reply("demo", 1, "mark", w.time.monotonic() + 10)

    def test_target_lock(self):
        with w.target_lock(self.args.target), w.target_lock("other"):
            with self.assertRaises(BlockingIOError):
                w.replay(self.args, [])
        self.assertFalse((self.root / "replay").exists())

    @patch.object(w, "board")
    def test_export_only_passed_bursts(self, board):
        directory = self.root / "export"
        items = work(1) + [item(700)] + work(1400) + [item(1404, "agent", "later answer")]
        chosen = [session("topic")]
        events = [(chosen[0], j, b) for j, b in enumerate(w.coalesce(w.group_turns(items)), 1)]
        with redirect_stdout(io.StringIO()):
            manifest = w.describe(chosen, events, {}, True)
        w.export_replay(directory, manifest, events)
        board.assert_not_called()
        rows = json.loads((directory / "manifest.json").read_text())["timeline"]
        self.assertEqual([r.get("file") for r in rows], ["wake-001.md", None, "wake-002.md"])
        self.assertNotIn("later answer", (directory / "wake-001.md").read_text())
        self.assertIn("later answer", (directory / "wake-002.md").read_text())
        with self.assertRaises(FileExistsError):
            w.export_replay(directory, manifest, events)

    @patch.object(w, "board")
    @patch.object(w, "runner")
    def test_export_redacts_authentication(self, runner, board):
        directory = self.root / "export"
        self.board.write_text(json.dumps({"agents": {"a": "task"}}))
        items = work(1)
        items[0]["text"] = (
            "curl -u demo:hidden1 --user 'demo:two hidden2' --password hidden3 --token hidden4 "
            '--api-key "api hidden5" --secret hidden6 https://example.invalid/?auth=hidden7&auth=hidden8\n'
            'Authorization: Basic hidden9\nauthorization: Digest username="hidden10", nonce="hidden11"\n'
            'Authorization: Custom hidden12\nkeep this'
        )
        runner.side_effect = [dict(sessions=[session("a")]), page(items)]
        with patch("sys.argv", ["watch_notes.py", "--replay-last", "1", "--repo", "demo",
                                "--export-replay", str(directory)]), redirect_stdout(io.StringIO()):
            w.main()
        board.assert_not_called()
        digest = (directory / "wake-001.md").read_text()
        self.assertIn("keep this", digest)
        self.assertNotIn("hidden", digest)
        self.assertNotIn("hidden", (directory / "manifest.json").read_text())

    @patch.object(w.time, "time", return_value=2000)
    @patch.object(w, "runner")
    @patch.object(w, "board")
    def test_scoped_backfill_then_normal_scan(self, board, runner, now):
        self.board.write_text(json.dumps({"agents": {
            "a": "a", "b": "b", "x": "other-notes", "y": "demo-notes"}}))
        listing = dict(sessions=[session("a"), session("b", cwd="/projects/other")])
        runner.side_effect = [listing, page(work(1)), listing, listing, page(work(11))]
        board.side_effect = ["- @demo-notes: idle.", "Posts after #0; the newest is #2.",
                             "Posted demo-notes#3. @demo-notes was idle."]
        with patch("sys.argv", ["watch_notes.py", "--once", "--repo", "demo", "--backfill"]), redirect_stdout(io.StringIO()):
            w.main()
        path = self.root / "state.json"
        state = json.loads(path.read_text())
        self.assertEqual(state["_started"], {"demo": 2000, "other": 2000})
        self.assertEqual(state["a"]["cursor_item_id"], "4")
        self.assertEqual(board.call_args.kwargs["channel"], "demo-notes")
        board.reset_mock()
        now.return_value = 3000
        with patch("sys.argv", ["watch_notes.py", "--once"]):
            w.main()
        board.assert_not_called()
        result = json.loads(path.read_text())
        self.assertEqual(result["_started"], state["_started"])
        self.assertEqual(result["b"], dict(baseline=True, updated=1, cursor_item_id="14"))

    @patch.object(w.time, "time", return_value=2000)
    @patch.object(w, "runner")
    @patch.object(w, "board")
    def test_legacy_watermarks(self, board, runner, now):
        self.board.write_text(json.dumps({"agents": {"a": "a", "m": "demo-notes"}}))
        path = self.root / "state.json"
        self.args.backfill = False
        for legacy, expected in [({}, 2000), ({"_started": 1000}, 1000)]:
            path.write_text(json.dumps(dict(legacy, previous=dict(cursor_item_id="5"))))
            runner.side_effect = [dict(sessions=[session("a")]), page(work(1))]
            w.tick(self.args)
            state = json.loads(path.read_text())
            self.assertEqual(state["_started"], {"demo": expected})
            self.assertTrue(state["a"]["baseline"])
            self.assertEqual(state["previous"], dict(cursor_item_id="5"))
        board.assert_not_called()
