import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ["RUNNER_NO_AGY"] = "1"
os.environ["RUNNER_APNS_CONFIG"] = "/nonexistent"
import runner


class Midstream400ClassifierTests(unittest.TestCase):
    def test_classifies_real_midstream_400_with_thought_progress(self):
        st = runner._new_stream_state(100.0)
        runner._record_stream_update(st, "agent_thought_chunk", {}, 105.0, text="Planning next tool batch...")
        ok, reason = runner.classify_midstream_400(
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
            st,
        )
        self.assertTrue(ok)
        self.assertEqual(reason, "midstream_400")

    def test_classifies_midstream_400_with_db_prev_progress_or_tool_call_or_real_text(self):
        # 1. DB kind=15 thought progress even if live stream missed chunks
        ok, reason = runner.classify_midstream_400(
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
            runner._new_stream_state(100.0),
            db_prev_progress=True,
        )
        self.assertTrue(ok)
        self.assertEqual(reason, "midstream_400")

        # 2. Non-error streamed assistant text
        st_text = runner._new_stream_state(100.0)
        runner._record_stream_update(st_text, "agent_message_chunk", {}, 102.0, text="I will now update the config files.")
        ok, reason = runner.classify_midstream_400(
            "Internal error: API Error: 400 invalid_request_error",
            st_text,
        )
        self.assertTrue(ok)
        self.assertEqual(reason, "midstream_400")

        # 3. Started tool_call in current wave
        st_tool = runner._new_stream_state(100.0)
        runner._record_stream_update(st_tool, "tool_call", {"status": "in_progress"}, 103.0)
        ok, reason = runner.classify_midstream_400(
            "transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.",
            st_tool,
        )
        self.assertTrue(ok)
        self.assertEqual(reason, "midstream_400")

    def test_rejects_zero_progress_and_error_echo_input_400(self):
        # 1. Zero generation progress
        ok, reason = runner.classify_midstream_400(
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
            runner._new_stream_state(100.0),
        )
        self.assertFalse(ok)
        self.assertEqual(reason, "no_generation_progress")

        # 2. Engine echoed the 400 error text itself as a single agent_message_chunk
        for echoed in (
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
            "API Error: 400 Request contains an invalid argument",
            "Error: Request contains an invalid argument.",
        ):
            st = runner._new_stream_state(100.0)
            runner._record_stream_update(st, "agent_message_chunk", {}, 100.2, text=echoed)
            ok, reason = runner.classify_midstream_400(
                "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
                st,
            )
            self.assertFalse(ok, f"echoed error must not count as progress: {echoed!r}")
            self.assertEqual(reason, "no_generation_progress")

        # 3. DB shows error immediately after tool/user step (no kind=15 model step)
        st_stale_tool = runner._new_stream_state(100.0)
        st_stale_tool["wave_tool_started"] = 1
        ok, reason = runner.classify_midstream_400(
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
            st_stale_tool,
            db_prev_progress=False,
            db_prev_non_model=True,
        )
        self.assertFalse(ok)
        self.assertEqual(reason, "no_generation_progress")

    def test_rejects_non_recoverable_input_400_even_with_progress(self):
        st = runner._new_stream_state(100.0)
        runner._record_stream_update(st, "agent_thought_chunk", {}, 105.0, text="Substantive thinking...")
        non_recoverable_errors = [
            "API Error: 400 prompt is too long: 215000 tokens > 200000 maximum",
            "INVALID_ARGUMENT (code 400): input token count exceeds the maximum number of tokens",
            "HTTP 400: maximum context length exceeded",
            "API Error: 400 Could not process image: unsupported media type",
            "INVALID_ARGUMENT (code 400): unsupported mime_type image/heic",
            "INVALID_ARGUMENT (code 400): function_declarations[12].parameters.properties[values].items.items: missing field",
            "API Error: 400 messages.14.content.0: unexpected tool_use_id found in tool_result blocks",
            "API Error: 400 Invalid signature in thinking block",
            "HTTP 400: invalid api_key authentication failed",
            "API Error: 400 Your credit balance is too low",
            "INVALID_ARGUMENT (code 400): unsupported model foo-bar",
            "HTTP 400: blocked by content filter safety policy",
        ]
        for msg in non_recoverable_errors:
            ok, reason = runner.classify_midstream_400(msg, st)
            self.assertFalse(ok, f"must never auto-heal non-recoverable 400: {msg!r}")
            self.assertEqual(reason, "non_recoverable_400", msg)

    def test_rejects_non_400_and_control_states(self):
        st = runner._new_stream_state(100.0)
        runner._record_stream_update(st, "agent_thought_chunk", {}, 105.0, text="Thinking...")

        for msg in (
            "RESOURCE_EXHAUSTED (code 429): Individual quota reached.",
            "Internal error: API Error: 529 Overloaded.",
            'API error (attempt 1): request failed: Post "...": EOF',
            "refusal",
            "agy restarted",
        ):
            ok, reason = runner.classify_midstream_400(msg, st)
            self.assertFalse(ok, msg)
            self.assertEqual(reason, "not_400", msg)

        self.assertEqual(
            runner.classify_midstream_400("INVALID_ARGUMENT (code 400)", st, cancelled=True),
            (False, "cancelled"),
        )
        self.assertEqual(
            runner.classify_midstream_400("INVALID_ARGUMENT (code 400)", st, stop="cancelled"),
            (False, "cancelled"),
        )
        self.assertEqual(
            runner.classify_midstream_400("INVALID_ARGUMENT (code 400)", st, detached=True),
            (False, "detached"),
        )
        self.assertEqual(
            runner.classify_midstream_400("INVALID_ARGUMENT (code 400)", st, already_retried=True),
            (False, "already_retried"),
        )

    def test_wave_resets_when_tool_finishes(self):
        st = runner._new_stream_state(100.0)
        runner._record_stream_update(st, "agent_thought_chunk", {}, 101.0, text="Reading file...")
        runner._record_stream_update(st, "tool_call", {"status": "in_progress"}, 102.0)
        self.assertGreater(st["wave_thought_chars"], 0)
        self.assertEqual(st["wave_tool_started"], 1)

        # Tool finishes -> next model call starts from clean 0 progress.
        runner._record_stream_update(st, "tool_call_update", {"status": "completed"}, 103.0)
        self.assertEqual(st["wave_thought_chars"], 0)
        self.assertEqual(st["wave_text_chars"], 0)
        self.assertEqual(st["wave_tool_started"], 0)

        # If next model call immediately fails with generic 400 (e.g. bad tool output), no false positive!
        ok, reason = runner.classify_midstream_400(
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
            st,
        )
        self.assertFalse(ok)
        self.assertEqual(reason, "no_generation_progress")


