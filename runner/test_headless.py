"""Tests for account-bound quota checking, isolated headless execution, and CLI guard shims."""

import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import accounts
import acct_cli
import headless


def _make_fake_bin(path, body):
    with open(path, "w", encoding="utf-8") as f:
        f.write("#!/usr/bin/env python3\n" + body)
    os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


class HeadlessIsolationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = os.path.join(self.tmp.name, "home")
        os.makedirs(self.home, exist_ok=True)
        # Real home has shared conversations/brain/hooks/plugins that MUST NOT leak into headless runs
        for rel in (
            ".gemini/antigravity-cli/conversations",
            ".gemini/antigravity-cli/brain",
            ".gemini/antigravity-cli/builtin",
            ".gemini/config/plugins/acme-memory",
            ".config/antigravity",
            ".agy-accounts/bob/.gemini/antigravity-cli",
            ".agy-accounts/bob/.config/antigravity",
            ".claude-accounts/carol",
            ".claude-accounts/bob",
            ".config/agentix",
        ):
            os.makedirs(os.path.join(self.home, rel), exist_ok=True)
        with open(os.path.join(self.home, ".gemini/config/hooks.json"), "w") as f:
            f.write('{"acme-memory": {"Stop": []}}')
        with open(os.path.join(self.home, ".gemini/antigravity-cli/antigravity-oauth-token"), "w") as f:
            f.write('{"id_token_email":"alice@example.com"}')
        with open(os.path.join(self.home, ".config/antigravity/credential-user-scope"), "w") as f:
            f.write("scope-1")
        with open(os.path.join(self.home, ".agy-accounts/bob/.gemini/antigravity-cli/antigravity-oauth-token"), "w") as f:
            f.write('{"id_token_email":"bob@example.com"}')
        with open(os.path.join(self.home, ".agy-accounts/bob/.config/antigravity/credential-user-scope"), "w") as f:
            f.write("scope-2")
        with open(os.path.join(self.home, ".claude-accounts/carol/.credentials.json"), "w") as f:
            json.dump({"claudeAiOauth": {"accessToken": "tok-claude-1"}}, f)
        with open(os.path.join(self.home, ".claude-accounts/bob/.credentials.json"), "w") as f:
            json.dump({"claudeAiOauth": {"accessToken": "tok-claude-2"}}, f)
        with open(os.path.join(self.home, ".config/agentix/runtime.env"), "w") as f:
            f.write("TZ=Asia/Taipei\nHTTPS_PROXY=http://127.0.0.1:7890\n")

        self.accounts = [
            {
                "id": "agy:alice",
                "engine": "antigravity",
                "slot": "antigravity",
                "label": "Antigravity 1",
                "ui_name": "Antigravity 1",
                "email": "alice@example.com",
                "default": True,
                "auth": {"kind": "agy-oauth-home"},
            },
            {
                "id": "agy:bob",
                "engine": "antigravity",
                "slot": "antigravity-2",
                "label": "Antigravity 2",
                "ui_name": "Antigravity 2",
                "email": "bob@example.com",
                "default": False,
                "auth": {"kind": "agy-oauth-home", "home": os.path.join(self.home, ".agy-accounts/bob")},
            },
            {
                "id": "claude:carol",
                "engine": "claude-code",
                "slot": "claude-code",
                "label": "Claude 1",
                "ui_name": "Claude Code 1",
                "email": "carol@example.com",
                "default": True,
                "auth": {"kind": "claude-oauth-dir", "dir": os.path.join(self.home, ".claude-accounts/carol")},
            },
            {
                "id": "claude:bob",
                "engine": "claude-code",
                "slot": "claude-code-2",
                "label": "Claude 2",
                "ui_name": "Claude Code 2",
                "email": "bob@example.com",
                "default": False,
                "auth": {"kind": "claude-oauth-dir", "dir": os.path.join(self.home, ".claude-accounts/bob")},
            },
        ]

    def test_agy_headless_isolates_home_scrubs_env_and_cleans_up(self):
        fake_agy = _make_fake_bin(os.path.join(self.tmp.name, "fake-agy"), """
import json, os, sys
home = os.environ["HOME"]
token = open(os.path.join(home, ".gemini/antigravity-cli/antigravity-oauth-token")).read()
hooks_exists = os.path.exists(os.path.join(home, ".gemini/config/hooks.json"))
plugins_exists = os.path.exists(os.path.join(home, ".gemini/config/plugins"))
conv_is_link = os.path.islink(os.path.join(home, ".gemini/antigravity-cli/conversations"))
# Write a fake conversation db in temp HOME to prove real home stays clean
open(os.path.join(home, ".gemini/antigravity-cli/conversations/temp.db"), "w").write("x")
line = sys.stdin.readline()
msg = json.loads(line)
info = {
    "home": home,
    "token": token,
    "hooks_exists": hooks_exists,
    "plugins_exists": plugins_exists,
    "conv_is_link": conv_is_link,
    "memory_sidecar": os.environ.get("MEMORY_SIDECAR"),
    "leaked_agy": [k for k in os.environ if k.startswith("ANTIGRAVITY_")],
    "leaked_claude": [k for k in os.environ if k.startswith("CLAUDE_SECURESTORAGE") or k == "CLAUDECODE"],
    "proxy": os.environ.get("HTTPS_PROXY"),
    "prompt_len": len(msg["message"]["content"]),
    "argv": sys.argv[1:],
}
print(json.dumps({"event": "result", "result": {"status": "SUCCESS", "response": json.dumps(info)}}))
""")
        banner = io.StringIO()
        big_prompt = "x" * 160_000  # larger than Linux 128 KiB MAX_ARG_STRLEN
        with mock.patch.dict(os.environ, {
            "ANTIGRAVITY_CONVERSATION_ID": "parent-conv",
            "CLAUDECODE": "1",
            "CLAUDE_SECURESTORAGE_CONFIG_DIR": "/leaked/slot",
        }):
            res = headless.run_headless(
                "agy:bob",
                big_prompt,
                model="gemini-4-neon-low",
                timeout=60,
                output_format="json",
                accounts_list=self.accounts,
                real_home=self.home,
                agy_bin=fake_agy,
                banner_stream=banner,
            )
        self.assertEqual(res["returncode"], 0)
        info = json.loads(res["text"])
        self.assertIn("bob@example.com", info["token"])
        self.assertFalse(info["hooks_exists"])
        self.assertFalse(info["plugins_exists"])
        self.assertFalse(info["conv_is_link"])
        self.assertEqual(info["memory_sidecar"], "1")
        self.assertEqual(info["leaked_agy"], [])
        self.assertEqual(info["leaked_claude"], [])
        self.assertEqual(info["proxy"], "http://127.0.0.1:7890")
        self.assertEqual(info["prompt_len"], 160_000)
        self.assertIn("--disable-slash-commands", info["argv"])
        # Temp home cleaned up and real conversations dir stayed empty (0 App sidebar pollution)
        self.assertFalse(os.path.exists(info["home"]))
        self.assertEqual(os.listdir(os.path.join(self.home, ".gemini/antigravity-cli/conversations")), [])
        self.assertEqual(res["json"]["account"]["id"], "agy:bob")
        self.assertIn("account=agy:bob", banner.getvalue())
        self.assertIn("email=bob@example.com", banner.getvalue())

    def test_claude_headless_sets_isolation_flags_and_account_dir(self):
        fake_claude = _make_fake_bin(os.path.join(self.tmp.name, "fake-claude"), """
import json, os, sys
prompt = sys.stdin.read()
info = {
    "argv": sys.argv[1:],
    "prompt": prompt,
    "secure_dir": os.environ.get("CLAUDE_SECURESTORAGE_CONFIG_DIR"),
    "memory_sidecar": os.environ.get("MEMORY_SIDECAR"),
    "no_auto_mem": os.environ.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY"),
    "no_claudeai_mcp": os.environ.get("ENABLE_CLAUDEAI_MCP_SERVERS"),
    "leaked_agy": [k for k in os.environ if k.startswith("ANTIGRAVITY_")],
    "leaked_sid": os.environ.get("CLAUDE_CODE_SESSION_ID"),
}
print(json.dumps({"is_error": False, "result": json.dumps(info)}))
""")
        with mock.patch.dict(os.environ, {
            "ANTIGRAVITY_CONVERSATION_ID": "parent-conv",
            "CLAUDE_CODE_SESSION_ID": "parent-claude-sid",
            "CLAUDE_SECURESTORAGE_CONFIG_DIR": "/wrong/slot",
        }):
            res = headless.run_headless(
                "claude-code-2",
                "hello claude",
                model="opus",
                effort="high",
                accounts_list=self.accounts,
                real_home=self.home,
                claude_bin=fake_claude,
                quiet_banner=True,
            )
        self.assertEqual(res["returncode"], 0)
        info = json.loads(res["text"])
        self.assertEqual(info["prompt"], "hello claude")
        self.assertTrue(info["secure_dir"].endswith(".claude-accounts/bob"))
        self.assertEqual(info["memory_sidecar"], "1")
        self.assertEqual(info["no_auto_mem"], "1")
        self.assertEqual(info["no_claudeai_mcp"], "false")
        self.assertEqual(info["leaked_agy"], [])
        self.assertIsNone(info["leaked_sid"])
        for flag in ("-p", "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands"):
            self.assertIn(flag, info["argv"])
        idx = info["argv"].index("--setting-sources")
        self.assertEqual(info["argv"][idx + 1], "")

    def test_quota_guard_binds_to_same_account_and_fails_closed(self):
        fake_rows = [
            {
                "name": "Antigravity 1",
                "kind": "antigravity",
                "email": "alice@example.com",
                "account_id": "agy:alice",
                "slot": "antigravity",
                "plan": "Google AI Ultra",
                "limits": [
                    {"id": "gemini-weekly", "title": "Gemini, Week", "remaining": 0.85, "reset": 1800000000, "key": True},
                    {"id": "gemini-5h", "title": "Gemini, 5 Hours", "remaining": 0.70, "reset": 1799900000, "key": False},
                ],
            },
            {
                "name": "Antigravity 2",
                "kind": "antigravity",
                "email": "bob@example.com",
                "account_id": "agy:bob",
                "slot": "antigravity-2",
                "plan": "Google AI Pro",
                "limits": [
                    {"id": "gemini-weekly", "title": "Gemini, Week", "remaining": 0.0, "reset": 1800000000, "key": True},
                ],
            },
        ]
        with mock.patch.object(headless, "_fetch_runner_usage", return_value=fake_rows):
            # Even though alice has 85% weekly, requesting bob MUST fail closed!
            with self.assertRaises(headless.QuotaGuardError) as ctx:
                headless.enforce_quota_guard(self.accounts[1], min_weekly=15)
            self.assertIn("agy:bob", str(ctx.exception))
            self.assertIn("0.0%", str(ctx.exception))

            # Meanwhile alice passes the 15% guard cleanly
            q = headless.enforce_quota_guard(self.accounts[0], min_weekly=15, min_5h=10)
            self.assertEqual(q["id"], "agy:alice")
            self.assertEqual(q["weekly_remaining_pct"], 85.0)
            self.assertEqual(q["source"], "runner")

            # Missing quota for an account (e.g. runner doesn't know claude:bob and live fails) fails closed
            with mock.patch.object(headless, "_live_claude_quota", side_effect=RuntimeError("offline")):
                with self.assertRaises(headless.QuotaGuardError):
                    headless.enforce_quota_guard(self.accounts[3], min_weekly=10)


