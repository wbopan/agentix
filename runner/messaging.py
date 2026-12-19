"""Explicit user-facing messaging helpers for the runner (parity with swarmd/src/messages.ts).

Normalizes `send_message`, `update_message`, and `no_reply_needed` MCP tool calls into the
structured `tool.msg` wire shape rendered by the Agentix app, formats per-message `<sent-at>`
and `<system-reminder>` wrappers, and extracts preview/notification text.
"""

import datetime
import re
from zoneinfo import ZoneInfo

MAX_BUBBLES = 4
FENCE_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})")
LIST_LINE_RE = re.compile(r"^[ \t]*(?:[-*+]|\d+[.)])[ \t]+")
HEADING_RE = re.compile(r"^[ \t]*#{1,6}[ \t]+")
TABLE_LINE_RE = re.compile(r"^[ \t]*\|.*\|[ \t]*$")
QUOTE_LINE_RE = re.compile(r"^[ \t]*>")
SUGGESTED_BAD_RE = re.compile(r"[\r\n<`]|&amp;|\]\(")
MSG_ID_RE = re.compile(r"\bmsg_\d+\b")
DEVICE_SAFE_RE = re.compile(r"[^A-Za-z0-9 _-]")

POST_REF_RE = re.compile(r"^[a-z0-9][a-z0-9-]*#\d+$", re.I)

USER_MESSAGE_REMINDER = (
    "<agentix-reminder>"
    "Plain text is not delivered to the user; only send_message reaches them. "
    "For a quick lookup, answer directly with send_message(last_message=true). "
    "When entering multi-step or longer work, call send_message (without last_message=true) in parallel with your first batch of tools, "
    "then close your turn with send_message(last_message=true) or no_reply_needed."
    "</agentix-reminder>"
)


def _is_list_block(block):
    lines = [l for l in block.split("\n") if l.strip()]
    return bool(lines) and bool(LIST_LINE_RE.match(lines[0]))


def _is_heading_block(block):
    lines = [l for l in block.split("\n") if l.strip()]
    return len(lines) == 1 and bool(HEADING_RE.match(lines[0]))


def _is_structured_block(block):
    lines = [l for l in block.split("\n") if l.strip()]
    if not lines:
        return False
    first = lines[0]
    return bool(FENCE_RE.match(first) or TABLE_LINE_RE.match(first) or QUOTE_LINE_RE.match(first))


def split_message_bubbles(raw_text, has_card=False):
    """Split a Markdown reply into conversational bubbles (exact parity with swarmd/src/messages.ts)."""
    if not isinstance(raw_text, str):
        return []
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        return []
    if has_card:
        return [text]

    raw_blocks = []
    cur = []
    fence = None
    for line in text.split("\n"):
        fm = FENCE_RE.match(line)
        if fm:
            mark = fm.group(1)
            if fence is None:
                fence = mark[0] * len(mark)
            elif line.lstrip().startswith(fence) and line.lstrip()[len(fence):].strip() == "":
                fence = None
            cur.append(line)
            continue
        if fence is None and line.strip() == "":
            if cur:
                raw_blocks.append("\n".join(cur).strip())
                cur = []
            continue
        cur.append(line)
    if cur:
        raw_blocks.append("\n".join(cur).strip())
    if len(raw_blocks) <= 1:
        return raw_blocks

    merged = []
    for block in raw_blocks:
        if merged:
            prev = merged[-1]
            if _is_heading_block(prev):
                merged[-1] = prev + "\n\n" + block
                continue
            if _is_list_block(block) and not _is_list_block(prev) and not _is_structured_block(prev):
                merged[-1] = prev + "\n\n" + block
                continue
        merged.append(block)

    if len(merged) > MAX_BUBBLES:
        return merged[:MAX_BUBBLES - 1] + ["\n\n".join(merged[MAX_BUBBLES - 1:])]
    return merged


def normalize_referenced_agent_ids(raw, resolve_agent=None):
    if not isinstance(raw, list):
        return []
    out = []
    seen = set()
    for item in raw:
        raw_s = str(item or "").strip()
        if not raw_s:
            continue
        resolved = resolve_agent(raw_s) if callable(resolve_agent) else None
        s = str(resolved or raw_s).strip().lstrip("@").strip()
        if not s or s in seen:
            continue
        seen.add(s)
        out.append(s)
        if len(out) >= 3:
            break
    return out


