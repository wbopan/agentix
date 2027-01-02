#!/usr/bin/env python3
"""Lightweight, zero-dependency mock swarmd for Swarm simulator UI tests and screenshots.

Serves the simulator subset of the HTTP + SSE v1 API (sessions, detail, swarm, meta, info,
usage, settings, events, telemetry, message send) plus a local HTML dashboard
at /mock-web so Web tab and WebCover flows work offline and deterministically.

Usage:
  python3 app/scripts/sim/mock_swarmd.py --port 0 --port-file /tmp/mock.port
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import struct
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

EXTRA_CHATS = 0
MOCK_VOICE_TEXT = (
    "Please compare the two builds and check the simulator logs. "
    "I need a summary of the slowest steps, a list of screenshots to review, "
    "and a short description of what changed after the second build."
)


MODELS = [
    {"id": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)"},
    {"id": "gemini-4-neon-medium", "name": "Gemini 4 Neon (Medium)"},
    {"id": "gemini-4-neon-low", "name": "Gemini 4 Neon (Low)"},
    {"id": "claude-sonnet-5-high", "name": "Claude Sonnet 5 (High)"},
    {"id": "claude-sonnet-5-medium", "name": "Claude Sonnet 5 (Medium)"},
]

CLAUDE_MODELS = [
    {"id": f"opus@{e}", "name": f"Opus 5.5 ({e.capitalize()})"} for e in ("low", "medium", "high")
] + [{"id": f"sonnet@{e}", "name": f"Sonnet 5.5 ({e.capitalize()})"} for e in ("low", "medium", "high")]
CODEX_MODELS = [{"id": f"gpt-6.3-astra@{e}", "name": f"GPT-6.3 Astra ({e.capitalize()})"} for e in ("low", "medium", "high")]
# A Claude Code account on another provider's model through the gateway: its own family, no plan.
KIMI_MODELS = [{"id": f"opus@{e}", "name": f"Kimi K3.1 Pro ({e.capitalize()})"} for e in ("low", "medium", "high")]

# Every engine account the runner serves (the model picker's engines and accounts). Placeholder emails.
ENGINES = [
    {"id": "claude-code", "family": "claude-code", "name": "Claude Code", "email": "ada@example.com", "models": CLAUDE_MODELS, "model": "opus@high"},
    {"id": "claude-code-2", "family": "claude-code", "name": "Claude Code 2", "email": "bea@example.com", "models": CLAUDE_MODELS, "model": "opus@high"},
    {"id": "claude-kimi", "family": "claude-kimi", "name": "Kimi K3.1 Pro", "email": "", "models": KIMI_MODELS, "model": "opus@high"},
    {"id": "antigravity", "family": "antigravity", "name": "Antigravity", "email": "cal@example.com", "models": MODELS, "model": "gemini-4-neon-high"},
    {"id": "antigravity-2", "family": "antigravity", "name": "Antigravity 2", "email": "bea@example.com", "models": MODELS, "model": "gemini-4-neon-high"},
    {"id": "codex", "family": "codex", "name": "Codex", "email": "ada@example.com", "models": CODEX_MODELS, "model": "gpt-6.3-astra@high"},
]

HOME_ID = "home-everything"

FOLDERS = [
    {"path": "/sample/project", "name": "project"},
    {"path": "/sample/docs", "name": "docs"},
]


def build_fixture(base_url: str) -> dict:
    now = time.time()
    web_url = f"{base_url}/mock-web"

    coord_id = "coord-demo-1"
    w1_id = "worker-demo-1"
    w2_id = "worker-demo-2"
    w3_id = "worker-demo-3"
    c1_id = "chat-demo-1"
    c2_id = "chat-demo-2"
    long_id = "chat-long-1"
    heavy_id = "detail-heavy-1"

    peers = [
        {
            "name": "coordinator",
            "display_name": "Fast Pipeline Swarm",
            "session": coord_id,
            "state": "waiting",
            "subagent": False,
            "activity": "Coordinating pipeline checks",
            "last_ts": now - 25,
            "direct": True,
        },
        {
            "name": "ui-builder",
            "session": w1_id,
            "state": "working",
            "subagent": False,
            "activity": "Verifying iPhone and iPad click flows",
            "last_ts": now - 10,
            "direct": True,
        },
        {
            "name": "table-fixer",
            "session": w2_id,
            "state": "waiting",
            "subagent": False,
            "activity": "Waiting for follow-up",
            "last_ts": now - 90,
            "direct": True,
        },
        {
            "name": "old-probe",
            "session": w3_id,
            "state": "waiting",
            "subagent": False,
            "activity": "Completed baseline measurements",
            "last_ts": now - 600,
            "direct": True,
        },
    ]

    progress = {
        "updated": now - 20,
        "groups": [{
            "steps": [
                {"id": "c0", "title": "Record baseline.md", "status": "completed"},
                {"id": "c1", "title": "Verify device click flows with @ui-builder", "status": "working"},
                {"id": "c2", "title": "Check iPad layout", "status": "working"},
                {"id": "c3", "title": "Warm cache benchmark", "status": "cancelled"},
                {"id": "c4", "title": "Write the summary", "status": "pending"},
            ],
        }],
    }

    coord_answer = f"""Pipeline caching is live across local builds and `local` simulator runs.

The first build populates a shared cache. Subsequent builds only compile the changed files.

Most of the remaining time goes to booting the simulator and to Apple's signing step, so the local loop is about as fast as it will get; the next step is wiring the iPad and Mac screenshots into the same pipeline so every interface change shows all three platforms at once.

