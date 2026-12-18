import json
import os
import tempfile
import time
import unittest

import agentuse
import processes


def cost(model, fallback, *, inp=0, cache_write=0, cache_write_1h=0, cache_read=0, out=0, fast=False):
    """A flat price: a dollar per input or output token, ten cents per cached one."""
    return inp + out + cache_write + cache_write_1h + 0.1 * cache_read


def stamp(ago=0):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - ago))


class AgentUseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.claude = os.path.join(self.root, "claude")
        self.codex = os.path.join(self.root, "codex")
        self.use = agentuse.AgentUse(os.path.join(self.root, "usage.db"), [], None, None, cost,
                                     claude_dir=self.claude, codex_dir=self.codex)

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, path, lines, mode="w"):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, mode) as f:
            for line in lines:
                f.write(json.dumps(line) + "\n")

    def reply(self, mid, inp, out, ago=0):
        return {"type": "assistant", "timestamp": stamp(ago),
                "message": {"id": mid, "model": "claude-opus-5-5", "usage": {"input_tokens": inp, "output_tokens": out}}}

    def test_claude_counts_each_reply_once_and_subagents_for_their_parent(self):
        proj = os.path.join(self.claude, "-home-x")
        # Two content blocks of one reply carry the same usage; only the last counts.
        self.write(os.path.join(proj, "s1.jsonl"), [self.reply("m1", 1, 1), self.reply("m1", 1, 2), self.reply("m2", 3, 0)])
        self.write(os.path.join(proj, "s1", "subagents", "agent-a.jsonl"), [self.reply("m9", 10, 0)])
        self.use.scan()
        self.assertEqual(self.use.totals(7), {"s1": ("claude", 16)})
        # Read on from where it stopped: a new reply adds, the old ones are not counted again.
        time.sleep(0.01)
        self.write(os.path.join(proj, "s1.jsonl"), [self.reply("m3", 100, 0)], mode="a")
        self.use.scan()
        self.assertEqual(self.use.totals(7), {"s1": ("claude", 116)})

    def test_codex_keys_calls_by_thread_and_skips_repeated_counts(self):
        tid = "01a26ea2-83fa-7230-92dc-67cc08b3b966"

        def count(total, last):
            return {"type": "event_msg", "timestamp": stamp(),
                    "payload": {"type": "token_count", "info": {"total_token_usage": {"total_tokens": total},
                                                                "last_token_usage": last}}}
        self.write(os.path.join(self.codex, "2026", "12", "15", "rollout-2026-12-15T10-00-00-%s.jsonl" % tid), [
            {"type": "turn_context", "payload": {"model": "gpt-6-3-astra"}},
            count(10, {"input_tokens": 10, "cached_input_tokens": 0, "output_tokens": 2}),
            count(10, {"input_tokens": 10, "cached_input_tokens": 0, "output_tokens": 2}),
            count(30, {"input_tokens": 20, "cached_input_tokens": 10, "output_tokens": 0}),
        ])
        self.use.scan()
        self.assertEqual(self.use.totals(7), {tid: ("codex", 23)})

    def test_window_and_agents_rows(self):
        proj = os.path.join(self.claude, "-home-x")
        self.write(os.path.join(proj, "known.jsonl"), [self.reply("a", 5, 0), self.reply("b", 7, 0, ago=3 * 86400)])
        self.write(os.path.join(proj, "gone.jsonl"), [self.reply("c", 2, 0)])
        self.write(os.path.join(proj, "gone2.jsonl"), [self.reply("d", 1, 0)])
        self.use.scan()
        self.assertEqual(self.use.totals(1), {"known": ("claude", 5), "gone": ("claude", 2), "gone2": ("claude", 1)})
        rows = self.use.agents(7, {"known": {"plugin-a": 3, "plugin-b": 1}, "gone": {"plugin-a": 2}},
                               {"known": "Runtime"})
        self.assertEqual(rows, [
            {"id": "known", "name": "Runtime", "engine": "claude", "cost": 12,
             "plugins": [["plugin-a", 3], ["plugin-b", 1]], "calls": 4},
            {"id": "other:claude", "name": "Other conversations", "engine": "claude", "cost": 3,
             "plugins": [["plugin-a", 2]], "calls": 2},
        ])


class ProcessesTest(unittest.TestCase):
    def test_classify_by_what_started_each_process(self):
        home = processes.HOME

        def p(ppid, cmd, cwd=""):
            return {"ppid": ppid, "cmd": cmd, "cwd": cwd, "rss": 1 << 20, "cpu": 1.0, "age": 5}
        procs = {
            10: p(1, "python3 /x/apps/swarm/runner/runner.py"),
            11: p(10, home + "/.local/bin/agy acp --account", home + "/work"),
            12: p(11, "npm exec @notionhq/notion-mcp-server"),
            13: p(11, "python3 -m pytest -q", home + "/work"),
            14: p(10, home + "/.local/bin/claude --output-format stream-json"),
            15: p(14, "bash -c git push", home + "/repo"),
            16: p(1, "python3 watch.py"),
            17: p(16, "curl https://x"),
            18: p(1, "rclone mount drive: /home/x/drive"),
            19: p(10, "git fetch"),
            20: p(1, "sshd"),
        }
        got = processes.classify(procs, {16: "watch-memory"}, me=10)
        self.assertEqual(got[10][0], "runner")
        self.assertEqual(got[11][:2], ("antigravity", "agy acp"))
        self.assertEqual(got[12], ("mcp", "Notion", ""))
        self.assertEqual(got[13], ("task", "pytest", "~/work"))
        self.assertEqual(got[15], ("task", "git push", "~/repo"))
        self.assertEqual(got[16], ("service", "watch-memory", ""))
        self.assertEqual(got[17], ("service", "watch-memory", ""))
        self.assertEqual(got[18][0], "drive")
        self.assertEqual(got[19], ("runner", "Agentix runner", ""))
        self.assertEqual(got[20], ("other", "sshd", ""))

    def test_snapshot_reads_this_machine(self):
        s = processes.snapshot("here")
        self.assertEqual(s["machine"], "here")
        self.assertGreater(s["memory"]["total"], 0)
        self.assertTrue(any(g["kind"] == "runner" for g in s["groups"]))
        self.assertEqual(sum(g["count"] for g in s["groups"]), sum(i["count"] for g in s["groups"] for i in g["items"]))


if __name__ == "__main__":
    unittest.main()
