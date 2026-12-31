"""Consume a pending runner reminder once, only in the matching main session."""
import fcntl
import json
import os
import re
import sys


def consume(engine, event):
    if engine == "cli":
        common = event.get("common", event)
        sid = common.get("conversationId")
        args = event.get("preInvocationHookArgs", event)
        if common.get("parentConversationId") or int(args.get("invocationNum", 0)) < 1:
            return {}
    elif engine == "claude":
        sid = event.get("session_id")
        if event.get("agent_id") or event.get("isSidechain") or event.get("hook_event_name") != "PostToolUse":
            return {}
        if re.fullmatch(r"mcp__(?:plugin_[\w-]*_|claude_ai_)?agentix__(?:send_message|request_decision|post_widget|no_reply_needed)",
                        event.get("tool_name", "")):
            return {}
    else:
        return {}
    if not sid or not re.fullmatch(r"[A-Za-z0-9_-]+", sid):
        return {}
    root = os.path.expanduser("~/.local/share/agentix")
    path = os.path.join(root, "nudge", sid + ".json")
    if not os.path.isfile(path):
        return {}
    with open(path) as token:
        data = json.load(token)
    if data["source"] != engine:
        return {}
    # A PID namespace may hide the writer. Verify its identity and live lock
    # instead of probing a host PID from inside the agent sandbox.
    with open(os.path.join(root, "runner.lock")) as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            return {}
        except BlockingIOError:
            if lock.read().strip() != str(data["pid"]):
                return {}
    text = data["text"]
    os.rename(path, path + ".sent")
    if engine == "cli":
        return {"injectSteps": [{"systemMessage": {"systemMessage": text}}]}
    return {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": text}}


if __name__ == "__main__":
    try:
        print(json.dumps(consume(sys.argv[1], json.load(sys.stdin))))
    except (OSError, KeyError, IndexError, ValueError, AttributeError, TypeError):
        print("{}")