def validate_suggested_replies(raw):
    if not isinstance(raw, list):
        return []
    out = []
    seen = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        s = item.strip()
        if not s or len(s) > 24:
            continue
        if SUGGESTED_BAD_RE.search(s):
            continue
        if s in seen:
            continue
        seen.add(s)
        out.append(s)
        if len(out) >= 3:
            break
    return out


def normalize_attached_outputs(raw):
    if not isinstance(raw, list):
        return []
    out = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        kind = str(entry.get("kind") or "").strip()
        ref = str(entry.get("ref") or "").strip()
        if kind not in ("file", "link") or not ref or len(ref) > 2048:
            continue
        if kind == "link" and not re.match(r"^https?://", ref, re.I):
            continue
        if kind == "file" and not (ref.startswith("/") or ref.startswith("~/")):
            continue
        row = {"kind": kind, "ref": ref}
        title = entry.get("title")
        if isinstance(title, str) and title.strip():
            row["title"] = title.strip()[:120]
        out.append(row)
        if len(out) >= 6:
            break
    return out


def parse_send_message_ids(output):
    if not isinstance(output, str) or not output:
        return []
    seen = set()
    ids = []
    for m in MSG_ID_RE.findall(output):
        if m not in seen:
            seen.add(m)
            ids.append(m)
    return ids


def build_user_message_payload(args, output="", resolve_agent=None):
    """Build the structured `tool.msg` payload for a `send_message` -> `user_message` tool item."""
    args = args if isinstance(args, dict) else {}
    card = args.get("card") if isinstance(args.get("card"), dict) and isinstance(args["card"].get("blocks"), list) else None
    card_design = args.get("card_design") if isinstance(args.get("card_design"), dict) else None
    bubbles = split_message_bubbles(args.get("text") or "", has_card=bool(card))
    ids = parse_send_message_ids(output)
    payload = {
        "ids": ids,
        "head_id": ids[0] if ids else "",
        "bubbles": bubbles,
        "referenced_agent_ids": normalize_referenced_agent_ids(args.get("referenced_agent_ids"), resolve_agent=resolve_agent),
        "suggested_replies": validate_suggested_replies(args.get("suggested_replies")),
        "attached_outputs": normalize_attached_outputs(args.get("attached_outputs")),
        "last_message": bool(args.get("last_message")),
        "notify": args.get("notify") is not False,
    }
    if card is not None:
        payload["card"] = card
    if card_design is not None:
        payload["card_design"] = card_design
    return payload


def build_update_message_payload(args):
    """Build the structured `tool.msg` payload for an `update_message` tool item."""
    args = args if isinstance(args, dict) else {}
    payload = {"message_id": str(args.get("message_id") or "").strip()}
    if isinstance(args.get("text"), str):
        payload["text"] = args["text"]
    if isinstance(args.get("card"), dict) and isinstance(args["card"].get("blocks"), list):
        payload["card"] = args["card"]
    if isinstance(args.get("card_design"), dict):
        payload["card_design"] = args["card_design"]
    return payload


def build_no_reply_payload(args):
    """Build the structured `tool.msg` payload for a `no_reply_needed` tool item."""
    args = args if isinstance(args, dict) else {}
    payload = {"reason": str(args.get("reason") or "").strip()}
    note = args.get("note")
    if isinstance(note, str) and note.strip():
        payload["note"] = note.strip()[:240]
    return payload


def is_user_message_item(item, *, include_failed=False):
    if not isinstance(item, dict) or item.get("kind") != "tool":
        return False
    tool = item.get("tool")
    if not isinstance(tool, dict) or tool.get("name") != "user_message":
        return False
    if not include_failed and tool.get("status") != "done":
        return False
    return True


def is_no_reply_item(item, *, include_failed=False):
    if not isinstance(item, dict) or item.get("kind") != "tool":
        return False
    tool = item.get("tool")
    if not isinstance(tool, dict) or tool.get("name") != "no_reply_needed":
        return False
    if not include_failed and tool.get("status") != "done":
        return False
    return True


