import json
import os
import tempfile
import unittest

import moving


class MovingTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, path, data):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)

    def test_round_trip_rewrites_cwd_only(self):
        sid = "11111111-2222-3333-4444-555555555555"
        old = os.path.join(self.root, "old", sid + ".jsonl")
        lines = [{"type": "user", "cwd": "/Users/w/projects/infra", "message": "look at /Users/w/projects/infra/a.py"},
                 {"type": "assistant", "cwd": "/Users/w/projects/infra/apps"}]
        self.write(old, "\n".join(json.dumps(x, separators=(",", ":")) for x in lines).encode() + b"\n")
        self.write(os.path.join(self.root, "old", sid, "subagents", "a.jsonl"), b'{"cwd":"/Users/w/projects/infra"}\n')
        self.write(os.path.join(self.root, "old", sid, "tool-results", "x.txt"), b"big output")
        blob = moving.pack(old, old[:-6], {"session_id": sid, "cwd": "/Users/w/projects/infra"})
        new_dir = os.path.join(self.root, "new")
        meta = moving.unpack(blob, new_dir, sid, "/home/w/projects/infra")
        self.assertEqual(meta["cwd"], "/Users/w/projects/infra")
        got = [json.loads(x) for x in open(os.path.join(new_dir, sid + ".jsonl"))]
        self.assertEqual(got[0]["cwd"], "/home/w/projects/infra")
        self.assertEqual(got[0]["message"], "look at /Users/w/projects/infra/a.py")  # what was said stays as said
        self.assertEqual(got[1]["cwd"], "/home/w/projects/infra/apps")
        self.assertEqual(open(os.path.join(new_dir, sid, "subagents", "a.jsonl")).read(), '{"cwd":"/home/w/projects/infra"}\n')
        self.assertEqual(open(os.path.join(new_dir, sid, "tool-results", "x.txt")).read(), "big output")

    def test_unpack_refuses_another_conversation(self):
        path = os.path.join(self.root, "a.jsonl")
        self.write(path, b"{}\n")
        blob = moving.pack(path, None, {"session_id": "a", "cwd": "/x"})
        with self.assertRaises(ValueError):
            moving.unpack(blob, os.path.join(self.root, "new"), "b", "/y")
        self.assertFalse(os.path.exists(os.path.join(self.root, "new", "b.jsonl")))


class AgyPackTest(unittest.TestCase):
    def test_round_trip(self):
        import sqlite3
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            sid = "aaaaaaaa-2222-3333-4444-555555555555"
            os.makedirs(os.path.join(a, "conversations"))
            db = sqlite3.connect(os.path.join(a, "conversations", sid + ".db"))
            db.execute("create table t (x)")
            db.execute("insert into t values ('hello')")
            db.commit()
            db.close()
            os.makedirs(os.path.join(a, "brain", sid))
            with open(os.path.join(a, "brain", sid, "plan.md"), "w") as f:
                f.write("plan")
            os.makedirs(os.path.join(a, "annotations"))
            with open(os.path.join(a, "annotations", sid + ".pbtxt"), "w") as f:
                f.write("title: x")
            blob = moving.pack_agy(a, sid, {"session_id": sid, "cwd": "/home/ada"})
            self.assertEqual(moving.read_meta(blob)["engine"], "antigravity")
            moving.unpack_agy(blob, b, sid)
            db = sqlite3.connect(os.path.join(b, "conversations", sid + ".db"))
            self.assertEqual(db.execute("select x from t").fetchone()[0], "hello")
            db.close()
            with open(os.path.join(b, "brain", sid, "plan.md")) as f:
                self.assertEqual(f.read(), "plan")
            with open(os.path.join(b, "annotations", sid + ".pbtxt")) as f:
                self.assertEqual(f.read(), "title: x")


if __name__ == "__main__":
    unittest.main()