class AcctCliAndGuardTest(unittest.TestCase):
    def test_guard_blocks_bare_print_for_agy_and_claude(self):
        fake_accounts = [
            {"id": "agy:alice", "engine": "antigravity", "slot": "antigravity", "label": "Agy 1",
             "ui_name": "Agy 1", "email": "alice@example.com", "default": True, "auth": {}},
            {"id": "claude:carol", "engine": "claude-code", "slot": "claude-code", "label": "Claude 1",
             "ui_name": "Claude Code 1", "email": "carol@example.com", "default": True, "auth": {}},
        ]
        with mock.patch.object(accounts, "load_accounts", return_value=fake_accounts), \
             mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("AGENTIX_ALLOW_RAW_EXEC", None)
            err = io.StringIO()
            with mock.patch.object(sys, "stderr", err):
                rc1 = acct_cli.main(["guard", "agy", "-p", "hello"])
                rc2 = acct_cli.main(["guard", "claude", "--print", "hello"])
            self.assertEqual(rc1, 2)
            self.assertEqual(rc2, 2)
            self.assertIn("agentix-headless --account", err.getvalue())

    def test_guard_intercepts_agy_usage_with_identity(self):
        fake_rows = [
            {
                "id": "agy:alice", "engine": "antigravity", "slot": "antigravity",
                "label": "Antigravity 1", "email": "alice@example.com", "plan": "Google AI Ultra",
                "source": "runner", "stale": False, "weekly_remaining_pct": 84.0,
                "five_hour_remaining_pct": 69.0, "weekly_reset_at": "2026-12-13T00:18:29Z",
                "five_hour_reset_at": None, "limits": [], "error": None,
            },
            {
                "id": "agy:bob", "engine": "antigravity", "slot": "antigravity-2",
                "label": "Antigravity 2", "email": "bob@example.com", "plan": "Google AI Pro",
                "source": "runner", "stale": False, "weekly_remaining_pct": 0.0,
                "five_hour_remaining_pct": None, "weekly_reset_at": "2026-12-12T22:20:03Z",
                "five_hour_reset_at": None, "limits": [], "error": None,
            },
        ]
        out = io.StringIO()
        with mock.patch.object(headless, "check_all_quotas", return_value=fake_rows), \
             mock.patch.dict(os.environ, {}, clear=False), \
             mock.patch.object(sys, "stdout", out):
            os.environ.pop("AGENTIX_ALLOW_RAW_EXEC", None)
            rc = acct_cli.main(["guard", "agy", "usage", "--json"])
        self.assertEqual(rc, 0)
        data = json.loads(out.getvalue())
        self.assertEqual([a["id"] for a in data["accounts"]], ["agy:alice", "agy:bob"])
        self.assertEqual([a["email"] for a in data["accounts"]], ["alice@example.com", "bob@example.com"])

    def test_guard_passes_through_non_print_commands(self):
        with mock.patch.object(os, "execv") as execv_mock:
            acct_cli.main(["guard", "agy", "--version"])
        execv_mock.assert_called_once()
        self.assertTrue(execv_mock.call_args[0][0].endswith("/.local/bin/agy"))
        self.assertEqual(execv_mock.call_args[0][1][1:], ["--version"])


if __name__ == "__main__":
    unittest.main()