class Midstream400RetriedErrorsTests(unittest.TestCase):
    def test_auto_heal_continuation_hides_transient_400_on_success_and_keeps_failure(self):
        heal_items = runner.board_input(
            {"id": "s139", "kind": "user", "text": runner.MIDSTREAM_400_HEAL_TEXT, "ts": 102},
            "sid-test",
        )
        self.assertEqual(heal_items[0]["kind"], "inbox")
        self.assertEqual(heal_items[0]["sender"], "agentix")

        # 1. Mid-stream 400 -> auto-heal -> recovered reply: hides step 138
        steps_ok = {
            137: ((15, 7, 1), [{"id": "s137t", "kind": "thought", "text": "thinking..."}]),
            138: ((17, 3, 1), [{"id": "s138", "kind": "error", "text": "INVALID_ARGUMENT (code 400): Request contains an invalid argument."}]),
            139: ((14, 3, 1), heal_items),
            140: ((15, 3, 1), [{"id": "s140a", "kind": "agent", "text": "Recovered!"}]),
        }
        self.assertEqual(runner.retried_errors(steps_ok), {138})

        # 2. Mid-stream 400 -> auto-heal -> second 400: hides 138, keeps final error 141 visible
        steps_still_failed = dict(steps_ok)
        steps_still_failed[140] = ((15, 7, 1), [{"id": "s140t", "kind": "thought", "text": "retrying..."}])
        steps_still_failed[141] = ((17, 3, 1), [{"id": "s141", "kind": "error", "text": "INVALID_ARGUMENT (code 400): Request contains an invalid argument."}])
        self.assertEqual(runner.retried_errors(steps_still_failed), {138})

        # 3. Normal user message after a 400 still preserves the earlier error step
        steps_normal_user = {
            137: ((15, 7, 1), [{"id": "s137t", "kind": "thought", "text": "thinking..."}]),
            138: ((17, 3, 1), [{"id": "s138", "kind": "error", "text": "INVALID_ARGUMENT (code 400): Request contains an invalid argument."}]),
            139: ((14, 3, 1), [{"id": "s139", "kind": "user", "text": "继续"}]),
            140: ((15, 3, 1), [{"id": "s140a", "kind": "agent", "text": "ok"}]),
        }
        self.assertEqual(runner.retried_errors(steps_normal_user), set())


