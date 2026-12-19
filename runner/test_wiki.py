"""Local CLI migration and the App's actual /v1/memory routes, with a disposable Git origin."""
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

import codex_engine
import runner
import shared
import test_runner
import wiki


class GitWikiTest(test_runner._SwarmdHTTPTestBase):
    def setUp(self):
        super().setUp()
        self.home = Path(self.root) / "house"
        self.home.mkdir()
        self.db = self.home / "personal-wiki"
        self.remote = Path(self.root) / "origin"
        self.remote.mkdir()
        self.env = {**os.environ, "HOME": str(self.home), "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "Test", "GIT_COMMITTER_NAME": "Test",
                    "GIT_AUTHOR_EMAIL": "test@example.org", "GIT_COMMITTER_EMAIL": "test@example.org"}
        env = mock.patch.dict(os.environ, self.env)
        env.start()
        self.addCleanup(env.stop)
        home = mock.patch.object(runner, "HOME", str(self.home))
        home.start()
        self.addCleanup(home.stop)
        self.git(self.remote, "init", "-b", "main")
        for name in wiki.RESIDENT[:3]:
            (self.remote / name).write_text(f"# {name}\n- GREEN-{name}\n- gpu-notes/private.md\n")
        self.git(self.remote, "add", ".")
        self.git(self.remote, "commit", "-m", "initial")
        self.base = self.git(self.remote, "rev-parse", "HEAD")
        self.cmd = [sys.executable, str(Path(wiki.__file__).resolve()), "--origin", str(self.remote)]

    def git(self, cwd, *args):
        return subprocess.check_output(["git", *args], cwd=cwd, text=True, env=self.env).strip()

    def setup_cli(self):
        subprocess.run(self.cmd + ["--cold"], env=self.env, check=True)

    def call(self, method, endpoint, body=None, expect=200):
        status, _, data = self.request(method, "/v1/memory/" + endpoint, body)
        self.assertEqual(status, expect, data[:250])
        return json.loads(data)

    def test_migrate_mount_refresh_without_overwrite(self):
        self.db.mkdir()
        (self.db / "old.md").write_text("original")
        self.db.chmod(0o555)
        self.assertNotEqual(subprocess.run(self.cmd, capture_output=True).returncode, 0)
        self.setup_cli()
        saved = self.home / ".personal-wiki-mirror-backup"
        self.assertEqual((saved / "old.md").read_text(), "original")
        saved.chmod(0o755)
        for name in wiki.RESIDENT:
            self.assertTrue((self.db / name).read_text().startswith("---\ntrigger: always_on\n"))
        (self.db / "recent.md").write_text("NEW-CHANGE\n- gpu-notes/private.md\n")
        (self.db / "profile.md").write_text("PENDING\n")
        subprocess.run(self.cmd, check=True)
        self.assertEqual((self.db / "profile.md").read_text(), "PENDING\n")
        self.assertEqual(len(list((self.home / ".codex/rules").glob("wiki-*.md"))), 4)
        for engine in ("agy", "claude", "codex"):
            if engine == "codex":
                prompt = codex_engine.codex_system_prompt(str(self.home))
            else:
                prompt = wiki.session_context(self.home, engine)
            text = json.dumps(prompt)
            self.assertEqual(text.count("Wiki background:"), 4)
            self.assertEqual(text.count("PENDING"), 1)
            self.assertEqual(text.count("NEW-CHANGE"), 1)
            has_filter = (wiki.INFRA / "plugins/memory/skills/memory/scripts/claude_filter.py").exists()
            self.assertEqual("gpu-notes" in text, not (has_filter and engine == "claude"))
        local_wt = Path(wiki.__file__).parent / "worktrees.py"
        inventory = local_wt if local_wt.exists() else Path(wiki.__file__).parent.parent / "runtime/worktrees.py"
        row, = json.loads(subprocess.check_output([sys.executable, str(inventory)]))
        self.assertTrue(row["dirty"])
        self.assertFalse(row["has_unpushed"])
        self.git(self.db, "add", ".")
        self.git(self.db, "commit", "-m", "pending")
        row, = json.loads(subprocess.check_output([sys.executable, str(inventory)]))
        self.assertFalse(row["dirty"])
        self.assertTrue(row["has_unpushed"])

    def test_large_context_no_duplicates(self):
        self.setup_cli()
        large = "start" + "中文🌿" * 18000 + "end"
        (self.db / "profile.md").write_text(large)
        (self.home / ".codex/rules/alias.md").symlink_to(self.db / "profile.md")
        for payload in (wiki.session_context(self.home, "agy"), wiki.session_context(self.home, "claude"),
                        codex_engine.codex_system_prompt(str(self.home))):
            self.assertEqual(json.dumps(payload, ensure_ascii=False).count(large), 1)

    def test_memory_rules_seeded_once_and_mounted_for_every_engine(self):
        self.setup_cli()
        rules = self.home / wiki.RULES
        source = Path(wiki.__file__).resolve().parent.parent / "home" / wiki.RULES
        expected = wiki.render.render(source.read_text(), getattr(shared.personal, "PERSON", None))
        self.assertEqual(rules.read_text(), expected)
        self.assertTrue(rules.read_text().startswith("---\ntrigger: always_on\n---\n"))
        rules.write_text("---\ntrigger: always_on\n---\n\nEDITED-RULES\n")
        subprocess.run(self.cmd, check=True)
        self.assertIn("EDITED-RULES", rules.read_text())
        for mount in [".gemini/config/plugins/%s-agentix/rules/MEMORY-RULES.md" % shared.MARKETPLACE, ".codex/rules/memory-rules.md",
                      ".claude/rules/memory-rules.md"]:
            self.assertEqual((self.home / mount).resolve(), rules.resolve())
        prompt = codex_engine.codex_system_prompt(str(self.home))
        self.assertEqual(json.dumps(prompt).count("EDITED-RULES"), 1)
        with mock.patch.object(runner, "CLAUDE_RULES_DIR", str(self.home / ".claude/rules")), \
                mock.patch.object(runner, "CODEX_RULES_DIR", str(self.home / ".codex/rules")):
            items = [it for it in runner._scan_ground_truth_rules() if it["_abs"] == str(rules.resolve())]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["key"], "file:" + wiki.RULES)
        self.assertTrue({"claude", "codex"} <= set(items[0]["engines"]))

    def test_timeline_stands_alone(self):
        # The day strip runs from the runner's own folder (timeline-core.ts), as in the public export, which has no
        # apps/memory; a Wiki without commits yet has an empty timeline.
        empty = Path(self.home) / "empty-wiki"
        empty.mkdir()
        self.git(empty, "init", "-q")
        with mock.patch.object(wiki, "INFRA", Path("/nonexistent")):
            self.assertEqual(wiki.api(empty, "timeline", None, "days=7"), {"days": [], "items": [], "born": {}, "pending": 0})
            self.assertEqual(wiki.api(empty, "status"), {"mode": "git", "head": "", "dirty": False, "runner": None})
            (empty / "note.md").write_text("- first\n")
            self.git(empty, "add", "note.md")
            self.git(empty, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first")
            self.assertIn("note.md", wiki.api(empty, "timeline", None, "days=7")["born"])

    def test_app_edit_and_delete(self):
        self.setup_cli()
        path = "topics/中文 note.md"
        (self.db / "other.md").write_text("unrelated")
        self.git(self.db, "add", "other.md")
        body = dict(path=path, content="- new", if_version="new")
        new = self.call("POST", "write", body)["file"]
        self.assertEqual(new["content"], "- new\n")
        self.assertEqual(self.git(self.db, "diff", "--cached", "--name-only"), "other.md")
        self.call("POST", "write", body, 409)
        self.assertIn(new, self.call("GET", "files")["files"])
        self.assertEqual(new["sha"], self.git(self.db, "hash-object", path))
        self.assertEqual(self.git(self.db, "log", "-1", "--format=%s"), "agentix: write " + path)
        self.assertIn(path, self.call("GET", "timeline")["born"])
        edited = self.call("POST", "write", dict(path=path, content="- next", if_version=new["sha"]))["file"]
        self.call("POST", "write", dict(path=path, if_version=new["sha"], content=None), 409)
        self.assertIsNone(self.call("POST", "write", dict(path=path, if_version=edited["sha"], content=None))["file"])
        self.assertFalse((self.db / path).exists())
        self.assertEqual(self.git(self.remote, "rev-parse", "HEAD"), self.base)

    def test_protect_files(self):
        self.setup_cli()
        (self.db / "link").symlink_to(self.remote, target_is_directory=True)
        for name in ("../outside.md", "/tmp/absolute.md", "link/escape.md", ".git/config.md", "file.py"):
            self.call("POST", "write", dict(path=name, if_version="new", content="x"), 400)
        self.assertEqual(self.git(self.db, "rev-parse", "HEAD"), self.base)
        self.assertFalse((self.remote / "escape.md").exists())
        self.assertEqual(self.call("GET", "status")["mode"], "git")
        self.call("POST", "dream", {}, 400)

    def test_session_wiki_prefix_frozen_across_load_and_resume(self):
        self.setup_cli()
        state_dir = Path(self.root) / "snap-state"
        (self.db / "recent.md").write_text("---\ntrigger: always_on\n---\n\nRECENT-V1\n")

        # Pin v1 for all three engines on session creation.
        for eng, sid in (("agy", "s-agy-1"), ("claude", "s-claude-1"), ("codex", "s-codex-1")):
            live = wiki.resident_files(self.home, eng)
            wiki.pin_session_resident(state_dir, sid, eng, live)

        # Mutate resident Wiki on disk (simulating daily Dream / memory-maintainer update).
        (self.db / "recent.md").write_text("---\ntrigger: always_on\n---\n\nRECENT-V2\n")
        (self.db / "MEMORY.md").write_text("---\ntrigger: always_on\n---\n\nMEMORY-V2\n")

        # Existing sessions MUST keep exact v1 prefix on session/load and session/resume.
        agy_reload = json.dumps(wiki.session_context(self.home, "agy", session_id="s-agy-1", state_dir=state_dir))
        self.assertIn("RECENT-V1", agy_reload)
        self.assertNotIn("RECENT-V2", agy_reload)
        self.assertNotIn("MEMORY-V2", agy_reload)

        claude_resume = json.dumps(wiki.session_context(self.home, "claude", session_id="s-claude-1", state_dir=state_dir))
        self.assertIn("RECENT-V1", claude_resume)
        self.assertNotIn("RECENT-V2", claude_resume)

        codex_pinned = wiki.load_session_resident(self.home, "codex", "s-codex-1", state_dir=state_dir)
        codex_prompt = json.dumps(codex_engine.codex_system_prompt(str(self.home), resident=codex_pinned))
        self.assertIn("RECENT-V1", codex_prompt)
        self.assertNotIn("RECENT-V2", codex_prompt)
        self.assertNotIn("MEMORY-V2", codex_prompt)

        # Brand-new sessions (including after Recycle) MUST receive v2.
        agy_new = json.dumps(wiki.session_context(self.home, "agy"))
        self.assertIn("RECENT-V2", agy_new)
        self.assertIn("MEMORY-V2", agy_new)
        self.assertNotIn("RECENT-V1", agy_new)

        # Legacy session without a prior snapshot falls back to live v2 and pins it for subsequent reloads.
        legacy_first = json.dumps(wiki.session_context(self.home, "agy", session_id="s-legacy", state_dir=state_dir))
        self.assertIn("RECENT-V2", legacy_first)
        (self.db / "recent.md").write_text("---\ntrigger: always_on\n---\n\nRECENT-V3\n")
        legacy_second = json.dumps(wiki.session_context(self.home, "agy", session_id="s-legacy", state_dir=state_dir))
        self.assertIn("RECENT-V2", legacy_second)
        self.assertNotIn("RECENT-V3", legacy_second)

    def test_acp_call_freezes_wiki_on_load_and_keeps_claude_native_snapshot(self):
        self.setup_cli()
        state_dir = Path(self.root) / "acp-state"
        (self.db / "recent.md").write_text("---\ntrigger: always_on\n---\n\nWIKI-V1\n")

        def make_fake_acp(kind, next_ids):
            acp = object.__new__(runner.Acp)
            acp.kind = kind
            acp.account = kind
            acp.agy_append = True
            acp.lock = runner.threading.Lock()
            acp.next_id = 0
            acp.pending = {}
            acp.active_prompts = {}
            acp.ready = runner.threading.Event()
            acp.ready.set()
            acp.handing_off = lambda: False
            sent = []

            def fake_send(payload):
                sent.append(payload)
                rid = payload["id"]
                method = payload["method"]
                res = {"sessionId": next_ids.pop(0)} if method == "session/new" else {}
                slot = acp.pending[rid]
                slot[1] = {"jsonrpc": "2.0", "id": rid, "result": res}
                slot[0].set()

            acp._send = fake_send
            return acp, sent

        with mock.patch.object(runner, "STATE", str(state_dir)), \
                mock.patch.object(runner, "claude_gateway", return_value=False), \
                mock.patch.object(runner, "claude_account_find", return_value=None):
            # 1. Antigravity: session/new pins V1; after Wiki edit to V2, session/load sends V1, new session/new sends V2.
            agy, agy_sent = make_fake_acp("agy", ["agy-s1", "agy-s2"])
            acp_res = agy.call("session/new", {"cwd": str(self.home), "mcpServers": []})
            self.assertEqual(acp_res["sessionId"], "agy-s1")
            self.assertIn("WIKI-V1", json.dumps(agy_sent[-1]["params"]))

            (self.db / "recent.md").write_text("---\ntrigger: always_on\n---\n\nWIKI-V2\n")
            agy.call("session/load", {"sessionId": "agy-s1", "cwd": str(self.home), "mcpServers": []})
            load_text = json.dumps(agy_sent[-1]["params"])
            self.assertIn("WIKI-V1", load_text)
            self.assertNotIn("WIKI-V2", load_text)

            acp_res2 = agy.call("session/new", {"cwd": str(self.home), "mcpServers": []})
            self.assertEqual(acp_res2["sessionId"], "agy-s2")
            self.assertIn("WIKI-V2", json.dumps(agy_sent[-1]["params"]))

            # 2. Claude: session/new pins V2; after edit to V3, session/resume sends V2 and does NOT disable native snapshot.
            claude, claude_sent = make_fake_acp("claude", ["cl-s1"])
            claude.call("session/new", {"cwd": str(self.home), "mcpServers": [], "_meta": {"claudeCode": {"options": {"extraArgs": {}}}}})
            self.assertIn("WIKI-V2", json.dumps(claude_sent[-1]["params"]))

            (self.db / "recent.md").write_text("---\ntrigger: always_on\n---\n\nWIKI-V3\n")
            resume_params = {"sessionId": "cl-s1", "cwd": str(self.home), "mcpServers": [], "_meta": {"claudeCode": {"options": {"extraArgs": {}}}}}
            claude.call("session/resume", resume_params)
            sent_params = claude_sent[-1]["params"]
            self.assertIn("WIKI-V2", json.dumps(sent_params))
            self.assertNotIn("WIKI-V3", json.dumps(sent_params))
            self.assertNotIn("system-prompt-snapshot", sent_params["_meta"]["claudeCode"]["options"]["extraArgs"])


if __name__ == "__main__":
    unittest.main()
