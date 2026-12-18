"""APNs notification payload builders for the Agentix runner.

Delivery and cross-machine badge summation happen in swarmd (`swarmd/src/push.ts`, `POST /sync/push`).
"""


def build_alert_payload(
    title,
    body,
    subtitle=None,
    thread_id=None,
    category=None,
    interruption_level="active",
    badge=None,
    sound="default",
    user_info=None,
):
    """Build an APNs alert payload dict."""
    alert = {"title": str(title or ""), "body": str(body or "")}
    if subtitle:
        alert["subtitle"] = str(subtitle)
    aps = {"alert": alert}
    if sound:
        aps["sound"] = sound
    if thread_id:
        aps["thread-id"] = str(thread_id)
    if category:
        aps["category"] = str(category)
    if interruption_level:
        aps["interruption-level"] = str(interruption_level)
    if badge is not None:
        aps["badge"] = max(0, int(badge))
    if isinstance(user_info, dict) and user_info.get("sender"):
        # The app's notification service extension draws the sender's mark (a communication notification).
        aps["mutable-content"] = 1
    payload = {"aps": aps}
    if isinstance(user_info, dict):
        for k, v in user_info.items():
            if k != "aps" and v is not None:
                payload[k] = v
    return payload


def build_background_clear_payload(session_id, badge=None, extra_session_ids=None):
    """Build an APNs silent background push payload to clear a session's notifications.

    Per Apple's APNs specification for `apns-push-type: background`, `aps` must contain
    only `content-available: 1` (no `alert`, `sound`, or `badge`). Updated badge counts
    are carried in the top-level custom `swarm_badge` key for the app handler to apply.
    """
    aps = {"content-available": 1}
    ids = []
    seen = set()
    raw_items = list(session_id) if isinstance(session_id, (list, tuple)) else [session_id]
    if extra_session_ids:
        raw_items.extend(extra_session_ids)
    for item in raw_items:
        val = str(item or "").strip()
        if val and val not in seen:
            seen.add(val)
            ids.append(val)
    swarm_clear = ids[0] if len(ids) == 1 else ids
    payload = {"aps": aps, "swarm_clear": swarm_clear}
    if badge is not None:
        payload["swarm_badge"] = max(0, int(badge))
    return payload
