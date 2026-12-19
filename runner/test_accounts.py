"""Tests for the unified multi-engine, multi-account registry and environment hygiene."""

import json
import os
import tempfile
import unittest
from unittest import mock

import accounts
import agyaccount
import runner


class AccountsRegistryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = os.path.join(self.tmp.name, "home")
        os.makedirs(self.home, exist_ok=True)
        self.unified = os.path.join(self.tmp.name, "accounts.json")
        self.legacy_agy = os.path.join(self.tmp.name, "agy-accounts.json")
        self.legacy_claude = os.path.join(self.tmp.name, "claude-accounts.json")

    def _write(self, path, data):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)

    def test_loads_unified_accounts_json(self):
        self._write(self.unified, [
            {
                "id": "agy:alice",
                "engine": "antigravity",
                "slot": "antigravity",
                "label": "Antigravity 1",
                "email": "alice@example.com",
                "default": True,
                "auth": {"kind": "agy-oauth-home", "home": "~/.agy-accounts/alice"},
            },
            {
                "id": "agy:bob",
                "engine": "antigravity",
                "slot": "antigravity-2",
                "label": "Antigravity 2",
                "email": "bob@example.com",
                "auth": {"kind": "agy-oauth-home", "home": "~/.agy-accounts/bob"},
            },
            {
                "id": "claude:carol",
                "engine": "claude-code",
                "slot": "claude-code",
                "label": "Claude 1",
                "ui_name": "Claude Code 1",
                "email": "carol@example.com",
                "default": True,
                "auth": {"kind": "claude-oauth-dir", "dir": "~/.claude-accounts/carol"},
            },
            {
                "id": "claude:bob",
                "engine": "claude-code",
                "slot": "claude-code-2",
                "label": "Claude 2",
                "ui_name": "Claude Code 2",
                "email": "bob@example.com",
                "auth": {"kind": "claude-oauth-dir", "dir": "~/.claude-accounts/bob"},
            },
        ])
        loaded = accounts.load_accounts(
            accounts_file=self.unified,
            legacy_agy_file=self.legacy_agy,
            legacy_claude_file=self.legacy_claude,
            home=self.home,
        )
        self.assertEqual([a["id"] for a in loaded],
                         ["agy:alice", "agy:bob", "claude:carol", "claude:bob"])
        self.assertEqual(loaded[0]["auth"]["home"], os.path.join(self.home, ".agy-accounts/alice"))
        self.assertEqual(loaded[2]["auth"]["dir"], os.path.join(self.home, ".claude-accounts/carol"))
        self.assertEqual(loaded[2]["ui_name"], "Claude Code 1")
        self.assertEqual(loaded[2]["label"], "Claude 1")

    def test_gateway_account_keeps_its_route_and_no_login(self):
        norm = accounts.normalize_entry({
            "id": "claude:gw-glm", "engine": "claude-code", "slot": "claude-glm", "ui_name": "GLM 5.3",
            "auth": {"kind": "anthropic-gateway", "base_url": "https://gw.test", "key_env": "K", "model": "gateway/glm-5.3",
                     "context": "1000000"}})
        self.assertEqual(norm["auth"], {"kind": "anthropic-gateway", "base_url": "https://gw.test", "key_env": "K",
                                        "model": "gateway/glm-5.3", "context": 1000000})
        legacy = accounts.to_legacy_claude(norm)
        self.assertEqual(legacy["id"], "claude-glm")
        self.assertIsNone(legacy["dir"])
        self.assertEqual(legacy["gateway"]["model"], "gateway/glm-5.3")

    def test_merges_legacy_files_when_unified_absent(self):
        self._write(self.legacy_agy, [
            {"id": "antigravity", "name": "Antigravity 1", "usage_name": "Antigravity 1", "email": "alice@example.com"},
            {"id": "antigravity-2", "name": "Antigravity 2", "usage_name": "Antigravity 2",
             "email": "bob@example.com", "home": "~/.agy-accounts/bob"},
        ])
        self._write(self.legacy_claude, [
            {"id": "claude-code", "name": "Claude Code 1", "usage_name": "Claude 1",
             "email": "carol@example.com", "dir": "~/.claude-accounts/carol"},
            {"id": "claude-code-2", "name": "Claude Code 2", "usage_name": "Claude 2",
             "email": "bob@example.com", "dir": "~/.claude-accounts/bob"},
        ])
        loaded = accounts.load_accounts(
            accounts_file=self.unified,
            legacy_agy_file=self.legacy_agy,
            legacy_claude_file=self.legacy_claude,
            home=self.home,
        )
        self.assertEqual([a["id"] for a in loaded],
                         ["agy:alice", "agy:bob", "claude:carol", "claude:bob"])
        self.assertEqual([a["slot"] for a in loaded],
                         ["antigravity", "antigravity-2", "claude-code", "claude-code-2"])

    def test_resolve_is_strict_and_rejects_ambiguity(self):
        self._write(self.legacy_agy, [
            {"id": "antigravity", "name": "Antigravity 1", "email": "alice@example.com"},
            {"id": "antigravity-2", "name": "Antigravity 2", "email": "bob@example.com", "home": "~/.agy-accounts/bob"},
        ])
        self._write(self.legacy_claude, [
            {"id": "claude-code", "name": "Claude Code 1", "email": "carol@example.com", "dir": "~/.claude-accounts/carol"},
            {"id": "claude-code-2", "name": "Claude Code 2", "email": "bob@example.com", "dir": "~/.claude-accounts/bob"},
        ])
        loaded = accounts.load_accounts(
            accounts_file=self.unified,
            legacy_agy_file=self.legacy_agy,
            legacy_claude_file=self.legacy_claude,
            home=self.home,
        )
        self.assertEqual(accounts.resolve("agy:bob", accounts_list=loaded)["slot"], "antigravity-2")
        self.assertEqual(accounts.resolve("antigravity-2", accounts_list=loaded)["id"], "agy:bob")
        self.assertEqual(accounts.resolve("claude-code-2", accounts_list=loaded)["id"], "claude:bob")
        self.assertEqual(accounts.resolve("alice", accounts_list=loaded)["id"], "agy:alice")
        self.assertEqual(accounts.resolve("carol@example.com", accounts_list=loaded)["id"], "claude:carol")
        self.assertEqual(accounts.resolve("bob", engine="agy", accounts_list=loaded)["id"], "agy:bob")
        self.assertEqual(accounts.resolve("bob", engine="claude", accounts_list=loaded)["id"], "claude:bob")

        with self.assertRaises(accounts.AmbiguousAccountError):
            accounts.resolve("bob", accounts_list=loaded)
        with self.assertRaises(accounts.AmbiguousAccountError):
            accounts.resolve("bob@example.com", accounts_list=loaded)
        with self.assertRaises(accounts.AccountNotFoundError):
            accounts.resolve("", accounts_list=loaded)
        with self.assertRaises(accounts.AccountNotFoundError):
            accounts.resolve("nonexistent", accounts_list=loaded)

    def test_single_account_fallback_when_no_files_exist(self):
        loaded = accounts.load_accounts(
            accounts_file=self.unified,
            legacy_agy_file=self.legacy_agy,
            legacy_claude_file=self.legacy_claude,
            home=self.home,
        )
        self.assertEqual({a["engine"] for a in loaded}, {"antigravity", "claude-code"})
        self.assertTrue(all(a["default"] for a in loaded))

    def test_codex_signed_in_on_its_own_is_an_account(self):
        """A new machine with only `codex login` done offers Codex; one that only has the binary does not."""
        load = lambda: accounts.load_accounts(accounts_file=self.unified, legacy_agy_file=self.legacy_agy,  # noqa: E731
                                              legacy_claude_file=self.legacy_claude, home=self.home)
        self.assertNotIn("codex", {a["engine"] for a in load()})
        os.makedirs(os.path.join(self.home, ".codex"))
        self._write(os.path.join(self.home, ".codex", "auth.json"), {"OPENAI_API_KEY": "x"})
        codex = [a for a in load() if a["engine"] == "codex"]
        self.assertEqual([(a["id"], a["slot"], a["default"]) for a in codex], [("codex:default", "codex", True)])
        legacy = accounts.to_legacy_codex(codex[0])
        self.assertEqual((legacy["id"], legacy["dir"]), ("codex", None))
        # A configured Codex account replaces it.
        self._write(self.unified, [{"id": "codex:work", "engine": "codex", "slot": "codex-2",
                                    "auth": {"kind": "codex-oauth-dir", "dir": "~/.codex-accounts/work"}}])
        self.assertEqual([a["id"] for a in load() if a["engine"] == "codex"], ["codex:work"])