class Midstream400PromptHealTests(unittest.TestCase):
    def _make_session(self, sid, source="cli"):
        s = runner.ClaudeSession(sid, "/tmp") if source == "claude" else runner.Session(sid, "cli")
        s.cwd = "/tmp"
        s.turn = True
        runner.STORE.sessions[sid] = s
        # Loaded into whichever agy process this machine would give it (one per folder on cloud, one at
        # $HOME on the work Mac).
        s.loaded = True
        self.addCleanup(lambda: runner.STORE.sessions.pop(sid, None))
        return s

    def _make_item(self, s, text="Run the multi-step plan"):
        item_id = "live-test-1"
        item = {"id": item_id, "ord": 2050000001, "kind": "user", "text": text, "ts": runner.now(), "live": True, "base": s.user_steps}
        s.sent[item_id] = [{"type": "text", "text": text}]
        return item

    def test_rpc_midstream_400_retries_once_generically_and_recovers(self):
        sid = "400-rpc-recover"
        s = self._make_session(sid)
        item = self._make_item(s)
        prompts_seen = []
        turn_states_on_call = []

        class FakeRpc:
            def call(self, method, params, timeout=None):
                self.assert_method = method
                prompts_seen.append(params["prompt"])
                turn_states_on_call.append(s.turn)
                if len(prompts_seen) == 1:
                    runner.STORE.on_notify("session/update", {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Working through complex plan..."}},
                    })
                    raise runner.AcpError("transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.")
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Done cleanly."}},
                })
                return {"stopReason": "end_turn"}

        telemetry_events = []
        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author") as rem_auth, \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
             mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact"), \
             mock.patch.object(runner.TELEMETRY, "record", side_effect=lambda k, **kw: telemetry_events.append((k, kw))), \
             mock.patch.object(s, "load_db", return_value=None):
            runner.STORE._prompt(s, [item])

        self.assertEqual(len(prompts_seen), 2)
        self.assertEqual(turn_states_on_call, [True, True])
        retry_text = prompts_seen[1][0]["text"]
        self.assertIn(runner.MIDSTREAM_400_HEAL_MARKER, retry_text)
        self.assertNotIn("spawn", retry_text.lower())
        rem_auth.assert_called_once_with(sid, runner.MIDSTREAM_400_HEAL_TEXT, "runner")
        self.assertFalse(s.turn)
        self.assertEqual([p for p in s.pending if p.get("kind") == "error"], [])
        self.assertTrue(any(k == "midstream_400_heal" for k, _ in telemetry_events))

    def test_agy_db_midstream_400_end_turn_retries_once_and_hides_transient_error(self):
        """Real Antigravity behavior: session/prompt returns stopReason='end_turn' while writing
        step kind=15 status=7 (thought) + step kind=17 (INVALID_ARGUMENT code 400) to SQLite."""
        sid = "400-db-recover"
        s = self._make_session(sid)
        s.steps = {
            1: ((14, 3, 1), [{"id": "s1", "kind": "user", "text": "older", "ts": 10}]),
            2: ((15, 3, 1), [{"id": "s2a", "kind": "agent", "text": "older reply", "ts": 11}]),
        }
        item = self._make_item(s, "Launch the task")
        calls = []

        class FakeRpc:
            def call(self, method, params, timeout=None):
                calls.append(params["prompt"])
                if len(calls) == 1:
                    runner.STORE.on_notify("session/update", {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Preparing parallel tool calls..."}},
                    })
                    # agy echoes error text as final chunk and returns end_turn
                    runner.STORE.on_notify("session/update", {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "INVALID_ARGUMENT (code 400): Request contains an invalid argument."}},
                    })
                return {"stopReason": "end_turn"}

        def fake_load_db():
            if len(calls) == 1:
                return {
                    3: ((14, 3, 1), [{"id": "s3", "kind": "user", "text": "Launch the task", "ts": 20}]),
                    4: ((15, 7, 1), [{"id": "s4t", "kind": "thought", "text": "Preparing parallel tool calls...", "ts": 21}]),
                    5: ((17, 3, 1), [{"id": "s5", "kind": "error", "text": "INVALID_ARGUMENT (code 400): Request contains an invalid argument.", "ts": 25}]),
                }
            heal_rendered = runner.board_input({"id": "s6", "kind": "user", "text": runner.MIDSTREAM_400_HEAL_TEXT, "ts": 26}, sid)
            return {
                6: ((14, 3, 1), heal_rendered),
                7: ((15, 3, 1), [{"id": "s7a", "kind": "agent", "text": "Recovered cleanly!", "ts": 30}]),
            }

        def fake_apply_db(plan):
            s.steps.update(plan)
            s.retried_steps = runner.retried_errors(s.steps)
            s.db_items = [it for idx in sorted(s.steps) if idx not in s.retried_steps for it in s.steps[idx][1]]
            s.user_steps = sum(1 for v in s.steps.values() if v[0][0] == 14)
            s.planner_done = max((idx for idx, v in s.steps.items() if v[0][0] == 15 and v[0][1] in runner.DONE), default=-1)
            return True

        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author"), \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
             mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact"), \
             mock.patch.object(s, "load_db", side_effect=fake_load_db), \
             mock.patch.object(s, "apply_db", side_effect=fake_apply_db):
            runner.STORE._prompt(s, [item])

        self.assertEqual(len(calls), 2)
        self.assertIn(5, s.retried_steps)
        self.assertEqual([it for it in s.db_items if it.get("kind") == "error"], [])
        self.assertEqual([p for p in s.pending if p.get("kind") == "error"], [])
        self.assertFalse(s.turn)

    def test_midstream_400_retry_still_failing_stops_after_one_retry_and_exposes_error(self):
        sid = "400-bounded-fail"
        s = self._make_session(sid)
        item = self._make_item(s)
        calls = []

        class FakeRpc:
            def call(self, method, params, timeout=None):
                calls.append(params["prompt"])
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Attempt %d thinking..." % len(calls)}},
                })
                raise runner.AcpError("INVALID_ARGUMENT (code 400): Request contains an invalid argument.")

        telemetry_events = []
        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author"), \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
             mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact") as compact_mock, \
             mock.patch.object(runner.TELEMETRY, "record", side_effect=lambda k, **kw: telemetry_events.append((k, kw))), \
             mock.patch.object(s, "load_db", return_value=None):
            runner.STORE._prompt(s, [item])

        # Strictly 1 retry (2 calls total), never loops
        self.assertEqual(len(calls), 2)
        self.assertFalse(s.turn)
        errs = [p for p in s.pending if p.get("kind") == "error"]
        self.assertEqual(len(errs), 1)
        self.assertIn("INVALID_ARGUMENT (code 400)", errs[0]["text"])
        self.assertTrue(any(k == "midstream_400_heal_failed" for k, _ in telemetry_events))
        compact_mock.assert_not_called()

    def test_zero_progress_and_non_recoverable_400_never_trigger_retry(self):
        cases = [
            ("400-zero-progress", False, "INVALID_ARGUMENT (code 400): Request contains an invalid argument."),
            ("400-context-limit", True, "API Error: 400 prompt is too long: 210000 tokens > 200000 maximum"),
            ("400-bad-image", True, "INVALID_ARGUMENT (code 400): Could not process image mime_type"),
            ("400-auth", True, "HTTP 400: invalid api_key authentication failed"),
        ]
        for sid, emit_thought, err_msg in cases:
            with self.subTest(sid=sid):
                s = self._make_session(sid)
                item = self._make_item(s)
                calls = []

                class FakeRpc:
                    def call(self, method, params, timeout=None):
                        calls.append(params["prompt"])
                        if emit_thought:
                            runner.STORE.on_notify("session/update", {
                                "sessionId": sid,
                                "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Thinking..."}},
                            })
                        raise runner.AcpError(err_msg)

                with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
                     mock.patch.object(runner, "remember_author") as rem_auth, \
                     mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
                     mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact"), \
                     mock.patch.object(s, "load_db", return_value=None):
                    runner.STORE._prompt(s, [item])

                self.assertEqual(len(calls), 1, f"{sid} must not retry")
                rem_auth.assert_not_called()
                errs = [p for p in s.pending if p.get("kind") == "error"]
                self.assertEqual(len(errs), 1)
                self.assertEqual(errs[0]["text"], err_msg)

    def test_tool_output_causing_next_wave_input_400_never_triggers_retry(self):
        sid = "400-after-tool-wave-reset"
        s = self._make_session(sid)
        item = self._make_item(s)
        calls = []

        class FakeRpc:
            def call(self, method, params, timeout=None):
                calls.append(params["prompt"])
                # Wave 1: thought + tool call succeeds
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Reading image file..."}},
                })
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "tool_call", "toolCallId": "tc1", "status": "in_progress"},
                })
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc1", "status": "completed"},
                })
                # Wave 2: immediately fails on input-side 400 with 0 generation progress
                raise runner.AcpError("INVALID_ARGUMENT (code 400): Request contains an invalid argument.")

        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author") as rem_auth, \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
             mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact"), \
             mock.patch.object(s, "load_db", return_value=None):
            runner.STORE._prompt(s, [item])

        self.assertEqual(len(calls), 1)
        rem_auth.assert_not_called()
        errs = [p for p in s.pending if p.get("kind") == "error"]
        self.assertEqual(len(errs), 1)

    def test_stop_cancel_and_acp_detached_never_retry(self):
        # 1. User pressed stop while streaming
        sid_stop = "400-user-stop"
        s_stop = self._make_session(sid_stop)
        item_stop = self._make_item(s_stop)
        calls_stop = []

        class StopRpc:
            def call(self, method, params, timeout=None):
                calls_stop.append(params["prompt"])
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid_stop,
                    "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Thinking..."}},
                })
                s_stop.stopped_at = runner.now()
                raise runner.AcpError("INVALID_ARGUMENT (code 400): Request contains an invalid argument.")

        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author") as rem_auth, \
             mock.patch.object(runner.STORE, "rpc", return_value=StopRpc()), \
             mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact"), \
             mock.patch.object(s_stop, "load_db", return_value=None):
            runner.STORE._prompt(s_stop, [item_stop])

        self.assertEqual(len(calls_stop), 1)
        rem_auth.assert_not_called()

        # 2. AcpDetached during hot restart
        sid_det = "400-acp-detached"
        s_det = self._make_session(sid_det)
        item_det = self._make_item(s_det)
        calls_det = []

        class DetachRpc:
            def call(self, method, params, timeout=None):
                calls_det.append(params["prompt"])
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid_det,
                    "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Thinking..."}},
                })
                raise runner.AcpDetached("session/prompt handed to the next runner")

        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author") as rem_auth, \
             mock.patch.object(runner.STORE, "rpc", return_value=DetachRpc()), \
             mock.patch.object(s_det, "load_db", return_value=None):
            runner.STORE._prompt(s_det, [item_det])

        self.assertEqual(len(calls_det), 1)
        rem_auth.assert_not_called()
        self.assertTrue(s_det.turn)  # handed off cleanly without dropping turn
        self.assertEqual([p for p in s_det.pending if p.get("kind") == "error"], [])

    def test_queued_user_message_takes_precedence_over_auto_heal(self):
        sid = "400-queued-user"
        s = self._make_session(sid)
        item1 = self._make_item(s, "First task")
        q_item = {"id": "live-q2", "ord": 2050000002, "kind": "user", "text": "User follow-up", "ts": runner.now(), "live": True, "queued": True, "base": 0}
        s.sent["live-q2"] = [{"type": "text", "text": "User follow-up"}]
        calls = []

        class FakeRpc:
            def call(self, method, params, timeout=None):
                calls.append(params["prompt"])
                if len(calls) == 1:
                    runner.STORE.on_notify("session/update", {
                        "sessionId": sid,
                        "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Thinking..."}},
                    })
                    s.queue.append(q_item)
                    raise runner.AcpError("INVALID_ARGUMENT (code 400): Request contains an invalid argument.")
                return {"stopReason": "end_turn"}

        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author") as rem_auth, \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
             mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact"), \
             mock.patch.object(s, "load_db", return_value=None):
            runner.STORE._prompt(s, [item1])

        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1][0]["text"], "User follow-up")
        rem_auth.assert_not_called()

    def test_compact_command_never_auto_heals(self):
        sid = "400-compact-no-heal"
        s = self._make_session(sid)
        item = self._make_item(s, "/compact")
        calls = []

        class FakeRpc:
            def call(self, method, params, timeout=None):
                calls.append(params["prompt"])
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Compacting..."}},
                })
                raise runner.AcpError("INVALID_ARGUMENT (code 400): Request contains an invalid argument.")

        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author") as rem_auth, \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
             mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact"), \
             mock.patch.object(s, "load_db", return_value=None):
            runner.STORE._prompt(s, [item])

        self.assertEqual(len(calls), 1)
        rem_auth.assert_not_called()


