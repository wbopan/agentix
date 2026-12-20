import os
import sys
import tempfile
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import uplink  # noqa: E402


class StampTest(unittest.TestCase):
    def test_an_empty_wal_does_not_change_the_stamp(self):
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, "c.db")
            open(db, "w").write("x")
            s = types.SimpleNamespace(id="none", db_path=db, path=None, mine={})
            bare = uplink.stamp_of(s)
            open(db + "-wal", "w").close()  # what a reader opening the database leaves
            self.assertEqual(uplink.stamp_of(s), bare)
            open(db + "-wal", "w").write("frames")
            self.assertNotEqual(uplink.stamp_of(s), bare)


class ToSendTest(unittest.TestCase):
    items = [({"id": 1}, 11), ({"id": 2}, 22), ({"id": 3}, 33)]

    def test_only_new_and_changed_items_go(self):
        sent, first, digests = uplink.to_send(self.items, {"1": 11, "2": 20}, 2)
        self.assertEqual([it["id"] for it in sent], [2, 3])
        self.assertFalse(first)
        self.assertEqual(digests, {"1": 11, "2": 22, "3": 33})

    def test_nothing_changed_sends_no_items(self):
        sent, first, _ = uplink.to_send(self.items, {"1": 11, "2": 22, "3": 33}, 3)
        self.assertEqual((sent, first), ([], False))

    def test_everything_goes_when_swarmd_holds_something_else(self):
        for before, held in ((None, 3), ({"1": 11, "2": 22}, 5), ({"1": 11, "9": 99}, 2)):
            sent, first, _ = uplink.to_send(self.items, before, held)
            self.assertEqual((len(sent), first), (3, True), (before, held))

    def test_removed_ids_use_incremental_sync_when_delete_allowed(self):
        sent, first, digests, removed = uplink.to_send_delta(
            self.items, {"1": 11, "2": 20, "9": 99}, 3, allow_delete=True,
        )
        self.assertFalse(first)
        self.assertEqual([it["id"] for it in sent], [2, 3])
        self.assertEqual(removed, ["9"])
        self.assertEqual(digests, {"1": 11, "2": 22, "3": 33})

    def test_empty_session_with_missing_held_count_stays_incremental(self):
        sent, first, digests, removed = uplink.to_send_delta(
            [({"id": 1}, 11)], {}, None, allow_delete=True,
        )
        self.assertFalse(first)
        self.assertEqual([it["id"] for it in sent], [1])
        self.assertEqual(removed, [])
        self.assertEqual(digests, {"1": 11})


if __name__ == "__main__":
    unittest.main()
