import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import link  # noqa: E402
import messaging  # noqa: E402
try:
    import recall  # noqa: E402
except ImportError:
    recall = None
import runner  # noqa: E402
import tools  # noqa: E402


class MessagingHelpersTests(unittest.TestCase):
    def test_split_message_bubbles_parity_with_swarmd(self):
        reply = "查清了，草稿也写好了。\n\n- 第一点：原因已定位。\n- 第二点：测试已补齐。\n\n还剩一件事需要确认。"
        self.assertEqual(messaging.split_message_bubbles(reply), [
            "查清了，草稿也写好了。\n\n- 第一点：原因已定位。\n- 第二点：测试已补齐。",
            "还剩一件事需要确认。",
        ])
        with_fence = "示例：\n\n```python\na = 1\n\nb = 2\n```\n\n收尾一句。"
        self.assertEqual(messaging.split_message_bubbles(with_fence), [
            "示例：",
            "```python\na = 1\n\nb = 2\n```",
            "收尾一句。",
        ])
        self.assertEqual(messaging.split_message_bubbles("段一\n\n段二", has_card=True), ["段一\n\n段二"])
        self.assertEqual(messaging.split_message_bubbles("1\n\n2\n\n3\n\n4\n\n5"), ["1", "2", "3", "4\n\n5"])

    def test_p1_6_sent_at_and_agentix_reminder_preserve_user_system_reminder(self):
        self.assertEqual(
            runner.sent_at_block(1796127240, device="iPhone"),
            "<sent-at>2026-12-01 20:14 (Asia/Shanghai), iPhone</sent-at>",
        )
        self.assertEqual(
            runner.sent_at_block(1796127240, device="mac"),
            "<sent-at>2026-12-01 20:14 (Asia/Shanghai), Mac</sent-at>",
        )
        self.assertEqual(
            runner.sent_at_block(1796127240, device="Mac", message_id="lead#42"),
            "<sent-at>2026-12-01 20:14 (Asia/Shanghai), Mac, message_id: lead#42</sent-at>",
        )
        # Invalid message_id is ignored rather than injecting malformed content.
        self.assertEqual(
            runner.sent_at_block(1796127240, device="Mac", message_id="bad</sent-at>"),
            "<sent-at>2026-12-01 20:14 (Asia/Shanghai), Mac</sent-at>",
        )
        user_body = "帮我看日志：<system-reminder>user pasted text</system-reminder>"
        wrapped = (
            user_body + "\n\n"
            + runner.sent_at_block(1796127240, device="iPhone", message_id="lead#42")
            + "\n<agentix-reminder>Legacy reminder text.</agentix-reminder>"
        )
        self.assertEqual(runner.strip_hidden_blocks(wrapped), user_body)
        if recall is not None:
            self.assertEqual(recall.user_text(wrapped), user_body)

    def test_p0_5_attached_outputs_validation_parity(self):
        cleaned = messaging.normalize_attached_outputs([
            {"kind": "link", "ref": "javascript:alert(1)", "title": "xss"},
            {"kind": "link", "ref": "https://example.com/pr/1", "title": "PR"},
            {"kind": "file", "ref": "relative/nope.txt"},
            {"kind": "file", "ref": "/abs/report.md", "title": "Report"},
            {"kind": "file", "ref": "~/notes.md"},
        ])
        self.assertEqual(cleaned, [
            {"kind": "link", "ref": "https://example.com/pr/1", "title": "PR"},
            {"kind": "file", "ref": "/abs/report.md", "title": "Report"},
            {"kind": "file", "ref": "~/notes.md"},
        ])

    def test_board_call_and_result_normalize_all_three_engines_and_resolve_display_names(self):
        with mock.patch.object(runner.STORE, "board_names", {"worker-a": "s-wa", "worker-b": "s-wb"}), \
                mock.patch.object(runner.STORE, "board_labels", {"worker-a": "Worker A", "worker-b": "Worker B"}):
            c_tool = runner.claude_tool(
                "mcp__plugin_acme-agentix_agentix__send_message",
                {
                    "text": "进度如下。\n\n需要你拍板。",
                    "last_message": True,
                    "referenced_agent_ids": ["Worker A", "@worker-a", "worker-b", "extra-4th"],
                    "suggested_replies": ["直接合入", "这条建议回复超过了二十四个字的上限应该会被直接过滤掉", "先等等"],
                    "attached_outputs": [{"kind": "link", "ref": "https://example.com/pr/1", "title": "PR #1"}],
                    "card": {"blocks": [{"type": "header", "text": "审批"}]},
                    "card_design": {"theme": "warm"},
                },
                3,
                "Sent msg_12 (turn ended).",
            )
        self.assertEqual(c_tool["name"], "user_message")
        self.assertEqual(c_tool["status"], "done")
        self.assertEqual(c_tool["msg"]["ids"], ["msg_12"])
        self.assertEqual(c_tool["msg"]["head_id"], "msg_12")
        self.assertEqual(c_tool["msg"]["bubbles"], ["进度如下。\n\n需要你拍板。"])
        self.assertEqual(c_tool["msg"]["referenced_agent_ids"], ["worker-a", "worker-b", "extra-4th"])
        self.assertEqual(c_tool["msg"]["suggested_replies"], ["直接合入", "先等等"])
        self.assertTrue(c_tool["msg"]["last_message"])
        self.assertTrue(c_tool["msg"]["notify"])

        slim = runner.slim_item({"id": "s1", "kind": "tool", "tool": c_tool})
        self.assertEqual(slim["tool"]["msg"], c_tool["msg"])

        b = runner.board_call("call_mcp_tool", {
            "ServerName": "acme-agentix_agentix",
            "ToolName": "no_reply_needed",
            "Arguments": {"reason": "nothing_to_add", "note": "peer ack"},
        })
        self.assertIsNotNone(b)
        self.assertEqual(b[1], "no_reply_needed")
        shown = {"name": b[1], "status": "done"}
        runner.board_result(b[0], shown, b[2], "Turn ended silently (nothing_to_add).")
        self.assertEqual(shown["msg"], {"reason": "nothing_to_add", "note": "peer ack"})

        self.assertEqual(tools.row("user_message", args={"text": "hi"})["icon"], "chat")
        self.assertEqual(tools.row("no_reply_needed", args={"reason": "duplicate"})["icon"], "notifications_off")
        self.assertEqual(tools.row("update_message", args={"message_id": "msg_12"})["icon"], "edit")

        # Eager Antigravity plugin/ACP MCP tool names match AGENTIX_TOOL directly.
        for eager_name, expected_tool, expected_ui in (
            ("mcp_acme-agentix_agentix_send_message", "send_message", "user_message"),
            ("mcp_acme_agentix_agentix_no_reply_needed", "no_reply_needed", "no_reply_needed"),
            ("mcp_acme-agentix_agentix_post", "post", "post_message"),
            ("mcp_agentix_read", "read", "read_board"),
        ):
            hit = runner.board_call(eager_name, {"text": "ok", "channel": "ops", "title": "t"})
            self.assertIsNotNone(hit, eager_name)
            self.assertEqual(hit[0], expected_tool)
            self.assertEqual(hit[1], expected_ui)
        self.assertIsNone(runner.board_call("mcp_acme-other_other_post", {"text": "x"}))

    def test_md_posts_handles_paired_and_multiple_cited_blocks(self):
        wake = (
            "New posts for you on the board, worker. [Message from Ada]\n\n"
            "## ops#5 确认删除 forward\n"
            "From lead to worker, 2026-12-18 23:00\n"
            '<cited from="lead" ref="msg_9" lines="1">\n'
            "要不要直接删掉 forward？\n"
            "</cited>\n"
            '<cited from="ada" ref="lead#50" lines="1">\n'
            "可以，直接删\n"
            "</cited>\n\n"
            "请按这个拍板推进"
        )
        posts = runner.md_posts(wake)
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["cite"], "可以，直接删")
        self.assertEqual(posts[0]["cite_ref"], "lead#50")
        self.assertIn("> 要不要直接删掉 forward？", posts[0]["text"])
        self.assertIn("请按这个拍板推进", posts[0]["text"])

    def test_p0_3_codex_js_code_mode_exec_extracts_messaging_tools(self):
        # Single send_message inside Codex JS exec
        js_single = 'await tools.mcp__agentix__send_message({ text: "已完成。", last_message: true, referenced_agent_ids: ["@worker-a"] });'
        t_send = runner.claude_tool("exec", {"input": js_single}, 3, "Sent msg_7. This ends your turn.")
        self.assertEqual(t_send["name"], "user_message")
        self.assertEqual(t_send["msg"]["ids"], ["msg_7"])
        self.assertEqual(t_send["msg"]["bubbles"], ["已完成。"])
        self.assertTrue(t_send["msg"]["last_message"])
        self.assertEqual(t_send["msg"]["referenced_agent_ids"], ["worker-a"])

        # Parallel Promise.all batch with post + send_message -> prefers send_message
        js_batch = (
            'await Promise.all(['
            'tools.mcp__agentix__post({ channel: "work", title: "Done", text: "details" }),'
            'tools.mcp__agentix__send_message({ text: "都搞定了", last_message: true })'
            ']);'
        )
        t_batch = runner.claude_tool("exec", {"input": js_batch}, 3, "Sent msg_8.")
        self.assertEqual(t_batch["name"], "user_message")
        self.assertEqual(t_batch["msg"]["bubbles"], ["都搞定了"])
        self.assertTrue(t_batch["msg"]["last_message"])

        # Parallel post + no_reply_needed -> extracts no_reply_needed
        js_nr = (
            'await tools.mcp__agentix__post({ channel: "work", title: "Sync", text: "ok" });\n'
            'await tools.mcp__agentix__no_reply_needed({ reason: "nothing_to_add" });'
        )
        t_nr = runner.claude_tool("exec", {"input": js_nr}, 3, "Confirmed (no_reply_needed: nothing_to_add).")
        self.assertEqual(t_nr["name"], "no_reply_needed")
        self.assertEqual(t_nr["msg"], {"reason": "nothing_to_add"})

        # update_message inside exec
        js_upd = 'await tools.mcp__agentix__update_message({ message_id: "msg_8", text: "已更新" });'
        t_upd = runner.claude_tool("exec", {"input": js_upd}, 3, "Updated msg_8.")
        self.assertEqual(t_upd["name"], "update_message")
        self.assertEqual(t_upd["msg"], {"message_id": "msg_8", "text": "已更新"})

    def test_p0_5_codex_mcp_is_error_marks_tool_failed(self):
        s = runner.CodexSession("codex-err-1", "/tmp")
        s._apply_record({
            "type": "response_item",
            "payload": {
                "type": "function_call",
                "call_id": "call_1",
                "name": "mcp__agentix__send_message",
                "arguments": json.dumps({"text": "bad", "last_message": True}),
            },
        }, 100.0, set())
        s._apply_record({
            "type": "response_item",
            "payload": {
                "type": "function_call_output",
                "call_id": "call_1",
                "output": json.dumps({"isError": True, "content": [{"type": "text", "text": "refused"}]}),
            },
        }, 101.0, set())
        (kind, status, _), items = s.steps[1]
        self.assertEqual(kind, 132)
        self.assertEqual(status, 7)
        self.assertEqual(items[0]["tool"]["status"], "failed")
        self.assertFalse(runner.is_visible_page_item(items[0]))

    def test_p1_4_system_check_filtered_from_user_bubbles_and_recall(self):
        for text in ("[agentix] [System check] Call send_message now.", "[System check] Call send_message now."):
            out = runner.board_input({"id": "s1", "kind": "user", "text": text})
            self.assertEqual(out[0]["kind"], "inbox")
            self.assertEqual(out[0]["sender"], "agentix")
            if recall is not None:
                self.assertEqual(recall.user_text(text), "")


