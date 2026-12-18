import subprocess
import sys
import tempfile
import json
import os
import unittest

import tools as T



def mcp(server, tool, args=None):
    return T.row("call_mcp_tool", "", tool, {"ServerName": server, "ToolName": tool, "Arguments": args or {}})


def done(r):
    return r["act"][1], r["detail"]


class Builtins(unittest.TestCase):
    def test_command_summary_is_the_row(self):
        r = T.row("run_command", "Ran", "run fixed 417477 scan on codelab-neo", {})
        self.assertEqual(r["act"], ["Run", "Run"])
        self.assertEqual(r["detail"], "fixed 417477 scan on codelab-neo")
        self.assertEqual(done(T.row("run_command", "Ran", "check skills and CLI tools", {})), ("Check", "skills and CLI tools"))
        # The summary stays as written: no tense to get wrong.
        self.assertEqual(done(T.row("run_command", "Ran", "reset to main and restore files", {})), ("Reset", "to main and restore files"))
        self.assertEqual(done(T.row("run_command", "Ran", "commit, push, and merge PR", {})), ("Commit", "push, and merge PR"))
        self.assertEqual(done(T.row("run_command", "Ran", "fast-forward local main", {})), ("Fast-forward", "local main"))
        # Summaries written in -ing or past form still show the plain verb.
        self.assertEqual(done(T.row("run_command", "Ran", "Listing files in home", {})), ("List", "files in home"))
        self.assertEqual(done(T.row("run_command", "Ran", "Stopped the old server", {})), ("Stop", "the old server"))
        self.assertEqual(done(T.row("run_command", "Ran", "Using uv to sync", {})), ("Use", "uv to sync"))
        self.assertEqual(done(T.row("run_command", "Ran", "re-embed charts", {})), ("Re-embed", "charts"))

    def test_command_without_a_verb(self):
        self.assertEqual(done(T.row("run_command", "Ran", "swarmd unit tests", {})), ("Run", "swarmd unit tests"))
        self.assertEqual(done(T.row("run_command", "Ran", "", {})), ("Run a command", ""))
        self.assertEqual(done(T.row("run_command", "Canceled", "scan scores", {})), ("Scan", "scores"))

    def test_files(self):
        r = T.row("read_file", "Analyzed", "app.js", {"Path": "/a/app.js", "StartLine": 120, "EndLine": 180})
        self.assertEqual(r["act"], ["Read", "Read"])
        self.assertEqual(r["detail"], "app.js, lines 120–180")
        self.assertEqual(T.row("read_file", "", "c.md", {"Path": "/a/c.md", "StartLine": 1, "EndLine": 250})["detail"], "c.md, first 250 lines")
        self.assertEqual(done(T.row("read_file", "", "", {"Path": "/b/.system_generated/steps/44/output.txt"})), ("Read saved output", ""))
        self.assertEqual(done(T.row("write_file", "Edited", "A.swift", {"Path": "/x/A.swift", "Overwrite": True})), ("Rewrite", "A.swift"))
        self.assertEqual(T.row("write_file", "Created", "d.py", {"Path": "/x/d.py"})["icon"], "note_add")
        self.assertEqual(done(T.row("search_web", "", "herdr app", {"query": "herdr app"})), ("Search the web", '"herdr app"'))

    def test_board_swarm_and_timers(self):
        self.assertEqual(done(T.row("post_message", "Posted", "#5 to board", {"text": "@coordinator hi"}, "@coordinator hi")),
                         ("Post to @coordinator", "hi"))
        self.assertEqual(T.board_detail([{"agent": "a", "text": "x"}, {"agent": "exp", "text": "10042  done"}]),
                         "@exp and 1 more: 10042 done")
        self.assertEqual(T.board_detail([{"agent": "exp", "title": "Run 2 finished", "text": "10042 done, details …"}]),
                         "@exp: Run 2 finished")
        self.assertEqual(done(T.row("swarm", "Spawned", "worker @a", {"action": "add", "name": "a"})), ("Start", "@a"))
        self.assertEqual(T.row("schedule", "", "4m", {"DurationSeconds": 840, "Prompt": "go"})["detail"], "14 minutes")
        self.assertEqual(T.row("schedule", "", "", {"CronExpression": "*/30 * * * *", "Prompt": "[巡检] x"})["detail"], '"巡检", every 30 minutes')
        self.assertEqual(T.row("manage_task", "", "0 tasks", {"Action": "list"})["act"][1], "List background tasks")

    def test_rows_say_what_happened(self):
        # What the review gallery (2026-11-30) found wrong: reversed meanings, empty details, raw ids.
        kill = T.row("manage_subagents", "Killed", "subagent", {"Action": "kill", "ConversationIds": ["f9"]},
                     out="Successfully killed 1 subagent(s) and their descendants.\nKilled roles: Swarm Worker (worldbench-research)")
        self.assertEqual(done(kill), ("Stop subagent", "worldbench-research"))
        self.assertEqual(done(T.row("manage_subagents", "Found", "6 subagents", {"Action": "list"}, out="You have 6 active subagent(s):")),
                         ("List subagents", "6 active"))
        self.assertEqual(done(T.row("swarm", "", "", {"action": "kill", "name": "hard-env"})), ("Stop", "@hard-env"))
        self.assertEqual(done(T.row("read_board", "", "", {"since": 1420}, out="# bigrepo\n\nNo posts after #1420; the newest is #1420.")),
                         ("Read the board", "no new posts"))
        self.assertEqual(done(T.row("send_message", "", "Swarm Worker (hard-env-15-accept)", {"Message": "go"})),
                         ("Message @hard-env-15-accept", "go"))
        self.assertEqual(done(T.row("send_message", "", "Swarm Worker (Parent Agent)", {"Message": "hi"})),
                         ("Message the parent agent", "hi"))
        self.assertEqual(done(T.row("read_conversation", "", "", {"agent": "sv"})), ("Read conversation", "@sv"))
        self.assertEqual(done(T.row("read_conversation", "", "", {"agent": "@codex-v2-audit"})),
                         ("Read conversation", "@codex-v2-audit"))
        # Display names with spaces or CJK are not board ids: keep plain text without blindly prefixing @ (app-bugs#381).
        self.assertEqual(done(T.row("read_conversation", "", "", {"agent": "Codex 异源审计"})),
                         ("Read conversation", "Codex 异源审计"))
        self.assertEqual(done(T.row("read_conversation", "", "", {"agent": "中文显示名"})),
                         ("Read conversation", "中文显示名"))
        self.assertEqual(done(T.row("swarm", "Spawned", "", {"action": "add", "name": "Codex 异源审计"})),
                         ("Start", "Codex 异源审计"))
        self.assertEqual(T.row("schedule", "", "", {"CronExpression": "0 * * * *"})["act"][0], "Schedule a repeat")
        self.assertEqual(done(T.row("read_file", "", "", {"Path": "/u/.gemini/antigravity-cli/mcp/acme-docs_docs/docs_read.json"})),
                         ("Read tool docs", "docs/docs_read"))
        self.assertEqual(done(T.row("ToolSearch", "", "", {"query": "select:mcp__claude_ai_search__web_search,mcp__claude_ai_search__web_fetch"})),
                         ("Load tools", "search: web_search, web_fetch"))
        self.assertEqual(done(T.row("TaskStop", "", "", {})), ("Stop background task", ""))

    def test_long_text_is_cut_at_a_word(self):
        r = T.row("run_command", "Ran", "check " + "very long words " * 20, {})
        self.assertLessEqual(len(r["detail"]), T.DETAIL_MAX + 1)
        self.assertTrue(r["detail"].endswith("…"))


