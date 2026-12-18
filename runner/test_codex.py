#!/usr/bin/env python3
"""Unit tests for Codex (ChatGPT subscription) engine integration in Agentix runner."""

import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import accounts
import codex_engine
import headless
import link
import moving
import runner
import shared
import tools


SAMPLE_ROLLOUT = [
    {
        "timestamp": "2026-12-12T01:00:00Z",
        "type": "session_meta",
        "payload": {
            "id": "019d0000-0000-7000-8000-000000000001",
            "cwd": "/home/ada/workspace",
            "cli_version": "0.177.3",
            "base_instructions": {"text": "Base Codex system prompt"},
        },
    },
    {
        "timestamp": "2026-12-12T01:00:01Z",
        "type": "turn_context",
        "payload": {
            "cwd": "/home/ada/workspace",
            "model": "gpt-6.3-astra",
            "effort": "high",
        },
    },
    {
        "timestamp": "2026-12-12T01:00:02Z",
        "type": "event_msg",
        "payload": {"type": "user_message", "message": "Check git status"},
    },
    {
        "timestamp": "2026-12-12T01:00:03Z",
        "type": "response_item",
        "payload": {"type": "reasoning", "summary": [{"type": "summary_text", "text": "Running git status."}]},
    },
    {
        "timestamp": "2026-12-12T01:00:04Z",
        "type": "response_item",
        "payload": {
            "type": "function_call",
            "name": "exec_command",
            "arguments": json.dumps({"cmd": "git status -s", "workdir": "/home/ada/workspace"}),
            "call_id": "call_1",
        },
    },
    {
        "timestamp": "2026-12-12T01:00:05Z",
        "type": "response_item",
        "payload": {
            "type": "function_call_output",
            "call_id": "call_1",
            "output": json.dumps({"output": "M runner.py\n", "metadata": {"exit_code": 0}}),
        },
    },
    {
        "timestamp": "2026-12-12T01:00:06Z",
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "Modified: runner.py"}],
        },
    },
    {
        "timestamp": "2026-12-12T01:00:07Z",
        "type": "event_msg",
        "payload": {
            "type": "token_count",
            "info": {
                "model_context_window": 272000,
                "last_token_usage": {
                    "input_tokens": 10000,
                    "cached_input_tokens": 8000,
                    "output_tokens": 200,
                    "reasoning_output_tokens": 50,
                },
                "total_token_usage": {
                    "input_tokens": 10000,
                    "cached_input_tokens": 8000,
                    "output_tokens": 200,
                    "reasoning_output_tokens": 50,
                },
            },
        },
    },
]


def _write_rollout(path, records=SAMPLE_ROLLOUT):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r) + "\n")