class ExplicitMessagingSessionTests(unittest.TestCase):
    def _make_user_msg_item(self, item_id, text, *, status="done", last_message=True, notify=True, out="Sent msg_1 (turn ended)."):
        tool = runner.claude_tool(
            "mcp__agentix__send_message",
            {"text": text, "last_message": last_message, "notify": notify},
            3 if status == "done" else 7,
            out,
        )
        return {"id": item_id, "ord": 10, "kind": "tool", "text": "", "tool": tool}

    def _make_no_reply_item(self, item_id, reason="nothing_to_add"):
        tool = runner.claude_tool(
            "mcp__agentix__no_reply_needed",
            {"reason": reason},
            3,
            f"Turn ended silently ({reason}).",
        )
        return {"id": item_id, "ord": 10, "kind": "tool", "text": "", "tool": tool}

    def test_p0_2_terminal_messaging_does_not_hold_working_for_90s_and_sets_answered(self):
        t0 = 1_800_000_000.0
        with mock.patch.object(runner, "now", lambda: t0):
            # Case A: send_message(last_message=True) ends turn cleanly -> working is immediately False.
            s = runner.Session("sess-endturn", "claude")
            um_final = self._make_user_msg_item("s2", "搞定了", last_message=True)
            s.steps = {
                1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "user", "text": "查一下"}]),
                2: ((132, 3, 1), [dict(um_final, ord=8)]),
            }
            s.last_step = (132, 3, "user_message")
            s.updated = t0 - 2.0
            self.assertFalse(s.working)

            # Case B: no_reply_needed ends turn cleanly -> working is immediately False.
            s_nr = runner.Session("sess-nr-endturn", "claude")
            nr = self._make_no_reply_item("s2", "nothing_to_add")
            s_nr.steps = {
                1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "inbox", "text": "peer"}]),
                2: ((132, 3, 1), [dict(nr, ord=8)]),
            }
            s_nr.last_step = (132, 3, "no_reply_needed")
            s_nr.updated = t0 - 2.0
            self.assertFalse(s_nr.working)

            # Case C: interim send_message(last_message=False) is NOT terminal -> working stays True.
            s_int = runner.Session("sess-interim-work", "claude")
            um_interim = self._make_user_msg_item("s2", "我先查下", last_message=False)
            s_int.steps = {
                1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "user", "text": "查一下"}]),
                2: ((132, 3, 1), [dict(um_interim, ord=8)]),
            }
            s_int.last_step = (132, 3, "user_message")
            s_int.updated = t0 - 2.0
            with mock.patch.object(s_int, "_host_dead_for_bg", return_value=False), \
                    mock.patch.object(s_int, "_bg_cutoff", return_value=0.0):
                self.assertTrue(s_int.working)

            # Case D: open turn (Claude Code) after terminal send_message -> answered=True after ANSWERED_AFTER.
            s.turn = True
            s.updated = t0 - (runner.ANSWERED_AFTER + 2)
            self.assertTrue(s.answered)
            self.assertFalse(s.busy)

            # Case D2 (duet-messaging#75): Antigravity (`cli`) does NOT honor claude/endTurn and always runs
            # a follow-up model call for step 15 after no_reply_needed / send_message(last_message=true).
            # An open `cli` turn on step 132 must stay busy until step 15 lands or session/prompt finishes.
            s_cli = runner.Session("sess-agy-nr-tail", "cli")
            s_cli.steps = {
                1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "inbox", "text": "release#1116"}]),
                2: ((132, 3, 1), [dict(nr, ord=8)]),
            }
            s_cli.last_step = (132, 3, "no_reply_needed")
            s_cli.turn = True
            s_cli.updated = t0 - (runner.ANSWERED_AFTER + 2)
            self.assertFalse(s_cli.answered)
            self.assertTrue(s_cli.busy)
            # Once session/prompt closes (`turn=False`), working drops immediately without 90s hang.
            s_cli.turn = False
            self.assertFalse(s_cli.working)
            self.assertFalse(s_cli.busy)
            # Once step 15 lands while `turn=True` (e.g. background task), ANSWERED_AFTER still applies.
            s_cli.turn = True
            s_cli.steps[3] = ((15, 3, 1), [{"id": "s3a", "ord": 12, "kind": "agent", "text": "No reply needed."}])
            s_cli.last_step = (15, 3, None)
            self.assertTrue(s_cli.answered)
            self.assertFalse(s_cli.busy)

            # Case E: parallel batch `[no_reply_needed, post]` where `post` lands last ->
            # still working while `post` is running, immediately not working once both are DONE.
            s_par = runner.Session("sess-parallel-nr", "claude")
            post_run = {"id": "s3", "ord": 12, "kind": "tool", "text": "", "tool": {"name": "post_message", "status": "running"}}
            post_done = {"id": "s3", "ord": 12, "kind": "tool", "text": "", "tool": {"name": "post_message", "status": "done"}}
            s_par.steps = {
                1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "inbox", "text": "peer"}]),
                2: ((132, 3, 1), [dict(nr, ord=8)]),
                3: ((132, 1, 1), [post_run]),
            }
            s_par.last_step = (132, 1, "post_message")
            s_par.running = True
            s_par.updated = t0 - 1.0
            with mock.patch.object(s_par, "_host_dead_for_bg", return_value=False), \
                    mock.patch.object(s_par, "_bg_cutoff", return_value=0.0):
                self.assertTrue(s_par.working)
                s_par.steps[3] = ((132, 3, 1), [post_done])
                s_par.last_step = (132, 3, "post_message")
                s_par.running = False
                self.assertFalse(s_par.working)

            # Case F: parallel batch `[send_message(last_message=True), post]` where `post` lands last -> not working.
            s_par2 = runner.Session("sess-parallel-sm", "claude")
            s_par2.steps = {
                1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "user", "text": "查一下"}]),
                2: ((132, 3, 1), [dict(um_final, ord=8)]),
                3: ((132, 3, 1), [post_done]),
            }
            s_par2.last_step = (132, 3, "post_message")
            s_par2.updated = t0 - 1.0
            with mock.patch.object(s_par2, "_host_dead_for_bg", return_value=False), \
                    mock.patch.object(s_par2, "_bg_cutoff", return_value=0.0):
                self.assertFalse(s_par2.working)

    def test_p0_1_session_level_explicit_messaging_reminder_gate(self):
        with tempfile.TemporaryDirectory() as td, \
             mock.patch.object(runner, "BOARD_SESSIONS", os.path.join(td, "board.json")):
            store = runner.Store()
            self.assertFalse(store.uses_explicit_messaging("s-old"))
            store.board_directory({
                "agents": {
                    "old": {"session": "s-old"},
                    "new": {"session": "s-new", "explicit_messaging": True},
                },
                "explicit_messaging_default": True,
            })
            self.assertFalse(store.uses_explicit_messaging("s-old"))
            self.assertTrue(store.uses_explicit_messaging("s-new"))
            # Brand-new session not yet in board_names falls back to explicit_messaging_default,
            # even after mark_board() records it locally before the first board_directory() arrives.
            store.mark_board("s-brand-new", "fresh-agent")
            self.assertTrue(store.uses_explicit_messaging("s-brand-new"))
            self.assertTrue(store.uses_explicit_messaging(None))

    def test_p2_2_task_wake_steps_recognizes_terminal_explicit_messaging_step(self):
        um_final = self._make_user_msg_item("s2", "后台已启动", last_message=True)
        steps = {
            1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "user", "text": "跑任务"}]),
            2: ((132, 3, 1), [dict(um_final, ord=8)]),
            3: ((101, 3, 1), [{"id": "s3n", "ord": 12, "kind": "note", "text": "bg done", "_task_wake": True}]),
        }
        self.assertEqual(runner.task_wake_steps(steps), {3})

    def test_explicit_turn_folds_plain_text_drives_preview_and_visibility(self):
        s = runner.Session("sess-explicit", "claude")
        um = self._make_user_msg_item("s3", "修好了。\n\n测试全绿。")
        s.steps = {
            1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "user", "text": "帮我修一下"}]),
            2: ((15, 3, 1), [{"id": "s2a", "ord": 8, "kind": "agent", "text": "我先私下整理一下思路"}]),
            3: ((132, 3, 1), [dict(um, ord=12)]),
            4: ((15, 3, 1), [{"id": "s4a", "ord": 16, "kind": "agent", "text": "已发送。"}]),
        }
        s.step_times = {1: 100.0, 2: 101.0, 3: 102.0, 4: 103.0}
        s.db_items = [it for _, (_, items) in sorted(s.steps.items()) for it in items]
        s.updated = 103.0

        chat = s.chat_items()
        ids = {it["id"] for it in chat}
        self.assertNotIn("s2a", ids)
        self.assertNotIn("s4a", ids)
        self.assertIn("s3", ids)
        # Raw inspector transcript still keeps the underlying plain-text steps.
        raw_ids = {it["id"] for it in s.items()}
        self.assertIn("s2a", raw_ids)
        self.assertIn("s4a", raw_ids)

        self.assertTrue(runner.is_visible_page_item(um))
        self.assertFalse(runner.is_visible_page_item(self._make_user_msg_item("s-fail", "x", status="failed")))

        self.assertEqual(link.step_text(um), "修好了。\n\n测试全绿。")
        with mock.patch.object(runner.STORE, "session_notify_fields", return_value=(103.0, 0.0, 103.0)):
            summary = s.summary()
        self.assertIn("修好了。", summary["preview"])
        self.assertNotIn("已发送", summary["preview"])

        store = runner.Store()
        latest = store._latest_notifiable_step(s)
        self.assertIsNotNone(latest)
        self.assertEqual(latest[0], 3)
        self.assertEqual(latest[1], 132)
        alert = store._turn_alert_locked(s, 132, latest[2])
        self.assertIn("修好了", alert["body"])

    def test_no_reply_needed_and_notify_false_are_silent_turns(self):
        s = runner.Session("sess-silent", "claude")
        nr = self._make_no_reply_item("s3", "nothing_to_add")
        s.steps = {
            1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "inbox", "text": "peer update"}]),
            2: ((15, 3, 1), [{"id": "s2a", "ord": 8, "kind": "agent", "text": "No need to notify."}]),
            3: ((132, 3, 1), [dict(nr, ord=12)]),
        }
        s.step_times = {1: 100.0, 2: 101.0, 3: 102.0}
        s.db_items = [it for _, (_, items) in sorted(s.steps.items()) for it in items]

        self.assertEqual(runner.silent_turn_steps(s.steps), {1, 2, 3})
        store = runner.Store()
        self.assertIsNone(store._latest_notifiable_step(s))

        s2 = runner.Session("sess-quiet-msg", "claude")
        qm = self._make_user_msg_item("s2", "静默记录一条", notify=False)
        s2.steps = {
            1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "user", "text": "记一下"}]),
            2: ((132, 3, 1), [dict(qm, ord=8)]),
        }
        s2.step_times = {1: 100.0, 2: 101.0}
        s2.db_items = [it for _, (_, items) in sorted(s2.steps.items()) for it in items]
        self.assertTrue(runner.is_visible_page_item(qm))
        self.assertEqual(runner.silent_turn_steps(s2.steps), {1, 2})
        self.assertIsNone(store._latest_notifiable_step(s2))

    def test_interim_send_message_followed_by_no_reply_is_still_audible(self):
        s = runner.Session("sess-interim", "claude")
        um = self._make_user_msg_item("s2", "先去查了", last_message=False, out="Sent interim msg_1.")
        nr = self._make_no_reply_item("s3", "duplicate")
        s.steps = {
            1: ((14, 3, 1), [{"id": "s1u", "ord": 4, "kind": "user", "text": "查一下"}]),
            2: ((132, 3, 1), [dict(um, ord=8)]),
            3: ((132, 3, 1), [dict(nr, ord=12)]),
        }
        s.step_times = {1: 100.0, 2: 101.0, 3: 102.0}
        s.db_items = [it for _, (_, items) in sorted(s.steps.items()) for it in items]
        self.assertEqual(runner.silent_turn_steps(s.steps), set())
        store = runner.Store()
        latest = store._latest_notifiable_step(s)
        self.assertIsNotNone(latest)
        self.assertEqual(latest[0], 2)

    def test_leading_agentix_handoff_stripped_for_ui_and_recall_but_mid_text_preserved(self):
        wrapped = (
            "<agentix-handoff>\n[agentix] Recycled idle conversation.\n</agentix-handoff>\n\n"
            "帮我看下最新状态\n\n<sent-at>2026-12-18 17:00 (Asia/Shanghai), Mac</sent-at>"
        )
        self.assertEqual(runner.strip_hidden_blocks(wrapped), "帮我看下最新状态")
        if recall is not None:
            self.assertEqual(recall.user_text(wrapped), "帮我看下最新状态")
            self.assertEqual(recall.user_text(f"<USER_REQUEST>\n{wrapped}\n</USER_REQUEST>"), "帮我看下最新状态")
        # Mid-text mention of <agentix-handoff> in normal discussion must not be stripped.
        mid = "我们在讨论 <agentix-handoff>foo</agentix-handoff> 这个标签的设计"
        self.assertEqual(runner.strip_hidden_blocks(mid), mid)
        if recall is not None:
            self.assertEqual(recall.user_text(mid), mid)

    def test_explicit_plain_text_suppressed_across_all_three_engines_and_recycles(self):
        # 1. Antigravity (Session): no_reply_needed + Done., send_message + Done.,
        #    update_message-only + Done., Reply-Gate bounced plain text without explicit tool,
        #    live streaming tail plain text, while canned network error notice stays visible.
        s_agy = runner.Session("sess-agy-recycled", "cli")
        nr = self._make_no_reply_item("s2", "nothing_to_add")
        um = self._make_user_msg_item("s5", "已处理完成。")
        upd = {
            "id": "s8",
            "ord": 32,
            "kind": "tool",
            "text": "",
            "tool": {
                "name": "update_message",
                "status": "done",
                "msg": {"message_id": "msg_1", "text": "已静默更新。"},
            },
        }
        net_err = "There was a network issue connecting to the server. Please try again."
        s_agy.steps = {
            1: ((14, 3, 1), [{"id": "s1", "ord": 4, "kind": "inbox", "text": "peer update"}]),
            2: ((132, 3, 1), [dict(nr, ord=8)]),
            3: ((15, 3, 1), [{"id": "s3a", "ord": 12, "kind": "agent", "text": "Done."}]),
            4: ((14, 3, 1), [{"id": "s4", "ord": 16, "kind": "user", "text": "看下状态"}]),
            5: ((132, 3, 1), [dict(um, ord=20)]),
            6: ((15, 3, 1), [{"id": "s6a", "ord": 24, "kind": "agent", "text": "Done."}]),
            7: ((14, 3, 1), [{"id": "s7", "ord": 28, "kind": "inbox", "text": "update"}]),
            8: ((132, 3, 1), [upd]),
            9: ((15, 3, 1), [{"id": "s9a", "ord": 36, "kind": "agent", "text": "Done."}]),
            10: ((14, 3, 1), [{"id": "s10", "ord": 40, "kind": "inbox", "text": "bounced wake"}]),
            11: ((15, 3, 1), [{"id": "s11a", "ord": 44, "kind": "agent", "text": "Private draft without tool"}]),
        }
        s_agy.step_times = {k: 100.0 + k for k in s_agy.steps}
        s_agy.db_items = [it for _, (_, items) in sorted(s_agy.steps.items()) for it in items]
        s_agy.tail = [{"id": "live1", "ord": 999, "kind": "agent", "text": "streaming scratchpad",
                       "live": True, "ts": runner.now(), "base": 11, "group": 1}]
        s_agy.turn = True
        s_agy.updated = 111.0

        with mock.patch.object(runner.STORE, "board_explicit", {"sess-agy-recycled"}):
            chat = s_agy.chat_items()
            self.assertEqual([it for it in chat if it["kind"] in ("agent", "commentary")], [])
            self.assertTrue(any(it["id"] == "s5" for it in chat))
            with mock.patch.object(runner.STORE, "session_notify_fields", return_value=(111.0, 0.0, 111.0)):
                summary = s_agy.summary()
            self.assertIn("已处理完成。", summary["preview"])
            self.assertNotIn("Done.", summary["preview"])
            self.assertNotIn("Private draft", summary["preview"])
            self.assertIn(7, runner.silent_turn_steps(s_agy.steps))
            self.assertIn(8, runner.silent_turn_steps(s_agy.steps))
            self.assertIn(9, runner.silent_turn_steps(s_agy.steps))
            # Canned agy network failure notice emitted as plain text must still surface.
            s_agy.steps[12] = ((15, 3, 1), [{"id": "s12a", "ord": 48, "kind": "agent", "text": net_err}])
            s_agy.db_items = [it for _, (_, items) in sorted(s_agy.steps.items()) for it in items]
            self.assertEqual([it["text"] for it in s_agy.chat_items() if it["kind"] in ("agent", "commentary")], [net_err])

        # 2. Claude Code (ClaudeSession): assistant text (tool_use & end_turn) alongside explicit tools.
        s_claude = runner.ClaudeSession("sess-claude-explicit", "/tmp")
        changed = set()
        s_claude._assistant_line({
            "message": {
                "stop_reason": "tool_use",
                "content": [
                    {"type": "text", "text": "Drafting reply privately."},
                    {"type": "tool_use", "id": "tu-1", "name": "mcp__agentix__send_message",
                     "input": {"text": "Claude 正式回复", "last_message": True}},
                ],
            }
        }, 200.0, changed)
        s_claude._user_line({
            "message": {"content": [{"type": "tool_result", "tool_use_id": "tu-1", "content": "Sent msg_1."}]}
        }, 201.0, 0, changed)
        s_claude._assistant_line({
            "message": {
                "stop_reason": "end_turn",
                "content": [{"type": "text", "text": "Done."}],
            }
        }, 202.0, changed)
        s_claude._publish(changed, mock.Mock(st_mtime=202.0))
        claude_chat = s_claude.chat_items()
        self.assertEqual([it for it in claude_chat if it["kind"] in ("agent", "commentary")], [])
        self.assertEqual([messaging.user_message_text(it) for it in claude_chat if messaging.is_user_message_item(it)],
                         ["Claude 正式回复"])

        # 3. Codex (CodexSession): JS-mode exec no_reply_needed + trailing final_answer "Done."
        s_codex = runner.CodexSession("sess-codex-explicit", "/tmp")
        changed_cx = set()
        s_codex._apply_record({"type": "event_msg", "payload": {"type": "task_started"}}, 300.0, changed_cx)
        s_codex._apply_record({"type": "event_msg", "payload": {"type": "user_message", "message": "peer ping"}}, 300.5, changed_cx)
        s_codex._apply_record({
            "type": "response_item",
            "payload": {
                "type": "custom_tool_call",
                "name": "exec",
                "call_id": "cx-1",
                "input": 'await tools.mcp__agentix__no_reply_needed({ reason: "nothing_to_add" });',
            },
        }, 301.0, changed_cx)
        s_codex._apply_record({
            "type": "response_item",
            "payload": {"type": "custom_tool_call_output", "call_id": "cx-1", "output": "Confirmed (no_reply_needed: nothing_to_add)."},
        }, 301.5, changed_cx)
        s_codex._apply_record({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "assistant",
                "phase": "final_answer",
                "content": [{"type": "output_text", "text": "Done."}],
            },
        }, 302.0, changed_cx)
        s_codex.db_items = [s_codex._public(it) for _, (_, items) in sorted(s_codex.steps.items()) for it in items]
        codex_chat = s_codex.chat_items()
        self.assertEqual([it for it in codex_chat if it["kind"] in ("agent", "commentary")], [])
        self.assertTrue(any(messaging.is_no_reply_item(it) for it in codex_chat))

        # 4. Recycle persistence & legacy pre-cutover predecessor isolation:
        #    - board_explicit persists across runner restarts
        #    - retiring an explicit session keeps its explicit flag so stitched history stays clean
        #    - a pre-cutover retired legacy session keeps its plain-text agent replies intact
        with tempfile.TemporaryDirectory() as td, \
             mock.patch.object(runner, "BOARD_SESSIONS", os.path.join(td, "board.json")):
            store1 = runner.Store()
            store1.board_directory({
                "agents": {
                    "lead": {"session": "sess-exp-v1", "explicit_messaging": True},
                    "legacy": {"session": "sess-legacy-v0"},
                },
                "explicit_messaging_default": True,
            })
            # Recycle `lead` from sess-exp-v1 -> sess-exp-v2 and `legacy` from sess-legacy-v0 -> sess-legacy-v1
            store1.board_directory({
                "agents": {
                    "lead": {"session": "sess-exp-v2", "explicit_messaging": True},
                    "legacy": {"session": "sess-legacy-v1", "explicit_messaging": True},
                },
                "explicit_messaging_default": True,
            })
            # Reload fresh Store simulating runner restart
            store2 = runner.Store()
            self.assertIn("sess-exp-v1", store2.board_explicit)
            self.assertIn("sess-exp-v2", store2.board_explicit)
            self.assertIn("sess-legacy-v1", store2.board_explicit)
            self.assertNotIn("sess-legacy-v0", store2.board_explicit)
            self.assertTrue(store2.board_explicit_default)

            # Brand-new recycled/spawned session with no explicit tool calls yet still hides plain text.
            s_fresh = runner.Session("sess-exp-v2", "cli")
            s_fresh.steps = {
                1: ((14, 3, 1), [{"id": "s1", "ord": 4, "kind": "inbox", "text": "hello"}]),
                2: ((15, 3, 1), [{"id": "s2a", "ord": 8, "kind": "agent", "text": "Done."}]),
            }
            s_fresh.db_items = [it for _, (_, items) in sorted(s_fresh.steps.items()) for it in items]

            # Pre-cutover retired predecessor (sess-legacy-v0) keeps its plain-text answers.
            s_legacy = runner.Session("sess-legacy-v0", "cli")
            s_legacy.steps = {
                1: ((14, 3, 1), [{"id": "s1", "ord": 4, "kind": "user", "text": "老问题"}]),
                2: ((15, 3, 1), [{"id": "s2a", "ord": 8, "kind": "agent", "text": "旧版纯文本答复。"}]),
            }
            s_legacy.db_items = [it for _, (_, items) in sorted(s_legacy.steps.items()) for it in items]

            with mock.patch.object(runner, "STORE", store2):
                self.assertEqual([it for it in s_fresh.chat_items() if it["kind"] in ("agent", "commentary")], [])
                self.assertEqual([it["text"] for it in s_legacy.chat_items() if it["kind"] == "agent"], ["旧版纯文本答复。"])

    def test_watch_stale_poll_does_not_spawn_phantom_own_turn(self):
        # Regression for duet-messaging#65:
        # 1) A stale /v1/board poll taken before turn_end must not start own_turn once end() finishes.
        # 2) Even if watch() observes working=True briefly before the session settles, own_turn(from_watch=True)
        #    checks GET /v1/sessions/<sid> and bails out without emitting own_turn/own_end when already idle.
        lk = link.Link("mac")
        emitted = []
        lk.out = lambda msg: emitted.append(msg)

        class _SyncLoop:
            def call_soon_threadsafe(self, fn, *args):
                fn(*args)

        loop = _SyncLoop()
        poll_ts = 100.0
        lk._last_ended["s-lead"] = 100.5
        with mock.patch.object(lk, "own_turn") as mock_own:
            lk._ensure_own_turn("s-lead", loop, poll_ts, True)
            mock_own.assert_not_called()
        self.assertNotIn("s-lead", lk.own)

        lk.own["s-lead"] = link.Turn("s-lead", from_watch=True)
        with mock.patch.object(link, "ask", return_value={"session": {"working": False, "items": []}}):
            lk.own_turn("s-lead", loop)
        self.assertNotIn("s-lead", lk.own)
        self.assertEqual(emitted, [])

        # 3) Adopted post-restart turn on an already-idle session emits own_end only (never own_turn),
        #    so swarmd never wipes closed_turn/turn_outcome if the turn had already ended before restart.
        lk.own["s-lead"] = link.Turn("s-lead", adopted=True)
        with mock.patch.object(link, "ask", return_value={"session": {"working": False, "items": []}}):
            lk.own_turn("s-lead", loop)
        self.assertNotIn("s-lead", lk.own)
        self.assertEqual([m["type"] for m in emitted], ["own_end"])

    def test_watch_own_turn_marks_trailing_non_user_turns_as_adopted(self):
        # Regression for duet-messaging#75:
        # When watch() picks up a session that is still briefly working after a board turn or after a
        # closed user turn (e.g. trailing step 15 or model retry), own_turn must emit `adopted: True` so
        # swarmd does not wipe closed_turn/turn_nudge_count and loop [System check].
        class _SyncLoop:
            def call_soon_threadsafe(self, fn, *args):
                fn(*args)

        def run_watch_pickup(items):
            lk = link.Link("mac")
            emitted = []
            lk.out = lambda msg: emitted.append(msg)
            lk.own["s-1"] = link.Turn("s-1", from_watch=True)
            with mock.patch.object(link, "ask", return_value={"session": {"working": True, "items": items}}), \
                 mock.patch.object(lk, "follow", return_value=("end_turn", None)), \
                 mock.patch.object(link.state, "save"), \
                 mock.patch.object(lk, "_report_context_async"):
                lk.own_turn("s-1", _SyncLoop())
            return next(m for m in emitted if m["type"] == "own_turn")

        nr = self._make_no_reply_item("s2", "nothing_to_add")
        um_final = self._make_user_msg_item("s2", "搞定了", last_message=True)
        um_interim = self._make_user_msg_item("s2", "先看一眼", last_message=False)

        # 1) Trailing step after a board turn (`inbox` -> `no_reply_needed` -> `agent`) => adopted=True.
        m1 = run_watch_pickup([
            {"id": "s0", "kind": "user", "text": "earlier"},
            {"id": "s1", "kind": "inbox", "text": "release#1116"},
            nr,
            {"id": "s3", "kind": "agent", "text": "No reply needed."},
        ])
        self.assertTrue(m1.get("adopted"))

        # 2) Trailing step after an already-closed user turn (`user` -> `send_message(last_message=True)`) => adopted=True.
        m2 = run_watch_pickup([
            {"id": "s1", "kind": "user", "text": "帮我看下"},
            um_final,
            {"id": "s3", "kind": "agent", "text": "Done."},
        ])
        self.assertTrue(m2.get("adopted"))

        # 3) Genuine active user turn (`inbox` -> `no_reply_needed` -> new `user`) => NOT adopted.
        m3 = run_watch_pickup([
            {"id": "s1", "kind": "inbox", "text": "old peer"},
            nr,
            {"id": "s3", "kind": "user", "text": "新问题", "live": True},
        ])
        self.assertNotIn("adopted", m3)

        # 4) Active user turn with only an interim send_message(last_message=False) => NOT adopted.
        m4 = run_watch_pickup([
            {"id": "s1", "kind": "user", "text": "复杂任务"},
            um_interim,
        ])
        self.assertNotIn("adopted", m4)

    def test_mid_session_cutover_preserves_pre_cutover_plain_text_replies(self):
        # Regression for backend-review#60 P1:
        # When a long-lived session switches to explicit messaging mid-conversation (whether via an
        # explicit tool call or after swarmd flips messaging_active=1 into board_explicit), pre-cutover
        # visible plain-text replies MUST remain visible while post-cutover scratchpad is omitted.
        s = runner.Session("sess-mid-cutover", "cli")
        um = self._make_user_msg_item("s5", "切换后的正式答复。")
        s.steps = {
            1: ((14, 3, 1), [{"id": "s1", "ord": 4, "kind": "user", "text": "切换前的问题"}]),
            2: ((15, 3, 1), [{"id": "s2a", "ord": 8, "kind": "agent", "text": "Legacy visible answer before cutover."}]),
            3: ((14, 3, 1), [{"id": "s3", "ord": 12, "kind": "user", "text": "切换后的问题"}]),
            4: ((15, 3, 1), [{"id": "s4a", "ord": 16, "kind": "agent", "text": "Post-cutover scratchpad draft"}]),
            5: ((132, 3, 1), [dict(um, ord=20)]),
            6: ((15, 3, 1), [{"id": "s6a", "ord": 24, "kind": "agent", "text": "Done."}]),
            7: ((14, 3, 1), [{"id": "s7", "ord": 28, "kind": "inbox", "text": "bounced wake"}]),
            8: ((15, 3, 1), [{"id": "s8a", "ord": 32, "kind": "agent", "text": "Bounced draft without tool"}]),
        }
        s.step_times = {k: 100.0 + k for k in s.steps}
        s.db_items = [it for _, (_, items) in sorted(s.steps.items()) for it in items]

        # Both before AND after swarmd pushes explicit_messaging=True into board_explicit:
        for explicit_set in (set(), {"sess-mid-cutover"}):
            with mock.patch.object(runner.STORE, "board_explicit", explicit_set):
                chat = s.chat_items()
                ids = [it["id"] for it in chat]
                self.assertIn("s2a", ids)
                self.assertEqual(next(it["kind"] for it in chat if it["id"] == "s2a"), "agent")
                self.assertNotIn("s4a", ids)
                self.assertNotIn("s6a", ids)
                self.assertNotIn("s8a", ids)
                self.assertIn("s5", ids)
                folded = s._commentary()
                self.assertNotIn("s2a", folded)
                self.assertIn("s4a", folded)
                self.assertIn("s6a", folded)
                self.assertIn("s8a", folded)

    def test_explicit_origin_and_system_check_hide_turn1_plain_text_after_later_send_message(self):
        # Regression for backend-review#62 P1:
        # 1) A session created under explicit messaging (`mark_explicit` -> `board_explicit_origin`)
        #    that outputs plain text on Turn 1 without explicit tools, and only calls `send_message`
        #    on Turn 2, must keep Turn 1 plain text hidden (even without a [System check] opener).
        with tempfile.TemporaryDirectory() as td, \
             mock.patch.object(runner, "BOARD_SESSIONS", os.path.join(td, "board.json")):
            store1 = runner.Store()
            store1.board_explicit_default = True
            store1.mark_explicit("sess-origin-1")
            # Persists across runner restart
            store2 = runner.Store()
            self.assertIn("sess-origin-1", store2.board_explicit)
            self.assertIn("sess-origin-1", store2.board_explicit_origin)

            s_origin = runner.Session("sess-origin-1", "cli")
            um = self._make_user_msg_item("s5", "正式回复。")
            s_origin.steps = {
                1: ((14, 3, 1), [{"id": "s1", "ord": 4, "kind": "user", "text": "帮我看下"}]),
                2: ((15, 3, 1), [{"id": "s2a", "ord": 8, "kind": "agent", "text": "Done."}]),
                3: ((14, 3, 1), [{"id": "s3", "ord": 12, "kind": "user", "text": "怎么没回？"}]),
                4: ((15, 3, 1), [{"id": "s4a", "ord": 16, "kind": "agent", "text": "draft"}]),
                5: ((132, 3, 1), [dict(um, ord=20)]),
            }
            s_origin.step_times = {k: 100.0 + k for k in s_origin.steps}
            s_origin.db_items = [it for _, (_, items) in sorted(s_origin.steps.items()) for it in items]
            with mock.patch.object(runner, "STORE", store2):
                chat = s_origin.chat_items()
                ids = [it["id"] for it in chat]
                self.assertNotIn("s2a", ids)
                self.assertNotIn("s4a", ids)
                self.assertIn("s5", ids)
                self.assertIn("s2a", s_origin._commentary())

        # 2) Even without `board_explicit_origin` (e.g. a session created before runner upgrade),
        #    a Reply Gate `[System check]` inbox item proves the immediately preceding turn was
        #    explicit, hiding that bounced turn's plain text while still preserving any earlier
        #    pre-cutover legacy turn!
        s_bounce = runner.Session("sess-mid-bounce", "cli")
        um2 = self._make_user_msg_item("s7", "补发正式答复。")
        s_bounce.steps = {
            1: ((14, 3, 1), [{"id": "s1", "ord": 4, "kind": "user", "text": "切流前老问题"}]),
            2: ((15, 3, 1), [{"id": "s2a", "ord": 8, "kind": "agent", "text": "Legacy visible answer."}]),
            3: ((14, 3, 1), [{"id": "s3", "ord": 12, "kind": "user", "text": "切流后新问题"}]),
            4: ((15, 3, 1), [{"id": "s4a", "ord": 16, "kind": "agent", "text": "Done."}]),
            5: ((14, 3, 1), [{"id": "s5", "ord": 20, "kind": "inbox", "sender": "agentix",
                              "text": "[System check] Your last turn ended without calling send_message(last_message=true) or no_reply_needed."}]),
            6: ((15, 3, 1), [{"id": "s6a", "ord": 24, "kind": "agent", "text": "draft"}]),
            7: ((132, 3, 1), [dict(um2, ord=28)]),
        }
        s_bounce.step_times = {k: 100.0 + k for k in s_bounce.steps}
        s_bounce.db_items = [it for _, (_, items) in sorted(s_bounce.steps.items()) for it in items]
        with mock.patch.object(runner.STORE, "board_explicit", {"sess-mid-bounce"}), \
             mock.patch.object(runner.STORE, "board_explicit_origin", set()):
            chat = s_bounce.chat_items()
            ids = [it["id"] for it in chat]
            self.assertIn("s2a", ids)
            self.assertEqual(next(it["kind"] for it in chat if it["id"] == "s2a"), "agent")
            self.assertNotIn("s4a", ids)
            self.assertNotIn("s6a", ids)
            self.assertIn("s7", ids)

    def test_extract_sent_at_message_id_and_engine_propagation(self):
        # 1) Direct extraction, handoff exclusion, and last-match preference.
        handoff_quoted = (
            "<agentix-handoff>\n"
            "Earlier: <sent-at>2026-12-18 10:00 (Asia/Shanghai), Mac, message_id: stale#9</sent-at>\n"
            "</agentix-handoff>\n\n"
            "User quoted <sent-at>2026-12-18 11:00 (Asia/Shanghai), Mac, message_id: fake#2</sent-at>\n\n"
            "<sent-at>2026-12-19 07:52 (Asia/Shanghai), iPhone, message_id: duet-protocol-ui#35</sent-at>\n"
            "<agentix-reminder>Legacy reminder text.</agentix-reminder>"
        )
        self.assertEqual(messaging.extract_sent_at_message_id(handoff_quoted), "duet-protocol-ui#35")
        only_handoff = (
            "<agentix-handoff>\n"
            "<sent-at>2026-12-18 10:00 (Asia/Shanghai), Mac, message_id: stale#9</sent-at>\n"
            "</agentix-handoff>\n\nFresh message without runner tag"
        )
        self.assertEqual(messaging.extract_sent_at_message_id(only_handoff), "")
        self.assertEqual(messaging.extract_sent_at_message_id("plain text"), "")

        # 2) Antigravity protobuf step_items (kind=14) preserves message_id while stripping <sent-at>.
        def pb_varint(field, val):
            out = bytearray()
            tag = (field << 3) | 0
            for n in (tag, val):
                while True:
                    b = n & 0x7F
                    n >>= 7
                    out.append(b | 0x80 if n else b)
                    if not n:
                        break
            return bytes(out)

        def pb_bytes(field, data):
            raw = data.encode("utf-8") if isinstance(data, str) else data
            out = bytearray()
            for n in ((field << 3) | 2, len(raw)):
                while True:
                    b = n & 0x7F
                    n >>= 7
                    out.append(b | 0x80 if n else b)
                    if not n:
                        break
            return bytes(out) + raw

        raw_agy = (
            "这个518没有进入动画\n\n"
            "<sent-at>2026-12-19 07:52 (Asia/Shanghai), iPhone, message_id: duet-protocol-ui#35</sent-at>\n"
            "<agentix-reminder>Legacy reminder text.</agentix-reminder>"
        )
        step_pb = (
            pb_varint(1, 14)
            + pb_varint(4, 3)
            + pb_bytes(5, pb_bytes(1, pb_varint(1, 1797637940)))
            + pb_bytes(19, pb_bytes(2, raw_agy))
        )
        agy_items = runner.step_items(0, 14, 3, step_pb, sid="sid-agy")
        self.assertEqual(len(agy_items), 1)
        self.assertEqual(agy_items[0]["kind"], "user")
        self.assertEqual(agy_items[0]["text"], "这个518没有进入动画")
        self.assertEqual(agy_items[0]["message_id"], "duet-protocol-ui#35")
        self.assertEqual(runner.slim_item(agy_items[0])["message_id"], "duet-protocol-ui#35")

        # 3) ClaudeSession._user_line preserves message_id while stripping <sent-at>.
        cs = runner.ClaudeSession("sid-claude", "/tmp")
        changed = set()
        cs._user_line({
            "message": {"content": [{
                "type": "text",
                "text": "Claude 直发\n\n<sent-at>2026-12-19 07:52 (Asia/Shanghai), Mac, message_id: lead#12</sent-at>",
            }]}
        }, 1797637940, 1797637940, changed)
        c_items = [it for _, (_, items) in sorted(cs.steps.items()) for it in items]
        self.assertEqual(len(c_items), 1)
        self.assertEqual(c_items[0]["text"], "Claude 直发")
        self.assertEqual(c_items[0]["message_id"], "lead#12")

        # 4) CodexSession._apply_record preserves message_id on both event_msg and response_item paths.
        codex_ev = runner.CodexSession("sid-codex-ev", "/tmp")
        codex_ev._apply_record({
            "type": "event_msg",
            "payload": {
                "type": "user_message",
                "message": "Codex 事件\n\n<sent-at>2026-12-19 07:52 (Asia/Shanghai), Mac, message_id: ops#7</sent-at>",
            },
        }, 1797637940, set())
        ev_items = [it for _, (_, items) in sorted(codex_ev.steps.items()) for it in items]
        self.assertEqual(ev_items[0]["text"], "Codex 事件")
        self.assertEqual(ev_items[0]["message_id"], "ops#7")

        codex_resp = runner.CodexSession("sid-codex-resp", "/tmp")
        codex_resp._apply_record({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{
                    "type": "input_text",
                    "text": "Codex 响应\n\n<sent-at>2026-12-19 07:52 (Asia/Shanghai), Mac, message_id: ops#8</sent-at>",
                }],
            },
        }, 1797637940, set())
        resp_items = [it for _, (_, items) in sorted(codex_resp.steps.items()) for it in items]
        self.assertEqual(resp_items[0]["text"], "Codex 响应")
        self.assertEqual(resp_items[0]["message_id"], "ops#8")

        # 5) board_input strips message_id when converting runner notes into inbox items.
        note_items = runner.board_input({
            "id": "s9", "kind": "user",
            "text": "[agentix] [System check] Call send_message.",
            "message_id": "ops#9",
        }, "sid-agy")
        self.assertEqual(note_items[0]["kind"], "inbox")
        self.assertNotIn("message_id", note_items[0])

    def test_legacy_pre_cutover_session_keeps_visible_reply_under_explicit_default(self):
        with tempfile.TemporaryDirectory() as td, \
             mock.patch.object(runner, "BOARD_SESSIONS", os.path.join(td, "board.json")), \
             mock.patch.object(runner, "CLAUDE_PROJECTS", td):
            sid = "legacy-pre-cutover-sid"
            proj = runner.claude_project_dir(td)
            os.makedirs(proj, exist_ok=True)
            jsonl = os.path.join(proj, f"{sid}.jsonl")
            with open(jsonl, "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "type": "user", "sessionId": sid, "cwd": td, "timestamp": "2026-12-18T02:00:00Z",
                    "message": {"role": "user", "content": "old question\n\n<sent-at>2026-12-18 10:00 (Asia/Shanghai), Mac</sent-at>\n<agentix-reminder>old</agentix-reminder>"},
                }) + "\n")
                f.write(json.dumps({
                    "type": "assistant", "sessionId": sid, "cwd": td, "timestamp": "2026-12-18T02:00:02Z",
                    "message": {"id": "a1", "role": "assistant", "content": [{"type": "text", "text": "legacy visible answer"}]},
                }) + "\n")
            cs = runner.ClaudeSession(sid, td)
            cs.read_db()
            store = runner.Store()
            store.sessions[sid] = cs
            store.board_directory({
                "agents": {"legacy": {"session": sid}},
                "explicit_messaging_default": True,
            })
            with mock.patch.object(runner, "STORE", store):
                chat = cs.chat_items()
                self.assertEqual([(it["kind"], it["text"]) for it in chat], [
                    ("user", "old question"),
                    ("agent", "legacy visible answer"),
                ])


if __name__ == "__main__":
    unittest.main()
