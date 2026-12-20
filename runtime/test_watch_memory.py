import unittest

from watch_memory import QUIET, SIZE, direct, payload, ready


class MemoryBatchTest(unittest.TestCase):
    def test_only_saved_user_messages(self):
        self.assertTrue(direct({"kind": "user"}))
        for item in ({"kind": "inbox", "sender": "user"}, {"kind": "tool"},
                     {"kind": "user", "live": True}, {"kind": "user", "queued": True}):
            self.assertFalse(direct(item))

    def test_quiet_measured_from_latest_thread(self):
        self.assertFalse(ready({}, 99999))
        batch = {"a": {"count": SIZE - 2, "last": 0}, "b": {"count": 1, "last": 100}}
        self.assertFalse(ready(batch, QUIET + 99))
        self.assertTrue(ready(batch, QUIET + 100))
        batch["b"]["count"] += 1
        self.assertTrue(ready(batch, 100))

    def test_notification_carries_pointers_only(self):
        data = payload({"example": {"count": 2, "last": 0}},
                       {"same.md": "a", "gone.md": "b"}, {"same.md": "a", "new.md": "c"})
        self.assertEqual(data["to"], ["memory-maintainer"])
        self.assertIn("example", data["text"])
        self.assertIn("gone.md", data["text"])
        self.assertIn("new.md", data["text"])
        self.assertNotIn("same.md", data["text"])