Open the live metrics preview in the built-in browser: [Pipeline Dashboard]({web_url}).
Check `ui-builder` for the latest device layout verification; [table-fixer](conversation://{w2_id}) is waiting on review.

```bash
app/scripts/web-gate.sh
app/scripts/stage_sim.sh
```

| Stage | Cold | Warm | Cache Key | Notes |
| --- | --- | --- | --- | --- |
| Local build (--both) | 180s | 18s | SourcePackages + DerivedData | Clean worktree |
| Remote sync + sim | 420s | 45s | rsync + hot simulator | Auto shutdown |
| Release archive | 290s | 110s | package cache | Clean archive |
"""

    coord_items = [
        {
            "id": "s0",
            "ord": 1,
            "kind": "user",
            "text": "Optimize Swarm compile and simulator iteration, then verify Home, Chats, Swarm, Worker, and Web flows.",
            "ts": now - 240,
        },
        {
            "id": "s1",
            "ord": 2,
            "kind": "thought",
            "text": "**Planning cache layout**\nReuse SourcePackages and per-target DerivedData without dirtying git.",
            "ts": now - 220,
        },
        {
            "id": "s2",
            "ord": 3,
            "kind": "tool",
            "ts": now - 200,
            "tool": {
                "name": "swarm",
                "status": "done",
                "verb": "Spawned",
                "icon": "hub",
                "summary": "Spawned ui-builder",
                "doing": "Spawning ui-builder",
                "done": "Spawned ui-builder",
                "member": "ui-builder",
                "post": "@ui-builder Verify Home, Chats, Swarm, Worker, and Web views on iPhone and iPad.",
                "args": json.dumps({"action": "add", "name": "ui-builder"}),
                "secs": 1.2,
            },
        },
        {
            "id": "s3",
            "ord": 4,
            "kind": "tool",
            "ts": now - 140,
            "tool": {
                "name": "run_command",
                "status": "done",
                "verb": "Ran",
                "icon": "terminal",
                "summary": "web-gate.sh",
                "doing": "Running web-gate.sh",
                "done": "Ran web-gate.sh",
                "command": "app/scripts/web-gate.sh",
                "cwd": "/sample/project",
                "output": "dev-build: ios OK (11.2s)\ndev-build: mac OK (14.8s)",
                "exit": 0,
                "secs": 14.8,
            },
        },
        {
            "id": "s4",
            "ord": 5,
            "kind": "agent",
            "text": coord_answer,
            "ts": now - 30,
        },
    ]

    w1_items = [
        {
            "id": "w1-0",
            "ord": 1,
            "kind": "user",
            "text": "Verify Home, Chats, Swarm, Worker, and Web views on iPhone and iPad.",
            "ts": now - 190,
        },
        {
            "id": "w1-1",
            "ord": 2,
            "kind": "tool",
            "ts": now - 120,
            "tool": {
                "name": "run_command",
                "status": "done",
                "verb": "Ran",
                "icon": "terminal",
                "summary": "stage_sim.sh",
                "doing": "Running stage_sim.sh",
                "done": "Ran stage_sim.sh",
                "command": "app/scripts/stage_sim.sh",
                "output": "All 6 smoke screenshots captured.",
                "exit": 0,
                "secs": 34.5,
            },
        },
        {
            "id": "w1-2",
            "ord": 3,
            "kind": "agent",
            "text": "Worker `ui-builder` report: Home, Chats drawer, Swarm coordinator, Worker detail, and Web view all rendered cleanly with zero clipping.",
            "ts": now - 15,
        },
    ]

    w2_items = [
        {
            "id": "w2-0",
            "ord": 1,
            "kind": "user",
            "text": "Ensure wide Markdown tables scroll inside their own box on iPhone.",
            "ts": now - 300,
        },
        {
            "id": "w2-1",
            "ord": 2,
            "kind": "agent",
            "text": "Verified compact table container queries and sticky first column at 393pt viewport width. Ready for @ui-builder.",
            "ts": now - 95,
        },
    ]

    # old-probe's history runs to three pages before its last one (EarlierAutoloadUITests).
    w3_items = []
    for i in range(240):
        w3_items.append({
            "id": f"w3-old-{i}",
            "ord": i + 1,
            "kind": "user" if i % 2 == 0 else "agent",
            "text": f"Probe {i + 1}: " + ("an earlier timing run, kept so the history spans several pages. " * (1 + i % 3)),
            "ts": now - 90000 + i * 300,
        })
    w3_items += [
        {
            "id": "w3-0",
            "ord": 241,
            "kind": "user",
            "text": "Record baseline compile and simulator timings.",
            "ts": now - 900,
        },
        {
            "id": "w3-1",
            "ord": 242,
            "kind": "agent",
            "text": "Baseline captured before caching improvements.",
            "ts": now - 610,
        },
    ]

    c1_items = [
        {"id": "c1-0", "ord": 1, "kind": "user", "text": "Summarize release checklist for build 78.", "ts": now - 1200},
        {"id": "c1-1", "ord": 2, "kind": "agent", "text": "All checks passed and ready to ship.", "ts": now - 1180},
    ]

    c2_items = [
        {"id": "c2-0", "ord": 1, "kind": "user", "text": "How do wide Markdown tables behave on mobile?", "ts": now - 2400},
        {"id": "c2-1", "ord": 2, "kind": "agent", "text": "Wide Markdown tables stay scrollable horizontally with the first column pinned.", "ts": now - 2350},
    ]

    # Even the 80-item initial window must leave the first reply on an older
    # page. One older page also reaches it from a cold 20-item window.
    long_items = []
    for i in range(44):
        turn_time = now - 6920 + i * 120
        long_items.append({
            "id": f"lg-u-{i}",
            "ord": i * 2 + 1,
            "kind": "user",
            "text": f"Turn {i + 1}: checking scroll stability after switching chats and dictating into the composer.",
            "ts": turn_time,
        })
        long_items.append({
            "id": f"lg-a-{i}",
            "ord": i * 2 + 2,
            "kind": "agent",
            "text": (
                f"Reply {i + 1}: verified layout geometry, scroll anchoring, and composer height across repeated "
                f"transitions. Adding enough text here so the transcript spans several full screens and scrolls "
                f"well past y = 2000 when resting at the bottom."
            ),
            "ts": turn_time + 20,
        })

    sessions = {
        HOME_ID: {
            "state": {
                "id": HOME_ID, "title": "Everything", "is_home": True, "cwd": "/sample/workspace",
                "source": "cli", "account": "antigravity", "model": "gemini-4-neon-high",
                "models": MODELS, "working": False, "waiting_on_you": False, "can_send": True,
                "pin": "toplevel", "updated": now, "preview": "", "shape": "sparkle", "color": "#39429E",
            },
            "items": [],
        },
        coord_id: {
            "state": {
                "id": coord_id,
                "title": "Fast Pipeline Swarm",
                "cwd": "/sample/project",
                "source": "cli",
                "working": True,
                "waiting_on_you": False,
                "pin": "toplevel",
                "pin_order": 0,
                "pin_folded": False,
                "has_subs": False,
                "updated": now - 10,
                "preview": "Started ui-builder on the iPhone and iPad click flows; I will report back when it finishes.",
                "progress": progress,
                "model": "gemini-4-neon-high",
                "models": MODELS,
                "can_send": True,
            },
            "items": coord_items,
        },
        w1_id: {
            "state": {
                "id": w1_id,
                "title": "ui-builder",
                "cwd": "/sample/project",
                "source": "cli",
                "working": True,
                "waiting_on_you": False,
                "pin": "coordinator",
                "pin_order": 0,
                "pin_folded": False,
                "has_subs": False,
                "updated": now - 15,
                "preview": "Home, Chats, Swarm, Worker, and Web views rendered cleanly",
                "model": "gemini-4-neon-high",
                "models": MODELS,
                "can_send": True,
            },
            "items": w1_items,
        },
        w2_id: {
            "state": {
                "id": w2_id,
                "title": "table-fixer",
                "cwd": "/sample/project",
                "source": "cli",
                "working": False,
                "waiting_on_you": False,
                "pin": "none",
                "pin_order": 0,
                "pin_folded": False,
                "has_subs": False,
                "updated": now - 95,
                "preview": "Verified compact table container queries",
                "model": "claude-sonnet-5-high",
                "models": MODELS,
                "can_send": True,
            },
            "items": w2_items,
        },
        w3_id: {
            "state": {
                "id": w3_id,
                "title": "old-probe",
                "cwd": "/sample/project",
                "source": "cli",
                "working": False,
                "waiting_on_you": False,
                "pin": "none",
                "pin_order": 0,
                "pin_folded": False,
                "has_subs": False,
                "updated": now - 610,
                "preview": "Baseline captured before caching improvements",
                "model": "gemini-4-neon-medium",
                "models": MODELS,
                "can_send": True,
            },
            "items": w3_items,
        },
        c1_id: {
            "state": {
                "id": c1_id,
                "title": "Release Checklist",
                "cwd": "/sample/project",
                "source": "cli",
                "working": False,
                "waiting_on_you": False,
                "pin": "toplevel",
                "pin_order": 1,
                "pin_folded": False,
                "has_subs": False,
                "updated": now - 1180,
                "preview": "All checks passed and ready to ship.",
                "model": "claude-sonnet-5-high",
                "models": MODELS,
                "can_send": True,
            },
            "items": c1_items,
        },
        c2_id: {
            "state": {
                "id": c2_id,
                "title": "Table Layout Notes",
                "cwd": "/sample/docs",
                "source": "cli",
                "working": False,
                "waiting_on_you": False,
                "pin": "toplevel",
                "pin_order": 2,
                "pin_folded": False,
                "has_subs": False,
                "updated": now - 2350,
                "preview": "Wide Markdown tables stay scrollable horizontally.",
                "progress": {"updated": now - 60, "groups": [{"title": "Table layout", "steps": [
                    {"id": "1", "title": "Collect wide tables", "status": "completed", "updated": now - 900},
                    {"id": "2", "title": "Check each at 393pt", "status": "working", "progress": 0.4, "updated": now - 60},
                    {"id": "3", "title": "Write the notes", "status": "pending", "updated": now - 900},
                ]}]},
                "model": "gemini-4-neon-medium",
                "models": MODELS,
                "can_send": True,
            },
            "items": c2_items,
        },
        long_id: {
            "state": {
                "id": long_id,
                "title": "Long Transcript",
                "cwd": "/sample/project",
                "source": "cli",
                "working": False,
                "waiting_on_you": False,
                "pin": "toplevel",
                "pin_order": 3,
                "pin_folded": False,
                "has_subs": False,
                "updated": now - 3100,
                "preview": "Multi-screen transcript for voice scroll stability checks.",
                "model": "claude-sonnet-5-high",
                "models": MODELS,
                "can_send": True,
            },
            "items": long_items,
        },
        heavy_id: {
            "state": {
                "id": heavy_id,
                "title": "Heavy Mention Coordinator",
                "cwd": "/sample/project",
                "source": "cli",
                "working": False,
                "waiting_on_you": False,
                "pin": "none",
                "has_subs": False,
                "updated": now - 12,
                "preview": "Recycled coordinator session with dense board mentions.",
                "model": "gemini-4-neon-high",
                "models": MODELS,
                "can_send": True,
            },
            "items": [
                {
                    "id": "s0",
                    "ord": 0,
                    "kind": "inbox",
                    "ts": now - 600,
                    "sender": "coordinator",
                    "channel": "ops",
                    "text": " ".join(
                        f"Status sync {i}: @coordinator @ui-builder @table-fixer @old-probe checked."
                        for i in range(500)
                    ),
                },
                {
                    "id": "s1",
                    "ord": 1,
                    "kind": "tool",
                    "ts": now - 590,
                    "tool": {
                        "name": "Read",
                        "verb": "Read",
                        "icon": "description",
                        "done": "Read pkg/__init__.py and **/*.swift",
                        "summary": "Read pkg/__init__.py and **/*.swift",
                        "status": "completed",
                        "running": False,
                        "secs": 0.4,
                    },
                },
                {
                    "id": "s2",
                    "ord": 2,
                    "kind": "agent",
                    "ts": now - 580,
                    "text": "Coordinated with @ui-builder and @table-fixer on the status update.",
                },
                {
                    "id": "s3",
                    "ord": 3,
                    "kind": "user",
                    "ts": now - 30,
                    "text": "Open detail steps check.",
                },
                {
                    "id": "s4",
                    "ord": 4,
                    "kind": "agent",
                    "ts": now - 12,
                    "text": "Ready for inspection.",
                },
            ],
        },
    }

    # --extra-chats N: a long chat list, to look at the sidebar's bottom edge with rows under it.
    extra_ids = []
    for i in range(EXTRA_CHATS):
        cid = f"chat-extra-{i + 1}"
        state = dict(sessions[c1_id]["state"], id=cid, title=f"Extra chat {i + 1}",
                     pin="toplevel", pin_order=4 + i, updated=now - 3000 - 60 * i)
        sessions[cid] = {"state": state, "items": []}
        extra_ids.append(cid)

    return {
        "boot": "mock-boot-1",
        "seq": 10,
        "recycle_seq": 0,
        "list_ids": [HOME_ID, coord_id, w1_id, c1_id, c2_id, long_id, *extra_ids],
        "agents": {
            HOME_ID: "everything",
            coord_id: "coordinator",
            w1_id: "ui-builder",
            w2_id: "table-fixer",
            w3_id: "old-probe",
            heavy_id: "heavy-coord",
        },
        "sessions": sessions,
        "peers": {
            coord_id: [p for p in peers if p["session"] != coord_id],
            w1_id: [p for p in peers if p["session"] != w1_id],
            w2_id: [p for p in peers if p["session"] != w2_id],
            w3_id: [p for p in peers if p["session"] != w3_id],
        },
        "lock": threading.Lock(),
    }


MOCK_WEB_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Pipeline Dashboard</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, sans-serif;
      margin: 0;
      padding: 24px 20px;
      background: Canvas;
      color: CanvasText;
    }
    h1 { font-size: 24px; margin: 0 0 8px; }
    p { opacity: 0.72; margin: 0 0 20px; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
    }
    .card {
      border: 1px solid color-mix(in srgb, CanvasText 14%, transparent);
      border-radius: 14px;
      padding: 14px 16px;
    }
    .label { font-size: 12px; opacity: 0.65; margin-bottom: 6px; }
    .value { font-size: 22px; font-weight: 600; }
  </style>
</head>
<body>
  <h1>Pipeline Dashboard</h1>
  <p>Mock local preview served by mock_swarmd.py for Swarm simulator verification.</p>
  <div class="grid">
    <div class="card"><div class="label">Local Warm Build</div><div class="value">18s</div></div>
    <div class="card"><div class="label">Remote Sim Loop</div><div class="value">45s</div></div>
    <div class="card"><div class="label">Cache Status</div><div class="value">Warm</div></div>
  </div>
</body>
</html>
"""


class MockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    fixture: dict = {}

    def log_message(self, fmt: str, *args) -> None:
        return

    def _send_json(self, obj: dict, status: int = 200) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def _send_html(self, html: str, status: int = 200) -> None:
        raw = html.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            return {}

    def _recycle_session(self, fx: dict, sid: str, text: str | None = None) -> dict | None:
        sess = fx["sessions"].get(sid)
        if not sess:
            return None
        fx["recycle_seq"] = fx.get("recycle_seq", 0) + 1
        new_sid = f"{sid}-r{fx['recycle_seq']}"
        now = time.time()
        new_state = dict(sess["state"], id=new_sid, updated=now)
        new_items = [dict(it) for it in sess["items"]]
        sent_item = None
        if text is not None and text.strip():
            sent_item = {
                "id": f"live-{int(now * 1000)}",
                "ord": len(new_items) + 1,
                "kind": "user",
                "text": text,
                "ts": now,
                "live": False,
            }
            new_items.append(sent_item)
        fx["sessions"][new_sid] = {"state": new_state, "items": new_items}
        if sid in fx["list_ids"]:
            fx["list_ids"][fx["list_ids"].index(sid)] = new_sid
        agent_name = fx["agents"].pop(sid, None)
        if agent_name:
            fx["agents"][new_sid] = agent_name
        if sid in fx["peers"]:
            fx["peers"][new_sid] = [dict(p) for p in fx["peers"][sid]]
        for plist in fx["peers"].values():
            for p in plist:
                if p.get("session") == sid:
                    p["session"] = new_sid
        fx["seq"] += 1
        summary = dict(new_state)
        summary.pop("models", None)
        summary.pop("can_send", None)
        summary.pop("progress", None)
        out = {"recycled_to": new_sid, "agent": agent_name, "session": summary}
        if sent_item is not None:
            out["item"] = sent_item
        return out

    def _mock_volc(self) -> None:
        """A stand-in for Volcengine's SAUC v3 WebSocket: a partial per audio packet, the final after the last."""
        key = self.headers.get("Sec-WebSocket-Key") or ""
        accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.close_connection = True
        words = MOCK_VOICE_TEXT.split()
        packets = 0

        def ws_send(opcode: int, payload: bytes) -> None:
            n = len(payload)
            head = bytes([0x80 | opcode]) + (bytes([n]) if n < 126 else bytes([126]) + struct.pack(">H", n) if n < 65536
                                             else bytes([127]) + struct.pack(">Q", n))
            self.wfile.write(head + payload)
            self.wfile.flush()

        def result(text: str, last: bool) -> None:
            utterances = [{"text": text, "definite": last}]
            body = json.dumps({"result": {"text": text, "utterances": utterances}}, ensure_ascii=False).encode()
            ws_send(0x2, bytes([0x11, 0x90 | (0b0010 if last else 0), 0x10, 0x00]) + struct.pack(">I", len(body)) + body)

        try:
            while True:
                b0, b1 = self.rfile.read(2)
                opcode, n = b0 & 0x0F, b1 & 0x7F
                if n == 126:
                    n = struct.unpack(">H", self.rfile.read(2))[0]
                elif n == 127:
                    n = struct.unpack(">Q", self.rfile.read(8))[0]
                mask = self.rfile.read(4) if b1 & 0x80 else b"\0\0\0\0"
                data = bytes(c ^ mask[i % 4] for i, c in enumerate(self.rfile.read(n)))
                if opcode == 0x8:
                    ws_send(0x8, b"")
                    return
                if opcode == 0x9:
                    ws_send(0xA, data)
                    continue
                if opcode != 0x2 or len(data) < 8:
                    continue
                kind, flags = data[1] >> 4, data[1] & 0x0F
                if kind != 0b0010:
                    continue  # the first request
                # An empty end marker can arrive even when the microphone
                # never started. Require actual PCM before returning any text.
                if len(data) > 8:
                    packets += 1
                if flags & 0b0010:
                    result(MOCK_VOICE_TEXT if packets else "", True)
                    return
                result(" ".join(words[:min(len(words), packets * 2)]), False)
        except (ValueError, BrokenPipeError, ConnectionResetError, OSError):
            return

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        fx = self.fixture

        if path == "/mock-web" or path == "/":
            print(f"GET {path} -> 200 html", flush=True)
            self._send_html(MOCK_WEB_HTML)
            return

        if path == "/v1/meta":
            self._send_json({
                "models": MODELS,
                "model": "gemini-4-neon-high",
                "engines": ENGINES,
                "folders": FOLDERS,
            })
            return

        if path == "/v1/sessions":
            with fx["lock"]:
                summaries = []
                for sid in fx["list_ids"]:
                    st = dict(fx["sessions"][sid]["state"])
                    if st.get("pin") in (None, "", "none"):
                        continue
                    st.pop("models", None)
                    st.pop("can_send", None)
                    st.pop("progress", None)
                    summaries.append(st)
                self._send_json({
                    "boot": fx["boot"],
                    "seq": fx["seq"],
                    "sessions": summaries,
                    "home_agent": "everything",
                    # Board ids by conversation, so native text resolves @ids to agent spans.
                    "agents": dict(fx["agents"]),
                })
            return

        if path in ("/api/channels", "/api/posts"):
            # The Channels page: two channels and a small board graph.
            now = int(time.time() * 1000)
            posts = [
                {"seq": 1, "channel": "login-timeout", "sender": "project-lead", "to": ["reviewer"], "title": "Login timeout diagnosed", "text": "@reviewer Review the change", "ts": now - 600000},
                {"seq": 2, "channel": "swipe-quote", "sender": "project-lead", "to": ["swipe-quote"], "title": "Swipe to quote a line", "text": "@swipe-quote Start", "ts": now - 400000},
                {"seq": 3, "channel": "swipe-quote", "sender": "swipe-quote", "to": ["project-lead"], "title": "Done", "text": "@project-lead Merged", "ts": now - 200000},
            ]
            if path == "/api/channels":
                self._send_json({"now": now,
                    "channels": [{"name": "swipe-quote", "posts": 2, "last": now - 200000, "agents": ["project-lead", "swipe-quote"]},
                                 {"name": "login-timeout", "posts": 1, "last": now - 600000, "agents": ["project-lead", "reviewer"]}],
                    "links": [{"a": "project-lead", "b": "swipe-quote", "n": 2, "last": now, "channels": ["swipe-quote"]},
                              {"a": "project-lead", "b": "reviewer", "n": 1, "last": now, "channels": ["login-timeout"]}],
                    "active": [{"name": "project-lead", "posts": 2, "last": now}, {"name": "swipe-quote", "posts": 1, "last": now}]})
            else:
                ch = (qs.get("channel") or [""])[0]
                since = int((qs.get("since") or ["0"])[0] or 0)
                self._send_json([p for p in posts if (not ch or p["channel"] == ch) and p["seq"] > since])
            return

        if path == "/api/agents":
            # The board, for the composer's @ menu and Command Center (Mentions.swift).
            home = {"name": "everything", "display_name": "Everything", "session_id": HOME_ID,
                    "is_home": True, "pin": "toplevel"}
            if "board" in fx:
                self._send_json([home, *fx["board"]])
                return
            self._send_json([
                home,
                {"name": "project-lead", "display_name": "Project", "brief_title": "Project maintenance", "session_id": "", "pin": "toplevel"},
                {"name": "swipe-quote", "display_name": "Swipe Quote", "brief_title": "Swipe to quote a line", "session_id": "", "pin": "project-lead"},
                {"name": "reviewer", "display_name": "", "brief_title": "Review changes", "session_id": "", "pin": "none"},
            ])
            return

        if path.startswith("/v1/sessions/"):
            rest = path[len("/v1/sessions/"):]
            parts = rest.split("/")
            sid = parts[0]
            with fx["lock"]:
                sess = fx["sessions"].get(sid)
            if not sess:
                self._send_json({"error": "session not found"}, 404)
                return

            if len(parts) == 2 and parts[1] == "info":
                st = sess["state"]
                payload = {
                    "id": sid,
                    "cwd": st.get("cwd"),
                    "source": st.get("source"),
                    "model": st.get("model"),
                    "model_name": "Gemini 4 Neon (High)",
                    "created": st["updated"] - 300,
                    "updated": st["updated"],
                    "messages": sum(1 for it in sess["items"] if it["kind"] in ("user", "agent")),
                    "steps": len(sess["items"]),
                    "calls": 3,
                    "tokens": {"input": 4200, "cached": 31800, "output": 1450, "thinking": 620},
                    "context": {
                        "used": 36000,
                        "max": 200000,
                        "groups": [
                            {"key": "system", "name": "System", "tokens": 9000},
                            {"key": "tools", "name": "Tools", "tokens": 11000},
                            {"key": "messages", "name": "Messages", "tokens": 16000},
                        ],
                    },
                    "time": {
                        "total": 18.4,
                        "runs": 1,
                        "groups": [
                            {"key": "tools", "name": "Tools", "seconds": 14.8},
                            {"key": "thinking", "name": "Thinking", "seconds": 2.1},
                            {"key": "response", "name": "Response", "seconds": 1.5},
                        ],
                    },
                    "cost": {
                        "total": 1.2437,
                        "estimated": False,
                        "models": [
                            {"name": "Gemini 4 Neon", "amount": 0.9212, "estimated": False},
                            {"name": "Claude Opus 5.5", "amount": 0.3225, "estimated": False},
                        ],
                        "groups": [
                            {"key": "input", "name": "New Input", "amount": 0.2140},
                            {"key": "cache_write", "name": "Cache Write", "amount": 0.4872},
                            {"key": "cache_read", "name": "Cache Read", "amount": 0.0325},
                            {"key": "output", "name": "Output", "amount": 0.5100},
                        ],
                    },
                }
                if sid == "detail-heavy-1":
                    payload["timeline72h"] = {
                        "start": st["updated"] - 72 * 3600,
                        "end": st["updated"],
                        "bucketSeconds": 3600,
                        "hourlySpend": [0.05 * (i % 7) for i in range(72)],
                        "hourlyCalls": [i % 12 for i in range(72)],
                        "fineStart": st["updated"] - 72 * 3600,
                        "fineBucketSeconds": 900,
                        "spend15m": [0.01 * (i % 9) for i in range(288)],
                        "calls15m": [i % 5 for i in range(288)],
                        "spend5mStart": st["updated"] - 6 * 3600,
                        "spend5m": [0.005 * (i % 6) for i in range(72)],
                        "calls5m": [i % 4 for i in range(72)],
                        "callDots": [
                            {"ts": st["updated"] - (120 - i) * 300, "cat": ["user", "message", "shell", "file", "board", "thought", "error"][i % 7], "n": 1}
                            for i in range(120)
                        ],
                        "spend24h": 4.82,
                        "spend72h": 12.34,
                        "estimated": False,
                        "cacheHit24h": 0.87,
                        "workingSeconds24h": 3420,
                        "workingSeconds72h": 9800,
                        "intervals": [],
                        "compactions": [st["updated"] - 50000],
                        "wakes": [],
                        "contextSeries": [[st["updated"] - (40 - i) * 1800, 20000 + (i % 10) * 10000] for i in range(41)],
                        "recycles": [st["updated"] - 40000],
                    }
                    payload["triggers"] = {
                        "scheduledWakes": [
                            {"id": 101, "at": st["updated"] + 3600, "channel": "ops", "title": "Hourly check", "sender": "coordinator", "selfWake": True},
                        ],
                        "subscriptions": [
                            {"channel": "ops", "sender": "user", "once": False, "created": st["updated"] - 1000},
                        ],
                    }
                self._send_json(payload)
                return

            if len(parts) >= 2 and parts[1] == "artifacts":
                arts = [
                    {"id": "plan.md", "name": "plan.md", "relPath": "plan.md", "kind": "markdown",
                     "summary": "Implementation plan", "mtime": 1, "userFacing": True},
                    {"id": "walkthrough.md", "name": "walkthrough.md", "relPath": "walkthrough.md",
                     "kind": "markdown", "summary": "Walkthrough", "mtime": 1, "userFacing": True},
                ]
                if len(parts) == 2:
                    self._send_json({"boot": fx["boot"], "seq": fx["seq"], "session": sid, "artifacts": arts})
                    return
                rel = "/".join(parts[2:])
                art = next((a for a in arts if a["relPath"] == rel), arts[0])
                body = "# " + art["name"] + "\n\n" + "\n\n".join(
                    f"Paragraph {i}: the mock artifact text that fills the pane." for i in range(1, 30))
                self._send_json({"artifact": art, "content": body, "mime": "text/markdown"})
                return

            if len(parts) == 3 and parts[1] == "items":
                item_id = parts[2]
                for it in sess["items"]:
                    if it["id"] == item_id:
                        self._send_json({"item": it})
                        return
                self._send_json({"error": "item not found"}, 404)
                return

            if len(parts) == 2 and parts[1] == "peers":
                with fx["lock"]:
                    peers_list = list(fx["peers"].get(sid, []))
                self._send_json({"peers": peers_list})
                return

            if len(parts) == 1:
                payload = dict(sess["state"])
                # Pages as swarmd serves them: the newest `limit` items before `before`. A page
                # before the first one takes 1.5 s, so the app's waiting spinner (after 1 s) shows.
                items = list(sess["items"])
                before = qs.get("before", [""])[0]
                if before:
                    cut = next((i for i, it in enumerate(items) if it["id"] == before), len(items))
                    items = items[:cut]
                    time.sleep(1.5)
                limit = int(qs.get("limit", ["0"])[0] or 0)
                has_older = bool(limit) and len(items) > limit
                if has_older:
                    items = items[-limit:]
                payload["items"] = items
                payload["has_older"] = has_older
                payload["oldest_id"] = items[0]["id"] if items else None
                self._send_json({
                    "boot": fx["boot"],
                    "seq": fx["seq"],
                    "session": payload,
                    "has_older": payload["has_older"],
                    "oldest_id": payload["oldest_id"],
                })
                return

        if path == "/v1/usage/agents":
            # Runtime > Usage's agents: each conversation's metered cost and its plugin calls.
            days = int((qs.get("days") or ["7"])[0])
            scale = 1 if days == 1 else 6
            self._send_json({"days": days, "agents": [
                {"id": "s-%d" % i, "name": name, "engine": engine, "cost": round(cost * scale, 2),
                 "plugins": plugins, "calls": sum(n for _, n in plugins)}
                for i, (name, engine, cost, plugins) in enumerate([
                    ("Example board", "claude", 5.0, [["demo-board", 10], ["demo-runner", 2]]),
                    ("Build", "antigravity", 4.0, [["demo-runner", 20], ["demo-board", 4]]),
                    ("Docs", "antigravity", 3.0, [["demo-runner", 8], ["demo-notes", 1]]),
                    ("Release", "codex", 2.0, [["demo-board", 3]]),
                    ("Inbox", "claude", 1.0, [["demo-mail", 4], ["demo-tasks", 6]]),
                    ("Other conversations", "codex", 0.3, []),
                ])]})
            return

        if path == "/v1/processes":
            gib = 1 << 30
            self._send_json({"machines": [{
                "machine": "cloud", "cpus": 8, "load": [4.6, 4.4, 4.0], "at": time.time(),
                "memory": {"total": 64 * gib, "available": 33 * gib, "swap_total": 2 * gib, "swap_free": 0},
                "disk": {"total": 512 * gib, "used": 400 * gib},
                "groups": [
                    {"kind": kind, "count": sum(i[1] for i in items), "rss": sum(i[2] for i in items) * (1 << 20),
                     "cpu": sum(i[3] for i in items),
                     "items": [{"name": n, "detail": d, "count": c, "rss": r * (1 << 20), "cpu": cpu, "age": age}
                               for n, c, r, cpu, d, age in [(i[0], i[1], i[2], i[3], i[4], i[5]) for i in items]]}
                    for kind, items in [
                        ("antigravity", [("agy acp", 1, 512, 10.0, "/sample/project", 120)]),
                        ("runner", [("Agentix runner", 1, 128, 5.0, "", 600)]),
                        ("task", [("sample-build", 2, 256, 50.0, "/sample/project", 60)]),
                        ("mcp", [("Sample tools", 1, 64, 0.0, "", 300)]),
                        ("claude", [("claude", 2, 1024, 1.0, "/sample/workspace", 200)]),
                        ("codex", [("codex app-server", 1, 256, 0.0, "/sample", 300)]),
                        ("service", [("indexer", 1, 32, 0.0, "", 600)]),
                        ("drive", [("mount", 1, 32, 0.5, "", 600)]),
                        ("other", [("python3", 1, 128, 0.0, "", 300)]),
                    ]
                ],
            }]})
            return

        if path == "/v1/usage":
            now = time.time()
            # `slot` ties each account to its engine in the model picker; Claude Code 2's five hours are used up
            # and Antigravity 2 has no Gemini left this week, so the picker shows both kinds of "out".
            self._send_json({"accounts": [
                {"name": "Claude", "kind": "claude", "plan": "Max 20x", "note": "", "slot": "claude-code", "email": "ada@example.com", "limits": [
                    {"id": "weekly_all", "title": "Week", "remaining": 0.26, "reset": now + 383000, "key": True},
                    {"id": "weekly_scoped:Fable", "title": "Fable, Week", "remaining": 0.69, "reset": now + 383000, "key": True},
                    {"id": "five_hour", "title": "5 Hours", "remaining": 1.0, "reset": None, "key": False},
                ]},
                {"name": "Antigravity", "kind": "antigravity", "plan": None, "note": "Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen", "slot": "antigravity", "email": "cal@example.com", "limits": [
                    {"id": "gemini-weekly", "title": "Gemini, Week", "remaining": 0.79, "reset": now + 486000, "key": True},
                    {"id": "gemini-5h", "title": "Gemini, 5 Hours", "remaining": 0.92, "reset": now + 7500, "key": False},
                    {"id": "3p-weekly", "title": "Claude and GPT, Week", "remaining": 0.99, "reset": now + 82000, "key": False},
                    {"id": "3p-5h", "title": "Claude and GPT, 5 Hours", "remaining": 1.0, "reset": None, "key": False},
                ]},
                {"name": "Claude 2", "kind": "claude", "plan": "Max 5x", "note": "", "slot": "claude-code-2", "email": "bea@example.com", "limits": [
                    {"id": "weekly_all", "title": "Week", "remaining": 0.4, "reset": now + 300000, "key": True},
                    {"id": "five_hour", "title": "5 Hours", "remaining": 0.0, "reset": now + 4000, "key": False},
                ]},
                {"name": "Antigravity 2", "kind": "antigravity", "plan": "Google AI Ultra", "note": "", "slot": "antigravity-2", "email": "bea@example.com", "limits": [
                    {"id": "gemini-weekly", "title": "Gemini, Week", "remaining": 0.0, "reset": now + 200000, "key": True},
                    {"id": "3p-weekly", "title": "Claude and GPT, Week", "remaining": 1.0, "reset": now + 200000, "key": False},
                ]},
                {"name": "Codex", "kind": "codex", "plan": "ChatGPT Plus", "note": "", "slot": "codex", "email": "ada@example.com", "limits": [
                    {"id": "weekly", "title": "Week", "remaining": 0.98, "reset": now + 500000, "key": True},
                ]},
            ]})
            return

        if path == "/v1/plugins/overview":
            now = int(time.time())
            self._send_json({
                "plugins": [
                    {
                        "name": "demo-board", "display": "Agentix", "version": "1.0.0",
                        "enabled": True, "server": "agentix", "checkable": True,
                        "skills": ["agentix", "worker"], "clis": [], "hooks": [], "icon": False,
                        "check": {"ok": True, "at": now - 120, "ms": 420, "history": [{"ok": True, "at": now - 120}]},
                        "recent": [], "calls": 1167, "fails": 2, "tools_count": 10,
                    },
                    {
                        "name": "demo-tools", "display": "Project", "version": "1.0.0",
                        "enabled": True, "server": "project", "checkable": True,
                        "skills": ["project"], "clis": [], "hooks": [], "icon": False,
                        "check": {"ok": True, "at": now - 300, "ms": 210, "history": [{"ok": True, "at": now - 300}]},
                        "recent": [], "calls": 74, "fails": 0, "tools_count": 14,
                    },
                    {
                        "name": "demo-runner", "display": "Runner", "version": "1.0.0",
                        "enabled": True, "server": "runner-tools", "checkable": True,
                        "skills": ["runner-tools"], "clis": [], "hooks": [], "icon": False,
                        "check": {"ok": True, "at": now - 180, "ms": 310, "history": [{"ok": True, "at": now - 180}]},
                        "recent": [], "calls": 512, "fails": 1, "tools_count": 20,
                    },
                ]
            })
            return

        if path == "/v1/configs/environment":
            now = int(time.time() * 1000)
            self._send_json({
                "name": "environment", "version": 3, "updated": now - 300000, "by": "app",
                "body": {
                    "machine": "cloud",
                    "egress": {"outbounds": ["Example route"], "mode": "fixed"},
                    "accounts": [{"id": "claude-code", "slot": "claude-code", "engine": "claude-code", "ui_name": "Claude Code 1", "email": "ada@example.com", "auth": {}}],
                    "repos": [
                        {"name": "project", "url": "https://git.example.com/example/project", "branch": "main"},
                        {"name": "docs", "url": "https://git.example.com/example/docs", "branch": "main"},
                    ],
                    "plugins": [
                        {"name": "demo-board", "enabled": True},
                        {"name": "demo-tools", "enabled": True},
                        {"name": "demo-runner", "enabled": True},
                    ],
                },
            })
            return

        if path == "/v1/configs/environment/status":
            now = int(time.time() * 1000)
            self._send_json({
                "cloud": {
                    "applied_version": 3, "reported_at": now - 60000,
                    "repos": {
                        "project": {"state": "cloned", "head": "12345678"},
                        "docs": {"state": "cloned", "head": "abcdef12"},
                    },
                }
            })
            return

        if path == "/v1/settings":
            self._send_json({
                "version": "mock-1.0",
                "trusted": ["/sample/project"],
                "settings": [
                    {
                        "key": "queuedMessages",
                        "label": "Message While Working",
                        "value": "send-immediately",
                        "options": [
                            {"value": "send-immediately", "label": "Steer"},
                            {"value": "queue", "label": "Queue"},
                        ],
                    }
                ],
                "plugins": [],
            })
            return

        if path == "/v1/asr/direct":
            # The app streams voice to Volcengine itself; here "Volcengine" is this server's /mock-volc.
            if fx.get("no_voice_key"):
                self._send_json({"error": "Volcengine ASR is not configured (missing volcengine.json api_key)"}, 503)
                return
            host = self.headers.get("Host") or "127.0.0.1"
            self._send_json({
                "url": f"ws://{host}/mock-volc",
                "resource_id": "mock",
                "api_key": "mock",
                "start": {"user": {"uid": "app"}, "audio": {"format": "pcm", "rate": 16000, "bits": 16, "channel": 1},
                          "request": {"model_name": "bigmodel"}},
                "recording_dir": "/mock/uploads/voice",
            })
            return

        if path == "/mock-volc":
            self._mock_volc()
            return

        if path == "/v1/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            try:
                # 2 KB comment padding flushes URLSession's byte stream immediately.
                self.wfile.write((": " + (" " * 2048) + "\n\n").encode("utf-8"))
                self.wfile.flush()
                for _ in range(120):
                    time.sleep(5)
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                return
            return

        self._send_json({"error": f"unknown path: {path}"}, 404)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        fx = self.fixture

        if path.startswith("/v1/asr/recordings/"):
            length = int(self.headers.get("Content-Length") or 0)
            if length > 0:
                _ = self.rfile.read(length)
            name = path[len("/v1/asr/recordings/"):]
            self._send_json({"path": f"/mock/uploads/voice/{name}.wav"})
            return

        body = self._read_json()

        if path == "/v1/telemetry":
            self._send_json({"ok": True})
            return

        if path.startswith("/v1/sessions/") and path.endswith("/recycle"):
            sid = path[len("/v1/sessions/"):-len("/recycle")]
            with fx["lock"]:
                payload = self._recycle_session(fx, sid, text=body.get("text"))
                if payload is None:
                    self._send_json({"error": "not found"}, 404)
                    return
            self._send_json(payload, 200)
            return

        if path.startswith("/v1/sessions/") and path.endswith("/messages"):
            sid = path[len("/v1/sessions/"):-len("/messages")]
            text = body.get("text", "")
            with fx["lock"]:
                if text.strip() == "__recycle__":
                    payload = self._recycle_session(fx, sid, text=text)
                    if payload is None:
                        self._send_json({"error": "not found"}, 404)
                        return
                    self._send_json(payload, 202)
                    return
                sess = fx["sessions"].get(sid)
                if not sess:
                    self._send_json({"error": "not found"}, 404)
                    return
                item = {
                    "id": f"live-{int(time.time() * 1000)}",
                    "ord": len(sess["items"]) + 1,
                    "kind": "user",
                    "text": text,
                    "ts": time.time(),
                    "live": False,
                }
                sess["items"].append(item)
                fx["seq"] += 1
            self._send_json({"item": item}, 202)
            return

        if path == "/v1/pins/reorder":
            host = body.get("host", "toplevel")
            order = body.get("order") or []
            with fx["lock"]:
                for idx, sid in enumerate(order):
                    if sid in fx["sessions"] and fx["sessions"][sid]["state"].get("pin") == host:
                        fx["sessions"][sid]["state"]["pin_order"] = idx
                fx["seq"] += 1
            self._send_json({"ok": True})
            return

        if path.startswith("/v1/sessions/") and path.endswith(("/engine", "/model")):
            sid = path.split("/")[3]
            with fx["lock"]:
                sess = fx["sessions"].get(sid)
                if not sess:
                    self._send_json({"error": "not found"}, 404)
                    return
                st = sess["state"]
                if "engine" in body:
                    slot = body["engine"]
                    account = next((a for a in ENGINES if a["id"] == slot), None)
                    if not account:
                        self._send_json({"error": "unknown engine"}, 400)
                        return
                    source = "claude" if slot.startswith("claude-") else "codex" if slot == "codex" else "cli"
                    st.update(account=slot, source=source, models=account["models"])
                st["model"] = body["model"]
                fx["seq"] += 1
            self._send_json({"ok": True, "moved": False})
            return

        if path.startswith("/v1/sessions/") and path.endswith("/kill"):
            sid = path[len("/v1/sessions/"):-len("/kill")]
            with fx["lock"]:
                sess = fx["sessions"].get(sid)
                if sess:
                    if body.get("unpin"):
                        sess["state"]["pin"] = "none"
                    sess["state"]["working"] = False
                    sess["state"]["waiting_on_you"] = False
                    fx["seq"] += 1
            self._send_json({"ok": bool(sess), "unpinned": bool(sess and body.get("unpin"))})
            return

        if path.startswith("/v1/sessions/") and path.endswith("/organize"):
            sid = path[len("/v1/sessions/"):-len("/organize")]
            with fx["lock"]:
                sess = fx["sessions"].get(sid)
                if sess:
                    st = sess["state"]
                    if "pin" in body:
                        st["pin"] = body["pin"]
                        if body["pin"] and sid not in fx["list_ids"]:
                            fx["list_ids"].append(sid)
                    if "pin_folded" in body:
                        st["pin_folded"] = bool(body["pin_folded"])
                    if "title" in body:
                        st["title"] = body["title"]
                    fx["seq"] += 1
            self._send_json({"ok": True})
            return

        if path.startswith("/v1/sessions/"):
            self._send_json({"ok": True})
            return

        if path.startswith("/v1/plugins/") and path.endswith("/check"):
            now = int(time.time())
            self._send_json({"check": {"ok": True, "at": now, "ms": 180}})
            return

        if path == "/v1/settings":
            self.do_GET()
            return

        self._send_json({"ok": True})

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        fx = self.fixture
        self._send_json({"ok": True})


def make_asking(fixture: dict) -> None:
    """The unpinned agent table-fixer asks a question (appears as asking in peers)."""
    sessions = fixture["sessions"]
    worker = next(sid for sid, s in sessions.items() if s["state"].get("title") == "table-fixer")
    sessions[worker]["state"].update(waiting_on_you=True, question={
        "id": "mock-q1", "title": "Ship the compact table layout now?",
        "options": [{"id": "yes", "name": "Yes", "recommended": True}, {"id": "no", "name": "Not yet"}],
    })
    for peer_list in fixture["peers"].values():
        for m in peer_list:
            if m.get("session") == worker:
                m["state"] = "asking"


def make_unread_worker(fixture: dict) -> None:
    """The pinned child ui-builder rests after a reply the user has not read: its blue dot."""
    for s in fixture["sessions"].values():
        if s["state"].get("title") == "ui-builder":
            s["state"]["unread_at"] = time.time()


def make_network_errors(fixture: dict) -> None:
    """chat-demo-1 as in agy's model calls fail on the network (nine retries with the raw
    Go HTTP chain, then agy's own canned notice), and the latest turn fails the same way."""
    now = time.time()
    chain = ('request failed: Post "https://api.example.com/v1internal:streamGenerateContent?alt=sse": '
             'Post "https://auth.example.com/token": EOF')
    notice = "\u26a0 There was a network issue connecting to the server, please try again."
    items = [
        {"kind": "user", "text": "Is the build ready?", "ts": now - 900},
        {"kind": "agent", "text": "Yes, the app is ready for testing.", "ts": now - 890},
        {"kind": "user", "text": "Run the test suite.", "ts": now - 610},
    ]
    items += [{"kind": "error", "text": "API error (attempt %d): %s" % (i, chain), "ts": now - 600 + i * 10} for i in range(1, 9)]
    items += [
        {"kind": "error", "text": "agent executor error: generating and executing: " + chain, "ts": now - 500},
        {"kind": "agent", "text": notice, "ts": now - 499},
        {"kind": "user", "text": "Try the build again.", "ts": now - 60},
        {"kind": "error", "text": "API error (attempt 1): " + chain, "ts": now - 50},
        {"kind": "error", "text": "API error (attempt 2): request failed: net/http: TLS handshake timeout", "ts": now - 40},
        {"kind": "agent", "text": notice, "ts": now - 39},
    ]
    sess = fixture["sessions"]["chat-demo-1"]
    sess["items"] = [dict(it, id="net-%d" % i, ord=i + 1) for i, it in enumerate(items)]
    sess["state"]["preview"] = notice


def make_big_board(fixture: dict, n: int) -> None:
    """A large board with up to 300 peers for the coordinator."""
    import uuid
    now = time.time()
    rnd = __import__("random").Random(457)
    words = ["runner", "palette", "release", "builder", "critic", "monitor", "pipeline", "project", "charts",
             "widgets", "icons", "runner-tools", "ios", "sse", "agy", "claude", "wiki", "bench", "probe", "review"]
    topics = ["Build status", "Routing", "Rendering", "Testing", "Release plan", "Performance"]
    board = []
    peers = []
    for i in range(n - 1):  # The permanent home occupies one board slot.
        name = "-".join(rnd.sample(words, 2)) + f"-{i}"
        session = str(uuid.UUID(int=rnd.getrandbits(128)))
        label = rnd.choice(topics) + f" {i}" if i % 3 == 0 else ""
        # Brief titles are one line (swarmd cuts automatic ones at 80 characters); the rest of a
        # row's bytes are fields the app does not read.
        brief = (rnd.choice(topics) + ": " + ", ".join(rnd.sample(topics, 2)) + " `" + name + "` "
                 + " ".join(rnd.sample(words, 3)))[:80]
        agent = {"name": name, "display_name": label, "brief_title": brief, "session_id": session,
                 "pin": "none", "spawned_by": "coordinator", "last_work": now - 60 * i,
                 "state": "working" if i % 50 == 0 else "waiting",
                 "retired": [str(uuid.UUID(int=rnd.getrandbits(128))) for _ in range(rnd.randint(0, 4))],
                 "machine": "cloud", "engine": "claude", "model": "claude-opus-5-5", "cwd": f"/sample/{name}/project",
                 "note": " ".join(rnd.choice(words) for _ in range(60))}
        board.append(agent)
        if i < 300:
            peers.append({"name": name, "display_name": label, "brief_title": brief, "session": session,
                          "state": agent["state"], "subagent": False, "last_ts": now - 60 * i, "direct": True,
                          "spawned_by": "coordinator", "last_work": now - 60 * i})
    fixture["board"] = board
    for sid in list(fixture["peers"]):
        fixture["peers"][sid] = fixture["peers"][sid] + peers


def make_many_steps(fixture: dict) -> None:
    """The coordinator's progress has 15 steps, 12 done: the composer shows the tally alone ("12/15")."""
    st = fixture["sessions"]["coord-demo-1"]["state"]
    st["progress"] = {"updated": time.time() - 20, "groups": [{"steps": [
        {"id": f"m{i}", "title": f"Step {i + 1}", "status": "completed" if i < 12 else "working" if i == 12 else "pending"}
        for i in range(15)]}]}


def main() -> None:
    parser = argparse.ArgumentParser(description="Mock swarmd for Swarm simulator testing")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--port-file", default="")
    parser.add_argument("--extra-chats", type=int, default=0)
    parser.add_argument("--asking", action="store_true",
                        help="the unpinned worker table-fixer waits on a question (it floats in the chat list)")
    parser.add_argument("--no-voice-key", action="store_true",
                        help="/v1/asr/direct answers 503, as a runner without volcengine.json")
    parser.add_argument("--network-errors", action="store_true",
                        help="chat-demo-1 fails on the network (connection failures, not errors)")
    parser.add_argument("--unread-worker", action="store_true",
                        help="the pinned worker ui-builder has an unread reply (its blue dot)")
    parser.add_argument("--board", type=int, default=0,
                        help="/api/agents lists this many agents at real size (about 1,000)")
    parser.add_argument("--many-steps", action="store_true",
                        help="coord-demo-1 has 15 progress steps, 12 done (double-digit tally)")
    args = parser.parse_args()
    global EXTRA_CHATS
    EXTRA_CHATS = args.extra_chats

    server = ThreadingHTTPServer((args.host, args.port), MockHandler)
    server.daemon_threads = True
    actual_port = server.server_address[1]
    base_url = f"http://{args.host}:{actual_port}"
    MockHandler.fixture = build_fixture(base_url)
    if args.asking:
        make_asking(MockHandler.fixture)
    if args.unread_worker:
        make_unread_worker(MockHandler.fixture)
    if args.no_voice_key:
        MockHandler.fixture["no_voice_key"] = True
    if args.network_errors:
        make_network_errors(MockHandler.fixture)
    if args.many_steps:
        make_many_steps(MockHandler.fixture)
    if args.board:
        make_big_board(MockHandler.fixture, args.board)

    if args.port_file:
        with open(args.port_file, "w", encoding="utf-8") as f:
            f.write(f"{actual_port}\n")

    print(f"READY {base_url}", flush=True)

    def _stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