if __name__ == "__main__":
    unittest.main()


class Transient404HealTests(unittest.TestCase):
    ERR = "NOT_FOUND (code 404): Requested entity was not found."
    _make_session = Midstream400PromptHealTests._make_session
    _make_item = Midstream400PromptHealTests._make_item

    def test_classifier_retries_404_once_without_progress(self):
        st = runner._new_stream_state(100.0)
        self.assertEqual(runner.classify_midstream_400(self.ERR, st), (True, "transient_404"))
        self.assertEqual(runner.classify_midstream_400(self.ERR, st, already_retried=True), (False, "already_retried"))
        self.assertEqual(runner.classify_midstream_400(self.ERR, st, cancelled=True), (False, "cancelled"))
        # agy's own "Session not found" / Claude's "Resource not found" are handled by session reload, not here.
        self.assertFalse(runner.classify_midstream_400("Session not found", st)[0])

    def _run_db_404(self, sid, fail_times):
        """agy runs a tool, the next model call fails with 404, and session/prompt still returns end_turn."""
        s = self._make_session(sid)
        s.steps = {
            1: ((14, 3, 1), [{"id": "s1", "kind": "user", "text": "older", "ts": 10}]),
            2: ((15, 3, 1), [{"id": "s2a", "kind": "agent", "text": "older reply", "ts": 11}]),
        }
        item = self._make_item(s, "一辈子也等不到的。")
        calls = []

        class FakeRpc:
            def call(self, method, params, timeout=None):
                calls.append(params["prompt"])
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "tool_call", "toolCallId": "t%d" % len(calls), "status": "pending"},
                })
                runner.STORE.on_notify("session/update", {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "tool_call_update", "toolCallId": "t%d" % len(calls), "status": "completed"},
                })
                return {"stopReason": "end_turn"}

        err = self.ERR

        def fake_load_db():
            n = len(calls)
            base = 1 + 4 * n
            if n == 1:
                head = {base: ((14, 3, 1), [{"id": "s%d" % base, "kind": "user", "text": "一辈子也等不到的。", "ts": 20}])}
            else:
                head = {base: ((14, 3, 1), runner.board_input({"id": "s%d" % base, "kind": "user", "text": runner.TRANSIENT_404_HEAL_TEXT, "ts": 20 + n}, sid))}
            if n <= fail_times:
                head[base + 1] = ((15, 3, 1), [{"id": "s%dt" % (base + 1), "kind": "tool", "text": "post_message", "ts": 21}])
                head[base + 2] = ((17, 3, 1), [{"id": "s%d" % (base + 2), "kind": "error", "text": err, "ts": 22}])
            else:
                head[base + 1] = ((15, 3, 1), [{"id": "s%da" % (base + 1), "kind": "agent", "text": "已让 context-injection 立刻切换。", "ts": 30}])
            return head

        def fake_apply_db(plan):
            s.steps.update(plan)
            s.retried_steps = runner.retried_errors(s.steps)
            s.db_items = [it for idx in sorted(s.steps) if idx not in s.retried_steps for it in s.steps[idx][1]]
            s.user_steps = sum(1 for v in s.steps.values() if v[0][0] == 14)
            s.planner_done = max((idx for idx, v in s.steps.items() if v[0][0] == 15 and v[0][1] in runner.DONE), default=-1)
            return True

        with mock.patch.object(runner, "MIDSTREAM_400_RETRY_DELAY", 0), \
             mock.patch.object(runner, "remember_author") as rem_auth, \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
             mock.patch.object(runner.STORE, "_maybe_schedule_auto_compact"), \
             mock.patch.object(s, "load_db", side_effect=fake_load_db), \
             mock.patch.object(s, "apply_db", side_effect=fake_apply_db):
            runner.STORE._prompt(s, [item])
        return s, calls, rem_auth

    def test_agy_db_404_after_tool_call_retries_once_and_hides_error(self):
        s, calls, rem_auth = self._run_db_404("404-db-recover", fail_times=1)
        self.assertEqual(len(calls), 2)
        self.assertIn(runner.TRANSIENT_404_HEAL_MARKER, calls[1][0]["text"])
        self.assertNotIn("HTTP 400", calls[1][0]["text"])
        rem_auth.assert_called_once_with("404-db-recover", runner.TRANSIENT_404_HEAL_TEXT, "runner")
        self.assertEqual([it for it in s.db_items if it.get("kind") == "error"], [])
        self.assertFalse(s.turn)

    def test_persistent_404_stops_after_one_retry_and_shows_error(self):
        s, calls, _ = self._run_db_404("404-db-persistent", fail_times=5)
        self.assertEqual(len(calls), 2)
        errors = [it for it in s.db_items if it.get("kind") == "error"]
        self.assertEqual([e["text"] for e in errors], [self.ERR])
        self.assertFalse(s.turn)
