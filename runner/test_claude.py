"""Claude Code conversations: the transcript file read as steps, the models, the question form."""

import datetime
import json
import shutil
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

import runner


def line(**kw):
    return json.dumps(kw, ensure_ascii=False) + "\n"


def user(text, ts="2026-11-28T14:04:13.052Z", **kw):
    return line(type="user", timestamp=ts, isSidechain=False, message={"role": "user", "content": [{"type": "text", "text": text}]}, **kw)


def assistant(blocks, ts="2026-11-28T14:04:22.388Z", **kw):
    return line(type="assistant", timestamp=ts, isSidechain=False, message={"role": "assistant", "content": blocks}, **kw)


def result(tid, content, is_error=False, use_result=None):
    return line(type="user", timestamp="2026-11-28T14:04:23.000Z", isSidechain=False, toolUseResult=use_result,
                message={"role": "user", "content": [{"type": "tool_result", "tool_use_id": tid, "content": content,
                                                      "is_error": is_error}]})


class ClaudeTranscriptTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = runner.CLAUDE_PROJECTS
        runner.CLAUDE_PROJECTS = self.tmp.name
        self.cwd = os.path.realpath(self.tmp.name)
        self.s = runner.ClaudeSession("abc-1", self.cwd)
        os.makedirs(runner.claude_project_dir(self.cwd), exist_ok=True)
        self.path = os.path.join(runner.claude_project_dir(self.cwd), "abc-1.jsonl")
        open(self.path, "w").close()

    def tearDown(self):
        runner.CLAUDE_PROJECTS = self.old
        self.tmp.cleanup()

    def write(self, *lines):
        with open(self.path, "a") as f:
            f.write("".join(lines))
        st = os.stat(self.path)
        os.utime(self.path, (st.st_atime, st.st_mtime + 1))

    def kinds(self):
        return [(it["kind"], (it.get("tool") or {}).get("name"), (it.get("tool") or {}).get("status")) for it in self.s.db_items]

    @staticmethod
    def steer(prompt, **extra):
        a = dict(type="queued_command", commandMode="prompt", origin={"kind": "human"}, humanTurn=True, prompt=prompt)
        return line(type="attachment", timestamp="2026-11-28T14:04:20.000Z", attachment={**a, **extra})

    def test_two_native_steers_during_stream_and_on_reopen(self):
        self.write(user("start"))
        self.s.read_db()
        self.s.turn = True
        expected = ["start"]
        for prompt, reply in [("check", "checking"), ("ship", "shipping")]:
            self.write(line(type="queue-operation", operation="remove", content=prompt),
                       self.steer([{"type": "text", "text": prompt + "\n<sent-at>now</sent-at>"}]))
            self.s.chunk("agent", reply)
            expected += [prompt, reply]
            self.assertEqual([i["text"] for i in self.s.chat_items()], expected)
            self.write(assistant([{"type": "text", "text": reply}]))
            self.s.tail_open = False
            self.s.read_db()
            self.assertEqual([i["text"] for i in self.s.chat_items()], expected)
        reopened = runner.ClaudeSession(self.s.id, self.cwd)
        reopened.read_db()
        items = sorted(reopened.chat_items(), key=lambda i: i["ord"])
        self.assertEqual([i["text"] for i in items], expected)
        self.assertEqual([i.get("turn_start") for i in items if i["kind"] == "user"], [None, False, False])
        self.assertEqual(reopened.user_steps, 3)

    def test_steer_ignores_notifications_and_preserves_media_and_open_tool(self):
        self.write(assistant([{"type": "tool_use", "id": "a", "name": "Bash", "input": {"command": "pwd"}}]),
                   self.steer("background", commandMode="task-notification", origin={"kind": "task-notification"}),
                   self.steer("internal", humanTurn=False),
                   self.steer([{"type": "image", "source": {"data": "YWJj", "media_type": "image/png"}}]))
        self.s.read_db()
        self.assertEqual(self.kinds(), [("tool", "Bash", "running"), ("user", None, None)])
        self.assertEqual(self.s.media_bytes(2, 0), (b"abc", "image/png"))
        self.write(result("a", "done"))
        self.s.read_db()
        self.assertEqual(self.kinds()[0], ("tool", "Bash", "done"))

    def test_two_steers_in_flight_before_transcript_catches_up(self):
        self.s.turn = self.s.loaded = True
        with mock.patch.object(runner, "STATE", self.tmp.name), mock.patch.object(runner, "steering", return_value=True):
            store = runner.Store()
            accepted = threading.Event()
            store.wake = lambda: accepted.set() if not self.s.sent else None
            with mock.patch.object(runner, "STORE", store), mock.patch.object(runner.CLAUDE, "ready_for", return_value=True), \
                    mock.patch.object(store, "rpc") as rpc:
                rpc.return_value.call.return_value = {"outcome": "injected"}
                for text in ("one", "two"):
                    accepted.clear()
                    store.send(self.s, text)
                    self.assertTrue(accepted.wait(2))
                self.s.chunk("agent", "reply")

                def visible():
                    return [i["text"] for i in sorted(self.s.chat_items(), key=lambda i: i["ord"])]

                self.assertEqual(visible(), ["one", "two", "reply"])
                # Both wait for the model's next read, also as a page loads them (app-bugs#495).
                page = self.s.page()[0]["items"]
                self.assertEqual([i.get("held") for i in page if i["kind"] == "user" and i.get("live")], [True, True])
                self.write(self.steer("one"))
                self.s.read_db()
                self.assertEqual(visible(), ["one", "two", "reply"])
                self.assertEqual([p["text"] for p in self.s.pending], ["two"])
                self.write(self.steer("two"))
                self.s.read_db()
                self.assertEqual(visible(), ["one", "two", "reply"])
                self.assertFalse(self.s.pending)

    def test_merged_native_steers_split_into_separate_steps_and_retire_pending(self):
        self.s.turn = self.s.loaded = True
        with mock.patch.object(runner, "STATE", self.tmp.name), mock.patch.object(runner, "steering", return_value=True):
            store = runner.Store()
            accepted = threading.Event()
            store.wake = lambda: accepted.set() if not self.s.sent else None
            with mock.patch.object(runner, "STORE", store), mock.patch.object(runner.CLAUDE, "ready_for", return_value=True), \
                    mock.patch.object(store, "rpc") as rpc:
                rpc.return_value.call.return_value = {"outcome": "injected"}
                for text, mid in (("first steer", "chan#10"), ("second steer", "chan#11")):
                    accepted.clear()
                    store.send(self.s, text, message_id=mid)
                    self.assertTrue(accepted.wait(2))
                # Claude Code drains both queued steers at turn end into one user record with mergedSendUuids.
                self.write(line(
                    type="user",
                    timestamp="2026-12-19T12:02:34.313Z",
                    mergedSendUuids=["uuid-second"],
                    message={
                        "role": "user",
                        "content": [
                            {
                                "type": "text",
                                "text": "first steer\n\n<sent-at>2026-12-19 20:02 (Asia/Shanghai), Mac, message_id: chan#10</sent-at>\n<agentix-reminder>Only send_message reaches the user.</agentix-reminder>\n",
                            },
                            {
                                "type": "text",
                                "text": "second steer\n\n<sent-at>2026-12-19 20:02 (Asia/Shanghai), Mac, message_id: chan#11</sent-at>\n<agentix-reminder>Only send_message reaches the user.</agentix-reminder>",
                            },
                        ],
                    },
                ))
                self.s.read_db()
                items = sorted(self.s.chat_items(), key=lambda i: i["ord"])
                self.assertEqual(self.s.user_steps, 2)
                self.assertFalse(self.s.pending)
                self.assertEqual([i["text"] for i in items], ["first steer", "second steer"])
                self.assertEqual([i.get("message_id") for i in items], ["chan#10", "chan#11"])
                self.assertEqual([i.get("turn_start") for i in items], [None, False])
                self.assertFalse(any(i.get("live") for i in items))

        reopened = runner.ClaudeSession(self.s.id, self.cwd)
        reopened.read_db()
        r_items = sorted(reopened.chat_items(), key=lambda i: i["ord"])
        self.assertEqual(reopened.user_steps, 2)
        self.assertEqual([i["text"] for i in r_items], ["first steer", "second steer"])
        self.assertEqual([i.get("message_id") for i in r_items], ["chan#10", "chan#11"])
        self.assertEqual([i.get("turn_start") for i in r_items], [None, False])

    def test_merged_steers_variants_media_and_quoted_sent_at(self):
        # 1) Merged sends with voice-recording + non-image attachment on first send, without message_id.
        self.write(line(
            type="user",
            timestamp="2026-12-19T12:03:00.000Z",
            mergedSendUuids=["u2"],
            message={
                "role": "user",
                "content": [
                    {"type": "text", "text": "voice one\n\n<sent-at>2026-12-19 20:03 (Asia/Shanghai), iPhone</sent-at>\n"},
                    {"type": "text", "text": "Attachment spec.pdf saved to /tmp/spec.pdf"},
                    {"type": "text", "text": "voice two\n\n<voice-recording>audio</voice-recording>\n\n<sent-at>2026-12-19 20:03 (Asia/Shanghai), iPhone</sent-at>"},
                ],
            },
        ))
        # 2) Multi-block <sent-at> record without mergedSendUuids, each send carrying its own image.
        self.write(line(
            type="user",
            timestamp="2026-12-19T12:03:10.000Z",
            message={
                "role": "user",
                "content": [
                    {"type": "text", "text": "pic one\n\n<sent-at>2026-12-19 20:03 (Asia/Shanghai), Mac, message_id: chan#20</sent-at>\n"},
                    {"type": "image", "source": {"data": "YWJj", "media_type": "image/png"}},
                    {"type": "text", "text": "pic two\n\n<sent-at>2026-12-19 20:03 (Asia/Shanghai), Mac, message_id: chan#21</sent-at>"},
                    {"type": "image", "source": {"data": "ZGVm", "media_type": "image/jpeg"}},
                ],
            },
        ))
        # 3) Single normal message quoting <sent-at> in body must NOT be split.
        self.write(line(
            type="user",
            timestamp="2026-12-19T12:03:20.000Z",
            message={
                "role": "user",
                "content": [
                    {"type": "text", "text": "See <sent-at>2026-12-19 10:00 (Asia/Shanghai)</sent-at> in logs\n\n<sent-at>2026-12-19 20:03 (Asia/Shanghai), Mac, message_id: chan#22</sent-at>"},
                ],
            },
        ))
        # 4) Merged sends concatenated into a single string.
        self.write(line(
            type="user",
            timestamp="2026-12-19T12:03:30.000Z",
            mergedSendUuids=["u4"],
            message={
                "role": "user",
                "content": "alpha\n\n<sent-at>2026-12-19 20:03 (Asia/Shanghai), Mac, message_id: chan#23</sent-at>\nbeta\n\n<sent-at>2026-12-19 20:03 (Asia/Shanghai), Mac, message_id: chan#24</sent-at>",
            },
        ))
        self.s.read_db()
        items = sorted(self.s.db_items, key=lambda i: i["ord"])
        self.assertEqual([i["text"] for i in items], [
            "voice one\n\nAttachment spec.pdf saved to /tmp/spec.pdf",
            "voice two",
            "pic one",
            "pic two",
            "See\n\nin logs",
            "alpha",
            "beta",
        ])
        self.assertEqual([i.get("message_id") for i in items], [None, None, "chan#20", "chan#21", "chan#22", "chan#23", "chan#24"])
        self.assertEqual(self.s.user_steps, 7)
        # Each split image step serves its own image bytes, not the first image in the JSONL line.
        step_pic1 = int(items[2]["id"][1:])
        step_pic2 = int(items[3]["id"][1:])
        self.assertEqual(self.s.media_bytes(step_pic1, 0), (b"abc", "image/png"))
        self.assertEqual(self.s.media_bytes(step_pic2, 0), (b"def", "image/jpeg"))

    def test_pending_retired_by_message_id_even_if_user_steps_lags(self):
        self.s.turn = True
        self.write(line(
            type="user",
            timestamp="2026-12-19T12:04:00.000Z",
            message={"role": "user", "content": [{"type": "text", "text": "saved\n\n<sent-at>2026-12-19 20:04 (Asia/Shanghai), Mac, message_id: chan#42</sent-at>"}]},
        ))
        self.s.read_db()
        self.assertEqual(self.s.user_steps, 1)
        self.s.pending = [
            {"id": "live1", "ord": 2050000001, "kind": "user", "text": "saved", "ts": runner.now(), "live": True, "base": 5, "message_id": "chan#42"},
            {"id": "live2", "ord": 2050000002, "kind": "user", "text": "still waiting", "ts": runner.now(), "live": True, "base": 6, "message_id": "chan#43"},
        ]
        items = self.s.chat_items()
        self.assertEqual([i["text"] for i in items if i["kind"] == "user"], ["saved", "still waiting"])
        self.assertEqual([p["id"] for p in self.s.pending], ["live2"])
        self.assertTrue(self.s._has_unqueued_user())

    def test_text_block_preceding_tool_and_multipart_final(self):
        self.write(user("check"), line(type="assistant", message={"role": "assistant", "stop_reason": "tool_use",
                   "content": [{"type": "text", "text": "Checking"}]}))
        self.assertTrue(self.s.read_db())
        self.assertEqual(self.s.chat_items()[-1]["kind"], "commentary")
        self.write(assistant([{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "pwd"}}]),
                   result("t1", "/tmp"), assistant([{"type": "text", "text": "Done"},
                                                  {"type": "text", "text": "More detail"}]))
        self.assertTrue(self.s.read_db())
        self.assertEqual([i["text"] for i in self.s.chat_items() if i["kind"] == "agent"], ["Done", "More detail"])

    def test_a_turn_reads_as_message_tool_and_reply(self):
        q = {"questions": [{"question": "你喜欢哪种颜色？", "header": "颜色", "options": [{"label": "红色"}, {"label": "蓝色"}],
                            "multiSelect": False}]}
        self.write(line(type="queue-operation", operation="enqueue"),
                   user("pick a color"),
                   line(type="attachment", attachment={}),
                   user("<system-reminder>x</system-reminder>", isMeta=True),
                   assistant([{"type": "tool_use", "id": "t1", "name": "AskUserQuestion", "input": q}]))
        self.assertTrue(self.s.read_db())
        self.assertEqual(self.kinds(), [("user", None, None), ("tool", "ask_question", "running")])
        self.assertTrue(self.s.running)
        self.write(result("t1", "answered", use_result=dict(q, answers={"你喜欢哪种颜色？": "红色"})),
                   assistant([{"type": "tool_use", "id": "t2", "name": "Bash", "input": {"command": "echo hi", "description": "Print hi"}}]),
                   result("t2", "hi"),
                   assistant([{"type": "thinking", "thinking": "", "signature": "x"}]),
                   assistant([{"type": "thinking", "thinking": "They chose red.", "signature": "x"}]),
                   assistant([{"type": "text", "text": "你选了红色。"}]),
                   line(type="ai-title", aiTitle="颜色偏好"))
        self.assertTrue(self.s.read_db())
        self.assertEqual(self.kinds(), [("user", None, None), ("tool", "ask_question", "done"), ("tool", "Bash", "done"),
                                        ("thought", None, None), ("agent", None, None)])
        ask, bash = self.s.db_items[1]["tool"], self.s.db_items[2]["tool"]
        self.assertEqual(ask["output"], "A1: 红色")
        self.assertEqual(json.loads(ask["args"])["questions"][0]["question"], "你喜欢哪种颜色？")
        self.assertEqual((bash["command"], bash["output"], bash["icon"]), ("echo hi", "hi", "terminal"))
        self.assertEqual(self.s.meta["title"], "颜色偏好")
        self.assertEqual(self.s.last_step[0], 15)
        self.assertFalse(self.s.running)
        self.assertEqual(self.s.user_steps, 1)
        self.assertTrue(all("_use" not in it for it in self.s.db_items))
        full = self.s.full_item(self.s.db_items[2]["id"])
        self.assertEqual(full["tool"]["output"], "hi")
        self.assertFalse(self.s.read_db())  # nothing new

    def test_a_running_subagent_shows_its_newest_step(self):
        self.write(user("export it"),
                   assistant([{"type": "tool_use", "id": "toolu_A", "name": "Agent",
                               "input": {"description": "Export snapshot", "subagent_type": "general-purpose", "prompt": "go"}}]))
        self.assertTrue(self.s.read_db())
        folder = os.path.join(runner.claude_project_dir(self.cwd), "abc-1", "subagents")
        os.makedirs(folder)

        def agent(aid, meta, *blocks, bump=1):
            with open(os.path.join(folder, "agent-%s.meta.json" % aid), "w") as f:
                json.dump(meta, f)
            path = os.path.join(folder, "agent-%s.jsonl" % aid)
            with open(path, "a") as f:
                f.write("".join(assistant([b], agentId=aid) for b in blocks))
            st = os.stat(path)
            os.utime(path, (st.st_atime, st.st_mtime + bump))

        agent("p1", {"toolUseId": "toolu_A"}, {"type": "tool_use", "id": "x1", "name": "Bash", "input": {"command": "ls", "description": "Listing files"}})
        # A subagent of the subagent, written later: its step is the newest.
        agent("c1", {"toolUseId": "toolu_B", "parentAgentId": "p1"},
              {"type": "tool_use", "id": "x2", "name": "Bash", "input": {"command": "pytest", "description": "Running tests"}},
              {"type": "thinking", "thinking": "Tests pass, now the README.\nMore."}, bump=5)
        self.assertTrue(self.s.read_db())
        tool = self.s.db_items[-1]["tool"]
        self.assertEqual(tool["status"], "running")
        self.assertEqual(tool["sub"]["steps"], 2)
        self.assertEqual(tool["detail"], "Tests pass, now the README.")
        self.assertEqual(tool["act"][0], "Run subagent")
        self.assertFalse(self.s.read_db())  # nothing new
        # The call returns: the item is the finished call again.
        self.write(result("toolu_A", "done"))
        self.assertTrue(self.s.read_db())
        self.assertNotIn("sub", self.s.db_items[-1]["tool"])

    def test_a_background_subagent_is_live_until_it_reports(self):
        launched = ("Async agent launched successfully.\nagentId: a9f (internal ID - do not mention to user.)\n"
                    "The agent is working in the background.")
        self.write(user("audit"),
                   assistant([{"type": "tool_use", "id": "toolu_A", "name": "Agent",
                               "input": {"description": "Audit memory", "subagent_type": "general-purpose", "prompt": "Check the files"}}]),
                   result("toolu_A", [{"type": "text", "text": launched}]))
        folder = os.path.join(runner.claude_project_dir(self.cwd), "abc-1", "subagents")
        os.makedirs(folder)
        with open(os.path.join(folder, "agent-a9f.meta.json"), "w") as f:
            json.dump({"toolUseId": "toolu_A", "description": "Audit memory"}, f)
        sub = os.path.join(folder, "agent-a9f.jsonl")
        with open(sub, "w") as f:
            f.write(user("Check the files", agentId="a9f").replace('"isSidechain": false', '"isSidechain": true'))
            f.write(assistant([{"type": "tool_use", "id": "x1", "name": "Bash", "input": {"command": "ls", "description": "Listing files"}}])
                    .replace('"isSidechain": false', '"isSidechain": true'))
        self.assertTrue(self.s.read_db())
        live = self.s.live_subagents()
        self.assertEqual([(x["name"], x["conversation"], x["steps"], x["doing"]) for x in live],
                         [("Audit memory", "abc-1~a9f", 1, "List files")])
        # Its summary says a subagent is at work.
        self.assertEqual(self.s.summary()["subagents"], 1)
        # Its own transcript, read-only, opens from the row: the task arrives from the parent, not as the user's bubble.
        child = runner.ClaudeSubagent("abc-1~a9f", self.s)
        self.assertTrue(child.read_db())
        self.assertEqual([it["kind"] for it in child.db_items], ["inbox", "tool"])
        self.assertEqual(child.db_items[0]["text"], "Check the files")
        self.assertEqual((child.subagent_of, child.title), ("abc-1", "Audit memory"))
        # It reports back: its result is a row from the subagent, and it leaves the live list.
        note = ("<task-notification>\n<task-id>a9f</task-id>\n<tool-use-id>toolu_A</tool-use-id>\n<status>completed</status>\n"
                "<summary>Agent \"Audit memory\" finished</summary>\n<result>Found 3 problems.</result>\n</task-notification>")
        at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        self.write(line(type="user", timestamp=at, isSidechain=False, message={"role": "user", "content": note}))
        st = os.stat(sub)
        os.utime(sub, (st.st_atime, st.st_mtime - 5))
        self.assertTrue(self.s.read_db())
        last = self.s.db_items[-1]
        self.assertEqual((last["kind"], last["sender"], last["text"], last["subagent"]), ("inbox", "Audit memory", "Found 3 problems.", True))
        self.assertEqual(self.s.last_step[0], 101)  # delivery step, not error (17): keeps working state during autonomous wake
        self.assertTrue(self.s.working)
        self.assertEqual(self.s.live_subagents(), [])
        self.assertEqual(self.s.summary()["subagents"], 0)
        # It was waiting on its own background job and carries on: live again until the next report.
        with open(sub, "a") as f:
            f.write(assistant([{"type": "text", "text": "Counting now."}]).replace('"isSidechain": false', '"isSidechain": true'))
        os.utime(sub, (st.st_atime, st.st_mtime + 30))
        self.s.read_db()
        self.assertEqual([x["doing"] for x in self.s.live_subagents()], ["Counting now."])

    def test_a_tool_left_without_result_is_stopped_by_the_next_message(self):
        self.write(user("go"), assistant([{"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "/a/b.py"}}]))
        self.s.read_db()
        self.write(user("[Request interrupted by user for tool use]"), user("something else"))
        self.s.read_db()
        self.assertEqual(self.kinds(), [("user", None, None), ("tool", "Read", "canceled"), ("user", None, None)])

    def test_a_partial_last_line_waits(self):
        self.write(user("one"))
        with open(self.path, "a") as f:
            f.write(user("two")[:20])
        self.s.read_db()
        self.assertEqual(len(self.s.db_items), 1)
        with open(self.path, "a") as f:
            f.write(user("two")[20:])
        os.utime(self.path, None)
        self.s.db_stamp = None
        self.s.read_db()
        self.assertEqual([it["text"] for it in self.s.db_items], ["one", "two"])

    def test_todo_write_is_the_checklist(self):
        todos = {"todos": [{"content": "A", "status": "completed", "activeForm": "Doing A"},
                           {"content": "B", "status": "in_progress", "activeForm": "Doing B"}]}
        self.write(user("go"), assistant([{"type": "tool_use", "id": "t1", "name": "TodoWrite", "input": todos}]))
        self.s.read_db()
        tool = self.s.db_items[1]["tool"]
        self.assertEqual(tool["name"], "update_steps")
        self.assertEqual(tool["steps"], [{"title": "A", "status": "done"}, {"title": "B", "status": "in_progress"}])


class ClaudeModelsTest(unittest.TestCase):
    def test_models_and_efforts_are_one_list(self):
        opts = [{"id": "model", "currentValue": "opus", "options": [
            {"value": "default", "name": "Default"}, {"value": "opus", "name": "Opus 5.5"}, {"value": "haiku", "name": "Haiku 4.5"}]},
            {"id": "effort", "currentValue": "high", "options": [{"value": "default"}, {"value": "low"}, {"value": "high"}, {"value": "max"}]}]
        models, current = runner.claude_models(opts)
        self.assertEqual(models, [{"id": "opus@low", "name": "Opus 5.5 (Low)"}, {"id": "opus@high", "name": "Opus 5.5 (High)"},
                                  {"id": "haiku", "name": "Haiku 4.5"}, {"id": "claude-opus-5", "name": "Opus 5"}])
        self.assertEqual(current, "opus@high")
        # Opus 5, picked by hand (claude-agent-acp does not list it), has no effort.
        opts[0]["currentValue"] = "claude-opus-5"
        self.assertEqual(runner.claude_models(opts)[1], "claude-opus-5")
        self.assertEqual(runner.claude_split_model("claude-opus-5"), ("claude-opus-5", None))
        self.assertEqual(runner.claude_split_model("opus@high"), ("opus", "high"))
        self.assertEqual(runner.claude_split_model("haiku"), ("haiku", None))

    def test_model_follows_claude_codes_own_switch(self):
        # Claude Code retried a refused turn on its fallback model: only the model option comes.
        self.assertEqual(runner.claude_model_after("sonnet@high", [{"id": "model", "currentValue": "claude-opus-5"}]), "claude-opus-5")
        self.assertEqual(runner.claude_model_after("opus@xhigh", [{"id": "model", "currentValue": "sonnet"}]), "sonnet@xhigh")
        self.assertEqual(runner.claude_model_after("opus@high", [{"id": "mode", "currentValue": "plan"}]), "opus@high")

    def test_refusal_fallback_offer_reads_as_its_message(self):
        # claude-agent-acp's refusalFallbackToCreateRequest: one bare `choice` field, the question in the message.
        params = {"sessionId": "s", "mode": "form", "message": "claude-sonnet-5-5 declined this request (frontier_llm). Retry with claude-opus-5?",
                  "requestedSchema": {"type": "object", "properties": {"choice": {"type": "string", "oneOf": [
                      {"const": "retry_fallback", "title": "Retry with claude-opus-5"}, {"const": "cancelled", "title": "Keep the refusal"}]}}}}
        asked = {}

        def ask(sid, question):
            asked.update(question)
            return {"answers": {"choice": "retry_fallback"}}
        with mock.patch.object(runner.STORE, "ask", side_effect=ask):
            answer = runner.STORE.elicit(params)
        self.assertEqual(asked["title"], params["message"])
        self.assertEqual(asked["questions"][0]["title"], params["message"])
        self.assertEqual([o["id"] for o in asked["questions"][0]["options"]], ["retry_fallback", "cancelled"])
        self.assertEqual(answer, {"action": "accept", "content": {"choice": "retry_fallback"}})

    def test_question_form(self):
        schema = {"type": "object", "properties": {
            "question_0": {"type": "string", "title": "颜色", "oneOf": [{"const": "红色", "title": "红色"}, {"const": "蓝色", "title": "蓝色"}]},
            "question_0_custom": {"type": "string", "title": "Other"},
            "question_1": {"type": "array", "title": "水果", "description": "哪些水果？", "items": {"anyOf": [{"const": "苹果", "title": "苹果"}]}},
            "question_1_custom": {"type": "string", "title": "Other"}}}
        qs = runner.form_questions(schema)
        self.assertEqual([(q["key"], q["title"], q["multi"], q["other"]) for q in qs],
                         [("question_0", "颜色", False, "question_0_custom"), ("question_1", "哪些水果？", True, "question_1_custom")])
        self.assertEqual(qs[0]["options"][0], {"id": "红色", "name": "红色"})

    def test_unloaded_gateway_session_uses_gateway_models(self):
        gw = {"id": "claude-acme", "name": "Acme Model", "default": False,
              "gateway": {"base_url": "https://gateway.example.test/v1", "key_env": "ACME_KEY", "model": "acme/model-1"}}
        std = {"id": "claude-code", "name": "Claude Code", "default": True}
        with (mock.patch.object(runner, "claude_accounts", return_value=[std, gw]),
              mock.patch.object(runner.STORE, "claude_models", [{"id": "opus@xhigh", "name": "Opus 5.5 (Xhigh)"}]),
              mock.patch.object(runner.STORE, "claude_default", "sonnet@medium")):
            s = runner.ClaudeSession("11111111-2222-3333-4444-555555555555", cwd="/tmp", account="claude-acme", model="opus@xhigh")
            st = s.state()
            self.assertEqual(st["account"], "claude-acme")
            self.assertEqual(st["model"], "opus@xhigh")
            self.assertEqual(st["models"], runner.gateway_models(gw))
            s_def = runner.ClaudeSession("11111111-2222-3333-4444-666666666666", cwd="/tmp", account="claude-acme")
            self.assertEqual(s_def.effective_model, "opus@high")
            s_std = runner.ClaudeSession("11111111-2222-3333-4444-777777777777", cwd="/tmp", account="claude-code", model="opus@xhigh")
            self.assertEqual(s_std.state()["models"], [{"id": "opus@xhigh", "name": "Opus 5.5 (Xhigh)"}])


if __name__ == "__main__":
    unittest.main()


class ClaudeInfoTest(unittest.TestCase):
    def test_tokens_context_and_time_from_the_transcript(self):
        u1 = {"input_tokens": 10, "cache_creation_input_tokens": 1000, "cache_read_input_tokens": 0, "output_tokens": 50}
        u2 = {"input_tokens": 5, "cache_creation_input_tokens": 100, "cache_read_input_tokens": 1000, "output_tokens": 20}
        text = (user("hi", ts="2026-11-28T14:00:00Z")
                + line(type="assistant", timestamp="2026-11-28T14:00:03Z", isSidechain=False,
                       message={"id": "m1", "model": "claude-opus", "usage": u1, "content": [{"type": "thinking", "thinking": "."}]})
                + line(type="assistant", timestamp="2026-11-28T14:00:05Z", isSidechain=False,
                       message={"id": "m1", "model": "claude-opus", "usage": u1, "content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {}}]})
                + line(type="user", timestamp="2026-11-28T14:00:15Z", isSidechain=False,
                       message={"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]})
                + line(type="assistant", timestamp="2026-11-28T14:00:17Z", isSidechain=False,
                       message={"id": "m2", "model": "claude-opus", "usage": u2, "content": [{"type": "text", "text": "done"}]}))
        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as f:
            f.write(text)
        info = runner.claude_info(f.name)
        os.unlink(f.name)
        self.assertEqual(info["calls"], 2)
        self.assertEqual(info["tokens"], {"input": 1115, "cached": 1000, "output": 70, "thinking": 0})
        self.assertEqual(info["context"]["used"], 1105)
        self.assertEqual(info["context"]["max"], 200_000)
        ctx = {g["key"]: g["tokens"] for g in info["context"]["groups"]}
        self.assertEqual(list(ctx), ["system", "user", "thinking", "replies", "results"])
        self.assertEqual(ctx["system"], 1010)
        self.assertGreater(ctx["replies"], ctx["results"])
        self.assertLessEqual(abs(sum(ctx.values()) - 1105), 2)
        groups = {g["key"]: g["seconds"] for g in info["time"]["groups"]}
        self.assertEqual(groups, {"first_token": 5.0, "output": 2.0, "tools": 10.0})
        self.assertEqual(info["time"]["runs"], 1)

    def test_a_wait_on_the_board_is_not_work(self):
        u = {"input_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 1}
        wait = {"type": "tool_use", "id": "w1", "name": "mcp__claude_ai_agentix__wait", "input": {}}
        text = (user("go", ts="2026-11-28T14:00:00Z")
                + line(type="assistant", timestamp="2026-11-28T14:00:02Z", isSidechain=False,
                       message={"id": "m1", "usage": u, "content": [wait]})
                + line(type="user", timestamp="2026-11-28T14:25:02Z", isSidechain=False,
                       message={"content": [{"type": "tool_result", "tool_use_id": "w1", "content": "posts"}]})
                + line(type="assistant", timestamp="2026-11-28T14:25:05Z", isSidechain=False,
                       message={"id": "m2", "usage": u, "content": [{"type": "text", "text": "ok"}]}))
        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as f:
            f.write(text)
        info = runner.claude_info(f.name)
        os.unlink(f.name)
        self.assertEqual({g["key"]: g["seconds"] for g in info["time"]["groups"]}, {"first_token": 5.0})
        self.assertEqual(info["time"]["total"], 5.0)


class SessionCostTest(unittest.TestCase):
    """The equivalent API cost of a conversation: what its tokens would have cost on the metered API
    at list price (2026-12-04, app-bugs#126). Prices in runner.PRICES."""

    def test_a_model_is_priced_by_family_whatever_the_effort_or_display_name(self):
        for model, key in [("claude-opus-5-5", "claude-opus-5-5"),
                           ("claude-sonnet-5-5[1m]", "claude-sonnet-5-5"),
                           ("claude-code/opus@high", "claude-opus-5-5"),
                           ("Gemini 4 Neon (High)", "gemini-4-neon"),
                           ("antigravity/gemini-4-hydrogen-xhigh", "gemini-4-hydrogen"),
                           ("gemini-pro-orchestrator", "gemini-4-carbon"),
                           ("Claude Sonnet 5.5", "claude-sonnet-5-5")]:
            self.assertEqual(runner.price_key(model), key, model)

    def test_cache_writes_and_reads_are_priced_apart_from_new_input(self):
        c = runner.Cost("claude-opus-5-5")
        c.add("claude-opus-5-5", input=1_000_000, cache_write=1_000_000, cache_write_1h=1_000_000,
              cache_read=1_000_000, output=1_000_000)
        got = c.result()
        # Opus 5.5: $4 input, $5 a 5m write, $8 a 1h write, $0.20 a read, $20 output.
        self.assertAlmostEqual(got["total"], 4 + 5 + 8 + 0.20 + 20, places=6)
        kinds = {g["key"]: g["amount"] for g in got["groups"]}
        self.assertAlmostEqual(kinds["cache_write"], 13.0, places=6)
        self.assertAlmostEqual(kinds["cache_read"], 0.20, places=6)
        self.assertFalse(got["estimated"])

    def test_a_session_that_changed_model_pays_each_models_own_rates(self):
        c = runner.Cost("claude-opus-5-5")
        c.add("claude-opus-5-5", input=1_000_000)
        c.add("claude-haiku-5-5", input=50_000)
        got = c.result()
        self.assertAlmostEqual(got["total"], 4.005, places=6)
        self.assertEqual([m["name"] for m in got["models"]], ["Claude Opus 5.5", "Claude Haiku 5.5"])
        self.assertAlmostEqual(got["models"][1]["amount"], 0.005, places=6)

    def test_haiku_over_a_hundred_thousand_tokens_pays_the_long_prompt_price(self):
        short, long = runner.Cost("claude-opus-5-5"), runner.Cost("claude-opus-5-5")
        short.add("claude-haiku-5-5", input=90_000, output=1_000)
        long.add("claude-haiku-5-5", input=90_000, cache_read=20_000, output=1_000)
        self.assertAlmostEqual(short.result()["total"], (90_000 * 0.10 + 1_000 * 0.50) / 1e6, places=9)
        self.assertAlmostEqual(long.result()["total"],
                               (90_000 * 0.50 + 20_000 * 0.05 + 1_000 * 2.50) / 1e6, places=9)

    def test_fast_mode_doubles_the_row(self):
        c = runner.Cost("claude-opus-5-5")
        c.add("claude-opus-5-5", input=1_000_000, output=1_000_000, fast=True)
        self.assertAlmostEqual(c.result()["total"], 8 + 40, places=6)

    def test_an_unknown_model_keeps_its_name_is_priced_at_the_default_and_says_it_is_estimated(self):
        c = runner.Cost("gemini-4-neon")
        c.add("Gemini 5 Krypton (High)", input=1_000_000)
        got = c.result()
        self.assertAlmostEqual(got["total"], 3.0, places=6)
        self.assertEqual(got["models"][0]["name"], "Gemini 5 Krypton (High)")
        self.assertTrue(got["models"][0]["estimated"])
        self.assertTrue(got["estimated"])

    def test_nothing_priced_is_no_cost_at_all_rather_than_zero(self):
        self.assertIsNone(runner.Cost("claude-opus-5-5").result())

    def test_a_claude_transcript_prices_its_calls_and_keeps_the_token_counts_as_they_were(self):
        u1 = {"input_tokens": 10, "cache_creation_input_tokens": 1000, "cache_read_input_tokens": 0,
              "output_tokens": 50, "cache_creation": {"ephemeral_1h_input_tokens": 1000, "ephemeral_5m_input_tokens": 0}}
        u2 = {"input_tokens": 5, "cache_creation_input_tokens": 100, "cache_read_input_tokens": 1000,
              "output_tokens": 20, "cache_creation": {"ephemeral_1h_input_tokens": 0, "ephemeral_5m_input_tokens": 100}}
        text = (user("hi", ts="2026-11-28T14:00:00Z")
                + line(type="assistant", timestamp="2026-11-28T14:00:03Z", isSidechain=False,
                       message={"id": "m1", "model": "claude-opus-5-5", "usage": u1, "content": [{"type": "text", "text": "a"}]})
                + line(type="assistant", timestamp="2026-11-28T14:00:17Z", isSidechain=False,
                       message={"id": "m2", "model": "claude-sonnet-5-5", "usage": u2, "content": [{"type": "text", "text": "b"}]}))
        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as f:
            f.write(text)
        info = runner.claude_info(f.name)
        os.unlink(f.name)
        # Cache Hit and Details read `tokens`, where a write still counts as new input.
        self.assertEqual(info["tokens"], {"input": 1115, "cached": 1000, "output": 70, "thinking": 0})
        want = ((10 * 4 + 1000 * 8 + 50 * 20) + (5 * 2 + 100 * 2.50 + 1000 * 0.10 + 20 * 10)) / 1e6
        self.assertAlmostEqual(info["cost"]["total"], round(want, 6), places=9)
        self.assertEqual([m["name"] for m in info["cost"]["models"]], ["Claude Opus 5.5", "Claude Sonnet 5.5"])
        self.assertFalse(info["cost"]["estimated"])


class UsageTest(unittest.TestCase):
    """Settings > Usage: each plan's limits, the ones that run out first (2026-12-02)."""

    def test_claude_weekly_and_fable_are_key_and_an_idle_five_hour_window_is_all_left(self):
        data = {"five_hour": None, "limits": [
            {"kind": "weekly_all", "group": "weekly", "percent": 74, "percent_precise": 73.6,
             "resets_at": "2026-12-07T00:59:59.597879+00:00", "scope": None},
            {"kind": "weekly_scoped", "group": "weekly", "percent": 32, "percent_precise": 31.1,
             "resets_at": "2026-12-07T00:59:59.598043+00:00", "scope": {"model": {"id": None, "display_name": "Fable"}}},
            {"kind": "weekly_scoped", "group": "weekly", "percent": 5, "scope": {"model": {"display_name": "Sonnet"}}},
        ]}
        limits = runner.claude_limits(data)
        self.assertEqual([(l["title"], l["key"]) for l in limits],
                         [("Week", True), ("Fable, Week", True), ("Sonnet, Week", False), ("5 Hours", False)])
        self.assertAlmostEqual(limits[0]["remaining"], 0.264)
        self.assertEqual(limits[0]["reset"], datetime.datetime(2026, 12, 7, 0, 59, 59, 597879, datetime.timezone.utc).timestamp())
        self.assertEqual(limits[3]["remaining"], 1.0)

    def test_antigravity_only_the_gemini_week_is_key(self):
        groups = [{"name": "Gemini Models", "models": "Gemini 4 Neon, Orchestrator (Neon)", "buckets": [
                      {"id": "gemini-weekly", "window": "weekly", "remaining": 0.79, "reset": 1},
                      {"id": "gemini-5h", "window": "5h", "remaining": 0.92, "reset": 2}]},
                  {"name": "Claude and GPT models", "models": "Claude Opus 5.5", "buckets": [
                      {"id": "3p-weekly", "window": "weekly", "remaining": 0.99, "reset": 3}]}]
        acct = runner.antigravity_account(groups, plan="Google AI Ultra")
        self.assertEqual([(l["title"], l["key"]) for l in acct["limits"]],
                         [("Gemini, Week", True), ("Gemini, 5 Hours", False), ("Claude and GPT, Week", False)])
        self.assertEqual(acct["note"], "Gemini 4 Neon")
        self.assertEqual(acct["plan"], "Google AI Ultra")

    def test_claude_429_respects_retry_after_persists_across_restart_and_keeps_last_good_snapshot(self):
        import email.message
        import urllib.error
        from unittest import mock

        class _Resp:
            def __init__(self, body):
                self._body = json.dumps(body).encode("utf-8")
            def read(self):
                return self._body
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        def http_err(code, retry_after=None):
            hdrs = email.message.Message()
            if retry_after is not None:
                hdrs["Retry-After"] = str(retry_after)
            return urllib.error.HTTPError("https://api.anthropic.com/api/oauth/usage", code, "err", hdrs, None)

        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, "claude-usage.json")
            old_cache = dict(runner.CLAUDE_USAGE)
            old_path = getattr(runner, "CLAUDE_USAGE_CACHE", None)
            runner.CLAUDE_USAGE.clear()
            if old_path is not None:
                runner.CLAUDE_USAGE_CACHE = cache_path
            now = [10000.0]
            calls = [0]
            responses = [
                _Resp({"five_hour": None, "limits": [
                    {"kind": "weekly_all", "group": "weekly", "percent_precise": 25.0, "resets_at": "2026-12-07T00:00:00Z"},
                ]}),
                http_err(429, retry_after=1800),
            ]
            def fake_open(req, timeout=15):
                calls[0] += 1
                item = responses.pop(0)
                if isinstance(item, Exception):
                    raise item
                return item

            acc = {"id": "claude-code", "name": "Claude Code 1", "usage_name": "Claude 1",
                   "dir": None, "email": "a@example.com"}
            creds = {"accessToken": "sk-ant-oat01-token-A", "rateLimitTier": "default_claude_max_5x"}
            try:
                with mock.patch.object(runner, "claude_credentials", return_value=creds), \
                     mock.patch.object(runner.urllib.request, "urlopen", side_effect=fake_open), \
                     mock.patch.object(runner.time, "time", side_effect=lambda: now[0]):
                    first = runner.claude_account(acc)
                    self.assertEqual(calls[0], 1)
                    self.assertIsNone(first.get("error"))
                    self.assertEqual(first["plan"], "Max 5x")
                    self.assertAlmostEqual(first["limits"][0]["remaining"], 0.75)

                    # Within 5 minutes (e.g. 200s later), served from cache without calling Anthropic again.
                    now[0] += 200.0
                    second = runner.claude_account(acc)
                    self.assertEqual(calls[0], 1)
                    self.assertAlmostEqual(second["limits"][0]["remaining"], 0.75)

                    # After TTL (>300s), Anthropic answers 429 with Retry-After: 1800.
                    # Must preserve last good snapshot (no red error) and back off for 1800s.
                    now[0] += 150.0
                    third = runner.claude_account(acc)
                    self.assertEqual(calls[0], 2)
                    self.assertIsNone(third.get("error"))
                    self.assertTrue(third.get("stale"))
                    self.assertAlmostEqual(third["limits"][0]["remaining"], 0.75)

                    # Another call 60s later must stay inside Retry-After backoff (no upstream call).
                    now[0] += 60.0
                    fourth = runner.claude_account(acc)
                    self.assertEqual(calls[0], 2)
                    self.assertIsNone(fourth.get("error"))
                    self.assertAlmostEqual(fourth["limits"][0]["remaining"], 0.75)

                    # Simulate a runner restart (in-memory dict wiped): persisted cache keeps backoff + snapshot.
                    runner.CLAUDE_USAGE.clear()
                    runner._CLAUDE_USAGE_LOADED_PATH = None
                    now[0] += 60.0
                    fifth = runner.claude_account(acc)
                    self.assertEqual(calls[0], 2)
                    self.assertIsNone(fifth.get("error"))
                    self.assertAlmostEqual(fifth["limits"][0]["remaining"], 0.75)
            finally:
                runner.CLAUDE_USAGE.clear()
                runner.CLAUDE_USAGE.update(old_cache)
                if old_path is not None:
                    runner.CLAUDE_USAGE_CACHE = old_path
                    runner._CLAUDE_USAGE_LOADED_PATH = None

    def test_claude_429_without_snapshot_backs_off_and_resets_when_token_changes(self):
        import email.message
        import urllib.error
        from unittest import mock

        class _Resp:
            def __init__(self, body):
                self._body = json.dumps(body).encode("utf-8")
            def read(self):
                return self._body
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        hdrs = email.message.Message()
        hdrs["Retry-After"] = "0"  # known Anthropic quirk: Retry-After: 0 must still back off >= 300s
        err429 = urllib.error.HTTPError("https://api.anthropic.com/api/oauth/usage", 429, "err", hdrs, None)

        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, "claude-usage.json")
            old_cache = dict(runner.CLAUDE_USAGE)
            old_path = getattr(runner, "CLAUDE_USAGE_CACHE", None)
            runner.CLAUDE_USAGE.clear()
            if old_path is not None:
                runner.CLAUDE_USAGE_CACHE = cache_path
            now = [20000.0]
            calls = [0]
            tok = ["sk-ant-oat01-old"]
            def fake_open(req, timeout=15):
                calls[0] += 1
                if tok[0] == "sk-ant-oat01-old":
                    raise err429
                return _Resp({"five_hour": None, "limits": [
                    {"kind": "weekly_all", "group": "weekly", "percent_precise": 10.0, "resets_at": "2026-12-07T00:00:00Z"},
                ]})

            acc = {"id": "claude-code", "name": "Claude Code 1", "usage_name": "Claude 1",
                   "dir": None, "email": "a@example.com"}
            try:
                with mock.patch.object(runner, "claude_credentials",
                                       side_effect=lambda _: {"accessToken": tok[0], "rateLimitTier": "default_claude_max_5x"}), \
                     mock.patch.object(runner.urllib.request, "urlopen", side_effect=fake_open), \
                     mock.patch.object(runner.time, "time", side_effect=lambda: now[0]):
                    r1 = runner.claude_account(acc)
                    self.assertEqual(calls[0], 1)
                    self.assertEqual(r1.get("error"), "Claude usage answered 429")

                    # Immediate retry within 300s must NOT hit Anthropic again.
                    now[0] += 30.0
                    r2 = runner.claude_account(acc)
                    self.assertEqual(calls[0], 1)
                    self.assertEqual(r2.get("error"), "Claude usage answered 429")

                    # Rotating/switching to a new token immediately bypasses the old token's backoff.
                    tok[0] = "sk-ant-oat01-new"
                    r3 = runner.claude_account(acc)
                    self.assertEqual(calls[0], 2)
                    self.assertIsNone(r3.get("error"))
                    self.assertAlmostEqual(r3["limits"][0]["remaining"], 0.90)
            finally:
                runner.CLAUDE_USAGE.clear()
                runner.CLAUDE_USAGE.update(old_cache)
                if old_path is not None:
                    runner.CLAUDE_USAGE_CACHE = old_path
                    runner._CLAUDE_USAGE_LOADED_PATH = None


class ClaudeLoginRenewalTest(unittest.TestCase):
    """Settings > Usage of an account nobody ran for 8 hours: its access token expired and /api/oauth/usage
    answered 401 until someone used it (Claude 2 on the work Mac, usage-401, 2026-12-04). The runner has
    Claude Code renew the login (it rotates the refresh token and writes it back) and asks again."""

    WEEK = {"five_hour": None, "limits": [
        {"kind": "weekly_all", "group": "weekly", "percent_precise": 40.0, "resets_at": "2026-12-07T00:00:00Z"}]}

    def setUp(self):
        import urllib.error

        self.tmp = tempfile.TemporaryDirectory()
        self.patches = [
            mock.patch.object(runner, "CLAUDE_USAGE", {}),
            mock.patch.object(runner, "CLAUDE_USAGE_CACHE", os.path.join(self.tmp.name, "claude-usage.json")),
            mock.patch.object(runner, "_CLAUDE_USAGE_LOADED_PATH", None),
            mock.patch.object(runner, "CLAUDE_RENEW", {}),
            mock.patch.object(runner, "claude_credentials", side_effect=lambda _dir: dict(self.creds)),
            mock.patch.object(runner.urllib.request, "urlopen", side_effect=self.fake_open),
        ]
        for p in self.patches:
            p.start()
        self.now = runner.time.time()
        self.creds = {"accessToken": "sk-ant-oat01-old", "refreshToken": "sk-ant-ort01-old",
                      "expiresAt": (self.now - 3600) * 1000, "rateLimitTier": "default_claude_max_20x"}
        self.valid = {"sk-ant-oat01-new"}
        self.asked = []
        self.renewals = []
        self.err401 = lambda: urllib.error.HTTPError("https://api.anthropic.com/api/oauth/usage", 401, "err", {}, None)
        self.acc = {"id": "claude-code-2", "name": "Claude Code 2", "usage_name": "Claude 2",
                    "dir": "/tmp/bob", "email": "b@example.com"}

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def fake_open(self, req, timeout=15):
        token = req.get_header("Authorization").split(" ", 1)[1]
        self.asked.append(token)
        if token not in self.valid:
            raise self.err401()

        class _Resp:
            def __init__(s, body):
                s.body = json.dumps(body).encode()
            def read(s):
                return s.body
            def __enter__(s):
                return s
            def __exit__(s, *a):
                return False
        return _Resp(self.WEEK)

    def renew_ok(self, acc, stale):
        self.renewals.append((acc["id"], stale))
        self.creds = dict(self.creds, accessToken="sk-ant-oat01-new", refreshToken="sk-ant-ort01-new",
                          expiresAt=(self.now + 8 * 3600) * 1000)
        return True

    def renew_fails(self, acc, stale):
        self.renewals.append((acc["id"], stale))
        return False

    def test_an_expired_login_is_renewed_through_claude_code_before_asking(self):
        with mock.patch.object(runner, "claude_renew_login", side_effect=self.renew_ok):
            out = runner.claude_account(self.acc)
        self.assertIsNone(out.get("error"))
        self.assertEqual(out["plan"], "Max 20x")
        self.assertAlmostEqual(out["limits"][0]["remaining"], 0.6)
        self.assertEqual(self.renewals, [("claude-code-2", "sk-ant-oat01-old")])
        self.assertEqual(self.asked, ["sk-ant-oat01-new"])  # never asked Anthropic with the expired token

    def test_a_401_on_a_token_that_looked_valid_renews_once_and_asks_again(self):
        self.creds["expiresAt"] = (self.now + 3600) * 1000  # revoked or clock skew
        with mock.patch.object(runner, "claude_renew_login", side_effect=self.renew_ok):
            out = runner.claude_account(self.acc)
        self.assertIsNone(out.get("error"))
        self.assertEqual(self.asked, ["sk-ant-oat01-old", "sk-ant-oat01-new"])
        self.assertEqual(len(self.renewals), 1)

    def test_a_failed_renewal_is_not_retried_within_the_cooldown(self):
        with mock.patch.object(runner, "claude_renew_login", side_effect=self.renew_fails):
            first = runner.claude_account(self.acc)
            second = runner.claude_account(self.acc)
        self.assertEqual(first["error"], runner.CLAUDE_RENEW_FAILED)
        self.assertEqual(second["error"], runner.CLAUDE_RENEW_FAILED)
        self.assertEqual(len(self.renewals), 1)
        self.assertEqual(self.asked, [])

    def test_a_slow_renewal_answers_in_time_and_the_next_ask_has_the_new_token(self):
        gate = threading.Event()

        def slow(acc, stale):
            gate.wait(5)
            return self.renew_ok(acc, stale)
        with mock.patch.object(runner, "claude_renew_login", side_effect=slow), \
             mock.patch.object(runner, "CLAUDE_RENEW_WAIT", 0.05):
            first = runner.claude_account(self.acc)
            self.assertEqual(first["error"], runner.CLAUDE_RENEWING)  # swarmd treats it as transient
            gate.set()
            runner.CLAUDE_RENEW["claude-code-2"]["thread"].join(5)
            second = runner.claude_account(self.acc)
        self.assertIsNone(second.get("error"))
        self.assertEqual(len(self.renewals), 1)

    def test_a_setup_token_is_never_renewed(self):
        with tempfile.NamedTemporaryFile("w", suffix=".token", delete=False) as f:
            f.write("sk-ant-oat01-setup")
        acc = dict(self.acc, token_file=f.name)
        try:
            with mock.patch.object(runner, "claude_renew_login", side_effect=self.renew_ok):
                out = runner.claude_account(acc)
        finally:
            os.unlink(f.name)
        self.assertEqual(out["error"], "Claude usage answered 401")
        self.assertEqual(self.renewals, [])

    def test_renewal_runs_claude_codes_own_local_usage_command_in_the_accounts_slot(self):
        def run(cmd, **kw):
            self.renew_ok(self.acc, "sk-ant-oat01-old")
            return mock.Mock(returncode=0)
        with mock.patch.object(runner.subprocess, "run", side_effect=run) as sp:
            self.assertTrue(runner.claude_renew_login(self.acc, "sk-ant-oat01-old"))
        cmd, kw = sp.call_args[0][0], sp.call_args[1]
        self.assertEqual(cmd[1:3], ["-p", "/usage"])  # a local command: no model call
        self.assertIn("--no-session-persistence", cmd)
        self.assertEqual(kw["env"]["CLAUDE_SECURESTORAGE_CONFIG_DIR"], "/tmp/bob")
        self.assertNotIn("sk-ant-ort01", " ".join(cmd) + json.dumps(kw["env"]))  # never handles the refresh token
        with mock.patch.object(runner.subprocess, "run", return_value=mock.Mock(returncode=1)):
            self.assertFalse(runner.claude_renew_login(self.acc, "sk-ant-oat01-new"))


class ClaudeMcpServersTest(unittest.TestCase):
    """Claude Code sessions get the Agentix board directly via ACP mcpServers so they never
    fall back to a claude.ai account connector (which 404s when switching accounts)."""

    def test_reads_agentix_from_plugins_dir_and_falls_back_to_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            old_dir, old_repo = runner.PLUGINS_DIR, runner.REPO_AGENTIX_MCP
            try:
                pdir = os.path.join(tmp, "plugins")
                os.makedirs(os.path.join(pdir, runner.shared.MARKETPLACE + "-agentix"))
                with open(os.path.join(pdir, runner.shared.MARKETPLACE + "-agentix", "mcp_config.json"), "w") as f:
                    json.dump({"mcpServers": {"agentix": {"url": "https://hub.test/mcp/from-plugin"}}}, f)
                repo_mcp = os.path.join(tmp, "repo-agentix.json")
                with open(repo_mcp, "w") as f:
                    json.dump({"mcpServers": {"agentix": {"url": "https://hub.test/mcp/from-repo"}}}, f)
                runner.PLUGINS_DIR = pdir
                runner.REPO_AGENTIX_MCP = repo_mcp
                self.assertEqual(
                    runner.claude_mcp_servers(),
                    [{"type": "http", "name": "agentix", "url": "https://hub.test/mcp/from-plugin", "headers": []}],
                )
                # Falls back to repo copy when PLUGINS_DIR has no agentix plugin.
                runner.PLUGINS_DIR = os.path.join(tmp, "empty")
                self.assertEqual(
                    runner.claude_mcp_servers(),
                    [{"type": "http", "name": "agentix", "url": "https://hub.test/mcp/from-repo", "headers": []}],
                )
            finally:
                runner.PLUGINS_DIR, runner.REPO_AGENTIX_MCP = old_dir, old_repo

    def test_agy_mcp_servers_only_when_needed_or_overridden(self):
        with tempfile.TemporaryDirectory() as tmp:
            old_dir = runner.PLUGINS_DIR
            try:
                pdir = os.path.join(tmp, "plugins")
                os.makedirs(os.path.join(pdir, runner.shared.MARKETPLACE + "-agentix"))
                with open(os.path.join(pdir, runner.shared.MARKETPLACE + "-agentix", "mcp_config.json"), "w") as f:
                    json.dump({"mcpServers": {"agentix": {"url": "https://hub.test/mcp/from-plugin"}}}, f)
                runner.PLUGINS_DIR = pdir
                with mock.patch.dict(os.environ, {}, clear=False):
                    os.environ.pop("AGENTIX_MCP_URL", None)
                    # Plugin already provides agentix MCP in Antigravity: do not duplicate.
                    self.assertEqual(runner.agy_mcp_servers(), [])
                with mock.patch.dict(os.environ, {"AGENTIX_MCP_URL": "http://127.0.0.1:41400/mcp/tok"}, clear=False):
                    # Explicit board override (e.g. `./agentix up`) always passes the board MCP server.
                    self.assertEqual(
                        runner.agy_mcp_servers(),
                        [{"type": "http", "name": "agentix", "url": "http://127.0.0.1:41400/mcp/tok", "headers": []}],
                    )
                # Without plugin and without env override, falls back to runner.key/hub derived URL.
                runner.PLUGINS_DIR = os.path.join(tmp, "empty")
                with mock.patch.dict(os.environ, {}, clear=False):
                    os.environ.pop("AGENTIX_MCP_URL", None)
                    with mock.patch.object(runner.shared, "board_mcp_url", return_value="http://127.0.0.1:41100/mcp/k"):
                        self.assertEqual(
                            runner.agy_mcp_servers(),
                            [{"type": "http", "name": "agentix", "url": "http://127.0.0.1:41100/mcp/k", "headers": []}],
                        )
            finally:
                runner.PLUGINS_DIR = old_dir


class DualClaudeAccountsTest(unittest.TestCase):
    """Multiple Claude Code accounts: isolated keychain/socket/env per account."""

    def test_default_account_when_config_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = runner.CLAUDE_ACCOUNTS_FILE
            try:
                runner.CLAUDE_ACCOUNTS_FILE = os.path.join(tmp, "missing.json")
                accts = runner.claude_accounts()
                self.assertEqual(len(accts), 1)
                self.assertEqual(accts[0]["id"], "claude-code")
                self.assertEqual(runner.claude_socket("claude-code"), runner.CLAUDE_SOCKET)
                self.assertEqual(runner.claude_keychain_service(None), "Claude Code-credentials")
                self.assertNotIn("CLAUDE_SECURESTORAGE_CONFIG_DIR", runner.claude_env("claude-code"))
                # TodoWrite (the whole checklist each call) is the conversation's progress, whatever ~/.env says.
                with mock.patch.object(runner, "_load_dotenv", return_value={"CLAUDE_CODE_ENABLE_TASKS": "1", "CLAUDE_CODE_DISABLE_CRON": "0"}):
                    env = runner.claude_env("claude-code")
                self.assertEqual((env["CLAUDE_CODE_ENABLE_TODO_TOOLS"], env["CLAUDE_CODE_ENABLE_TASKS"]), ("1", "0"))
                self.assertEqual(env["CLAUDE_CODE_DISABLE_CRON"], "1")
            finally:
                runner.CLAUDE_ACCOUNTS_FILE = old

    def test_multiple_accounts_get_isolated_socket_keychain_and_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = runner.CLAUDE_ACCOUNTS_FILE
            try:
                cfg = os.path.join(tmp, "claude-accounts.json")
                slot2 = os.path.join(tmp, "slot-two")
                with open(cfg, "w") as f:
                    json.dump([
                        {"id": "claude-code", "name": "Claude Code 1", "usage_name": "Claude 1", "email": "a@example.com"},
                        {"id": "claude-code-2", "name": "Claude Code 2", "usage_name": "Claude 2",
                         "email": "b@example.com", "dir": slot2},
                    ], f)
                runner.CLAUDE_ACCOUNTS_FILE = cfg
                accts = runner.claude_accounts()
                self.assertEqual([a["id"] for a in accts], ["claude-code", "claude-code-2"])
                self.assertEqual(runner.claude_socket("claude-code"), runner.CLAUDE_SOCKET)
                self.assertTrue(runner.claude_socket("claude-code-2").endswith("claude-acp-claude-code-2.sock"))
                self.assertEqual(runner.claude_env("claude-code-2").get("CLAUDE_SECURESTORAGE_CONFIG_DIR"), slot2)
                self.assertNotIn("CLAUDE_SECURESTORAGE_CONFIG_DIR", runner.claude_env("claude-code"))
                svc = runner.claude_keychain_service(slot2)
                self.assertTrue(svc.startswith("Claude Code-credentials-"))
                self.assertEqual(len(svc.rsplit("-", 1)[-1]), 8)
                self.assertEqual(runner.claude_account_by_id("claude")["id"], "claude-code")
                self.assertEqual(runner.claude_account_by_id("claude-code-2")["id"], "claude-code-2")
            finally:
                runner.CLAUDE_ACCOUNTS_FILE = old

    def test_token_file_account_signs_in_with_setup_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = runner.CLAUDE_ACCOUNTS_FILE
            try:
                cfg = os.path.join(tmp, "claude-accounts.json")
                tok = os.path.join(tmp, "claude-code-2.token")
                with open(tok, "w") as f:
                    f.write("sk-ant-oat01-test\n")
                with open(cfg, "w") as f:
                    json.dump([{"id": "claude-code"}, {"id": "claude-code-2", "token_file": tok}], f)
                runner.CLAUDE_ACCOUNTS_FILE = cfg
                old_env = runner.CLAUDE_ENV
                runner.CLAUDE_ENV = dict(old_env, CLAUDE_CODE_OAUTH_TOKEN="inherited")
                try:
                    self.assertEqual(runner.claude_env("claude-code-2")["CLAUDE_CODE_OAUTH_TOKEN"], "sk-ant-oat01-test")
                    self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", runner.claude_env("claude-code"))
                finally:
                    runner.CLAUDE_ENV = old_env
                os.unlink(tok)  # a missing token file leaves the account unsigned, not crashing
                self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", runner.claude_env("claude-code-2"))
            finally:
                runner.CLAUDE_ACCOUNTS_FILE = old

    def test_claude_env_disables_claudeai_mcp_servers(self):
        with mock.patch.object(runner, "_load_dotenv", return_value={"ENABLE_CLAUDEAI_MCP_SERVERS": "true"}):
            env = runner.claude_env("claude-code")
        self.assertEqual(env.get("ENABLE_CLAUDEAI_MCP_SERVERS"), "false")

    def test_session_kind_limit_maps_to_five_hours_without_duplicating_week(self):
        data = {"five_hour": {"utilization": 2.0, "resets_at": "2026-12-03T06:00:00Z"}, "limits": [
            {"kind": "weekly_all", "group": "weekly", "percent_precise": 25.0, "resets_at": "2026-12-07T00:00:00Z"},
            {"kind": "session", "group": "session", "percent_precise": 2.0, "resets_at": "2026-12-03T06:00:00Z"},
        ]}
        limits = runner.claude_limits(data)
        self.assertEqual([(l["title"], l["key"]) for l in limits], [("Week", True), ("5 Hours", False)])


class _ClaudeStoreTestBase(unittest.TestCase):
    """Shared temp store setup for Claude session movement tests."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_projects = runner.CLAUDE_PROJECTS
        self.old_store = runner.STORE
        self.old_org = runner.ORGANIZE
        self.old_claude_sessions = runner.CLAUDE_SESSIONS
        self.old_board_sessions = runner.BOARD_SESSIONS
        self.old_claude_get = runner.CLAUDE.get
        runner.CLAUDE_PROJECTS = os.path.join(self.tmp.name, "projects")
        runner.ORGANIZE = os.path.join(self.tmp.name, "organize.json")
        runner.CLAUDE_SESSIONS = os.path.join(self.tmp.name, "claude.json")
        runner.BOARD_SESSIONS = os.path.join(self.tmp.name, "board.json")
        self.cwd = os.path.realpath(os.path.join(self.tmp.name, "work"))
        os.makedirs(self.cwd, exist_ok=True)
        os.makedirs(runner.claude_project_dir(self.cwd), exist_ok=True)
        self.store = runner.Store()
        runner.STORE = self.store
        self.next_id = 0

        class FakeClient:
            def __init__(self, outer):
                self.outer = outer
            def call(self, method, params=None, timeout=120):
                self.outer.next_id += 1
                return {"sessionId": "11111111-1111-1111-1111-%012d" % self.outer.next_id}

        fake = FakeClient(self)
        runner.CLAUDE.get = lambda aid="claude-code": fake
        self.store.send = lambda s, text, attachments=None, invert=False, shown=None, by=None: s.pending.append({"id": "p1", "kind": "user", "text": text})

    def tearDown(self):
        runner.CLAUDE.get = self.old_claude_get
        runner.BOARD_SESSIONS = self.old_board_sessions
        runner.CLAUDE_SESSIONS = self.old_claude_sessions
        runner.ORGANIZE = self.old_org
        runner.STORE = self.old_store
        runner.CLAUDE_PROJECTS = self.old_projects
        self.tmp.cleanup()


class ClaudeMoveTest(_ClaudeStoreTestBase):
    """A conversation carried to another folder (or machine): export, import, then the old copy is set aside."""

    def test_export_import_with_tilde_paths(self):
        home = os.environ.get("HOME")
        os.environ["HOME"] = self.tmp.name
        self.addCleanup(lambda: os.environ.__setitem__("HOME", home))
        s = self.store.new_claude_session("", self.cwd, agent="probe")
        old = os.path.join(runner.claude_project_dir(self.cwd), s.id + ".jsonl")
        with open(old, "w") as f:
            f.write(json.dumps({"type": "user", "cwd": self.cwd, "sessionId": s.id}) + "\n")
        self.store.organize(s, {"title": "Probe", "color": "#0099D4"})
        blob = self.store.export_conversation(s)
        new_cwd = os.path.realpath(os.path.join(self.tmp.name, "elsewhere"))
        self.store.import_conversation(s.id, blob, "~/elsewhere", agent="probe")
        moved = os.path.join(runner.claude_project_dir(new_cwd), s.id + ".jsonl")
        self.assertEqual(json.loads(open(moved).read())["cwd"], new_cwd)
        self.assertEqual(self.store.claude[s.id]["cwd"], new_cwd)
        self.assertEqual(self.store.org["sessions"][s.id]["title"], "Probe")

    def test_export_waits_for_a_turn_that_is_winding_down(self):
        # swarmd's carry asks for the archive the moment the board sees the agent idle; the engine may still show the
        # last turn (or one it refused on a quota limit) for a while. Refusing then loses the whole conversation.
        s = self.store.new_claude_session("", self.cwd, agent="probe")
        with open(os.path.join(runner.claude_project_dir(self.cwd), s.id + ".jsonl"), "w") as f:
            f.write(json.dumps({"type": "user", "cwd": self.cwd, "sessionId": s.id}) + "\n")
        s.turn = {"id": "t1"}  # the engine still shows the last turn
        threading.Timer(0.3, lambda: setattr(s, "turn", None)).start()
        with mock.patch.object(runner, "EXPORT_WAIT", 10):
            blob = self.store.export_conversation(s)
        self.assertEqual(runner.moving.read_meta(blob)["session_id"], s.id)

    def test_export_ignores_the_error_a_failed_turn_left_behind(self):
        # A turn that failed (a quota limit) leaves an error in `pending` for the app to show, and it stays there.
        # Counting it as work made every agent whose last turn failed impossible to carry (2026-12-04).
        s = self.store.new_claude_session("", self.cwd, agent="probe")
        with open(os.path.join(runner.claude_project_dir(self.cwd), s.id + ".jsonl"), "w") as f:
            f.write(json.dumps({"type": "user", "cwd": self.cwd, "sessionId": s.id}) + "\n")
        s.pending = [{"id": "live1", "kind": "error", "text": "You've hit your 5-hour limit", "ts": runner.now(), "base": 0}]
        with mock.patch.object(runner, "EXPORT_WAIT", 0.2):
            blob = self.store.export_conversation(s)
        self.assertEqual(runner.moving.read_meta(blob)["session_id"], s.id)

    def test_export_refuses_a_conversation_that_stays_at_work(self):
        s = self.store.new_claude_session("", self.cwd, agent="probe")
        with open(os.path.join(runner.claude_project_dir(self.cwd), s.id + ".jsonl"), "w") as f:
            f.write("{}\n")
        s.turn = {"id": "t1"}
        with mock.patch.object(runner, "EXPORT_WAIT", 0.2):
            with self.assertRaises(runner.AcpError):
                self.store.export_conversation(s)


class ClaudeAccountSwitchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_projects = runner.CLAUDE_PROJECTS
        self.old_store = runner.STORE
        self.old_org = runner.ORGANIZE
        self.old_claude_sessions = runner.CLAUDE_SESSIONS
        self.old_board_sessions = runner.BOARD_SESSIONS
        self.old_accounts_file = runner.CLAUDE_ACCOUNTS_FILE
        self.old_claude_get = runner.CLAUDE.get
        self.old_claude_by_account = dict(runner.CLAUDE.by_account)

        runner.CLAUDE_PROJECTS = os.path.join(self.tmp.name, "projects")
        runner.ORGANIZE = os.path.join(self.tmp.name, "organize.json")
        runner.CLAUDE_SESSIONS = os.path.join(self.tmp.name, "claude.json")
        runner.BOARD_SESSIONS = os.path.join(self.tmp.name, "board.json")
        runner.CLAUDE_ACCOUNTS_FILE = os.path.join(self.tmp.name, "claude-accounts.json")
        with open(runner.CLAUDE_ACCOUNTS_FILE, "w") as f:
            json.dump([
                {"id": "claude-code", "name": "Claude Code (1)", "dir": None},
                {"id": "claude-code-2", "name": "Claude Code (2)", "dir": os.path.join(self.tmp.name, "acct2")},
            ], f)
        self.cwd = os.path.realpath(os.path.join(self.tmp.name, "work"))
        os.makedirs(self.cwd, exist_ok=True)
        os.makedirs(runner.claude_project_dir(self.cwd), exist_ok=True)
        self.store = runner.Store()
        runner.STORE = self.store
        self.calls = []

        import threading as _threading

        class FakeAcp:
            def __init__(self, aid, calls):
                self.account = aid
                self.kind = "claude"
                self.cwd = runner.HOME
                self.calls = calls
                self.lock = _threading.Lock()
                self.ready = _threading.Event()
                self.ready.set()
                self.stopped = False
                self.started = 0.0
                self.adopted = {}

            def alive(self):
                return not self.stopped

            def take_adopted(self, sid):
                with self.lock:
                    return self.adopted.pop(sid, None)

            def call(self, method, params=None, timeout=120):
                self.calls.append((self.account, method, params))
                if method == "session/new":
                    return {"sessionId": "22222222-2222-2222-2222-000000000001"}
                if method == "session/resume":
                    return {"configOptions": [
                        {"id": "model", "currentValue": "opus", "options": [{"value": "opus", "name": "Opus"}, {"value": "haiku", "name": "Haiku"}]},
                        {"id": "effort", "currentValue": "medium", "options": [{"value": "medium"}, {"value": "high"}]},
                    ]}
                return {}

        self.clients = {
            "claude-code": FakeAcp("claude-code", self.calls),
            "claude-code-2": FakeAcp("claude-code-2", self.calls),
        }
        runner.CLAUDE.by_account.clear()
        runner.CLAUDE.by_account.update(self.clients)
        runner.CLAUDE.get = lambda aid="claude-code": self.clients[runner.claude_account_by_id(aid)["id"]]
        self.store.send = lambda s, text, attachments=None, invert=False, shown=None, by=None: None

    def tearDown(self):
        runner.CLAUDE.get = self.old_claude_get
        runner.CLAUDE.by_account.clear()
        runner.CLAUDE.by_account.update(self.old_claude_by_account)
        runner.CLAUDE_ACCOUNTS_FILE = self.old_accounts_file
        runner.BOARD_SESSIONS = self.old_board_sessions
        runner.CLAUDE_SESSIONS = self.old_claude_sessions
        runner.ORGANIZE = self.old_org
        runner.STORE = self.old_store
        runner.CLAUDE_PROJECTS = self.old_projects
        self.tmp.cleanup()

    def test_switch_account_lazy_then_resume_preserves_session_and_applies_model(self):
        s = self.store.new_claude_session("hi", self.cwd, model="opus@medium", engine="claude-code")
        sid = s.id
        self.assertEqual(s.account, "claude-code")
        self.assertEqual(s.state()["account"], "claude-code")
        self.assertEqual(s.summary()["engine"], "claude")
        self.calls.clear()

        # Lazy switch (from swarmd set_engine): closes on old host, persists account, defers resume.
        self.store.set_model(s, "opus@high", engine="claude-code-2", lazy=True)
        self.assertEqual(s.id, sid)
        self.assertEqual(s.account, "claude-code-2")
        self.assertEqual(s.state()["account"], "claude-code-2")
        self.assertFalse(s.loaded)
        self.assertEqual(self.store.claude[sid]["account"], "claude-code-2")
        with open(runner.CLAUDE_SESSIONS) as f:
            self.assertEqual(json.load(f)[sid]["account"], "claude-code-2")
        self.assertEqual(self.calls, [("claude-code", "session/close", {"sessionId": sid})])

        # Next turn loads the SAME session_id on claude-code-2 and applies the pending model/effort.
        self.calls.clear()
        self.store.ensure_loaded(s)
        self.assertTrue(s.loaded)
        self.assertEqual(s.loaded_in, "claude-code-2")
        self.assertEqual(s.model, "opus@high")
        methods = [(acct, m) for acct, m, _ in self.calls]
        self.assertEqual(methods, [
            ("claude-code-2", "session/resume"),
            ("claude-code-2", "session/set_config_option"),
            ("claude-code-2", "session/set_config_option"),
        ])
        self.assertEqual(self.calls[0][2]["sessionId"], sid)

        # Switching back to claude-code eagerly (lazy=False) closes on claude-code-2 and resumes on claude-code.
        self.calls.clear()
        self.store.set_model(s, "haiku", engine="claude-code", lazy=False)
        self.assertEqual(s.id, sid)
        self.assertEqual(s.account, "claude-code")
        self.assertNotIn("account", self.store.claude[sid])
        self.assertEqual(s.loaded_in, "claude-code")
        self.assertEqual(
            [(acct, m) for acct, m, _ in self.calls],
            [("claude-code-2", "session/close"), ("claude-code", "session/resume"), ("claude-code", "session/set_config_option")],
        )

    def test_switch_account_refused_mid_turn(self):
        s = self.store.new_claude_session("hi", self.cwd, engine="claude-code")
        s.turn = True
        with self.assertRaises(runner.Busy):
            self.store.switch_claude_account(s, "claude-code-2")
        self.assertEqual(s.account, "claude-code")


class ClaudeResumeModelTest(unittest.TestCase):
    """After idle release, host exit, or runner restart, resuming a Claude conversation keeps its model."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_projects = runner.CLAUDE_PROJECTS
        self.old_store = runner.STORE
        self.old_org = runner.ORGANIZE
        self.old_claude_sessions = runner.CLAUDE_SESSIONS
        self.old_board_sessions = runner.BOARD_SESSIONS
        self.old_accounts_file = runner.CLAUDE_ACCOUNTS_FILE
        self.old_claude_get = runner.CLAUDE.get
        self.old_claude_by_account = dict(runner.CLAUDE.by_account)

        runner.CLAUDE_PROJECTS = os.path.join(self.tmp.name, "projects")
        runner.ORGANIZE = os.path.join(self.tmp.name, "organize.json")
        runner.CLAUDE_SESSIONS = os.path.join(self.tmp.name, "claude.json")
        runner.BOARD_SESSIONS = os.path.join(self.tmp.name, "board.json")
        runner.CLAUDE_ACCOUNTS_FILE = os.path.join(self.tmp.name, "claude-accounts.json")
        with open(runner.CLAUDE_ACCOUNTS_FILE, "w") as f:
            json.dump([{"id": "claude-code", "name": "Claude Code", "dir": None}], f)
        self.cwd = os.path.realpath(os.path.join(self.tmp.name, "work"))
        os.makedirs(self.cwd, exist_ok=True)
        os.makedirs(runner.claude_project_dir(self.cwd), exist_ok=True)
        self.store = runner.Store()
        runner.STORE = self.store
        self.calls = []
        self.honor_initial_config = True
        self.fail_set_config = False
        self.seq = 0

        import threading as _threading
        outer = self

        def make_opts(model="opus", effort="high"):
            opts = [{"id": "model", "currentValue": model, "options": [
                {"value": "default", "name": "Default"},
                {"value": "opus", "name": "Opus 5.5"},
                {"value": "sonnet", "name": "Sonnet 5.5"},
                {"value": "haiku", "name": "Haiku 5.5"},
            ]}]
            if not runner.CLAUDE_NO_EFFORT.search(model):
                opts.append({"id": "effort", "currentValue": effort, "options": [
                    {"value": "low"}, {"value": "medium"}, {"value": "high"}, {"value": "xhigh"},
                ]})
            return opts

        self.make_opts = make_opts

        class FakeAcp:
            def __init__(self):
                self.account = "claude-code"
                self.kind = "claude"
                self.cwd = runner.HOME
                self.lock = _threading.Lock()
                self.ready = _threading.Event()
                self.ready.set()
                self.stopped = False
                self.started = 0.0
                self.adopted = {}

            def alive(self):
                return not self.stopped

            def take_adopted(self, sid):
                with self.lock:
                    return self.adopted.pop(sid, None)

            def call(self, method, params=None, timeout=120):
                outer.calls.append((method, params))
                if method == "session/new":
                    outer.seq += 1
                    sid = "33333333-3333-3333-3333-%012d" % outer.seq
                    model, effort = "opus", "high"
                    if outer.honor_initial_config:
                        for opt in (params or {}).get("configOptions") or []:
                            if opt.get("configId") == "model":
                                model = opt["value"]
                            elif opt.get("configId") == "effort":
                                effort = opt["value"]
                    return {"sessionId": sid, "configOptions": make_opts(model, effort)}
                if method == "session/resume":
                    # Simulates claude-agent-acp with ~/.claude/settings.json {"model": "opus[1m]"}:
                    # defaults to opus@high unless initial configOptions override it.
                    model, effort = "opus", "high"
                    if outer.honor_initial_config:
                        for opt in (params or {}).get("configOptions") or []:
                            if opt.get("configId") == "model":
                                model = opt["value"]
                            elif opt.get("configId") == "effort":
                                effort = opt["value"]
                    return {"configOptions": make_opts(model, effort)}
                if method == "session/set_config_option":
                    if outer.fail_set_config:
                        raise runner.AcpError("set_config_option failed")
                    return {}
                return {}

        self.acp = FakeAcp()
        runner.CLAUDE.by_account.clear()
        runner.CLAUDE.by_account["claude-code"] = self.acp
        runner.CLAUDE.get = lambda aid="claude-code": self.acp
        self.store.send = lambda s, text, attachments=None, invert=False, shown=None, by=None: None

    def tearDown(self):
        runner.CLAUDE.get = self.old_claude_get
        runner.CLAUDE.by_account.clear()
        runner.CLAUDE.by_account.update(self.old_claude_by_account)
        runner.CLAUDE_ACCOUNTS_FILE = self.old_accounts_file
        runner.BOARD_SESSIONS = self.old_board_sessions
        runner.CLAUDE_SESSIONS = self.old_claude_sessions
        runner.ORGANIZE = self.old_org
        runner.STORE = self.old_store
        runner.CLAUDE_PROJECTS = self.old_projects
        self.tmp.cleanup()

    def test_resume_after_idle_release_keeps_haiku_and_sonnet(self):
        s_haiku = self.store.new_claude_session("", self.cwd, model="haiku", engine="claude-code")
        s_sonnet = self.store.new_claude_session("", self.cwd, model="sonnet@high", engine="claude-code")
        self.assertEqual(s_haiku.model, "haiku")
        self.assertEqual(s_sonnet.model, "sonnet@high")

        # Idle release closes both sessions; on next prompt ensure_loaded resumes them.
        s_haiku.loaded = False
        s_sonnet.loaded = False
        self.calls.clear()

        self.store.ensure_loaded(s_haiku)
        self.assertEqual(s_haiku.model, "haiku")
        resume_haiku = next(p for m, p in self.calls if m == "session/resume" and p["sessionId"] == s_haiku.id)
        self.assertIn({"configId": "model", "value": "haiku"}, resume_haiku["configOptions"])
        self.assertFalse(any(o.get("configId") == "effort" for o in resume_haiku["configOptions"]))

        self.store.ensure_loaded(s_sonnet)
        self.assertEqual(s_sonnet.model, "sonnet@high")
        resume_sonnet = next(p for m, p in self.calls if m == "session/resume" and p["sessionId"] == s_sonnet.id)
        self.assertIn({"configId": "model", "value": "sonnet"}, resume_sonnet["configOptions"])
        self.assertIn({"configId": "effort", "value": "high"}, resume_sonnet["configOptions"])

    def test_resume_falls_back_to_set_config_option_when_resume_returns_opus(self):
        self.honor_initial_config = False
        s = self.store.new_claude_session("", self.cwd, model="haiku", engine="claude-code")
        self.assertEqual(s.model, "haiku")
        s.loaded = False
        self.calls.clear()

        self.store.ensure_loaded(s)
        self.assertEqual(s.model, "haiku")
        self.assertEqual([(m, p.get("configId"), p.get("value")) for m, p in self.calls], [
            ("session/resume", None, None),
            ("session/set_config_option", "model", "haiku"),
        ])

    def test_resume_after_runner_restart_uses_persisted_model(self):
        s = self.store.new_claude_session("", self.cwd, model="haiku", engine="claude-code")
        with open(runner.CLAUDE_SESSIONS) as f:
            saved = json.load(f)
        self.assertEqual(saved[s.id]["model"], "haiku")

        restarted = runner.Store()
        runner.STORE = restarted

        s1 = restarted.get(s.id, "claude")
        self.calls.clear()
        restarted.ensure_loaded(s1)
        self.assertEqual(s1.model, "haiku")

    def test_resume_set_model_failure_does_not_overwrite_model_to_opus(self):
        s = self.store.new_claude_session("", self.cwd, model="haiku", engine="claude-code")
        s.loaded = False
        self.honor_initial_config = False
        self.fail_set_config = True

        with self.assertRaises(runner.AcpError):
            self.store.ensure_loaded(s)
        self.assertFalse(s.loaded)
        self.assertEqual(s.model, "haiku")

    def test_adopted_stale_opus_reapplies_session_model(self):
        s = self.store.new_claude_session("", self.cwd, model="haiku", engine="claude-code")
        s.loaded = False
        # An old agyhost before set_config_option tracking reports stale opus@high in adopted hello.
        self.acp.adopted[s.id] = {"configOptions": self.make_opts("opus", "high")}
        self.calls.clear()

        self.store.ensure_loaded(s)
        self.assertTrue(s.loaded)
        self.assertEqual(s.model, "haiku")
        self.assertEqual([(m, p.get("configId"), p.get("value")) for m, p in self.calls], [
            ("session/set_config_option", "model", "haiku"),
        ])

    def test_refusal_fallback_persists_across_resume(self):
        s = self.store.new_claude_session("", self.cwd, model="sonnet@high", engine="claude-code")
        self.store.on_notify("session/update", {
            "sessionId": s.id,
            "update": {"sessionUpdate": "config_option_update",
                       "configOptions": [{"id": "model", "currentValue": "claude-opus-5"}]},
        })
        self.assertEqual(s.model, "claude-opus-5")
        s.loaded = False
        self.calls.clear()

        self.store.ensure_loaded(s)
        self.assertEqual(s.model, "claude-opus-5")
        resume = next(p for m, p in self.calls if m == "session/resume")
        self.assertIn({"configId": "model", "value": "claude-opus-5"}, resume["configOptions"])
        self.assertFalse(any(o.get("configId") == "effort" for o in resume["configOptions"]))

    def test_claude_fixed_autocompact_extra_args_and_small_window_cap(self):
        # 1M Claude models always pass fixed 500k --autocompact via extraArgs on session/new and session/resume.
        s0 = self.store.new_claude_session("", self.cwd, model="sonnet@high", engine="claude-code")
        new0 = next(p for m, p in self.calls if m == "session/new")
        self.assertEqual(new0["_meta"]["claudeCode"]["options"]["extraArgs"], {"autocompact": "500000"})

        self.calls.clear()
        s0.loaded = False
        self.store.ensure_loaded(s0)
        resume0 = next(p for m, p in self.calls if m == "session/resume")
        self.assertEqual(resume0["_meta"]["claudeCode"]["options"]["extraArgs"], {"autocompact": "500000"})

        # Smaller-window model (haiku, 200k window) safely caps fixed 500k threshold to int(window * 0.8) = 160000.
        self.calls.clear()
        self.store.new_claude_session("", self.cwd, model="haiku", engine="claude-code")
        new_h = next(p for m, p in self.calls if m == "session/new")
        self.assertEqual(new_h["_meta"]["claudeCode"]["options"]["extraArgs"], {"autocompact": "160000"})







class GatewayAccountTest(unittest.TestCase):
    """Claude Code on another provider's model through the LLM gateway (Kimi, GLM)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        home = self.tmp.name
        self.home = home
        os.makedirs(os.path.join(home, ".claude", "rules"))
        os.makedirs(os.path.join(home, ".claude", "projects"))
        os.makedirs(os.path.join(home, ".claude", "skills", "mine"))
        os.makedirs(os.path.join(home, "personal-wiki"))
        os.makedirs(os.path.join(home, ".local", "share", "agentix", "wiki-claude"))
        with open(os.path.join(home, ".claude", ".credentials.json"), "w") as f:
            f.write("{}")
        for i, name in enumerate(runner.wiki.RESIDENT):
            open(os.path.join(home, "personal-wiki", name), "w").close()
        os.symlink("/somewhere/PRINCIPLES.md", os.path.join(home, ".claude", "rules", "principles.md"))
        plugin = os.path.join(home, ".claude", "plugins", "cache", runner.shared.MARKETPLACE, "acme-work", "1.0.0")
        os.makedirs(os.path.join(plugin, "skills", "work-docs"))
        with open(os.path.join(plugin, ".mcp.json"), "w") as f:
            json.dump({"mcpServers": {"work": {"type": "http", "url": "https://example.test/mcp/k"}}}, f)
        with open(os.path.join(home, ".claude", "plugins", "installed_plugins.json"), "w") as f:
            json.dump({"plugins": {"acme-work@" + runner.shared.MARKETPLACE: [{"scope": "user", "installPath": plugin}]}}, f)
        cfg = os.path.join(home, "claude-accounts.json")
        with open(cfg, "w") as f:
            json.dump([
                {"id": "claude-code", "name": "Claude Code 1", "dir": os.path.join(home, "slot1")},
                {"id": "claude-kimi", "name": "Kimi K3.1 Pro", "gateway": {
                    "base_url": "https://gw.test/litellm/p/agentix", "key_env": "TEST_GATEWAY_KEY",
                    "model": "gateway/kimi-k3.1-pro", "context": 1000000}},
            ], f)
        self.patches = [
            mock.patch.object(runner, "CLAUDE_ACCOUNTS_FILE", cfg),
            mock.patch.object(runner, "HOME", home),
            mock.patch.object(runner, "GATEWAY_HOME", os.path.join(home, ".claude-gateway")),
            mock.patch.object(runner, "GATEWAY_PLUGINS", ("acme-work",)),
            mock.patch.object(runner, "_load_dotenv", return_value={"TEST_GATEWAY_KEY": "sk-gw",
                                                                   "ANTHROPIC_BASE_URL": "https://leak.test"}),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def test_gateway_env_routes_every_alias_and_carries_no_claude_login(self):
        env = runner.claude_env("claude-kimi")
        self.assertEqual(env["ANTHROPIC_BASE_URL"], "https://gw.test/litellm/p/agentix")
        self.assertEqual(env["ANTHROPIC_AUTH_TOKEN"], "sk-gw")
        self.assertEqual(env["ANTHROPIC_API_KEY"], "")
        for family in ("OPUS", "SONNET", "HAIKU", "FABLE"):
            self.assertEqual(env["ANTHROPIC_DEFAULT_%s_MODEL" % family], "gateway/kimi-k3.1-pro")
        self.assertEqual(env["CLAUDE_CODE_SUBAGENT_MODEL"], "gateway/kimi-k3.1-pro")
        self.assertEqual(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "1000000")
        self.assertEqual(env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1")
        self.assertEqual(env["CLAUDE_CONFIG_DIR"], os.path.join(self.home, ".claude-gateway"))
        self.assertNotIn("CLAUDE_SECURESTORAGE_CONFIG_DIR", env)
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", env)

    def test_gateway_default_window_and_session_info(self):
        cfg = Path(runner.CLAUDE_ACCOUNTS_FILE)
        accounts = json.loads(cfg.read_text())
        gateway = accounts[1]["gateway"]
        session = runner.ClaudeSession("demo", cwd=self.home, account="claude-kimi", model="opus@high")
        session._path = os.path.join(self.home, "demo.jsonl")
        Path(session._path).write_text(line(type="assistant", timestamp="2026-11-28T14:00:03Z",
                                           message={"id": "m1", "model": "acme/model", "usage": {"input_tokens": 5000},
                                                    "content": [{"type": "text", "text": "ok"}]}))
        for context, expected in [(None, 500000), (1000000, 500000), (200000, 160000), (64000, 64000)]:
            with self.subTest(context=context):
                gateway["context"] = context
                cfg.write_text(json.dumps(accounts))
                self.assertEqual(runner.session_info(session)["context"]["max"], expected)
                self.assertEqual(runner.claude_env(session.account)["CLAUDE_CODE_MAX_CONTEXT_TOKENS"],
                                 str(context or 500000))

    def test_claude_accounts_never_get_gateway_routing(self):
        env = runner.claude_env("claude-code")
        for name in ("ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR", "ANTHROPIC_DEFAULT_OPUS_MODEL"):
            self.assertNotIn(name, env)

    def test_missing_gateway_key_refuses_to_start(self):
        with mock.patch.object(runner, "_load_dotenv", return_value={}):
            with self.assertRaises(runner.AcpError):
                runner.claude_env("claude-kimi")

    def test_gateway_home_has_unfiltered_wiki_shared_transcripts_and_no_credentials(self):
        root = runner.gateway_home()
        self.assertEqual(os.readlink(os.path.join(root, "projects")), os.path.join(self.home, ".claude", "projects"))
        self.assertFalse(os.path.lexists(os.path.join(root, ".credentials.json")))
        for i, name in enumerate(runner.wiki.RESIDENT):
            link = os.path.join(root, "rules", "wiki-%d-%s" % (i, name))
            self.assertEqual(os.readlink(link), os.path.join(self.home, "personal-wiki", name))
            # Native Claude accounts load the filtered copy via ACP systemPrompt rather than ~/.claude/rules.
            self.assertFalse(os.path.lexists(os.path.join(self.home, ".claude", "rules", "wiki-%d-%s" % (i, name))))
        self.assertEqual(os.readlink(os.path.join(root, "rules", "principles.md")), os.path.join(self.home, ".claude", "rules", "principles.md"))
        self.assertTrue(os.path.islink(os.path.join(root, "skills", "mine")))
        self.assertTrue(os.readlink(os.path.join(root, "skills", "work-docs")).endswith("skills/work-docs"))
        self.assertEqual(runner.gateway_home(), root)  # idempotent

    def test_gateway_home_shares_transcripts_before_claude_code_ever_ran(self):
        # A fresh machine: no ~/.claude/projects yet. The gateway account must still write its transcripts where
        # `claude_session_of` looks, or its board calls cannot be traced to the conversation.
        shutil.rmtree(os.path.join(self.home, ".claude", "projects"), ignore_errors=True)
        root = runner.gateway_home()
        self.assertEqual(os.readlink(os.path.join(root, "projects")), os.path.join(self.home, ".claude", "projects"))
        self.assertTrue(os.path.isdir(os.path.join(self.home, ".claude", "projects")))

    def test_gateway_wiki_uses_unfiltered_rules_while_native_claude_uses_filtered_system_prompt(self):
        home = Path(self.home)
        wiki = home / "personal-wiki"
        subprocess.run(["git", "init", "-q", str(wiki)], check=True)
        subprocess.run(["git", "-C", str(wiki), "remote", "add", "origin", runner.wiki.ORIGIN], check=True)
        for name in runner.wiki.RESIDENT:
            (wiki / name).write_text(f"- public-{name}\n- gpu-notes/private.md\n")
        root = Path(runner.gateway_home())
        subprocess.run([sys.executable, runner.wiki.__file__, "--cold"],
                       env={**os.environ, "HOME": self.home}, check=True, timeout=10)
        self.assertFalse(list((home / ".claude/rules").glob("wiki-*.md")))
        runner.gateway_home()
        for i, name in enumerate(runner.wiki.RESIDENT):
            self.assertEqual((root / "rules" / f"wiki-{i}-{name}").resolve(), (wiki / name).resolve())
        for account in ("claude-kimi", "claude-code"):
            acp = runner.Acp(None, None, kind="claude", account=account)
            for method in ("session/new", "session/resume"):
                params = {"_meta": {"claudeCode": {"options": {"extraArgs": {}}}}}
                sender, receiver = socket.socketpair()
                with sender, receiver:
                    acp.sock = sender
                    receiver.settimeout(2)
                    # Capture the outbound frame without a model or a response.
                    with self.assertRaisesRegex(runner.AcpError, "timed out"):
                        acp.call(method, params, ready=False, timeout=0)
                    frame = json.loads(receiver.recv(65536))["params"]
                if account == "claude-kimi":
                    self.assertNotIn("systemPrompt", frame)
                else:
                    prompt = json.dumps(frame["systemPrompt"])
                    self.assertEqual(prompt.count("public-"), 4)
                    if (runner.wiki.INFRA / "plugins/memory/skills/memory/scripts/claude_filter.py").exists():
                        self.assertNotIn("gpu-notes", prompt)

    def test_gateway_sessions_get_the_gateway_plugins_mcp_and_claude_ones_do_not(self):
        names = [m["name"] for m in runner.account_mcp_servers("claude-kimi")]
        self.assertIn("work", names)
        self.assertNotIn("work", [m["name"] for m in runner.account_mcp_servers("claude-code")])

    def test_engines_meta_gives_gateway_its_own_family_and_models(self):
        meta = {e["id"]: e for e in runner.claude_engines_meta()}
        self.assertEqual(meta["claude-code"]["family"], "claude-code")
        self.assertEqual(meta["claude-kimi"]["family"], "claude-kimi")
        self.assertEqual(meta["claude-kimi"]["model"], "opus@high")
        self.assertIn({"id": "opus@xhigh", "name": "Kimi K3.1 Pro (Xhigh)"}, meta["claude-kimi"]["models"])
        self.assertEqual(runner.gateway_model("claude-opus-5"), "opus@high")
        self.assertEqual(runner.gateway_model("opus@low"), "opus@low")

    def test_no_in_place_switch_between_claude_and_gateway(self):
        store = runner.Store.__new__(runner.Store)
        store.lock = threading.Lock()
        store.claude = {}
        s = runner.ClaudeSession("sid-1", self.home)
        s.account = "claude-code"
        with mock.patch.object(store, "_in_turn", return_value=False, create=True):
            with self.assertRaises(ValueError):
                store.switch_claude_account(s, "claude-kimi")
        self.assertEqual(s.account, "claude-code")

    def test_compact_boundary_emits_unified_event_and_suppresses_slash_compact(self):
        sid = "11111111-2222-3333-4444-555555555555"
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, f"{sid}.jsonl")
            lines = [
                json.dumps({"type": "user", "timestamp": "2026-12-18T10:00:00Z", "message": {"role": "user", "content": "/compact"}}),
                json.dumps({"type": "system", "subtype": "compact_boundary", "timestamp": "2026-12-18T10:00:02Z",
                            "compactMetadata": {"trigger": "auto", "preTokens": 482000}}),
                json.dumps({"type": "user", "timestamp": "2026-12-18T10:00:05Z", "message": {"role": "user", "content": "继续"}}),
            ]
            with open(p, "w", encoding="utf-8") as f:
                f.write("\n".join(lines) + "\n")
            s = runner.ClaudeSession(sid, td)
            s._path = p
            self.assertTrue(s.read_db())
            kinds = [(it.get("kind"), it.get("event"), it.get("text")) for it in s.db_items]
            self.assertEqual(kinds, [
                ("event", "compacted", "Context compacted"),
                ("user", None, "继续"),
            ])
            self.assertEqual(s.db_items[0].get("meta"), {"trigger": "auto", "pre_tokens": 482000})