class Mcp(unittest.TestCase):
    def test_unknown(self):
        r = mcp("figma_figma", "figma_get_file", {"name": "Board"})
        self.assertEqual(r["icon"], "extension")
        self.assertEqual(done(r), ("Fetch file", "Board, on figma"))
        self.assertEqual(mcp("acme-things_things", "things_frobnicate")["act"][1], "Call things_frobnicate")


class CoreWithoutPersonalTest(unittest.TestCase):
    """The runner without personal.py (a public copy): plugin tools read by their name, no checks, no gateway plugins."""

    def test_runs_without_the_personal_module(self):
        code = (
            "import sys, json; sys.modules['personal'] = None\n"
            "import tools, pluginstats, runner\n"
            "r = tools.row('mcp__plugin_acme-chat_chat__chat_search', args={'query': 'x'})\n"
            "print(json.dumps([len(tools.MCP), len(pluginstats.CANARIES), list(runner.GATEWAY_PLUGINS), r['icon']]))\n"
        )
        with tempfile.TemporaryDirectory() as home:
            out = subprocess.run([sys.executable, "-c", code], cwd=os.path.dirname(os.path.abspath(__file__)),
                                 env=dict(os.environ, HOME=home), capture_output=True, text=True, timeout=60)
        self.assertEqual(out.returncode, 0, out.stderr[-2000:])
        mcp, canaries, gateway, icon = json.loads(out.stdout.strip().splitlines()[-1])
        self.assertEqual((mcp, canaries, gateway), (0, 0, []))
        self.assertEqual(icon, "extension")

if __name__ == "__main__":
    unittest.main()


class WaitingStateTest(unittest.TestCase):
    """A turn parked on a schedule is not working, for the app; the turn itself stays open."""

    def test_wait_is_not_busy(self):
        import runner
        s = runner.Session("wait-test", "cli")
        s.turn = True
        s.last_step = (132, 1, "schedule")
        self.assertTrue(s.working)
        self.assertTrue(s.waiting)
        self.assertFalse(s.busy)
        s.read_db = lambda: False
        s.chunk("agent", "more")  # the schedule fired and the model is writing again
        self.assertTrue(s.busy)
        s.tail_open = False
        s.last_step = (132, 1, "run_command")
        self.assertTrue(s.busy)

    def test_turn_left_open_after_the_answer_is_not_busy(self):
        import runner
        s = runner.Session("answered-test", "cli")
        s.turn = True
        s.last_step = (15, 3, None)  # a finished reply, nothing after it
        s.updated = runner.now() - 2
        self.assertTrue(s.busy)  # a tool call may still follow it
        s.updated = runner.now() - 60
        self.assertTrue(s.working)
        self.assertFalse(s.busy)
        s.running = True  # a background command still runs behind the reply
        self.assertFalse(s.busy)
        s.turn = False  # and with the turn closed
        self.assertTrue(s.working)
        self.assertFalse(s.busy)
        s.turn = True
        s.running = False
        s.read_db = lambda: False
        s.chunk("agent", "more")  # writing again
        self.assertTrue(s.busy)
        s.tail_open = False
        s.last_step = (15, 1, None)  # the reply is still being written
        self.assertTrue(s.busy)
