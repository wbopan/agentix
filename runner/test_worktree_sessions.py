#!/usr/bin/env python3
"""Unit tests for automatic per-worker worktree creation, healing, routing, and archive host release."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

RUNNER_DIR = Path(__file__).resolve().parent
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import link  # noqa: E402
import moving  # noqa: E402
import runner  # noqa: E402


def _git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    if res.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed in {cwd}: {res.stderr or res.stdout}")
    return res.stdout.strip()


class FakeAcp:
    def __init__(self, cwd: str, account: str = "antigravity"):
        self.cwd = cwd
        self.account = account
        self.stopped = False
        self.started = time.time() - 100
        self.used = time.time()
        self.host_pid = 12345
        self.generation = 1
        self.calls: list[tuple[str, dict]] = []
        self.ready = mock.MagicMock()
        self.ready.is_set.return_value = True
        self.ready.wait.return_value = True
        self.lock = mock.MagicMock()
        self.adopted = {}

    def alive(self):
        return not self.stopped

    def active_prompt_since(self, sid):
        return None

    def take_adopted(self, sid):
        return None

    def stop(self):
        self.stopped = True

    def call(self, method, params, timeout=600, ready=True):
        self.calls.append((method, dict(params)))
        if method == "session/new":
            return {"sessionId": "sid-" + str(len(self.calls))}
        return {}


class WorktreeRunnerIntegrationTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        (self.home / "workspace").mkdir()
        (self.home / "projects").mkdir()
        self.state_dir = self.home / ".local" / "share" / "agentix"
        self.state_dir.mkdir(parents=True)

        # Create a real bare origin + cloned base repo ~/projects/infra
        origin = self.root / "origin-infra.git"
        subprocess.run(["git", "init", "--bare", "-b", "main", str(origin)], check=True, capture_output=True)
        seed = self.root / "seed-infra"
        subprocess.run(["git", "clone", str(origin), str(seed)], check=True, capture_output=True)
        _git(seed, "config", "user.name", "Test")
        _git(seed, "config", "user.email", "test@example.com")
        (seed / "AGENTS.md").write_text("# Infra\n", encoding="utf-8")
        _git(seed, "add", "AGENTS.md")
        _git(seed, "commit", "-m", "init")
        _git(seed, "push", "-u", "origin", "main")

        base = self.home / "projects" / "infra"
        subprocess.run(["git", "clone", "--filter=blob:none", str(origin), str(base)], check=True, capture_output=True)
        _git(base, "config", "user.name", "Test")
        _git(base, "config", "user.email", "test@example.com")
        _git(base, "checkout", "--detach", "origin/main")

        self._patches = [
            mock.patch.object(runner, "HOME", str(self.home)),
            mock.patch.object(runner, "DEFAULT_WORKSPACE", str(self.home / "workspace")),
            mock.patch.object(runner, "STATE", str(self.state_dir)),
            mock.patch.object(runner, "ORGANIZE", str(self.state_dir / "organize.json")),
            mock.patch.object(runner, "BOARD_SESSIONS", str(self.state_dir / "board.json")),
            mock.patch.object(runner, "CLAUDE_SESSIONS", str(self.state_dir / "claude.json")),
            mock.patch.object(runner, "AGY_SESSIONS", str(self.state_dir / "agy.json")),
            mock.patch.object(runner, "CLAUDE_PROJECTS", str(self.home / ".claude" / "projects")),
            mock.patch.object(runner, "DIRS", {"cli": str(self.home / ".gemini" / "antigravity-cli")}),
        ]
        for p in self._patches:
            p.start()

        self.store = runner.Store()
        self._store_patch = mock.patch.object(runner, "STORE", self.store)
        self._store_patch.start()

    def tearDown(self) -> None:
        self._store_patch.stop()
        for p in reversed(self._patches):
            p.stop()
        self._tmp.cleanup()

    def test_new_session_auto_creates_worktree_for_agy_and_claude(self) -> None:
        fake_acp = FakeAcp(str(self.home / "worktrees" / "w-agy" / "infra"))
        with mock.patch.object(runner, "ACP") as mock_acp, \
             mock.patch.object(runner.agyaccount, "find", return_value={"id": "antigravity"}), \
             mock.patch.object(self.store, "send"):
            mock_acp.call.side_effect = lambda m, p, **kw: fake_acp.call(m, p)
            mock_acp.get.return_value = fake_acp
            s = self.store.new_session(
                "do work",
                "~/worktrees/w-agy/infra",
                agent="w-agy",
                repo="infra",
            )
        expected = (self.home / "worktrees" / "w-agy" / "infra").resolve()
        self.assertTrue(expected.is_dir())
        self.assertTrue((expected / "AGENTS.md").is_file())
        self.assertEqual(_git(expected, "symbolic-ref", "--short", "HEAD"), "w-agy")
        self.assertEqual(s.cwd, str(expected))
        self.assertEqual(fake_acp.calls[0][1]["cwd"], str(expected))

        # Claude session auto-creates worktree too.
        fake_claude = FakeAcp(str(self.home), account="claude-code")
        with mock.patch.object(runner, "CLAUDE") as mock_claude, \
             mock.patch.object(runner, "claude_mcp_servers", return_value=[]), \
             mock.patch.object(self.store, "send"):
            mock_claude.get.return_value = fake_claude
            sc = self.store.new_session(
                "do claude work",
                "~/worktrees/w-cc/infra",
                engine="claude-code",
                agent="w-cc",
                repo="infra",
            )
        expected_cc = (self.home / "worktrees" / "w-cc" / "infra").resolve()
        self.assertTrue(expected_cc.is_dir())
        self.assertEqual(_git(expected_cc, "symbolic-ref", "--short", "HEAD"), "w-cc")
        self.assertEqual(sc.cwd, str(expected_cc))
        self.assertEqual(fake_claude.calls[0][1]["cwd"], str(expected_cc))

    def test_acp_folder_routes_board_worker_to_its_own_worktree(self) -> None:
        coord = runner.Session("coord-1", "cli")
        coord.cwd = str(self.home / "workspace")
        worker = runner.Session("worker-1", "cli")
        wt_dir = self.home / "worktrees" / "w1" / "infra"
        wt_dir.mkdir(parents=True)
        worker.cwd = str(wt_dir)

        legacy = runner.Session("native-sub-1", "cli")
        legacy.meta["parent"] = "coord-1"
        legacy.cwd = str(wt_dir)

        with self.store.lock:
            self.store.sessions["coord-1"] = coord
            self.store.sessions["worker-1"] = worker
            self.store.sessions["native-sub-1"] = legacy
            self.store.board["worker-1"] = "w1"

        # Board worker uses its own worktree folder, NOT coordinator's ~/workspace.
        self.assertEqual(self.store.acp_folder("worker-1"), str(wt_dir))
        # Legacy native agy subagent (not on board) still follows coordinator.
        self.assertEqual(self.store.acp_folder("native-sub-1"), str(self.home / "workspace"))

    def test_load_heals_deleted_worktree_for_both_engines(self) -> None:
        # 1) Antigravity session whose worktree was deleted before load().
        wt_agy = (self.home / "worktrees" / "heal-agy" / "infra").resolve()
        s_agy = runner.Session("sid-agy-heal", "cli")
        s_agy.cwd = str(wt_agy)
        with self.store.lock:
            self.store.sessions[s_agy.id] = s_agy
            self.store.board[s_agy.id] = "heal-agy"
        self.assertFalse(wt_agy.exists())

        seen_folder = []
        fake_host = FakeAcp(str(wt_agy))

        def fake_acp_of(sess):
            # Worktree MUST already exist when acp_of chooses the folder host!
            self.assertTrue(wt_agy.is_dir())
            seen_folder.append(self.store.acp_folder(sess.id))
            return fake_host

        with mock.patch.object(self.store, "acp_of", side_effect=fake_acp_of), \
             mock.patch.object(self.store, "rpc", return_value=fake_host), \
             mock.patch.object(self.store, "_ensure_fresh_agy_host", side_effect=lambda s, a: a):
            self.store.ensure_loaded(s_agy)

        self.assertEqual(seen_folder, [str(wt_agy)])
        self.assertEqual(fake_host.calls[0][0], "session/load")
        self.assertEqual(fake_host.calls[0][1]["cwd"], str(wt_agy))

        # 2) Claude Code session restored from R2 preserves worktree cwd lazily without creating an empty dir,
        #    then heals it on first load().
        wt_cc = (self.home / "worktrees" / "heal-cc" / "infra").resolve()
        src_jsonl = self.root / "src.jsonl"
        src_jsonl.write_text('{"type":"user","cwd":"' + str(wt_cc) + '"}\n', encoding="utf-8")
        blob = moving.pack(
            str(src_jsonl),
            None,
            {"session_id": "11111111-1111-1111-1111-111111111111", "cwd": str(wt_cc), "agent": "heal-cc"},
        )
        self.store.import_conversation(
            "11111111-1111-1111-1111-111111111111",
            blob,
            restore=True,
        )
        # Lazy restore: worktree directory NOT created yet, but session keeps exact worktree cwd!
        self.assertFalse(wt_cc.exists())
        s_cc = self.store.sessions["11111111-1111-1111-1111-111111111111"]
        self.assertEqual(s_cc.cwd, str(wt_cc))

        fake_cc_host = FakeAcp(str(self.home), account="claude-code")
        with mock.patch.object(self.store, "acp_of", return_value=fake_cc_host), \
             mock.patch.object(self.store, "rpc", return_value=fake_cc_host), \
             mock.patch.object(runner, "claude_mcp_servers", return_value=[]):
            self.store.ensure_loaded(s_cc)

        self.assertTrue(wt_cc.is_dir())
        self.assertEqual(_git(wt_cc, "symbolic-ref", "--short", "HEAD"), "heal-cc")
        self.assertEqual(fake_cc_host.calls[0][0], "session/resume")
        self.assertEqual(fake_cc_host.calls[0][1]["cwd"], str(wt_cc))

    def test_organize_ignores_legacy_archived_and_keeps_visual_fields(self) -> None:
        wt_dir = (self.home / "worktrees" / "w-arch" / "infra").resolve()
        wt_dir.mkdir(parents=True)
        s = runner.Session("sid-arch", "cli")
        s.cwd = str(wt_dir)
        with self.store.lock:
            self.store.sessions[s.id] = s
            self.store.board[s.id] = "w-arch"

        self.store.organize(s, {"archived": True, "title": "Renamed"})
        self.assertEqual(self.store.org["sessions"][s.id].get("title"), "Renamed")
        self.assertNotIn("archived_at", self.store.org["sessions"][s.id])

    def test_link_passes_worktree_cwd_and_repo_without_collapsing_to_workspace(self) -> None:
        posted = []

        def fake_ask(method, path, body=None):
            if method == "POST" and path == "/v1/sessions":
                posted.append(dict(body))
                return {"session": {"id": "s-new"}}
            if method == "GET" and path.startswith("/v1/sessions/s-new"):
                return {"session": {"id": "s-new", "working": False, "items": []}}
            return {}

        lnk = link.Link("cloud")
        loop = asyncio.new_event_loop()
        try:
            lnk.wake = asyncio.Event()
            t = link.Turn(None)
            msg = {
                "type": "send",
                "agent": "w-link",
                "turn": 1,
                "engine": "antigravity",
                "cwd": "~/worktrees/w-link/infra",
                "repo": "infra",
                "model": "gemini-4-neon-high",
                "session_id": None,
                "text": "brief",
                "by": "board",
            }
            with mock.patch.object(link, "HOME", str(self.home)), \
                 mock.patch.object(link, "INSTANCE", "default"), \
                 mock.patch.object(link, "ask", side_effect=fake_ask), \
                 mock.patch.object(lnk, "follow", return_value=("end_turn", None)), \
                 mock.patch.object(link.state, "save"):
                lnk.turn(msg, t, loop)
        finally:
            loop.close()

        self.assertEqual(len(posted), 1)
        expected_cwd = os.path.join(str(self.home), "worktrees", "w-link", "infra")
        self.assertEqual(posted[0]["cwd"], expected_cwd)
        self.assertEqual(posted[0]["repo"], "infra")
        # Link must NOT mkdir an empty fake directory at the worktree path!
        self.assertFalse(os.path.exists(expected_cwd))


if __name__ == "__main__":
    unittest.main()
