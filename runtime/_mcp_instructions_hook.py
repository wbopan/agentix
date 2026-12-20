#!/usr/bin/env python3
"""Antigravity SessionStart hook: hand the model every MCP server's `instructions`, as Claude Code does on its own.

agy connects to MCP servers but never shows the model what their `initialize` answer says. This hook asks each
server Antigravity is configured with (every plugin's mcp_config.json and the global one) once, all at the same
time, and injects the answers as one system message. The conversation's id goes along in `_meta`, so a server that
knows the conversation (Agentix) can answer with instructions for that agent.

plugin.py installs it as ~/.gemini/bin/mcp-instructions-hook and registers it in hooks.json.
Python standard library only. A server that does not answer within a few seconds is left out; a failure never
stops the conversation.
"""
import concurrent.futures
import glob
import json
import os
import sys
import urllib.request

CONFIG = os.path.join(os.path.expanduser("~"), ".gemini", "config")
TIMEOUT = 4
TAG = "mcp-instructions"  # the runner keeps a message carrying this tag out of the transcript the app shows


def servers():
    out = {}
    for path in [os.path.join(CONFIG, "mcp_config.json")] + sorted(glob.glob(os.path.join(CONFIG, "plugins", "*", "mcp_config.json"))):
        try:
            with open(path) as f:
                configured = json.load(f).get("mcpServers") or {}
        except (OSError, ValueError):
            continue
        for name, server in configured.items():
            url = server.get("url") or server.get("serverUrl") or server.get("httpUrl")
            if url and not server.get("disabled") and name not in out:
                out[name] = (url, server.get("headers") or {})
    if os.environ.get("AGENTIX_MCP_URL"):
        out["agentix"] = (os.environ["AGENTIX_MCP_URL"], {})
    return out


def answer(raw, content_type):
    text = raw.decode("utf-8", "replace")
    if "text/event-stream" in content_type:
        datas = [line[5:].strip() for line in text.splitlines() if line.startswith("data:")]
        for data in datas:
            try:
                message = json.loads(data)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get("id") == 1:
                return message
        return {}
    return json.loads(text)


def instructions(url, headers, conversation):
    meta = {"antigravity.google/conversation_id": conversation, "agentix/session_id": conversation} if conversation else {}
    call = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "mcp-instructions-hook", "version": "1"},
                       "_meta": meta}}
    req = urllib.request.Request(url, json.dumps(call).encode(), {
        "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
        "User-Agent": "mcp-instructions-hook", **headers})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        result = answer(r.read(), r.headers.get("content-type", "")).get("result") or {}
    return (result.get("instructions") or "").strip()


def main():
    event = json.load(sys.stdin) if not sys.stdin.isatty() else {}
    conversation = str(event.get("conversationId") or event.get("session_id") or "")
    found = servers()
    if not found:
        return {}
    texts = {}
    pool = concurrent.futures.ThreadPoolExecutor(len(found))
    futures = {pool.submit(instructions, url, headers, conversation): name for name, (url, headers) in found.items()}
    done, _ = concurrent.futures.wait(futures, timeout=TIMEOUT + 1)
    pool.shutdown(wait=False, cancel_futures=True)  # a server still answering is left out, not waited for
    for future in done:
        try:
            text = future.result()
        except Exception as e:
            print("mcp-instructions: %s: %s" % (futures[future], type(e).__name__), file=sys.stderr)
            continue
        if text:
            texts[futures[future]] = text
    if not texts:
        return {}
    body = "\n\n".join("## %s\n%s" % (name, texts[name]) for name in sorted(texts))
    text = ("<%s>\n# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use "
            "their tools and resources:\n\n%s\n</%s>") % (TAG, body, TAG)
    return {"injectSteps": [{"systemMessage": {"systemMessage": text}}]}


if __name__ == "__main__":
    try:
        out = main()
    except Exception as e:  # the conversation goes on either way
        print("mcp-instructions: %s" % type(e).__name__, file=sys.stderr)
        out = {}
    print(json.dumps(out))
