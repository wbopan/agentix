import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import watch_memory
from watch_memory import QUIET, SIZE, direct, is_maintainer_commit, payload, ready, wiki_changes, wiki_head


def _run_git(cwd: Path, *args: str, env: dict[str, str] | None = None) -> str:
    full_env = {**os.environ, "GIT_CONFIG_NOSYSTEM": "1", **(env or {})}
    res = subprocess.run(
        ["git", *args],
        cwd=cwd,
        env=full_env,
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


def _init_wiki_repo(root: Path, name: str = "Ada", email: str = "ada@example.com") -> str:
    _run_git(root, "init", "-b", "main")
    if name:
        _run_git(root, "config", "user.name", name)
    if email:
        _run_git(root, "config", "user.email", email)
    (root / "MEMORY.md").write_text("# Index\n", encoding="utf-8")
    (root / "topics").mkdir(exist_ok=True)
    (root / "topics/base.md").write_text("base\n", encoding="utf-8")
    _run_git(root, "add", ".")
    _run_git(root, "commit", "-m", "Initial wiki")
    return _run_git(root, "rev-parse", "HEAD")


def _commit_as(
    root: Path,
    message: str,
    author_name: str | None = None,
    author_email: str | None = None,
    committer_name: str | None = None,
    committer_email: str | None = None,
) -> str:
    env: dict[str, str] = {}
    if author_name is not None:
        env["GIT_AUTHOR_NAME"] = author_name
    if author_email is not None:
        env["GIT_AUTHOR_EMAIL"] = author_email
    if committer_name is not None:
        env["GIT_COMMITTER_NAME"] = committer_name
    if committer_email is not None:
        env["GIT_COMMITTER_EMAIL"] = committer_email
    _run_git(root, "add", "-A", env=env)
    _run_git(root, "commit", "-m", message, env=env)
    return _run_git(root, "rev-parse", "HEAD")


class MemoryBatchTest(unittest.TestCase):
    def test_delivery_status(self):
        receipt = {"text": "Posted memory-maintainer#2. @memory-maintainer was idle and is woken now."}
        for status in ("idle", "ready", "working", "needs_input", "failed", "archived", "unknown"):
            for scheduled in (True, False):
                with self.subTest(status=status, scheduled=scheduled):
                    listing = {"_meta": {"agentix/agents": {
                        "memory-maintainer": {"status": status, "self_wake": scheduled},
                        "memory-maintainer-old": {"status": "idle", "self_wake": True},
                    }}}
                    with mock.patch.object(watch_memory, "board", side_effect=[listing, receipt]) as board:
                        allowed = scheduled and status in ("idle", "ready")
                        self.assertEqual(watch_memory.deliver({}), allowed)
                        self.assertEqual(board.call_count, 2 if allowed else 1)

    def test_missing_channel_metadata(self):
        text = "- @memory-maintainer: ready, wakes itself at 2099-01-01 08:00."
        with mock.patch.object(watch_memory, "board", return_value={"text": text}) as board:
            with self.assertRaisesRegex(RuntimeError, "cannot confirm maintainer status"):
                watch_memory.deliver({})
            board.assert_called_once_with("agents", channel="memory-maintainer", all=True, memory_batch_id=None)

    def test_policy_limits(self):
        pending = {"one": {"count": 2, "last": 100}}
        self.assertTrue(ready(pending, 100, size=2))
        self.assertFalse(ready(pending, 159, quiet=60))
        self.assertTrue(ready(pending, 160, quiet=60))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "policies.json").write_text('{"memoryWatcherEnabled": false}')
            with mock.patch.object(watch_memory, "BOARD", root / "board.json"):
                watch_memory.tick()  # no board or runner required while disabled

    def test_policy_defaults_and_hot_reload(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(watch_memory, "BOARD", Path(tmp) / "board.json"):
            path = Path(tmp) / "policies.json"
            defaults = (True, SIZE, QUIET)
            self.assertEqual(watch_memory.watcher_policy(), defaults)
            for raw in [b"{bad", b"[]", b"\xff", b"null"]:
                path.write_bytes(raw)
                self.assertEqual(watch_memory.watcher_policy(), defaults)
            for value in (None, 0, True, False, -1, 1441, "12", 1.2):
                path.write_text(json.dumps({"memoryWatcherEnabled": "false", "memoryBatchSize": value,
                                            "memoryQuietMinutes": value}))
                self.assertEqual(watch_memory.watcher_policy(), defaults)
            path.write_text('{"memoryWatcherEnabled":false,"memoryBatchSize":101,"memoryQuietMinutes":1}')
            self.assertEqual(watch_memory.watcher_policy(), (False, SIZE, 60))
            path.write_text('{"memoryWatcherEnabled":0,"memoryBatchSize":100,"memoryQuietMinutes":1440}')
            self.assertEqual(watch_memory.watcher_policy(), (True, 100, 86400))

    def test_only_saved_user_messages(self):
        self.assertTrue(direct({"kind": "user"}))
        for item in ({"kind": "inbox", "sender": "user"}, {"kind": "tool"},
                     {"kind": "user", "live": True}, {"kind": "user", "queued": True}):
            self.assertFalse(direct(item))

    def test_quiet_measured_from_latest_thread(self):
        self.assertFalse(ready({}, 99999))
        batch = {"a": {"count": SIZE - 2, "last": 0}, "b": {"count": 1, "last": 100}}
        self.assertFalse(ready(batch, QUIET + 99))
        self.assertTrue(ready(batch, QUIET + 100))
        batch["b"]["count"] += 1
        self.assertTrue(ready(batch, 100))

    def test_notification_carries_pointers_only(self):
        data = payload({"example": {"count": 2, "last": 0}},
                       {"same.md": "a", "gone.md": "b"}, {"same.md": "a", "new.md": "c"})
        self.assertEqual(data["to"], ["memory-maintainer"])
        self.assertIn("example", data["text"])
        self.assertIn("gone.md", data["text"])
        self.assertIn("new.md", data["text"])
        self.assertNotIn("same.md", data["text"])

    def test_payload_omits_wiki_line_when_explicit_changes_empty(self):
        data = payload(
            {"example": {"count": 2, "last": 0}},
            {"MEMORY.md": "old"},
            {"MEMORY.md": "new"},
            changes=[],
        )
        self.assertNotIn("MEMORY.md", data["text"])
        self.assertNotIn("Wiki", data["text"])


class WikiSelfFilterTest(unittest.TestCase):
    def test_is_maintainer_commit_classification(self):
        local = ("Ada", "ada@example.com")
        self.assertTrue(is_maintainer_commit("Ada", "ada@example.com", "Ada", "ada@example.com", "Audit topic", local))
        self.assertTrue(is_maintainer_commit("Ada", "ADA@example.com", "Ada", "ada@example.com", "Daily Dream", local))
        self.assertFalse(is_maintainer_commit("Ada", "ada@example.com", "Ada", "ada@example.com", "agentix: write topics/a.md", local))
        self.assertFalse(is_maintainer_commit("Ada", "ada@example.com", "Ada", "ada@example.com", "Agentix: delete topics/b.md", local))
        self.assertFalse(is_maintainer_commit("Ada", "ada@example.com", "Ada", "ada@example.com", "mcp: edit MEMORY.md", local))
        self.assertFalse(is_maintainer_commit("Ada", "ada@example.com", "Ada", "ada@example.com", "sidecar: append areas/x.md", local))
        self.assertFalse(is_maintainer_commit("External Sync", "sync@example.com", "External Sync", "sync@example.com", "Sync note", local))
        self.assertFalse(is_maintainer_commit("External Sync", "sync@example.com", "Ada", "ada@example.com", "Rebased external", local))
        self.assertFalse(is_maintainer_commit("Ada", "ada@example.com", "Web UI", "noreply@example.com", "Update MEMORY.md", local))
        self.assertFalse(is_maintainer_commit("Bob", "ada@example.com", "Bob", "ada@example.com", "Manual edit", local))
        self.assertFalse(is_maintainer_commit("Ada", "ada@example.com", "Ada", "ada@example.com", "Audit", ("", "")))
        self.assertFalse(is_maintainer_commit("Bob", "ada@example.com", "Bob", "ada@example.com", "Manual edit", ("", "ada@example.com")))
        self.assertFalse(is_maintainer_commit("Ada", "other@example.com", "Ada", "other@example.com", "Manual edit", ("Ada", "")))

    def test_filters_maintainer_own_commits(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            h0 = _init_wiki_repo(wiki)
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "MEMORY.md").write_text("# Index\n- base\n", encoding="utf-8")
                (wiki / "recent.md").write_text("# Recent\n", encoding="utf-8")
                h1 = _commit_as(wiki, "Daily Dream: update recent.md and MEMORY.md")
                curr_snap = watch_memory.snapshot()
                self.assertEqual(wiki_changes(prev_snap, curr_snap, h0, h1), [])

    def test_reports_uncommitted_worker_edits_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            h0 = _init_wiki_repo(wiki)
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "MEMORY.md").write_text("# Index v2\n", encoding="utf-8")
                h1 = _commit_as(wiki, "Audit index")
                (wiki / "topics/base.md").write_text("worker edit\n", encoding="utf-8")
                (wiki / "proj-new").mkdir()
                (wiki / "proj-new/notes.md").write_text("new note\n", encoding="utf-8")
                (wiki / "scratch.txt").write_text("ignore non-md\n", encoding="utf-8")
                (wiki / "topics/link.md").symlink_to(wiki / "MEMORY.md")
                curr_snap = watch_memory.snapshot()
                self.assertEqual(
                    wiki_changes(prev_snap, curr_snap, h0, h1),
                    ["proj-new/notes.md", "topics/base.md"],
                )

    def test_reports_uncommitted_delete_and_staged_rename(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            _init_wiki_repo(wiki)
            (wiki / "topics/old.md").write_text("old\n", encoding="utf-8")
            (wiki / "topics/delete-me.md").write_text("gone\n", encoding="utf-8")
            h1 = _commit_as(wiki, "Seed extra files")
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "topics/delete-me.md").unlink()
                _run_git(wiki, "mv", "topics/old.md", "topics/renamed.md")
                curr_snap = watch_memory.snapshot()
                self.assertEqual(
                    wiki_changes(prev_snap, curr_snap, h1, h1),
                    ["topics/delete-me.md", "topics/old.md", "topics/renamed.md"],
                )

    def test_reports_external_and_app_commits_while_filtering_maintainer(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            h0 = _init_wiki_repo(wiki)
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "areas").mkdir(exist_ok=True)
                (wiki / "areas/external.md").write_text("external note\n", encoding="utf-8")
                _commit_as(
                    wiki,
                    "External sync: update notes",
                    author_name="External Sync",
                    author_email="sync@example.com",
                    committer_name="External Sync",
                    committer_email="sync@example.com",
                )
                (wiki / "MEMORY.md").write_text("# Index v2\n", encoding="utf-8")
                _commit_as(wiki, "Audit threads and update MEMORY.md")
                (wiki / "topics/base.md").write_text("edited in app\n", encoding="utf-8")
                h3 = _commit_as(wiki, "agentix: write topics/base.md")
                curr_snap = watch_memory.snapshot()
                self.assertEqual(
                    wiki_changes(prev_snap, curr_snap, h0, h3),
                    ["areas/external.md", "topics/base.md"],
                )

    def test_rebase_and_merge_preserve_external_commits_and_filter_maintainer(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            _init_wiki_repo(wiki)
            _run_git(wiki, "checkout", "-b", "remote-sim")
            (wiki / "people").mkdir()
            (wiki / "people/alice.md").write_text("remote note\n", encoding="utf-8")
            _commit_as(
                wiki,
                "External sync: alice note",
                author_name="External Sync",
                author_email="sync@example.com",
                committer_name="External Sync",
                committer_email="sync@example.com",
            )
            _run_git(wiki, "checkout", "main")
            (wiki / "MEMORY.md").write_text("# Index local\n", encoding="utf-8")
            h_local = _commit_as(wiki, "Audit local changes")
            with mock.patch.object(watch_memory, "WIKI", wiki):
                snap_before_rebase = watch_memory.snapshot()
                _run_git(wiki, "rebase", "remote-sim")
                h_rebased = wiki_head(wiki)
                self.assertNotEqual(h_local, h_rebased)
                snap_after_rebase = watch_memory.snapshot()
                self.assertEqual(
                    wiki_changes(snap_before_rebase, snap_after_rebase, h_local, h_rebased),
                    ["people/alice.md"],
                )

                _run_git(wiki, "checkout", "remote-sim")
                (wiki / "people/bob.md").write_text("schedule\n", encoding="utf-8")
                _commit_as(
                    wiki,
                    "External sync: bob note",
                    author_name="External Sync",
                    author_email="sync@example.com",
                    committer_name="External Sync",
                    committer_email="sync@example.com",
                )
                _run_git(wiki, "checkout", "main")
                (wiki / "recent.md").write_text("maintainer note\n", encoding="utf-8")
                _commit_as(wiki, "Record recent note")
                _run_git(wiki, "merge", "--no-ff", "remote-sim", "-m", "Merge origin/main")
                h_merged = wiki_head(wiki)
                snap_after_merge = watch_memory.snapshot()
                self.assertEqual(
                    wiki_changes(snap_after_rebase, snap_after_merge, h_rebased, h_merged),
                    ["people/bob.md"],
                )

                # External merge commit must not leak maintainer commits while reporting
                # external branch commits and manual edits made inside the merge commit.
                _run_git(wiki, "checkout", "remote-sim")
                (wiki / "people/carol.md").write_text("external branch note\n", encoding="utf-8")
                _commit_as(
                    wiki,
                    "External sync: carol note",
                    author_name="External Sync",
                    author_email="sync@example.com",
                    committer_name="External Sync",
                    committer_email="sync@example.com",
                )
                _run_git(wiki, "checkout", "main")
                (wiki / "recent.md").write_text("maintainer note 2\n", encoding="utf-8")
                _commit_as(wiki, "Maintainer update recent.md")
                _run_git(wiki, "merge", "--no-ff", "--no-commit", "remote-sim")
                (wiki / "topics/merge-edit.md").write_text("resolved in merge\n", encoding="utf-8")
                _run_git(wiki, "add", "topics/merge-edit.md")
                _run_git(
                    wiki,
                    "commit",
                    "-m",
                    "Merge remote-sim via Web UI",
                    env={
                        "GIT_AUTHOR_NAME": "Web UI",
                        "GIT_AUTHOR_EMAIL": "noreply@example.com",
                        "GIT_COMMITTER_NAME": "Web UI",
                        "GIT_COMMITTER_EMAIL": "noreply@example.com",
                    },
                )
                h_ext_merge = wiki_head(wiki)
                snap_after_ext_merge = watch_memory.snapshot()
                self.assertEqual(
                    wiki_changes(snap_after_merge, snap_after_ext_merge, h_merged, h_ext_merge),
                    ["people/carol.md", "topics/merge-edit.md"],
                )

    def test_reverted_worker_edit_is_not_re_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            h0 = _init_wiki_repo(wiki)
            with mock.patch.object(watch_memory, "WIKI", wiki):
                (wiki / "topics/base.md").write_text("bad worker edit\n", encoding="utf-8")
                prev_snap = watch_memory.snapshot()
                _run_git(wiki, "checkout", "--", "topics/base.md")
                curr_snap = watch_memory.snapshot()
                self.assertEqual(wiki_changes(prev_snap, curr_snap, h0, h0), [])

    def test_worker_edit_after_maintainer_commit_on_same_file_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            h0 = _init_wiki_repo(wiki)
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "topics/base.md").write_text("maintainer v1\n", encoding="utf-8")
                h1 = _commit_as(wiki, "Audit topics/base.md")
                (wiki / "topics/base.md").write_text("worker v2\n", encoding="utf-8")
                curr_snap = watch_memory.snapshot()
                self.assertEqual(wiki_changes(prev_snap, curr_snap, h0, h1), ["topics/base.md"])

    def test_legacy_state_without_wiki_head_filters_maintainer_keeps_external(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            _init_wiki_repo(wiki)
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "MEMORY.md").write_text("# Index v2\n", encoding="utf-8")
                _commit_as(wiki, "Maintainer self commit")
                (wiki / "areas").mkdir()
                (wiki / "areas/external.md").write_text("from external\n", encoding="utf-8")
                h_now = _commit_as(
                    wiki,
                    "External sync: note",
                    author_name="External Sync",
                    author_email="sync@example.com",
                    committer_name="External Sync",
                    committer_email="sync@example.com",
                )
                (wiki / "topics/base.md").write_text("uncommitted worker edit\n", encoding="utf-8")
                curr_snap = watch_memory.snapshot()
                self.assertEqual(
                    wiki_changes(prev_snap, curr_snap, None, h_now),
                    ["areas/external.md", "topics/base.md"],
                )

    def test_non_git_and_unborn_repo_fall_back_to_snapshot_diff(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            (wiki / "MEMORY.md").write_text("# Plain dir\n", encoding="utf-8")
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev = watch_memory.snapshot()
                (wiki / "new.md").write_text("hello\n", encoding="utf-8")
                curr = watch_memory.snapshot()
                self.assertIsNone(wiki_head(wiki))
                self.assertEqual(wiki_changes(prev, curr), ["new.md"])

            _run_git(wiki, "init", "-b", "main")
            with mock.patch.object(watch_memory, "WIKI", wiki):
                self.assertIsNone(wiki_head(wiki))
                self.assertEqual(wiki_changes(prev, curr), ["new.md"])

    def test_reset_rollback_falls_back_to_snapshot_diff(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            h0 = _init_wiki_repo(wiki)
            (wiki / "topics/extra.md").write_text("extra\n", encoding="utf-8")
            h1 = _commit_as(wiki, "Add extra")
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                _run_git(wiki, "reset", "--hard", h0)
                curr_snap = watch_memory.snapshot()
                self.assertEqual(wiki_changes(prev_snap, curr_snap, h1, h0), ["topics/extra.md"])

    def test_tick_persists_wiki_head_and_suppresses_self_commit_notice(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wiki = root / "wiki"
            state_dir = root / "state"
            wiki.mkdir()
            state_dir.mkdir()
            h0 = _init_wiki_repo(wiki)
            delivered = []

            def fake_scan(state, now, quiet, preview):
                self.assertEqual(quiet, QUIET)
                if not state.get("pending"):
                    state["pending"] = {"alpha": {"count": SIZE, "last": now}}
                state["through"] = now
                return True

            with mock.patch.object(watch_memory, "WIKI", wiki), \
                 mock.patch.object(watch_memory, "STATE", state_dir), \
                 mock.patch.object(watch_memory, "BOARD", root / "board.json"), \
                 mock.patch.object(watch_memory, "scan", side_effect=fake_scan), \
                 mock.patch.object(watch_memory, "deliver", side_effect=lambda data: (delivered.append(data) or True)):
                (state_dir / "watch.json").write_text(json.dumps({
                    "wiki": watch_memory.snapshot(),
                    "wiki_head": h0,
                    "pending": {"alpha": {"count": SIZE, "last": 1000}},
                }), encoding="utf-8")

                (wiki / "MEMORY.md").write_text("# Updated by maintainer\n", encoding="utf-8")
                h1 = _commit_as(wiki, "Record alpha decision")
                watch_memory.tick()

                self.assertEqual(len(delivered), 1)
                self.assertNotIn("MEMORY.md", delivered[0]["text"])
                saved = json.loads((state_dir / "watch.json").read_text(encoding="utf-8"))
                self.assertEqual(saved["wiki_head"], h1)
                self.assertEqual(saved["pending"], {})

                (wiki / "topics/base.md").write_text("worker draft\n", encoding="utf-8")
                with mock.patch.object(watch_memory, "deliver", return_value=False):
                    watch_memory.tick()
                saved_busy = json.loads((state_dir / "watch.json").read_text(encoding="utf-8"))
                self.assertEqual(saved_busy["wiki_head"], h1)
                self.assertIn("alpha", saved_busy["pending"])

                watch_memory.tick()
                self.assertEqual(len(delivered), 2)
                self.assertIn("topics/base.md", delivered[1]["text"])
                self.assertNotIn("MEMORY.md", delivered[1]["text"])

    def test_unicode_and_spaces_and_deletions_in_commits_and_worktree(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            _init_wiki_repo(wiki)
            (wiki / "topics/café notes.md").write_text("v1\n", encoding="utf-8")
            (wiki / "topics/self-del.md").write_text("bye\n", encoding="utf-8")
            (wiki / "topics/ext-del.md").write_text("bye ext\n", encoding="utf-8")
            h1 = _commit_as(wiki, "Seed unicode and deletion fixtures")
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "topics/self-del.md").unlink()
                _commit_as(wiki, "Remove obsolete self-del.md")
                (wiki / "topics/ext-del.md").unlink()
                h2 = _commit_as(
                    wiki,
                    "External sync: drop ext-del.md",
                    author_name="External Sync",
                    author_email="sync@example.com",
                    committer_name="External Sync",
                    committer_email="sync@example.com",
                )
                (wiki / "topics/café notes.md").write_text("v2\n", encoding="utf-8")
                curr_snap = watch_memory.snapshot()
                self.assertEqual(
                    wiki_changes(prev_snap, curr_snap, h1, h2),
                    ["topics/café notes.md", "topics/ext-del.md"],
                )
                self.assertEqual(
                    wiki_changes(prev_snap, curr_snap, None, h2),
                    ["topics/café notes.md", "topics/ext-del.md"],
                )

    def test_unset_and_partial_local_identity_fail_safe_without_dropping_commits(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            with mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}):
                _run_git(wiki, "init", "-b", "main")
                (wiki / "MEMORY.md").write_text("# Index\n", encoding="utf-8")
                h0 = _commit_as(
                    wiki,
                    "Initial",
                    author_name="Someone",
                    author_email="someone@example.com",
                    committer_name="Someone",
                    committer_email="someone@example.com",
                )
                with mock.patch.object(watch_memory, "WIKI", wiki):
                    prev_snap = watch_memory.snapshot()
                    (wiki / "MEMORY.md").write_text("# Edited\n", encoding="utf-8")
                    h1 = _commit_as(
                        wiki,
                        "Unknown committer",
                        author_name="Someone",
                        author_email="someone@example.com",
                        committer_name="Someone",
                        committer_email="someone@example.com",
                    )
                    curr_snap = watch_memory.snapshot()
                    self.assertEqual(wiki_changes(prev_snap, curr_snap, h0, h1), ["MEMORY.md"])

                    _run_git(wiki, "config", "user.email", "ada@example.com")
                    (wiki / "MEMORY.md").write_text("# Edited remotely\n", encoding="utf-8")
                    h2 = _commit_as(
                        wiki,
                        "External commit with same email",
                        author_name="Bob",
                        author_email="ada@example.com",
                        committer_name="Bob",
                        committer_email="ada@example.com",
                    )
                    curr_snap2 = watch_memory.snapshot()
                    self.assertEqual(wiki_changes(curr_snap, curr_snap2, h1, h2), ["MEMORY.md"])

    def test_gpg_signed_commit_with_show_signature_and_diff_tree_failure_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            h0 = _init_wiki_repo(wiki)
            _run_git(wiki, "config", "log.showSignature", "true")
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "topics/signed.md").write_text("signed external edit\n", encoding="utf-8")
                _run_git(wiki, "add", "topics/signed.md")
                tree = _run_git(wiki, "write-tree")
                raw_commit = (
                    f"tree {tree}\n"
                    f"parent {h0}\n"
                    "author Bob <bob@example.com> 1798370000 +0000\n"
                    "committer Web UI <noreply@example.com> 1798370000 +0000\n"
                    "gpgsig -----BEGIN PGP SIGNATURE-----\n"
                    " \n"
                    " iQIzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n"
                    " -----END PGP SIGNATURE-----\n"
                    "\n"
                    "Update topics/signed.md via Web UI\n"
                )
                signed_sha = subprocess.run(
                    ["git", "hash-object", "-t", "commit", "-w", "--stdin"],
                    cwd=wiki,
                    input=raw_commit,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.strip()
                _run_git(wiki, "update-ref", "HEAD", signed_sha)
                curr_snap = watch_memory.snapshot()
                self.assertEqual(wiki_changes(prev_snap, curr_snap, h0, signed_sha), ["topics/signed.md"])

                real_git = watch_memory._git

                def fail_diff_tree(w, *args):
                    if args and args[0] == "diff-tree":
                        return subprocess.CompletedProcess(["git", *args], 128, "", "fatal: bad object")
                    return real_git(w, *args)

                with mock.patch.object(watch_memory, "_git", side_effect=fail_diff_tree):
                    self.assertEqual(wiki_changes(prev_snap, curr_snap, h0, signed_sha), ["topics/signed.md"])

    def test_git_timeout_and_oserror_fall_back_gracefully(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            h0 = _init_wiki_repo(wiki)
            with mock.patch.object(watch_memory, "WIKI", wiki):
                prev_snap = watch_memory.snapshot()
                (wiki / "topics/base.md").write_text("edited\n", encoding="utf-8")
                curr_snap = watch_memory.snapshot()
                for exc in (subprocess.TimeoutExpired(["git"], 30), OSError("git missing")):
                    with mock.patch.object(watch_memory, "_git", side_effect=exc):
                        self.assertIsNone(wiki_head(wiki))
                        self.assertEqual(wiki_changes(prev_snap, curr_snap, h0, h0), ["topics/base.md"])


if __name__ == "__main__":
    unittest.main()