class EnvHygieneTest(unittest.TestCase):
    def test_scrub_engine_env_removes_all_leaked_session_and_account_vars(self):
        dirty = {
            "PATH": "/usr/bin",
            "TZ": "Asia/Taipei",
            "HTTPS_PROXY": "http://127.0.0.1:7890",
            "AGENTIX_INSTANCE": "default",
            "OP_SERVICE_ACCOUNT_TOKEN": "tok",
            "ANTIGRAVITY_CONVERSATION_ID": "abc",
            "ANTIGRAVITY_APP_DATA_DIR": "/home/ada/.gemini/antigravity-cli",
            "ANTIGRAVITY_LS_ADDRESS": "localhost:1234",
            "CLAUDECODE": "1",
            "CLAUDE_CODE_SESSION_ID": "xyz",
            "CLAUDE_CODE_OAUTH_TOKEN": "secret",
            "CLAUDE_SECURESTORAGE_CONFIG_DIR": "/home/ada/.claude-accounts/carol",
            "CLAUDE_AGENT_SDK_VERSION": "0.3.331",
            "CLAUDE_PID": "12345",
            "CLAUDE_EFFORT": "high",
            "MEMORY_SIDECAR": "1",
            "AGENTIX_HEADLESS": "1",
        }
        clean = accounts.scrub_engine_env(dirty)
        self.assertEqual(clean, {
            "PATH": "/usr/bin",
            "TZ": "Asia/Taipei",
            "HTTPS_PROXY": "http://127.0.0.1:7890",
            "AGENTIX_INSTANCE": "default",
            "OP_SERVICE_ACCOUNT_TOKEN": "tok",
        })

    def test_agyaccount_env_scrubs_leaked_claude_vars(self):
        dirty = {
            "PATH": "/usr/bin",
            "CLAUDECODE": "1",
            "CLAUDE_SECURESTORAGE_CONFIG_DIR": "/home/ada/.claude-accounts/carol",
            "CLAUDE_CODE_SESSION_ID": "sid-1",
            "ANTIGRAVITY_CONVERSATION_ID": "conv-1",
        }
        acc = {"id": "antigravity", "home": None}
        out = agyaccount.env(acc, base=dirty)
        self.assertNotIn("CLAUDECODE", out)
        self.assertNotIn("CLAUDE_SECURESTORAGE_CONFIG_DIR", out)
        self.assertNotIn("CLAUDE_CODE_SESSION_ID", out)
        self.assertNotIn("ANTIGRAVITY_CONVERSATION_ID", out)
        self.assertEqual(out["PATH"], "/usr/bin")

    def test_claude_env_scrubs_leaked_antigravity_vars(self):
        with mock.patch.dict(runner.CLAUDE_ENV, {
            "ANTIGRAVITY_CONVERSATION_ID": "conv-1",
            "CLAUDE_CODE_SESSION_ID": "sid-old",
            "CLAUDE_SECURESTORAGE_CONFIG_DIR": "/wrong/dir",
        }):
            out = runner.claude_env({"id": "claude-code-2", "dir": "/right/dir"})
        self.assertNotIn("ANTIGRAVITY_CONVERSATION_ID", out)
        self.assertNotIn("CLAUDE_CODE_SESSION_ID", out)
        self.assertEqual(out["CLAUDE_SECURESTORAGE_CONFIG_DIR"], "/right/dir")
        self.assertEqual(out["CLAUDE_CODE_DISABLE_AUTO_MEMORY"], "1")

    def test_claude_pool_rejects_unconfigured_slot(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = os.path.join(tmp, "claude-accounts.json")
            with open(cfg, "w", encoding="utf-8") as f:
                json.dump([{"id": "claude-code", "email": "one@example.com"}], f)
            old = runner.CLAUDE_ACCOUNTS_FILE
            runner.CLAUDE_ACCOUNTS_FILE = cfg
            try:
                self.assertIsNone(runner.claude_account_find("claude-code-99"))
                with self.assertRaises(runner.AcpError):
                    runner.CLAUDE.get("claude-code-99")
            finally:
                runner.CLAUDE_ACCOUNTS_FILE = old


    def test_real_home_unwraps_agy_shim_but_respects_synthetic_home(self):
        import pwd
        pw_dir = pwd.getpwuid(os.getuid()).pw_dir
        with mock.patch.dict(os.environ, {"HOME": os.path.join(pw_dir, ".agy-accounts", "bob")}):
            self.assertEqual(accounts.real_home(), pw_dir)
        with mock.patch.dict(os.environ, {"HOME": "/tmp/custom-test-home"}):
            self.assertEqual(accounts.real_home(), "/tmp/custom-test-home")

    def test_agy_wrong_account_detects_symmetric_home_migration(self):
        with tempfile.TemporaryDirectory() as tmp:
            shim = os.path.join(tmp, ".agy-accounts", "alice")
            cfg = os.path.join(tmp, "agy-accounts.json")
            with open(cfg, "w", encoding="utf-8") as f:
                json.dump([{"id": "antigravity", "email": "alice@example.com", "home": shim}], f)
            old = agyaccount.ACCOUNTS_FILE
            agyaccount.ACCOUNTS_FILE = cfg
            try:
                acp = runner.Acp(lambda *a: None, lambda *a: None, cwd=tmp, kind="agy", account="antigravity")
                acp.ready.set()
                acp.account_home = "/home/ada"
                self.assertTrue(acp.wrong_account())
                acp.account_home = shim
                self.assertFalse(acp.wrong_account())
            finally:
                agyaccount.ACCOUNTS_FILE = old

    def test_load_accounts_caches_by_file_stat_and_invalidates_on_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            af = os.path.join(tmp, "accounts.json")
            with open(af, "w", encoding="utf-8") as f:
                json.dump([{"id": "agy:a", "engine": "antigravity", "slot": "antigravity", "email": "a@example.com"}], f)
            with mock.patch.object(accounts, "_read_json", wraps=accounts._read_json) as spy:
                first = accounts.load_accounts(accounts_file=af, home=tmp)
                second = accounts.load_accounts(accounts_file=af, home=tmp)
                self.assertEqual(spy.call_count, 1)
                self.assertEqual(first[0]["email"], "a@example.com")
                self.assertEqual(second[0]["email"], "a@example.com")
                # Mutating returned dict does not corrupt cache
                first[0]["email"] = "mutated"
                self.assertEqual(accounts.load_accounts(accounts_file=af, home=tmp)[0]["email"], "a@example.com")
                # Updating the file on disk invalidates cache immediately
                with open(af, "w", encoding="utf-8") as f:
                    json.dump([{"id": "agy:b", "engine": "antigravity", "slot": "antigravity", "email": "b-updated@example.com"}], f)
                third = accounts.load_accounts(accounts_file=af, home=tmp)
                self.assertEqual(spy.call_count, 2)
                self.assertEqual(third[0]["email"], "b-updated@example.com")


if __name__ == "__main__":
    unittest.main()