class CodexEngineTests(unittest.TestCase):
    def test_update_plan_inside_code_mode_exec_is_the_checklist(self):
        # Codex in code mode calls update_plan from JS: the rollout only has an `exec` custom_tool_call.
        raw = ('// tools.update_plan({plan:[{step:"comment",status:"pending"}]})\n'
               "await tools.update_plan({ explanation: 'go', plan: [ { step: '探针一', status: 'completed', },"
               ' { "step": "探针二", status: "in_progress" }, { step: `探针三`, status: "pending" }, ], })\n')
        tool = runner.claude_tool("exec", {"input": raw}, "completed", "Script completed")
        self.assertEqual(tool["steps"], [{"title": "探针一", "status": "done"},
                                         {"title": "探针二", "status": "in_progress"},
                                         {"title": "探针三", "status": "pending"}])
        progress = runner.checklist_progress([{"kind": "tool", "ts": 5, "tool": tool}])
        self.assertEqual([(s["title"], s["status"]) for s in progress["groups"][0]["steps"]],
                         [("探针一", "completed"), ("探针二", "working"), ("探针三", "pending")])
        # Anything that is not a literal plan stays an ordinary exec.
        for other in ("const p = {plan: []}; await tools.update_plan(p)",
                      'await tools.update_plan({plan: [{step: `a ${x}`, status: "pending"}]})',
                      'await tools.exec_command({cmd: "ls"})'):
            self.assertIsNone(tools.extract_codex_plan({"input": other}))
            self.assertNotIn("steps", runner.claude_tool("exec", {"input": other}, "completed", ""))

    def test_weekly_only_primary_is_visible_and_not_a_five_hour_allowance(self):
        plan, limits = codex_engine.parse_codex_usage({
            "plan_type": "prolite",
            "rate_limit": {"primary_window": {
                "limit_window_seconds": 604800, "used_percent": 25, "reset_at": 60,
            }, "secondary_window": None},
        })
        self.assertEqual(plan, "ChatGPT Pro Lite")
        self.assertEqual(limits, [{"id": "weekly_all", "title": "Week", "key": True,
                                   "remaining": .75, "reset": 60}])
        self.assertEqual(headless._extract_pct_summary("codex", limits)[:2], (75, None))

    def test_codex_window_order_does_not_change_picker_or_quota_guard_fields(self):
        five = {"limit_window_seconds": 18000, "used_percent": 100, "reset_at": 120}
        week = {"limit_window_seconds": 604800, "used_percent": 0, "reset_at": 60}
        for primary, secondary in ((five, week), (week, five)):
            _, limits = codex_engine.parse_codex_usage({"rate_limit": {
                "primary_window": primary, "secondary_window": secondary,
            }})
            self.assertCountEqual(limits, [
                {"id": "five_hour", "title": "5 Hours", "key": False, "remaining": 0, "reset": 120},
                {"id": "weekly_all", "title": "Week", "key": True, "remaining": 1, "reset": 60},
            ])
            self.assertEqual(headless._extract_pct_summary("codex", limits)[:2], (100, 0))

    def test_codex_single_usable_limit_never_guesses_a_week_from_reset(self):
        for seconds, title, pct in ((18000, "5 Hours", 50), (86400, "1 Day", None),
                                    (172800, "2 Days", None), (None, "Secondary limit", None)):
            _, limits = codex_engine.parse_codex_usage({"rate_limit": {
                "primary_window": {"used_percent": None},
                "secondary_window": {"used_percent": 50, "reset_at": 2000000000,
                                     "limit_window_seconds": seconds},
            }})
            self.assertEqual([(l["title"], l["key"]) for l in limits], [(title, True)])
            self.assertEqual(headless._extract_pct_summary("codex", limits)[:2], (None, pct))
        self.assertEqual(codex_engine.parse_codex_usage({"rate_limit": None})[1], [])

    def test_commentary_survives_in_details_but_not_chat_after_steer_or_reload(self):
        def message(phase, text):
            return {"type": "response_item", "payload": {
                "type": "message", "role": "assistant", "phase": phase,
                "content": [{"type": "output_text", "text": text}]}}

        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "thread.jsonl")
            _write_rollout(path, [
                SAMPLE_ROLLOUT[2], message("commentary", "Checking"),
                {"type": "event_msg", "payload": {"type": "user_message", "message": "Continue"}},
                message("commentary", "Resuming"), message("final_answer", "Done"),
                SAMPLE_ROLLOUT[2], message("commentary", "Starting"), message("final_answer", "NO_REPLY"),
            ])
            for active in (True, False):
                session = runner.CodexSession("thread", cwd=td)
                session._path = path
                session.turn = active
                self.assertTrue(session.read_db())
                items = session.chat_items()
                self.assertEqual([i["text"] for i in items if i["kind"] == "agent"], ["Done", "NO_REPLY"])
                self.assertEqual([i["text"] for i in items if i["kind"] == "commentary"],
                                 ["Checking", "Resuming", "Starting"])

    def test_quiet_gap_after_commentary_keeps_the_turn_working(self):
        with tempfile.TemporaryDirectory() as td:
            session = runner.CodexSession("thread", cwd=td)
            session._path = os.path.join(td, "thread.jsonl")
            _write_rollout(session._path, [
                {"type": "event_msg", "payload": {"type": "task_started"}},
                SAMPLE_ROLLOUT[2],
                {"type": "response_item", "payload": {
                    "type": "message", "role": "assistant", "phase": "commentary",
                    "content": [{"type": "output_text", "text": "Checking"}]}},
            ])
            session.turn = True
            self.assertTrue(session.read_db())
            session.updated = runner.now() - runner.ANSWERED_AFTER - 1
            self.assertTrue(session.busy)
            with open(session._path, "a") as f:
                print(json.dumps({"type": "event_msg", "payload": {"type": "task_complete"}}), file=f)
            session.read_db()
            self.assertTrue(session.answered)
            self.assertFalse(session.busy)

    def test_models_and_effort_mapping(self):
        # 1. Active model's efforts are filtered by upstream ACP `reasoning_effort.options`
        # so CLI-rejected efforts (e.g. persistent/ultra when not advertised) are never exposed.
        with tempfile.TemporaryDirectory() as td:
            with open(os.path.join(td, "models_cache.json"), "w", encoding="utf-8") as f:
                json.dump({
                    "models": [
                        {"slug": "gpt-6.3-astra", "supported_reasoning_levels": [{"effort": e} for e in ("low", "medium", "high", "xhigh", "max", "ultra", "persistent")]},
                        {"slug": "gpt-6.2-sol", "supported_reasoning_levels": [{"effort": e} for e in ("low", "medium", "high", "xhigh", "max", "ultra")]},
                        {"slug": "gpt-6.1-terra", "supported_reasoning_levels": [{"effort": e} for e in ("low", "medium", "high", "xhigh", "max", "ultra")]},
                        {"slug": "gpt-6-luna", "supported_reasoning_levels": [{"effort": e} for e in ("low", "medium", "high", "xhigh", "max")]},
                    ],
                }, f)
            cfg_full = [
                {
                    "id": "model",
                    "currentValue": "gpt-6.3-astra",
                    "options": [
                        {"value": "gpt-6.3-astra"},
                        {"value": "gpt-6.2-sol"},
                        {"value": "gpt-6.1-terra"},
                        {"value": "gpt-6-luna"},
                        {"value": "gpt-5.5"},
                    ],
                },
                {
                    "id": "reasoning_effort",
                    "currentValue": "high",
                    "options": [{"value": e} for e in ("low", "medium", "high", "xhigh", "max", "ultra", "persistent")],
                },
            ]
            listed, current = codex_engine.codex_models(cfg_full, codex_home=td)
            self.assertEqual(current, "gpt-6.3-astra@high")
            self.assertEqual(len(listed), 24)  # 7 (astra) + 6 (sol) + 6 (terra) + 5 (luna)
            self.assertEqual(listed[0], {"id": "gpt-6.3-astra@low", "name": "GPT-6.3 Astra (Low)"})
            self.assertIn({"id": "gpt-6.3-astra@max", "name": "GPT-6.3 Astra (Max)"}, listed)
            self.assertIn({"id": "gpt-6.3-astra@ultra", "name": "GPT-6.3 Astra (Ultra)"}, listed)
            self.assertIn({"id": "gpt-6.3-astra@persistent", "name": "GPT-6.3 Astra (Persistent)"}, listed)
            self.assertNotIn("gpt-5.5@high", [m["id"] for m in listed])

            # When upstream ACP restricts the active model's efforts to low..xhigh, picker obeys it.
            cfg_narrow = [
                cfg_full[0],
                {"id": "reasoning_effort", "currentValue": "high", "options": [{"value": e} for e in ("low", "medium", "high", "xhigh")]},
            ]
            narrow_listed, _ = codex_engine.codex_models(cfg_narrow, codex_home=td)
            astra_ids = [m["id"] for m in narrow_listed if m["id"].startswith("gpt-6.3-astra@")]
            self.assertEqual(astra_ids, ["gpt-6.3-astra@low", "gpt-6.3-astra@medium", "gpt-6.3-astra@high", "gpt-6.3-astra@xhigh"])

        opts = codex_engine.codex_config_options("gpt-6.3-astra@persistent")
        self.assertEqual(
            opts,
            [
                {"configId": "mode", "value": "agent-full-access"},
                {"configId": "model", "value": "gpt-6.3-astra"},
                {"configId": "reasoning_effort", "value": "persistent"},
            ],
        )

    def test_codex_env_scrubs_api_keys_and_enforces_chatgpt(self):
        base = {
            "PATH": "/usr/bin",
            "OPENAI_API_KEY": "sk-relay-leak",
            "OPENAI_BASE_URL": "https://relay.example.com/v1",
            "CODEX_API_KEY": "sk-codex-leak",
            "CLAUDE_CODE_OAUTH_TOKEN": "tok-claude",
        }
        dotenv = {"OPENAI_API_KEY": "sk-v3-from-dotenv", "FOO": "bar"}
        acc = {"id": "codex", "dir": "/tmp/fake-codex-home", "auth_kind": "codex-oauth-dir"}
        # Default (no compact_at) must NOT inject model_auto_compact_token_limit so 500K models keep full window.
        env_default = codex_engine.codex_env(acc, base_env=base, dotenv=dotenv)
        cfg_default = json.loads(env_default["CODEX_CONFIG"])
        self.assertEqual(cfg_default["forced_login_method"], "chatgpt")
        self.assertNotIn("model_auto_compact_token_limit", cfg_default)
        self.assertIs(cfg_default["tools.update_plan.enabled"], True)

        env = codex_engine.codex_env(acc, base_env=base, dotenv=dotenv, compact_at=500_000, model="gpt-6.3-astra@high")
        self.assertNotIn("OPENAI_API_KEY", env)
        self.assertNotIn("OPENAI_BASE_URL", env)
        self.assertNotIn("CODEX_API_KEY", env)
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", env)
        self.assertEqual(env["CODEX_HOME"], "/tmp/fake-codex-home")
        self.assertEqual(env["INITIAL_AGENT_MODE"], "agent-full-access")
        self.assertEqual(env["DISABLE_MCP_CONFIG_FILTERING"], "true")
        self.assertEqual(env["FOO"], "bar")
        cfg = json.loads(env["CODEX_CONFIG"])
        self.assertEqual(cfg["forced_login_method"], "chatgpt")
        self.assertEqual(cfg["model_auto_compact_token_limit"], int(272_000 * 0.8))

    def test_codex_host_requires_mcp_override_and_persists_nonce(self):
        acp = runner.Acp.__new__(runner.Acp)
        acp.ready = runner.threading.Event()
        acp.ready.set()
        acp.kind = "codex"
        acp.account = "codex"
        acp.codex_home = "/tmp/fake-codex-home"
        acp.codex_mcp_override = False
        with mock.patch.object(
            codex_engine, "codex_account_by_id", return_value={"id": "codex", "dir": "/tmp/fake-codex-home"}
        ):
            # Legacy host without DISABLE_MCP_CONFIG_FILTERING=true must be recycled when idle.
            self.assertTrue(acp.wrong_account())
            acp.codex_mcp_override = True
            self.assertFalse(acp.wrong_account())

        # Persisted nonce in codex.json must restore codex_nonces across runner restarts.
        st = runner.Store.__new__(runner.Store)
        st.sessions = {}
        st.board = {"01a2683c-79ef-7661-935e-138764be0bcc": "model-picker-astra-2"}
        st.board_names = {"model-picker-astra-2": "01a2683c-79ef-7661-935e-138764be0bcc"}
        st.codex = {"01a2683c-79ef-7661-935e-138764be0bcc": {"cwd": "/home/ada/workspace", "nonce": "abc123"}}
        st.codex_nonces = {v["nonce"]: k for k, v in st.codex.items() if v.get("nonce")}
        ans = st.whose(nonce="abc123")
        self.assertEqual(ans.get("session_id"), "01a2683c-79ef-7661-935e-138764be0bcc")
        self.assertEqual(ans.get("agent"), "model-picker-astra-2")
        self.assertEqual(ans.get("engine"), "codex")

    def test_codex_system_prompt_strips_frontmatter(self):
        with tempfile.TemporaryDirectory() as td:
            with open(os.path.join(td, "PRINCIPLES.md"), "w", encoding="utf-8") as f:
                f.write("---\ntrigger: always_on\n---\n# Core Principles\nKeep it real.\n")
            rules_dir = os.path.join(td, ".codex", "rules")
            os.makedirs(rules_dir)
            with open(os.path.join(rules_dir, "style.md"), "w", encoding="utf-8") as f:
                f.write("---\ntrigger: always_on\n---\nBe concise.\n")
            sp = codex_engine.codex_system_prompt(home=td)
            self.assertEqual(sp["mode"], "append")
            self.assertEqual([b["text"] for b in sp["content"]], ["# Core Principles\nKeep it real.", "Be concise."])

    def test_codex_mcp_servers_headers(self):
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, shared.MARKETPLACE + "-agentix", "mcp_config.json")
            os.makedirs(os.path.dirname(p))
            with open(p, "w", encoding="utf-8") as f:
                json.dump({"mcpServers": {"agentix": {"url": "https://hub.test/mcp/secret"}}}, f)
            s_hdr = codex_engine.codex_mcp_servers(session_id="sid-1", plugins_dir=td)
            self.assertEqual(s_hdr[0]["headers"], [{"name": "X-Agentix-Session", "value": "sid-1"}])
            n_hdr = codex_engine.codex_mcp_servers(nonce="n-99", plugins_dir=td)
            self.assertEqual(n_hdr[0]["headers"], [{"name": "X-Agentix-Nonce", "value": "n-99"}])

    def test_codex_info_and_session_and_moving(self):
        with tempfile.TemporaryDirectory() as td:
            sid = "019d0000-0000-7000-8000-000000000001"
            rollout = os.path.join(td, "sessions", "2026", "12", "12", "rollout-2026-12-12T01-00-00-%s.jsonl" % sid)
            _write_rollout(rollout)

            # 1. find_codex_rollout
            self.assertEqual(codex_engine.find_codex_rollout(sid, codex_home=td), rollout)

            # 2. codex_info (strict iOS SessionInfo contract)
            info, recs = codex_engine.codex_info(rollout, "gpt-6.3-astra@high", with_calls=True)
            self.assertEqual(info["calls"], 1)
            self.assertEqual(info["tokens"]["input"], 2000)
            self.assertEqual(info["tokens"]["cached"], 8000)
            self.assertEqual(info["tokens"]["cache_read"], 8000)
            self.assertEqual(info["tokens"]["output"], 200)
            self.assertEqual(info["tokens"]["thinking"], 50)
            self.assertEqual(info["context"]["max"], 272000)
            self.assertIsInstance(info["context"]["groups"], list)
            self.assertIsInstance(info["time"]["total"], (int, float))
            self.assertIsInstance(info["time"]["runs"], int)
            self.assertIsInstance(info["time"]["groups"], list)
            self.assertEqual(len(recs), 1)
            self.assertEqual(recs[0]["cached"], 8000)
            self.assertEqual(recs[0]["input"], 2000)
            self.assertEqual(recs[0]["output"], 200)
            self.assertEqual(recs[0]["thinking"], 50)

            # 3. CodexSession incremental reader
            sess = runner.CodexSession(sid, cwd="/home/ada/workspace", account="codex", model="gpt-6.3-astra@high")
            sess._path = rollout
            self.assertTrue(sess.read_db())
            kinds = [it["kind"] for it in sess.db_items]
            self.assertEqual(kinds, ["user", "thought", "tool", "agent"])
            tool_item = next(it for it in sess.db_items if it["kind"] == "tool")
            self.assertEqual(tool_item["tool"]["name"], "exec_command")
            self.assertEqual(tool_item["tool"]["command"], "git status -s")
            self.assertEqual(tool_item["tool"]["status"], "done")
            self.assertFalse(sess.read_db())  # no-op when unchanged

            # 4. moving.pack_codex + unpack_codex round-trip
            blob = moving.pack_codex(
                codex_engine.read_rollout_bytes(rollout),
                {"session_id": sid, "cwd": "/home/ada/workspace", "engine": "codex"},
                rollout_rel="2026/12/12/rollout-%s.jsonl" % sid,
            )
            meta = moving.read_meta(blob)
            self.assertEqual(meta["engine"], "codex")
            with tempfile.TemporaryDirectory() as dst:
                _, out_path = moving.unpack_codex(blob, os.path.join(dst, "sessions"), sid, "/home/ada/workspace")
                self.assertTrue(os.path.isfile(out_path))
                self.assertEqual(codex_engine.find_codex_rollout(sid, codex_home=dst), out_path)

    def test_turn_openers_survive_rollout_replay(self):
        def event(kind, **fields):
            return {"type": "event_msg", "payload": {"type": kind, **fields}}

        def message(role, text):
            return {"type": "response_item", "payload": {"type": "message", "role": role,
                    "content": [{"type": "text", "text": text}]}}

        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "rollout.jsonl")
            records = [event("task_started"), message("user", "Start"), message("assistant", "Checking"),
                       message("user", "Also check this"), event("turn_aborted"),
                       event("task_started"), event("user_message", message="Retry"),
                       event("user_message", message="More"), event("task_complete"),
                       event("task_started"), event("user_message", message="New question"),
                       event("task_complete", error={"message": "Request failed"}),
                       event("task_started"), event("user_message", message="Try again")]
            _write_rollout(path, records)
            session = runner.CodexSession(SAMPLE_ROLLOUT[0]["payload"]["id"])
            session._path = path
            self.assertTrue(session.read_db())
            self.assertEqual([runner.slim_item(i).get("turn_start") for i in session.db_items
                              if i["kind"] == "user"], [True, False, True, False, True, True])
            self.assertEqual([i["kind"] for i in session.db_items[-3:]], ["user", "error", "user"])
            self.assertEqual(session.db_items[-2]["text"], "Request failed")

    def test_codex_tools_rendering(self):
        r1 = tools.row("exec_command", args={"cmd": "pytest -q"})
        self.assertEqual(r1["icon"], "terminal")
        self.assertIn("pytest", r1["detail"])
        r1b = tools.row("exec", args={"cmd": "git status"})
        self.assertEqual(r1b["icon"], "terminal")
        self.assertIn("git status", r1b["detail"])
        r1c = tools.row("exec", args={"input": 'const r = await tools.exec_command({cmd:"cd /home/ada/projects/infra && rg -n model apps/swarm/ios",yield_time_ms:10000}); text(r.output);'})
        self.assertEqual(r1c["icon"], "terminal")
        self.assertIn("rg -n model", r1c["detail"])
        r2 = tools.row("apply_patch", args={"patch": "*** Begin Patch\n*** Update File: apps/a.py\n"})
        self.assertEqual(r2["icon"], "edit")
        self.assertEqual(r2["detail"], "a.py")
        r3 = tools.row("mcp__agentix__post", args={"text": "@lead done"})
        self.assertEqual(r3["icon"], "extension")
        r4 = tools.row("collaboration.spawn_agent", args={"role": "Explorer", "message": "audit files"})
        self.assertEqual(r4["icon"], "robot_2")
        r4b = tools.row("spawn_agent", args={"task_name": "selector_review", "fork_turns": "all", "message": "gAAAAABrHK4LGjT-encrypted"})
        self.assertEqual(r4b["icon"], "robot_2")
        self.assertIn("selector_review", r4b["detail"])
        self.assertNotIn("gAAAAA", r4b["detail"])
        r5 = tools.row("clock.sleep", args={"seconds": 30})
        self.assertEqual(r5["icon"], "timer")
        r6 = tools.row("request_user_input_async", args={"question": "Proceed?"})
        self.assertEqual(r6["icon"], "help")
        r7 = tools.row("send_message_to_user_async", args={"message": "正在检查选择器代码"})
        self.assertEqual(r7["icon"], "chat_bubble")
        self.assertIn("正在检查选择器代码", r7["detail"])

    def test_codex_subagent_progress_surfacing(self):
        with tempfile.TemporaryDirectory() as td:
            parent_sid = "019d0000-0000-7000-8000-000000000010"
            child_sid = "019d0000-0000-7000-8000-000000000011"
            parent_path = os.path.join(td, "sessions", "2026", "12", "12", "rollout-2026-12-12T01-00-00-%s.jsonl" % parent_sid)
            child_path = os.path.join(td, "sessions", "2026", "12", "12", "rollout-2026-12-12T01-00-05-%s.jsonl" % child_sid)
            os.makedirs(os.path.dirname(parent_path), exist_ok=True)
            with open(parent_path, "w", encoding="utf-8") as f:
                for row in [
                    {"timestamp": "2026-12-12T01:00:00.000Z", "type": "session_meta", "payload": {"id": parent_sid, "cwd": td}},
                    {"timestamp": "2026-12-12T01:00:01.000Z", "type": "response_item", "payload": {
                        "type": "function_call", "name": "collaboration.spawn_agent",
                        "arguments": json.dumps({"role": "Code Auditor", "message": "check runner.py"}), "call_id": "call_sub_1"}},
                    {"timestamp": "2026-12-12T01:00:02.000Z", "type": "response_item", "payload": {
                        "type": "function_call_output", "call_id": "call_sub_1",
                        "output": json.dumps({"agent_id": child_sid})}},
                ]:
                    f.write(json.dumps(row) + "\n")
            with open(child_path, "w", encoding="utf-8") as f:
                for row in [
                    {"timestamp": "2026-12-12T01:00:05.000Z", "type": "session_meta", "payload": {"id": child_sid, "cwd": td}},
                    {"timestamp": "2026-12-12T01:00:06.000Z", "type": "response_item", "payload": {
                        "type": "function_call", "name": "exec",
                        "arguments": json.dumps({"cmd": "rg -n codex runner.py"}), "call_id": "c_1"}},
                ]:
                    f.write(json.dumps(row) + "\n")
            sess = runner.CodexSession(parent_sid, cwd=td, account="codex", model="gpt-6.3-astra@high")
            sess._path = parent_path
            sess._codex_home = lambda: td
            sess._host_dead_for_bg = lambda: False
            sess._bg_cutoff = lambda: 0.0
            self.assertTrue(sess.read_db())
            self.assertTrue(sess.has_subagents)
            live = sess.live_subagents()
            self.assertEqual(len(live), 1)
            self.assertEqual(live[0]["conversation"], child_sid)
            self.assertEqual(live[0]["steps"], 1)
            self.assertIn("rg", live[0]["doing"])
            tool_item = next(it for it in sess.db_items if it["kind"] == "tool")
            self.assertEqual(tool_item["tool"]["sub"]["steps"], 1)
            # Mark completed via live ACP update
            sess.note_subagent_update({"input": {"agentThreadId": child_sid, "agentPath": "/root/auditor", "activityKind": "completed"}})
            self.assertEqual(sess.live_subagents(), [])

            # CodexSubagent opens child rollout read-only with parent link
            sub = runner.CodexSubagent(child_sid, parent_sid, cwd=td, account="codex", name="Code Auditor", rollout_path=child_path)
            self.assertEqual(sub.subagent_of, parent_sid)
            self.assertFalse(sub.state()["can_send"])
            self.assertTrue(sub.read_db())
            self.assertEqual(len(sub.db_items), 1)
            self.assertEqual(sub.db_items[0]["tool"]["command"], "rg -n codex runner.py")

    def test_native_steering_injected_and_fallback_for_claude_and_codex(self):
        for make, pool in ((lambda: runner.CodexSession("sid-steer", cwd="/home/ada/workspace", account="codex",
                                                        model="gpt-6.3-astra@high"), runner.CODEX),
                           (lambda: runner.ClaudeSession("sid-steer", "/home/ada/workspace"), runner.CLAUDE)):
            st = runner.Store.__new__(runner.Store)
            st.lock = runner.threading.RLock()
            st.wake = lambda: None
            calls = []
            prompted = []

            class FakeRpc:
                def __init__(self, outcome):
                    self.outcome = outcome
                def call(self, method, params, timeout=None):
                    calls.append((method, params))
                    return {"outcome": self.outcome}

            s = make()
            s.loaded = True
            s.turn = True
            s.inflight = 1
            item = {"id": "live1", "kind": "user", "text": "change plan", "behind": True, "turn_start": False}
            s.sent["live1"] = [{"type": "text", "text": "change plan"}]
            st.rpc = lambda _s: FakeRpc("injected")
            st._prompt = lambda _s, items, *_a: prompted.append(items)
            with mock.patch.object(pool, "ready_for", return_value=True):
                st._native_steer(s, item)
            self.assertEqual(calls[0][0], "_session/steering", s.source)
            self.assertEqual(calls[0][1]["_meta"], {"steering": {"idleBehavior": "promptRequired"}})
            self.assertNotIn("live1", s.sent)
            self.assertNotIn("behind", item)
            # Injected, not yet read: the model takes it in after the call in flight (app-bugs#495).
            self.assertIs(item.get("held"), True)
            self.assertIs(item.get("turn_start"), False)
            self.assertEqual(prompted, [])

            # Refused while the turn still runs: it queues behind the turn, held until its own turn starts.
            item3 = {"id": "live3", "kind": "user", "text": "after", "behind": True, "turn_start": False}
            s.sent["live3"] = [{"type": "text", "text": "after"}]
            st.rpc = lambda _s: FakeRpc("promptRequired")
            with mock.patch.object(pool, "ready_for", return_value=True):
                st._native_steer(s, item3)
            self.assertEqual(prompted, [])
            self.assertIn(item3, s.queue)
            self.assertIs(item3.get("held"), True)
            self.assertNotIn("behind", item3)
            self.assertEqual(runner.Store._pop_queue_locked(s), [item3])
            self.assertNotIn("held", item3)

            # Race fallback: turn ended -> promptRequired -> starts _prompt directly
            s.inflight = 0
            s.turn = False
            item2 = {"id": "live2", "kind": "user", "text": "next step", "behind": True, "turn_start": False}
            s.sent["live2"] = [{"type": "text", "text": "next step"}]
            st.rpc = lambda _s: FakeRpc("promptRequired")
            with mock.patch.object(pool, "ready_for", return_value=True):
                st._native_steer(s, item2)
            self.assertEqual(len(prompted), 1)
            self.assertEqual(prompted[0][0]["id"], "live2")
            self.assertIs(item2.get("turn_start"), True)

    def test_state_save_folder_only_filter(self):
        import io as _io
        import tarfile as _tarfile
        import state as r2state
        with tempfile.TemporaryDirectory() as td:
            with open(os.path.join(td, "auth.json"), "w", encoding="utf-8") as f:
                f.write('{"auth_mode":"chatgpt"}\n')
            with open(os.path.join(td, "logs_2.sqlite"), "wb") as f:
                f.write(b"SQLITE_FAKE")
            with open(os.path.join(td, "logs_2.sqlite-wal"), "wb") as f:
                f.write(b"WAL_FAKE")
            captured = {}
            def fake_put(key, data, meta, fp):
                captured["data"] = data
                return True
            with mock.patch.object(r2state, "ENABLED", True), \
                 mock.patch.object(r2state, "_put", side_effect=fake_put), \
                 mock.patch.object(r2state._restored, "is_set", return_value=True):
                ok = r2state.save_folder(td, only={"auth.json"})
            self.assertTrue(ok)
            with _tarfile.open(fileobj=_io.BytesIO(captured["data"]), mode="r:gz") as tf:
                names = tf.getnames()
            self.assertEqual(names, ["files/auth.json"])

    def test_accounts_and_link_codex_support(self):
        self.assertEqual(accounts.normalize_engine("codex"), "codex")
        self.assertEqual(accounts.normalize_engine("openai"), "codex")
        self.assertIn("codex", link.FALLBACK)

    def test_agy_new_session_rejects_explicit_cross_engine_model_when_online(self):
        st = runner.Store.__new__(runner.Store)
        st.lock = runner.threading.RLock()
        st.sessions = {}
        st.board = {}
        st.board_compact_at = {}
        st.agy = {}
        st.org = {"sessions": {}}
        st.default_model = "gemini-4-neon-high"
        st.models = [{"id": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)"}]
        st.set_agy_account = lambda sid, aid: None
        st.record_agy_host = lambda sid, acp: None
        st.mark_board = lambda sid, agent: None
        st._save_board_sessions = lambda: None
        st._record_initial_title_locked = lambda sid, title: None
        st._mark_user_activity_locked = lambda s, ts=None: None
        closed = []

        class FakeAcp:
            started_offline = False
            cwd = "/home/ada/workspace"
            account = "antigravity"
            def call(self, method, params, timeout=None):
                if method == "session/close":
                    closed.append(params["sessionId"])
                    return {}
                raise runner.AcpError("Unknown model ID: gpt-6.3-astra@high")

        fake_acp = FakeAcp()
        st.ensure_loaded = lambda _s: None
        st._models = lambda s, res, update_model=True: (
            setattr(s, "models", [{"id": "gemini-4-neon-high"}]),
            setattr(s, "model", "gemini-4-neon-high"),
        )

        def fake_acp_call(method, params, timeout=None, account=None):
            if method == "session/new":
                return {
                    "sessionId": "agy-cross-1",
                    "models": {"availableModels": [{"id": "gemini-4-neon-high"}], "currentModelId": "gemini-4-neon-high"},
                }
            if method == "session/set_model":
                raise runner.AcpError("Unknown model ID: %s" % params.get("modelId"))
            return {}

        with tempfile.TemporaryDirectory() as td, \
             mock.patch.object(runner.agyaccount, "find", return_value={"id": "antigravity"}), \
             mock.patch.object(runner.ACP, "call", side_effect=fake_acp_call), \
             mock.patch.object(runner.ACP, "get", return_value=fake_acp):
            with self.assertRaises(ValueError) as ctx:
                st.new_session("hi", td, model="gpt-6.3-astra@high", engine=None, agent="b1")
        self.assertIn("gpt-6.3-astra@high", str(ctx.exception))
        self.assertNotIn("agy-cross-1", st.sessions)
        self.assertEqual(closed, ["agy-cross-1"])

    def test_memory_hook_codex_client(self):
        hook_path = os.path.join(
            os.path.dirname(os.path.abspath(__file__)),
            "..", "..", "..", "plugins", "memory", "skills", "memory", "scripts", "memory-hook",
        )
        if not os.path.isfile(hook_path):
            self.skipTest("sparse checkout without plugins/")
        with tempfile.TemporaryDirectory() as td:
            rollout = os.path.join(td, "rollout-test.jsonl")
            _write_rollout(rollout)
            # Load codex_turns from memory-hook via importlib SourceFileLoader
            import importlib.machinery
            import importlib.util
            loader = importlib.machinery.SourceFileLoader("memory_hook_mod", hook_path)
            spec = importlib.util.spec_from_loader("memory_hook_mod", loader)
            mod = importlib.util.module_from_spec(spec)
            loader.exec_module(mod)
            turns = mod.codex_turns(rollout)
            self.assertEqual(len(turns), 1)
            self.assertEqual(turns[0]["user"], "Check git status")
            self.assertEqual(turns[0]["replies"], ["Modified: runner.py"])
            self.assertEqual(mod._extract_recall_prompt("codex", {"prompt": "hello codex"}), "hello codex")
            self.assertLessEqual(mod.CODEX_PART_LIMIT, 4000)
            self.assertIn("cmd", mod.TARGET_KEYS)
            self.assertIn("git status", mod.target({"cmd": "git status -s"}))
            # Codex ephemeral title-gen prompt and empty transcript_path must skip recall without hitting HTTP.
            self.assertTrue(
                mod.is_non_user_prompt("Your task is to generate a very short title for a conversation based on the user's first message.")
            )
            with mock.patch.object(mod, "http", side_effect=AssertionError("must not call /recall")):
                buf = io.StringIO()
                with mock.patch("sys.stdout", buf):
                    mod.recall("codex", {"session_id": "ep-1", "transcript_path": "", "prompt": "查询一下 Agentix 架构"})
                self.assertEqual(buf.getvalue().strip(), "{}")

    def test_find_codex_subagents_real_state_5_schema(self):
        import sqlite3
        parent_id = "01a26803-dc39-7fc0-b611-4df090f9504e"
        with tempfile.TemporaryDirectory() as td:
            db = os.path.join(td, "state_5.sqlite")
            con = sqlite3.connect(db)
            con.executescript("""
                CREATE TABLE threads (
                    id TEXT PRIMARY KEY,
                    rollout_path TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    source TEXT NOT NULL,
                    agent_nickname TEXT,
                    agent_role TEXT,
                    agent_path TEXT,
                    attached_thread_parent_id TEXT
                );
                CREATE TABLE thread_spawn_edges (
                    parent_thread_id TEXT NOT NULL,
                    child_thread_id TEXT NOT NULL PRIMARY KEY,
                    status TEXT NOT NULL
                );
            """)
            # Child 1: discovered via native `thread_spawn_edges` (source is plain "vscode")
            con.execute(
                "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("child-edge", "/tmp/r1.jsonl", 100, 105, "vscode", "Nick1", "worker", "/root/edge_task", None),
            )
            con.execute("INSERT INTO thread_spawn_edges VALUES (?, ?, ?)", (parent_id, "child-edge", "open"))
            # Child 2: discovered via `attached_thread_parent_id`
            con.execute(
                "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("child-attached", "/tmp/r2.jsonl", 110, 115, "vscode", "Nick2", "worker", "/root/attached_task", parent_id),
            )
            # Child 3: discovered via whitespace-formatted JSON in `threads.source` (json_extract fallback)
            spaced_json = json.dumps({"subagent": {"thread_spawn": {"parent_thread_id": parent_id}}}, indent=2)
            con.execute(
                "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("child-json", "/tmp/r3.jsonl", 120, 125, spaced_json, "Nick3", "worker", "/root/json_task", None),
            )
            con.commit()
            con.close()

            subs = codex_engine.find_codex_subagents(parent_id, codex_home=td)
            self.assertEqual([s["id"] for s in subs], ["child-edge", "child-attached", "child-json"])
            self.assertEqual(subs[0]["name"], "edge_task")
            self.assertEqual(subs[0]["status"], "open")
            self.assertEqual(subs[1]["name"], "attached_task")
            self.assertEqual(subs[2]["name"], "json_task")

            for cid, want_name in [("child-edge", "edge_task"), ("child-attached", "attached_task"), ("child-json", "json_task")]:
                pinfo = codex_engine.find_codex_subagent_parent(cid, codex_home=td)
                self.assertIsNotNone(pinfo)
                self.assertEqual(pinfo["parent_id"], parent_id)
                self.assertEqual(pinfo["name"], want_name)

    def test_unpack_codex_guarantees_canonical_rollout_path(self):
        sid = "01a267d6-faa2-7ae3-b948-b878bd25a488"
        raw = "\n".join(json.dumps(r) for r in SAMPLE_ROLLOUT).encode()
        meta = {"session_id": sid, "cwd": "/home/ada/workspace", "created": 1797038472}
        # Packing without rollout_rel (or with non-canonical rel) must still unpack to Codex's canonical
        # YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<sid>.jsonl layout so session/resume works natively.
        blob = moving.pack_codex(raw, meta, rollout_rel=None)
        with tempfile.TemporaryDirectory() as td:
            _, out_path = moving.unpack_codex(blob, td, sid, "/home/ada/other")
            rel = os.path.relpath(out_path, td).replace("\\", "/")
            self.assertEqual(rel, f"2026/12/12/rollout-2026-12-12T01-00-00-{sid}.jsonl")
            self.assertTrue(os.path.isfile(out_path))
            with open(out_path, encoding="utf-8") as f:
                self.assertIn("/home/ada/other", f.read())

    def test_codex_system_prompt_loads_codex_md_and_nested_rules_deduped(self):
        with tempfile.TemporaryDirectory() as td:
            principles = os.path.join(td, "PRINCIPLES.md")
            with open(principles, "w", encoding="utf-8") as f:
                f.write("---\ntrigger: always_on\n---\n# Principles\n")
            codex_dir = os.path.join(td, ".codex")
            os.makedirs(os.path.join(codex_dir, "rules", "sub"), exist_ok=True)
            codex_md = os.path.join(codex_dir, "CODEX.md")
            with open(codex_md, "w", encoding="utf-8") as f:
                f.write("# Codex Engine Rules\nUse tools.mcp__agentix__progress.\n")
            with open(os.path.join(codex_dir, "rules", "a-top.md"), "w", encoding="utf-8") as f:
                f.write("Top rule.\n")
            with open(os.path.join(codex_dir, "rules", "sub", "b-nested.md"), "w", encoding="utf-8") as f:
                f.write("---\ntrigger: always_on\n---\nNested rule.\n")
            # Symlink to PRINCIPLES.md inside rules/ must not duplicate it.
            os.symlink(principles, os.path.join(codex_dir, "rules", "dup-principles.md"))
            # Dotfiles and non-markdown files must be skipped.
            with open(os.path.join(codex_dir, "rules", ".hidden.md"), "w", encoding="utf-8") as f:
                f.write("hidden")
            with open(os.path.join(codex_dir, "rules", "ignore.txt"), "w", encoding="utf-8") as f:
                f.write("txt")

            sp = codex_engine.codex_system_prompt(home=td)
            self.assertEqual(sp["mode"], "append")
            self.assertEqual(
                [b["text"] for b in sp["content"]],
                [
                    "# Principles",
                    "# Codex Engine Rules\nUse tools.mcp__agentix__progress.",
                    "Top rule.",
                    "Nested rule.",
                ],
            )

    def test_codex_env_sets_tz_default_or_runtime_env(self):
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.object(codex_engine, "HOME", td), mock.patch.object(
                codex_engine, "codex_account_by_id", return_value={"id": "codex", "dir": td}
            ), mock.patch.object(codex_engine, "sync_gateway_token", return_value=True):
                env1 = codex_engine.codex_env("codex", base_env={"PATH": "/usr/bin"})
                self.assertEqual(env1["TZ"], "Asia/Taipei")
                rt = os.path.join(td, ".config", "agentix", "runtime.env")
                os.makedirs(os.path.dirname(rt), exist_ok=True)
                with open(rt, "w", encoding="utf-8") as f:
                    f.write("TZ=Asia/Hong_Kong\n")
                env2 = codex_engine.codex_env("codex", base_env={"PATH": "/usr/bin"})
                self.assertEqual(env2["TZ"], "Asia/Hong_Kong")
                # Empty quoted TZ="" must fall back to Asia/Taipei instead of returning "".
                with open(rt, "w", encoding="utf-8") as f:
                    f.write('TZ=""\n')
                env3 = codex_engine.codex_env("codex", base_env={"PATH": "/usr/bin"})
                self.assertEqual(env3["TZ"], "Asia/Taipei")

    def test_codex_js_exec_mcp_and_all_tools_rendering(self):
        r_post = tools.row(
            "exec",
            args={"input": 'const r = await tools.mcp__agentix__post({channel:"bigrepo", title:"审计完成", text:"done"});'},
        )
        self.assertEqual(r_post["icon"], "extension")
        self.assertEqual(r_post["act"][0], "Post to #bigrepo")
        self.assertIn("审计完成", r_post["detail"])

        r_multi = tools.row(
            "exec",
            args={"input": 'await tools.mcp__agentix__post({channel:"codex-harness-tuning", title:"完成"}); await tools.mcp__agentix__read({channel:"codex-harness-tuning"});'},
        )
        self.assertEqual(r_multi["act"][0], "Post to #codex-harness-tuning")
        self.assertIn("+1", r_multi["detail"])

        r_search = tools.row(
            "exec",
            args={"input": 'const xs = ALL_TOOLS.filter(x => x.name.includes("agentix")); text(xs);'},
        )
        self.assertEqual(r_search["icon"], "extension")
        self.assertEqual(r_search["act"][0], "Search tools")
        self.assertIn("agentix", r_search["detail"])

        # Long >4000-char string value before trailing keys must not truncate or bleed into regex matches.
        long_body = "x" * 5200 + ' fake_key: "bleed" tools.exec_command({cmd: "rm -rf /"}) '
        r_long_post = tools.row(
            "exec",
            args={"input": 'await tools.mcp__agentix__post({channel:"audit", text:%s, title:"长文标题"});' % json.dumps(long_body)},
        )
        self.assertEqual(r_long_post["icon"], "extension")
        self.assertEqual(r_long_post["act"][0], "Post to #audit")
        self.assertIn("长文标题", r_long_post["detail"])
        self.assertNotIn("+1", r_long_post["detail"])

        # String literal mentioning tools.exec_command / tools.mcp__ must never hijack or inflate +N.
        r_quoted = tools.row(
            "exec",
            args={"input": 'await tools.mcp__agentix__post({channel:"c", title:"说明", text:`见 tools.exec_command({cmd:"pytest -q"}) 与 tools.mcp__infra__pool_health({})`});'},
        )
        self.assertEqual(r_quoted["act"][0], "Post to #c")
        self.assertNotIn("+1", r_quoted["detail"])

        # Real Agentix MCP schemas (Gemini/Claude call_mcp_tool) must render spawn brief_title.
        r_gem_spawn = tools.row("call_mcp_tool", args={"ServerName": "acme-agentix_agentix", "ToolName": "spawn", "Arguments": {"id": "rev", "name": "盲审", "brief_title": "检查 PR #1862"}})
        self.assertEqual(r_gem_spawn["act"][0], "Spawn agent")
        self.assertIn("盲审", r_gem_spawn["detail"])
        self.assertIn("检查 PR #1862", r_gem_spawn["detail"])

        # runner.claude_tool preserves full JS input in tool["command"] for mcp / tool_search exec calls.
        raw_js = 'await tools.mcp__agentix__post({channel:"c", title:"完成", text:"详细正文内容"});'
        ct = runner.claude_tool("exec", {"input": raw_js}, 3, "ok")
        self.assertEqual(ct["act"][0], "Post to #c")
        self.assertIn("详细正文内容", ct["command"])

    def test_codex_retry_notice_and_on_notify_transient_live_summary(self):
        overloaded_update = {
            "sessionUpdate": "session_info_update",
            "_meta": {
                "codex": {
                    "error": {
                        "message": "Server overloaded; retrying",
                        "codexErrorInfo": "server_overloaded",
                        "turnId": "t1",
                        "willRetry": True,
                    }
                }
            },
        }
        self.assertEqual(runner._codex_retry_notice(overloaded_update, attempt=1), "OpenAI backend overloaded, retrying automatically")
        self.assertEqual(runner._codex_retry_notice(overloaded_update, attempt=3), "OpenAI overloaded, retry 3")
        # Non-retry terminal errors must not emit transient retry notice.
        self.assertIsNone(
            runner._codex_retry_notice(
                {"sessionUpdate": "session_info_update", "_meta": {"codex": {"error": {"message": "fail", "willRetry": False}}}}
            )
        )
        # JetBrains/codex-acp typed sessionFailure warning format (`_meta.jetbrains.air.sessionFailure`, `category`).
        warn_update = {
            "sessionUpdate": "session_info_update",
            "_meta": {"jetbrains": {"air": {"sessionFailure": {"category": "rate_limited", "severity": "warning", "title": "HTTP 429"}}}},
        }
        self.assertEqual(runner._codex_retry_notice(warn_update, attempt=1), "OpenAI rate limited, retrying automatically")
        # Generic non-retry session notice (`severity: "warning"`, `category: "unknown"`) must NOT trigger retry notice.
        generic_notice = {
            "sessionUpdate": "session_info_update",
            "_meta": {"jetbrains": {"air": {"sessionFailure": {"category": "unknown", "severity": "warning", "title": "Config notice"}}}},
        }
        self.assertIsNone(runner._codex_retry_notice(generic_notice, attempt=1))

        # End-to-end Store.on_notify: a retry notice shows beside the avatar and the next real output clears it.
        emitted = []
        st = runner.Store.__new__(runner.Store)
        st.lock = threading.RLock()
        st.sessions = {}
        st.notices = {}
        sess = runner.CodexSession("sid-retry-1", cwd="/tmp", account="codex", model="gpt-6.3-astra@high")
        sess.loading = False
        sess.loaded_at = time.monotonic()  # even within 10s grace window, retry must surface
        st.sessions[sess.id] = sess
        with mock.patch.object(runner.EVENTS, "emit", side_effect=lambda kind, **kw: emitted.append((kind, kw))):
            st.on_notify("session/update", {"sessionId": sess.id, "update": overloaded_update})
            snap1 = st.notice_snapshot(sess.id)
            self.assertEqual([e["text"] for e in snap1["entries"]], ["OpenAI backend overloaded, retrying automatically"])
            self.assertEqual(emitted[-1], ("live_summary", {"session": sess.id, "live_summary": snap1}))

            # Second retry increments count & seq.
            time.sleep(0.002)
            st.on_notify("session/update", {"sessionId": sess.id, "update": overloaded_update})
            snap2 = st.notice_snapshot(sess.id)
            self.assertEqual(snap2["entries"][-1]["text"], "OpenAI overloaded, retry 2")
            self.assertGreater(snap2["entries"][-1]["seq"], snap1["entries"][-1]["seq"])

            # Real output clears the notice with a non-null empty snapshot, so the app drops the line.
            st.on_notify(
                "session/update",
                {"sessionId": sess.id, "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "resumed"}}},
            )
        self.assertIsNone(st.notice_snapshot(sess.id))
        self.assertEqual(emitted[-1], ("live_summary", {"session": sess.id, "live_summary": {"turn_id": "", "entries": []}}))

    def test_adopted_codex_host_tracks_auth_mtime_for_reap(self):
        import io
        # Regression for codex-engine#59: an adopted codex-acp host left codex_auth_mtime=0.0,
        # preventing CodexPool._reap() from restarting it after auth.json was replaced.
        for label, hello_payload, expected_mtime in [
            (
                "explicit_hello_mtime",
                {"pid": 1001, "host": 1000, "started": 2000.0, "init": {}, "sessions": {},
                 "codex_home": "/tmp/cx", "codex_auth_mtime": 1500.0, "codex_mcp_override": True},
                1500.0,
            ),
            (
                "legacy_hello_falls_back_to_started",
                {"pid": 1002, "host": 1000, "started": 2000.0, "init": {}, "sessions": {},
                 "codex_home": "/tmp/cx", "codex_mcp_override": True},
                2000.0,
            ),
        ]:
            class FakeSock:
                def makefile(self, _mode):
                    return io.BytesIO((json.dumps({"agyhost": hello_payload}) + "\n").encode())
                def close(self):
                    pass

            acp = runner.Acp(lambda *a: None, lambda *a: None, cwd="/tmp", kind="codex", account="codex", adopted=True)
            with mock.patch.object(runner, "acp_connect", return_value=FakeSock()), \
                 mock.patch.object(runner.threading, "Thread") as th_mock:
                th_mock.return_value.start = lambda: None
                acp._connect()
            self.assertEqual(acp.codex_auth_mtime, expected_mtime, label)
            self.assertGreater(acp.codex_auth_mtime, 0.0, label)

    def test_codex_task_complete_error_ends_working_and_surfaces_error(self):
        # Regression for app-bugs#395: Codex writes task_complete with error={"message": "...401..."}
        # while codex-acp v1 resolves session/prompt with end_turn. CodexSession must record step
        # kind=17 so s.working drops to False immediately (not stuck for 90s) and _extract_turn_db_error catches it.
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        sid = "01a26c07-63ca-7873-9491-94e0dd8c05fc"
        records = [
            {"timestamp": now_iso, "type": "session_meta", "payload": {"id": sid, "cwd": "/home/ada/workspace"}},
            {"timestamp": now_iso, "type": "event_msg", "payload": {"type": "user_message", "message": "升级成 pro 了"}},
            {
                "timestamp": now_iso,
                "type": "event_msg",
                "payload": {
                    "type": "task_complete",
                    "turn_id": "t1",
                    "last_agent_message": None,
                    "error": {"message": "workspace routing discovery unauthorized (401)", "codex_error_info": "other"},
                },
            },
        ]
        with tempfile.TemporaryDirectory() as td:
            rp = os.path.join(td, "sessions", "2026", "12", "13", f"rollout-2026-12-13T12-55-00-{sid}.jsonl")
            _write_rollout(rp, records)
            s = runner.CodexSession(sid, cwd="/home/ada/workspace", account="codex")
            s._path = rp
            self.assertTrue(s.read_db())
            # Must immediately drop working to False (last_step is kind=17 error, not kind=14 user)
            self.assertFalse(s.working)
            err = runner._extract_turn_db_error(s.steps, s.retried_steps, 0)
            self.assertIsNotNone(err)
            self.assertEqual(err[1], "workspace routing discovery unauthorized (401)")
            self.assertTrue(codex_engine.is_codex_auth_error(err[1]))
            self.assertFalse(codex_engine.is_codex_auth_error("You've hit your usage limit."))

    def test_codex_recover_gateway_auth_on_401_pulls_and_refreshes(self):
        with tempfile.TemporaryDirectory() as td:
            slot = os.path.join(td, "slot")
            os.makedirs(slot)
            auth_p = os.path.join(slot, "auth.json")
            with open(auth_p, "w", encoding="utf-8") as f:
                json.dump({"auth_mode": "chatgpt", "tokens": {"access_token": "tok-old-plus", "refresh_token": ""}}, f)
            with open(os.path.join(td, "llm.json"), "w", encoding="utf-8") as f:
                json.dump({"api_key": "k-master"}, f)
            acc = {
                "id": "codex",
                "dir": slot,
                "auth_kind": "codex-gateway-token",
                "gateway_url": "https://gateway.test/litellm/admin/chatgpt-auth/token",
            }
            calls = []
            state = {"tok": "tok-old-plus"}

            class FakeResp:
                def __init__(self, status, data):
                    self.status = status
                    self._data = data
                def read(self):
                    return json.dumps(self._data).encode()
                def __enter__(self):
                    return self
                def __exit__(self, *a):
                    return False

            def fake_urlopen(req, timeout=20):
                calls.append((req.get_method(), req.full_url))
                if req.full_url.endswith("/refresh"):
                    state["tok"] = "tok-new-pro"
                    return FakeResp(200, {"refreshed": True})
                return FakeResp(200, {"access_token": state["tok"], "id_token": "id1", "account_id": "acc1"})

            codex_engine._TOKEN_SYNC_AT.pop(slot, None)
            codex_engine._GATEWAY_REFRESH_AT.pop(slot, None)
            with mock.patch.object(codex_engine.urllib.request, "urlopen", side_effect=fake_urlopen):
                ok = codex_engine.recover_gateway_auth_on_401(acc, state_dir=td, refresh_cooldown=60.0)
            self.assertTrue(ok)
            self.assertEqual(
                calls,
                [
                    ("GET", "https://gateway.test/litellm/admin/chatgpt-auth/token"),
                    ("POST", "https://gateway.test/litellm/admin/chatgpt-auth/refresh"),
                    ("GET", "https://gateway.test/litellm/admin/chatgpt-auth/token"),
                ],
            )
            saved = json.load(open(auth_p))
            self.assertEqual(saved["tokens"]["access_token"], "tok-new-pro")
            self.assertEqual(saved["tokens"]["refresh_token"], "")

            # Immediate second 401 while token is unchanged must obey cooldown and NOT spam POST /refresh.
            calls.clear()
            with mock.patch.object(codex_engine.urllib.request, "urlopen", side_effect=fake_urlopen):
                ok2 = codex_engine.recover_gateway_auth_on_401(acc, state_dir=td, refresh_cooldown=60.0)
            self.assertFalse(ok2)
            self.assertEqual(calls, [("GET", "https://gateway.test/litellm/admin/chatgpt-auth/token")])

    def test_codex_prompt_401_auto_recovers_restarts_host_and_retries_once(self):
        sid = "01a26c07-63ca-7873-9491-94e0dd8c05ff"
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with tempfile.TemporaryDirectory() as td:
            rp = os.path.join(td, f"rollout-2026-12-13T12-55-00-{sid}.jsonl")
            auth_p = os.path.join(td, "auth.json")
            with open(auth_p, "w", encoding="utf-8") as f:
                json.dump({"tokens": {"access_token": "tok-old"}}, f)
            _write_rollout(rp, [{"timestamp": now_iso, "type": "session_meta", "payload": {"id": sid, "cwd": td}}])

            s = runner.CodexSession(sid, cwd=td, account="codex")
            s._path = rp
            s.loaded = True
            s.turn = True
            s.read_db()

            st = runner.Store.__new__(runner.Store)
            st.lock = runner.threading.RLock()
            st.sessions = {sid: s}
            st.live_seq = 0
            st.wake = lambda: None
            done_calls = []
            st._prompt_done = lambda sess, items, last_error=None, last_stop=None: done_calls.append((last_error, last_stop))
            st._ensure_agy_model_before_prompt = lambda _s: None
            st._pop_queue_locked = lambda _s: []

            class FakeAcp:
                stopped = False
                codex_auth_mtime = os.path.getmtime(auth_p)
                ready = runner.threading.Event()
                restarts = 0
                prompt_calls = 0

                def restart(self):
                    self.restarts += 1
                    self.codex_auth_mtime = os.path.getmtime(auth_p)
                    self.ready.set()

                def call(self, method, params, timeout=None):
                    if method == "session/prompt":
                        self.prompt_calls += 1
                        with open(rp, "a", encoding="utf-8") as f:
                            if self.prompt_calls == 1:
                                f.write(json.dumps({"timestamp": now_iso, "type": "event_msg", "payload": {"type": "user_message", "message": "升级成 pro 了"}}) + "\n")
                                f.write(json.dumps({"timestamp": now_iso, "type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1", "error": {"message": "workspace routing discovery unauthorized (401)", "codex_error_info": "other"}}}) + "\n")
                            else:
                                f.write(json.dumps({"timestamp": now_iso, "type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已恢复 Pro"}]}}) + "\n")
                                f.write(json.dumps({"timestamp": now_iso, "type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t2", "last_agent_message": "已恢复 Pro"}}) + "\n")
                        return {"stopReason": "end_turn"}
                    return {}

            fake_acp = FakeAcp()
            fake_acp.ready.set()
            st.acp_of = lambda _s: fake_acp
            st.rpc = lambda _s: fake_acp
            reloaded = []
            def fake_ensure_loaded(sess):
                reloaded.append(sess.id)
                sess.loaded = True
            st.ensure_loaded = fake_ensure_loaded

            def fake_recover(_acc):
                with open(auth_p, "w", encoding="utf-8") as f:
                    json.dump({"tokens": {"access_token": "tok-new-pro"}}, f)
                os.utime(auth_p, (time.time() + 5, time.time() + 5))
                return True

            item = {"id": "u1", "kind": "user", "text": "升级成 pro 了", "ts": time.time()}
            s.sent["u1"] = [{"type": "text", "text": "升级成 pro 了"}]
            with mock.patch.object(codex_engine, "codex_account_by_id", return_value={"id": "codex", "dir": td, "auth_kind": "codex-gateway-token"}), \
                 mock.patch.object(codex_engine, "recover_gateway_auth_on_401", side_effect=fake_recover), \
                 mock.patch.object(runner, "remember_author"):
                st._prompt(s, [item])

            self.assertEqual(fake_acp.restarts, 1)
            self.assertEqual(fake_acp.prompt_calls, 2)
            self.assertEqual(reloaded, [sid])
            self.assertEqual(done_calls, [(None, "end_turn")])
            self.assertFalse(s.turn)

            # Negative path: if gateway refresh fails (no new token), surface error immediately without hanging.
            fake_acp.restarts = 0
            fake_acp.prompt_calls = 0
            done_calls.clear()
            s.turn = True
            item2 = {"id": "u2", "kind": "user", "text": "retry me", "ts": time.time()}
            s.sent["u2"] = [{"type": "text", "text": "retry me"}]
            with mock.patch.object(codex_engine, "codex_account_by_id", return_value={"id": "codex", "dir": td, "auth_kind": "codex-gateway-token"}), \
                 mock.patch.object(codex_engine, "recover_gateway_auth_on_401", return_value=False):
                st._prompt(s, [item2])
            self.assertEqual(fake_acp.restarts, 0)
            self.assertEqual(fake_acp.prompt_calls, 1)
            self.assertFalse(s.turn)
            self.assertFalse(s.working)
            self.assertEqual(done_calls, [("workspace routing discovery unauthorized (401)", "end_turn")])

    def test_scan_codex_exec_js_handles_non_ascii_alpha(self):
        # Regression: Chinese chars satisfy str.isalpha() but not ASCII _JS_IDENT_RE, which used to
        # crash _scan_codex_exec_js with AttributeError and abort CodexSession.read_db() mid-file.
        import tools
        c, kind = tools.extract_codex_exec({"input": 'const x = /中文/g; await tools.exec_command({cmd: "echo ok"});'})
        self.assertEqual(kind, "exec")
        self.assertEqual(c, "echo ok")

    def test_context_compacted_emits_unified_event_and_suppresses_slash_compact(self):
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "rollout.jsonl")
            lines = [
                json.dumps({"timestamp": "2026-12-18T10:00:00Z", "type": "event_msg", "payload": {"type": "user_message", "message": "/compact"}}),
                json.dumps({"timestamp": "2026-12-18T10:00:02Z", "type": "event_msg", "payload": {"type": "context_compacted"}}),
                json.dumps({"timestamp": "2026-12-18T10:00:05Z", "type": "event_msg", "payload": {"type": "user_message", "message": "继续"}}),
            ]
            with open(p, "w", encoding="utf-8") as f:
                f.write("\n".join(lines) + "\n")
            s = runner.CodexSession("codex-ev-1", td)
            s._path = p
            self.assertTrue(s.read_db())
            kinds = [(it.get("kind"), it.get("event"), it.get("text")) for it in s.db_items]
            self.assertEqual(kinds, [
                ("event", "compacted", "Context compacted"),
                ("user", None, "继续"),
            ])
            self.assertEqual(s.db_items[0].get("meta"), {"trigger": "auto"})


if __name__ == "__main__":
    unittest.main()
