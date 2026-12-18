import unittest

import apns


class ApnsPayloadBuilderTest(unittest.TestCase):
    def test_alert_payload_full_fields(self):
        p = apns.build_alert_payload(
            title="Fix Auth",
            body="All tests passed.",
            subtitle="infra",
            thread_id="sess-1",
            category="SWARM_REPLY",
            interruption_level="active",
            badge=3,
            user_info={"kind": "turn", "session_id": "sess-1", "step_id": "s42", "aps": "ignored"},
        )
        self.assertEqual(
            p["aps"],
            {
                "alert": {"title": "Fix Auth", "subtitle": "infra", "body": "All tests passed."},
                "sound": "default",
                "thread-id": "sess-1",
                "category": "SWARM_REPLY",
                "interruption-level": "active",
                "badge": 3,
            },
        )
        self.assertEqual(p["kind"], "turn")
        self.assertEqual(p["session_id"], "sess-1")
        self.assertEqual(p["step_id"], "s42")

    def test_alert_with_sender_is_mutable(self):
        # A sender lets the app's notification service extension draw the agent's mark.
        p = apns.build_alert_payload(title="t", body="b", user_info={"kind": "turn", "sender": {"id": "a", "name": "lead"}})
        self.assertEqual(p["aps"]["mutable-content"], 1)
        self.assertEqual(p["sender"], {"id": "a", "name": "lead"})
        p = apns.build_alert_payload(title="t", body="b", user_info={"kind": "turn"})
        self.assertNotIn("mutable-content", p["aps"])

    def test_background_clear_payload(self):
        p = apns.build_background_clear_payload("sess-9", badge=0)
        self.assertEqual(p, {"aps": {"content-available": 1}, "swarm_clear": "sess-9", "swarm_badge": 0})
        # Apple APNs background spec: aps must not carry alert, sound, or badge
        self.assertNotIn("alert", p["aps"])
        self.assertNotIn("badge", p["aps"])
        self.assertNotIn("sound", p["aps"])

    def test_background_clear_payload_multiple_sessions(self):
        p = apns.build_background_clear_payload("sess-9", badge=2, extra_session_ids=["sess-9", "sess-10"])
        self.assertEqual(p, {"aps": {"content-available": 1}, "swarm_clear": ["sess-9", "sess-10"], "swarm_badge": 2})


if __name__ == "__main__":
    unittest.main()
