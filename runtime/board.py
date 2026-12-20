#!/usr/bin/env python3
"""Call Agentix board tools over MCP with the current conversation's identity."""
import argparse
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runner"))
from shared import board_mcp_url


def call(method, params):
    url = board_mcp_url()
    if not url:
        raise SystemExit("No board configured. Start Agentix or set AGENTIX_MCP_URL.")
    request = urllib.request.Request(
        url, json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
        {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.load(response)
    except urllib.error.HTTPError as e:
        raise SystemExit(f"Board returned HTTP {e.code}") from None
    except (OSError, ValueError) as e:
        # The key is part of the endpoint URL.
        raise SystemExit(f"Board request failed ({type(e).__name__})") from None
    if "error" in result:
        raise SystemExit(result["error"]["message"])
    return result["result"]


def main():
    p = argparse.ArgumentParser(prog="agentix-board", description=__doc__)
    p.add_argument("--session", default=next((os.environ[key] for key in
                   ("ANTIGRAVITY_CONVERSATION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID")
                   if os.environ.get(key)), None))
    p.add_argument("-o", "--output", choices=("text", "json"), default="text")
    p.add_argument("tool", help="list to discover tools, or a tool name")
    p.add_argument("--json", default="{}", help="tool arguments as a JSON object")
    args = p.parse_args()
    try:
        values = json.loads(args.json)
    except ValueError:
        p.error("invalid JSON arguments")
    if not isinstance(values, dict):
        p.error("tool arguments must be an object")
    if args.tool == "list":
        tools = call("tools/list", {})["tools"]
        print(json.dumps(tools) if args.output == "json" else "\n".join(t["name"] for t in tools))
        return
    if not args.session or not args.session.strip():
        p.error("pass --session ID outside an engine conversation")
    result = call("tools/call", {"name": args.tool, "arguments": values,
                                 "_meta": {"agentix/session_id": args.session}})
    text = "\n".join(c["text"] for c in result["content"] if c["type"] == "text")
    if result.get("isError"):
        raise SystemExit(text or "Board tool failed")
    print(json.dumps({**result, "text": text}) if args.output == "json" else text)


if __name__ == "__main__":
    main()