def is_update_message_item(item, *, include_failed=False):
    if not isinstance(item, dict) or item.get("kind") != "tool":
        return False
    tool = item.get("tool")
    if not isinstance(tool, dict) or tool.get("name") != "update_message":
        return False
    if not include_failed and tool.get("status") != "done":
        return False
    return True


def is_explicit_messaging_item(item, *, include_failed=True):
    """True when `item` is any Agentix explicit messaging call (`user_message`, `no_reply_needed`, `update_message`)."""
    return (
        is_user_message_item(item, include_failed=include_failed)
        or is_no_reply_item(item, include_failed=include_failed)
        or is_update_message_item(item, include_failed=include_failed)
    )


def is_terminal_messaging_item(item):
    """True when `item` is a completed turn-ending explicit messaging call (`send_message(last_message=True)` or `no_reply_needed`)."""
    if is_no_reply_item(item):
        return True
    if is_user_message_item(item):
        msg = (item.get("tool") or {}).get("msg")
        return isinstance(msg, dict) and bool(msg.get("last_message"))
    return False


def user_message_notify(item):
    tool = item.get("tool") if isinstance(item, dict) else None
    msg = tool.get("msg") if isinstance(tool, dict) else None
    if isinstance(msg, dict):
        return msg.get("notify") is not False
    return True


def user_message_text(item):
    """Extract plain readable text from a `user_message` tool item for previews and push alerts."""
    tool = item.get("tool") if isinstance(item, dict) else None
    msg = tool.get("msg") if isinstance(tool, dict) else None
    if not isinstance(msg, dict):
        return ""
    bubbles = msg.get("bubbles")
    if isinstance(bubbles, list):
        parts = [str(b).strip() for b in bubbles if isinstance(b, str) and b.strip()]
        if parts:
            return "\n\n".join(parts)
    card = msg.get("card")
    if isinstance(card, dict) and isinstance(card.get("blocks"), list):
        for b in card["blocks"]:
            if isinstance(b, dict) and b.get("type") in ("header", "section") and isinstance(b.get("text"), str):
                t = b["text"].strip()
                if t:
                    return t
    return ""


def normalize_device_label(device):
    if not isinstance(device, str):
        return ""
    cleaned = DEVICE_SAFE_RE.sub("", device).strip()
    if not cleaned:
        return ""
    low = cleaned.lower()
    if low == "iphone":
        return "iPhone"
    if low == "ipad":
        return "iPad"
    if low in ("mac", "macos", "catalyst", "macbook"):
        return "Mac"
    if low in ("web", "browser"):
        return "Web"
    return cleaned[:24]


_LEADING_HANDOFF_RE = re.compile(r"\A\s*<agentix-handoff>.*?</agentix-handoff>\s*", re.S)
_SENT_AT_MESSAGE_ID_RE = re.compile(
    r"<sent-at>[^<]*\bmessage_id:\s*([a-z0-9][a-z0-9-]*#\d+)\s*</sent-at>",
    re.I,
)


def normalize_post_ref(ref):
    mid = str(ref or "").strip()
    return mid.lower() if mid and POST_REF_RE.fullmatch(mid) else ""


def extract_sent_at_message_id(text):
    """Extracts the pre-recorded `channel#seq` message ID embedded inside `<sent-at>`, if present.
    Ignores any leading `<agentix-handoff>` wrapper and returns the last match (the runner-appended tag)."""
    if not text or "<sent-at>" not in text:
        return ""
    body = _LEADING_HANDOFF_RE.sub("", text, count=1) if "<agentix-handoff>" in text else text
    matches = _SENT_AT_MESSAGE_ID_RE.findall(body)
    return matches[-1].lower() if matches else ""


def format_sent_at(ts, tz_name="Asia/Shanghai", device="", message_id=""):
    t = datetime.datetime.fromtimestamp(ts, ZoneInfo(tz_name))
    stamp = "%s (%s)" % (t.strftime("%Y-%m-%d %H:%M"), tz_name)
    dev = normalize_device_label(device)
    if dev:
        stamp = "%s, %s" % (stamp, dev)
    mid = normalize_post_ref(message_id)
    if mid:
        stamp = "%s, message_id: %s" % (stamp, mid)
    return "<sent-at>%s</sent-at>" % stamp
