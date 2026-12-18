"""Antigravity accounts: the HOME shim an extra Google login runs in, and the runner plumbing per account."""

import json
import os
import tempfile
import unittest
from unittest.mock import patch

import agyaccount
import runner


class ShimTest(unittest.TestCase):
    """What the shim shares with the real home and what each account keeps to itself."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.real = os.path.join(self.tmp.name, "home")
        # A real home as the container has it: agy's data, the shared config, dotfiles and work directories.
        for rel in (".gemini/antigravity-cli/conversations", ".gemini/antigravity-cli/brain/abc",
                    ".gemini/antigravity-cli/log", ".gemini/config/plugins", ".config/antigravity",
                    ".config/op", "workspace", "artifacts", "projects/infra"):
            os.makedirs(os.path.join(self.real, rel), exist_ok=True)
        for rel, text in ((".gemini/antigravity-cli/antigravity-oauth-token", "account one"),
                          (".gemini/antigravity-cli/conversation_summaries.db", "db"),
                          (".gemini/antigravity-cli/settings.json", "{}"),
                          (".gemini/AGENTS.md", "gemini rules"),
                          (".config/antigravity/credential-user-scope", "scope-one"),
                          ("AGENTS.md", "home rules"), (".env", "KEY=1")):
            with open(os.path.join(self.real, rel), "w") as f:
                f.write(text)
        self.shim = os.path.join(self.tmp.name, "shim")
        self.acc = {"id": "antigravity-2", "name": "Antigravity 2", "usage_name": "Antigravity 2",
                    "email": "two@example.com", "home": self.shim}

    def build(self):
        agyaccount.ensure(self.acc, real=self.real)

    def test_shares_everything_but_the_login(self):
        self.build()
        shared = [("AGENTS.md", "home rules"), (".env", "KEY=1"), (".gemini/AGENTS.md", "gemini rules"),
                  (".gemini/antigravity-cli/settings.json", "{}"),
                  (".gemini/antigravity-cli/conversation_summaries.db", "db")]
        for rel, text in shared:
            path = os.path.join(self.shim, rel)
            with open(path) as f:
                self.assertEqual(f.read(), text, rel)
            # Shared through a symlink, so a write on either side is the same file.
            real = os.path.join(self.real, rel.split("/")[0])
            self.assertTrue(os.path.realpath(path).startswith(os.path.realpath(real)), rel)
        for rel in (".gemini/config", ".gemini/antigravity-cli/conversations",
                    ".gemini/antigravity-cli/brain", "workspace", "artifacts", "projects"):
            self.assertEqual(os.path.realpath(os.path.join(self.shim, rel)),
                             os.path.realpath(os.path.join(self.real, rel)), rel)

    def test_op_config_dir_is_private_and_replaces_legacy_symlink(self):
        """1Password CLI rejects a symlinked ~/.config/op; ensure() makes it a real 0700 directory."""
        op_dir = os.path.join(self.shim, ".config", "op")
        os.makedirs(os.path.dirname(op_dir), exist_ok=True)
        os.symlink(os.path.join(self.real, ".config", "op"), op_dir)
        self.assertTrue(os.path.islink(op_dir))
        self.build()
        self.assertTrue(os.path.isdir(op_dir))
        self.assertFalse(os.path.islink(op_dir))
        self.assertEqual(os.stat(op_dir).st_mode & 0o777, 0o700)

    def test_login_and_scratch_are_the_accounts_own(self):
        self.build()
        token = os.path.join(self.shim, ".gemini", "antigravity-cli", "antigravity-oauth-token")
        scope = os.path.join(self.shim, ".config", "antigravity", "credential-user-scope")
        self.assertFalse(os.path.lexists(token), "the second account starts with no login of its own")
        self.assertFalse(os.path.islink(os.path.join(self.shim, ".config", "antigravity")))
        self.assertFalse(os.path.lexists(scope))
        for rel in (".gemini/antigravity-cli/log", ".gemini/antigravity-cli/cache"):
            path = os.path.join(self.shim, rel)
            self.assertTrue(os.path.isdir(path), rel)
            self.assertFalse(os.path.islink(path), rel)
        # Writing the second login leaves the first one alone.
        with open(token, "w") as f:
            f.write("account two")
        with open(os.path.join(self.real, ".gemini/antigravity-cli/antigravity-oauth-token")) as f:
            self.assertEqual(f.read(), "account one")

    def test_the_wal_of_the_shared_database_is_not_linked(self):
        """SQLite puts -wal next to the database it opened and recreates it; a symlink there would diverge."""
        for suffix in ("-wal", "-shm"):
            with open(os.path.join(self.real, ".gemini/antigravity-cli/conversation_summaries.db" + suffix), "w") as f:
                f.write("x")
        self.build()
        for suffix in ("-wal", "-shm"):
            self.assertFalse(os.path.lexists(os.path.join(
                self.shim, ".gemini/antigravity-cli/conversation_summaries.db" + suffix)), suffix)

    def test_running_again_adds_what_the_home_gained_and_keeps_the_login(self):
        self.build()
        token = os.path.join(self.shim, ".gemini", "antigravity-cli", "antigravity-oauth-token")
        with open(token, "w") as f:
            f.write("account two")
        os.makedirs(os.path.join(self.real, "worktrees", "x"))
        with open(os.path.join(self.real, ".gitconfig"), "w") as f:
            f.write("[user]")
        self.build()
        self.assertEqual(os.path.realpath(os.path.join(self.shim, "worktrees")),
                         os.path.realpath(os.path.join(self.real, "worktrees")))
        self.assertTrue(os.path.lexists(os.path.join(self.shim, ".gitconfig")))
        with open(token) as f:
            self.assertEqual(f.read(), "account two", "a rebuild must never replace the account's login")

    def test_default_account_has_no_shim(self):
        self.assertIsNone(agyaccount.ensure({"id": "antigravity", "home": None}))


class AccountsConfigTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.old = agyaccount.ACCOUNTS_FILE
        self.addCleanup(lambda: setattr(agyaccount, "ACCOUNTS_FILE", self.old))

    def write(self, data):
        path = os.path.join(self.tmp.name, "agy-accounts.json")
        with open(path, "w") as f:
            json.dump(data, f)
        agyaccount.ACCOUNTS_FILE = path

    def test_one_account_on_the_real_home_when_the_config_is_missing(self):
        agyaccount.ACCOUNTS_FILE = os.path.join(self.tmp.name, "missing.json")
        accts = agyaccount.accounts()
        self.assertEqual([a["id"] for a in accts], ["antigravity"])
        self.assertEqual(agyaccount.home(), agyaccount.HOME)
        self.assertEqual(agyaccount.home("antigravity-2"), agyaccount.HOME)
        self.assertNotIn("HOME", {k: v for k, v in agyaccount.env().items() if k == "HOME"
                                  and v != os.environ.get("HOME")})

    def test_each_account_gets_its_own_home_socket_and_log_directory(self):
        shim = os.path.join(self.tmp.name, "two")
        self.write([{"id": "antigravity", "name": "Antigravity 1", "email": "one@example.com"},
                    {"id": "antigravity-2", "name": "Antigravity 2", "email": "two@example.com", "home": shim}])
        self.assertEqual([a["id"] for a in agyaccount.accounts()], ["antigravity", "antigravity-2"])
        self.assertEqual(agyaccount.home("antigravity-2"), shim)
        self.assertEqual(agyaccount.home("antigravity"), agyaccount.HOME)
        self.assertEqual(agyaccount.by_id("agy")["id"], "antigravity")
        self.assertEqual(agyaccount.by_id("nope")["id"], "antigravity", "an unknown id falls back to the default")
        self.assertIsNone(agyaccount.find("nope"), "find() returns None for an unconfigured account")
        self.assertEqual(agyaccount.find("antigravity-2")["id"], "antigravity-2")
        self.assertEqual(agyaccount.env("antigravity-2")["HOME"], shim)
        self.assertNotEqual(agyaccount.env("antigravity")["HOME"], shim)
        # The default account keeps the plain folder hash, so hosts of an older runner are still adopted.
        self.assertEqual(runner.acp_socket("/home/x/work"), runner.acp_socket("/home/x/work", "antigravity"))
        self.assertNotEqual(runner.acp_socket("/home/x/work", "antigravity-2"),
                            runner.acp_socket("/home/x/work", "antigravity"))
        self.assertTrue(runner.agy_log_dir("antigravity-2").startswith(shim))

    def test_the_pool_keys_a_process_by_account_and_folder(self):
        shim = os.path.join(self.tmp.name, "two")
        self.write([{"id": "antigravity"}, {"id": "antigravity-2", "home": shim}])
        one = runner.AcpPool.key("/home/x/work", "antigravity")
        two = runner.AcpPool.key("/home/x/work", "antigravity-2")
        self.assertNotEqual(one, two)
        self.assertEqual(one[1], two[1])
        self.assertEqual(runner.AcpPool.key(one), one, "a key passes through unchanged")
        self.assertEqual(runner.AcpPool.key("/home/x/work"), one, "no account means the default one")


class UsageAccountsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_cache = runner.AGY_USAGE_CACHE
        self.orig_loaded = runner._AGY_USAGE_LOADED_PATH
        runner.AGY_USAGE.clear()
        runner.AGY_USAGE_INFLIGHT.clear()
        runner.AGY_USAGE_CACHE = os.path.join(self.tmp.name, "agy-usage.json")
        runner._AGY_USAGE_LOADED_PATH = None

    def tearDown(self):
        runner.AGY_USAGE.clear()
        runner.AGY_USAGE_INFLIGHT.clear()
        runner.AGY_USAGE_CACHE = self.orig_cache
        runner._AGY_USAGE_LOADED_PATH = self.orig_loaded
        self.tmp.cleanup()

    def test_agy_usage_parses_cli_json_payload(self):
        raw = json.dumps({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {
                "description": "Quota note",
                "groups": [
                    {"name": "Gemini Models",
                     "description": "Models within this group: Gemini 4 Neon, Orchestrator (Neon)",
                     "buckets": [
                         {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.73,
                          "reset_time": "2026-12-24T02:25:03Z"},
                         {"id": "gemini-5h", "window": "5h", "disabled": True, "remaining_fraction": 1},
                     ]},
                ],
            }},
        })
        parsed = runner._agy_usage_parse(raw)
        self.assertEqual(parsed["note"], "Quota note")
        self.assertEqual(len(parsed["groups"]), 1)
        g = parsed["groups"][0]
        self.assertEqual(g["name"], "Gemini Models")
        self.assertEqual(g["models"], "Gemini 4 Neon, Orchestrator (Neon)")
        self.assertEqual(g["buckets"][0]["remaining"], 0.73)
        self.assertEqual(g["buckets"][0]["reset"], 1798079103)
        self.assertTrue(g["buckets"][1]["disabled"])
        self.assertIsNone(g["buckets"][1]["reset"])

    def test_usage_fills_missing_email_from_agy_status_and_caches(self):
        quota = {"groups": [{"name": "Gemini Models", "models": "Gemini 4 Neon", "buckets": [
            {"id": "gemini-weekly", "window": "weekly", "remaining": 0.24, "reset": 1000}]}], "note": ""}
        for configured, status_ret, expected, plan, expect_status in [
            ("", (None, "one@example.com"), "one@example.com", None, True),
            ("two@example.com", (None, "one@example.com"), "two@example.com", None, False),
            ("", ("Ultra", "one@example.com"), "one@example.com", "Ultra", True),
            ("", (None, ""), "", None, True),
        ]:
            runner.AGY_USAGE.clear()
            account = dict(agyaccount.DEFAULT, email=configured)
            with self.subTest(email=expected, plan=plan), patch.object(runner, "claude_accounts", return_value=[]), \
                    patch.object(runner.codex_engine, "codex_accounts", return_value=[]), \
                    patch.object(agyaccount, "accounts", return_value=[account]), \
                    patch.object(runner, "agy_usage", return_value=quota) as u_mock, \
                    patch.object(runner, "agy_status", return_value=status_ret) as s_mock:
                row, = runner.usage()["accounts"]
                self.assertEqual((row["email"], row["plan"]), (expected, plan))
                self.assertEqual(row["limits"][0]["remaining"], 0.24)
                self.assertNotIn("stale", row)
                self.assertTrue(row.get("updated"))
                self.assertEqual(u_mock.call_count, 1)
                self.assertEqual(s_mock.call_count, 1 if expect_status else 0)
                # Second call hits cache without re-invoking `agy usage --json`.
                row2, = runner.usage()["accounts"]
                self.assertEqual(row2["limits"][0]["remaining"], 0.24)
                self.assertEqual(u_mock.call_count, 1)

    def test_each_antigravity_account_reports_its_own_quota(self):
        groups = [{"name": "Gemini Models", "models": "Gemini 4 Neon",
                   "buckets": [{"id": "gemini-weekly", "window": "weekly", "remaining": 0.24, "reset": 1}]}]
        acc = runner.antigravity_account(groups, plan="Google AI Pro", name="Antigravity 2",
                                         email="two@example.com")
        self.assertEqual(acc["name"], "Antigravity 2")
        self.assertEqual(acc["kind"], "antigravity")
        self.assertEqual(acc["email"], "two@example.com")
        self.assertEqual(acc["plan"], "Google AI Pro")
        self.assertTrue(acc["note"].startswith("two@example.com"), acc["note"])
        self.assertEqual(acc["limits"][0]["remaining"], 0.24)
        self.assertTrue(acc["limits"][0]["key"])


if __name__ == "__main__":
    unittest.main()
