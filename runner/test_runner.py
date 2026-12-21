import base64
import errno
import http.client
import json
import os
import socket
from urllib.parse import quote
import sqlite3
import subprocess
import shutil
import struct
import tempfile
import threading
import time
import types
import unittest
from unittest import mock
import urllib.parse
import zlib
from http.server import ThreadingHTTPServer

import agyaccount
import apns
import runner


def _varint(value):
    out = bytearray()
    v = int(value)
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)


def _pb_varint(field, value):
    return _varint((field << 3) | 0) + _varint(value)


def _pb_bytes(field, data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    return _varint((field << 3) | 2) + _varint(len(data)) + data


def _make_png(rgb=(255, 0, 0)):
    w = h = 4
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def _make_jpeg_bytes():
    return b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"


def _make_webp_bytes():
    return b"RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00\x00\x00\x00\x00"


def _make_user_step(text="", medias=None, ts=1795220138):
    # f5.f1.f1 = timestamp
    meta = _pb_bytes(1, _pb_varint(1, ts))
    u_parts = []
    if text:
        u_parts.append(_pb_bytes(2, text))
    for m in medias or []:
        m_parts = []
        if "mime" in m and m["mime"] is not None:
            m_parts.append(_pb_bytes(1, m["mime"]))
        if "inline" in m and m["inline"] is not None:
            m_parts.append(_pb_bytes(2, m["inline"]))
        if "name" in m and m["name"] is not None:
            m_parts.append(_pb_bytes(4, m["name"]))
        if "path" in m and m["path"] is not None:
            m_parts.append(_pb_bytes(5, m["path"]))
        if "thumb" in m and m["thumb"] is not None:
            m_parts.append(_pb_bytes(6, m["thumb"]))
        u_parts.append(_pb_bytes(9, b"".join(m_parts)))
    return _pb_varint(1, 14) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(19, b"".join(u_parts))


def _make_planner_step(thought="", answer="", ts=1795220140, finished=None, tool_call=False):
    meta = _pb_bytes(1, _pb_varint(1, ts))
    if finished is not None:
        meta += _pb_bytes(8, _pb_varint(1, finished))
    p_parts = []
    if answer:
        p_parts.append(_pb_bytes(1, answer))
    if thought:
        p_parts.append(_pb_bytes(3, thought))
    if tool_call:
        p_parts.append(_pb_bytes(7, _pb_bytes(2, "run_command")))
    return _pb_varint(1, 15) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(20, b"".join(p_parts))


def _make_tool_step(name="run_command", args=None, verb="Ran", icon="terminal", summary="echo hi",
                    command=None, cwd="/tmp", output="ok", exit_code=0, ts=1795220142, times=None):
    call = _pb_bytes(2, name) + _pb_bytes(3, json.dumps(args or {}))
    meta = _pb_bytes(1, _pb_varint(1, ts)) + _pb_bytes(4, call)
    for field, (sec, nanos) in (times or {}).items():
        meta += _pb_bytes(field, _pb_varint(1, sec) + _pb_varint(2, nanos))
    render_parts = [
        _pb_bytes(5, verb),
        _pb_bytes(6, icon),
        _pb_bytes(9, summary),
    ]
    if command is not None:
        cmd = _pb_bytes(1, command) + _pb_bytes(2, cwd) + _pb_varint(3, exit_code) + _pb_bytes(4, output)
        render_parts.append(_pb_bytes(10, _pb_bytes(3, cmd)))
    else:
        render_parts.append(_pb_bytes(10, _pb_bytes(1, output)))
    result = _pb_bytes(1, output) + _pb_bytes(3, b"".join(render_parts))
    return _pb_varint(1, 132) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(140, _pb_bytes(2, result))


def _write_db(path, steps):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    try:
        con.execute("create table if not exists steps (idx integer primary key, step_type integer, status integer, step_payload blob)")
        con.executemany("insert or replace into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)", steps)
        con.commit()
    finally:
        con.close()


class _SwarmdHTTPTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.cli_dir = os.path.join(self.root, "antigravity-cli")
        self.state_dir = os.path.join(self.root, "runner-state")
        self.artifacts_dir = os.path.join(self.root, "artifacts")
        self.uploads_dir = os.path.join(self.state_dir, "uploads")
        os.makedirs(os.path.join(self.cli_dir, "conversations"), exist_ok=True)
        os.makedirs(self.uploads_dir, exist_ok=True)

        self._orig = {
            "DIRS": runner.DIRS,
            "STATE": runner.STATE,
            "ARTIFACTS": runner.ARTIFACTS,
            "AUTHORED": runner.AUTHORED,
            "_authored": runner._authored,
            "UPLOADS": runner.UPLOADS,
            "MODELS_CACHE": runner.MODELS_CACHE,
            "ORGANIZE": runner.ORGANIZE,
            "BOARD_SESSIONS": runner.BOARD_SESSIONS,
            "SETTINGS_FILE": runner.SETTINGS_FILE,
            "INSTRUCTIONS_FILE": runner.INSTRUCTIONS_FILE,
            "AGENTIX_INSTRUCTIONS_FILE": runner.AGENTIX_INSTRUCTIONS_FILE,
            "PRINCIPLES_INSTRUCTIONS_FILE": runner.PRINCIPLES_INSTRUCTIONS_FILE,
            "CLAUDE_INSTRUCTIONS_FILE": runner.CLAUDE_INSTRUCTIONS_FILE,
            "CLAUDE_RULES_DIR": runner.CLAUDE_RULES_DIR,
            "CODEX_AGENTS_FILE": runner.CODEX_AGENTS_FILE,
            "CODEX_INSTRUCTIONS_FILE": runner.CODEX_INSTRUCTIONS_FILE,
            "CODEX_RULES_DIR": runner.CODEX_RULES_DIR,
            "RULES_DIR": runner.RULES_DIR,
            "PLUGINS_DIR": runner.PLUGINS_DIR,
            "AGY_CONFIG": runner.AGY_CONFIG,
            "TELEMETRY": runner.TELEMETRY,
            "STORE": runner.STORE,
            "ACP": runner.ACP,
            "VOLC_CONFIG": runner.VOLC_CONFIG,
            "EVENTS": runner.EVENTS,
            "now": runner.now,
        }

        runner.DIRS = {"cli": self.cli_dir}
        runner.STATE = self.state_dir
        runner.ARTIFACTS = self.artifacts_dir
        runner.AUTHORED, runner._authored = os.path.join(self.state_dir, "authored.json"), None
        runner.UPLOADS = self.uploads_dir
        runner.MODELS_CACHE = os.path.join(self.state_dir, "models.json")
        runner.ORGANIZE = os.path.join(self.state_dir, "organize.json")
        runner.BOARD_SESSIONS = os.path.join(self.state_dir, "board.json")
        runner.SETTINGS_FILE = os.path.join(self.cli_dir, "settings.json")
        runner.INSTRUCTIONS_FILE = os.path.join(self.state_dir, "gemini", "AGENTS.md")
        runner.AGENTIX_INSTRUCTIONS_FILE = os.path.join(self.state_dir, "home", "AGENTS.md")
        runner.PRINCIPLES_INSTRUCTIONS_FILE = os.path.join(self.state_dir, "home", "PRINCIPLES.md")
        runner.CLAUDE_INSTRUCTIONS_FILE = os.path.join(self.state_dir, "claude", "CLAUDE.md")
        runner.CLAUDE_RULES_DIR = os.path.join(self.state_dir, "claude", "rules")
        runner.CODEX_AGENTS_FILE = os.path.join(self.state_dir, "codex", "AGENTS.md")
        runner.CODEX_INSTRUCTIONS_FILE = os.path.join(self.state_dir, "codex", "CODEX.md")
        runner.CODEX_RULES_DIR = os.path.join(self.state_dir, "codex", "rules")
        runner.RULES_DIR = os.path.join(self.state_dir, "gemini", "config", "rules")
        runner.PLUGINS_DIR = os.path.join(self.state_dir, "gemini", "config", "plugins")
        runner.AGY_CONFIG = os.path.join(self.state_dir, "gemini", "config", "config.json")
        runner.TELEMETRY = runner.Telemetry(os.path.join(self.state_dir, "telemetry.db"))
        runner.EVENTS = runner.Events()
        runner.STORE = runner.Store()
        runner.VOLC_CONFIG = os.path.join(self.state_dir, "volcengine.json")

        self.acp_calls = []
        self.acp_notifies = []
        fake_acp = runner.Acp(runner.STORE.on_notify, runner.STORE.on_request)
        fake_acp.caps = {"image": True, "audio": False, "embeddedContext": True}
        fake_acp.ready.set()

        def fake_call(method, params, timeout=600, ready=True):
            self.acp_calls.append((method, params))
            if method == "session/load":
                return {}
            return {"stopReason": "end_turn"}

        def fake_notify(method, params):
            self.acp_notifies.append((method, params))

        fake_acp.call = fake_call
        fake_acp.notify = fake_notify
        pool = runner.AcpPool(runner.STORE.on_notify, runner.STORE.on_request)
        pool.get = lambda folder, adopted=False, account=None: fake_acp
        pool.procs = lambda: [fake_acp]
        self.fake_acp = fake_acp
        runner.ACP = pool

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), runner.Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        for k, v in self._orig.items():
            setattr(runner, k, v)
        self.tmp.cleanup()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            hdrs = dict(headers or {})
            if body is not None and isinstance(body, (dict, list)):
                body = json.dumps(body).encode("utf-8")
                hdrs.setdefault("Content-Type", "application/json")
            conn.request(method, path, body=body, headers=hdrs)
            resp = conn.getresponse()
            data = resp.read()
            return resp.status, dict(resp.getheaders()), data
        finally:
            conn.close()

    def test_workers_share_their_coordinators_agy_process(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root, True)
        a, b, c = (os.path.join(root, n) for n in ("a", "b", "c"))
        for d in (a, b, c):
            os.makedirs(d)
        coord = runner.STORE.get("coord-1", "cli")
        coord.cwd = a
        worker = runner.STORE.get("worker-1", "cli")
        worker.meta["parent"] = "coord-1"
        worker.meta["cwd"] = "/home/x/.gemini/antigravity-cli/worktrees/coord-1/swarm-w1-a"
        other = runner.STORE.get("chat-2", "cli")
        other.cwd = b
        self.assertEqual(runner.STORE.acp_folder("worker-1"), a)
        self.assertEqual(runner.STORE.acp_folder("chat-2"), b)
        self.assertEqual(runner.STORE.acp_folder(None, c), c)
        self.assertEqual(runner.STORE.acp_folder("unknown"), runner.HOME)

    def test_image_meta_reads_size_and_orientation(self):
        png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + struct.pack(">II", 640, 480) + b"\x08\x02\x00\x00\x00"
        meta = runner.image_meta(png)
        self.assertEqual((meta["w"], meta["h"]), (640, 480))
        self.assertEqual(len(meta["key"]), 24)
        exif = b"Exif\0\0II*\0" + struct.pack("<IH", 8, 1) + struct.pack("<HHIHH", 0x0112, 3, 1, 6, 0) + b"\0" * 4
        jpeg = (b"\xff\xd8\xff\xe1" + struct.pack(">H", len(exif) + 2) + exif +
                b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, 300, 400, 3) + b"\0" * 3 + b"\xff\xd9")
        self.assertEqual(runner.image_size(jpeg), (300, 400))
        self.assertIsNone(runner.image_size(b"not an image"))

    def test_local_file_reads_text_by_path(self):
        path = os.path.join(self.tmp.name, "rules dir", "style.md")
        os.makedirs(os.path.dirname(path))
        with open(path, "w") as f:
            f.write("one\ntwo\n")
        status, _, data = self.request("GET", "/v1/file?path=" + quote(path))
        self.assertEqual(status, 200)
        body = json.loads(data)
        self.assertEqual(body["text"], "one\ntwo\n")
        self.assertEqual(body["name"], "style.md")
        self.assertFalse(body["truncated"])
        status, _, data = self.request("GET", "/v1/file?path=" + quote("file://" + quote(path)))
        self.assertEqual(json.loads(data)["text"], "one\ntwo\n")
        status, _, _ = self.request("GET", "/v1/file?path=" + quote(path + ".missing"))
        self.assertEqual(status, 404)
        with open(path, "wb") as f:
            f.write(b"\x00\x01binary")
        status, _, data = self.request("GET", "/v1/file?path=" + quote(path))
        self.assertEqual(status, 200)
        body = json.loads(data)
        self.assertTrue(body["binary"])
        self.assertEqual(body["text"], "")
        self.assertEqual(body["size"], 8)
        png = os.path.join(self.tmp.name, "draft.png")
        with open(png, "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n\x00\x00")
        body = json.loads(self.request("GET", "/v1/file?path=" + quote(png))[2])
        self.assertEqual(body["mime"], "image/png")
        status, headers, data = self.request("GET", "/v1/fs" + quote(png))
        self.assertEqual(headers.get("Content-Type"), "image/png")
        self.assertTrue(data.startswith(b"\x89PNG"))

    def test_fs_serves_files_by_path(self):
        site = os.path.join(self.tmp.name, "my site")
        os.makedirs(os.path.join(site, "js"))
        with open(os.path.join(site, "index.html"), "w") as f:
            f.write("<script src='js/app.js'></script>")
        with open(os.path.join(site, "js", "app.js"), "w") as f:
            f.write("fetch('http://localhost:8000/api')")
        base = "/v1/fs" + quote(site)
        status, headers, data = self.request("GET", base + "/index.html")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("Content-Type"))
        self.assertEqual(headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(headers.get("Content-Security-Policy"), "sandbox")
        self.assertEqual(headers.get("Content-Disposition"), "attachment")
        self.assertIn(b"js/app.js", data)
        with open(os.path.join(site, "fig.svg"), "w") as f:
            f.write("<svg xmlns='http://www.w3.org/2000/svg'/>")
        status, headers, _ = self.request("GET", base + "/fig.svg")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(headers.get("Content-Security-Policy"), "sandbox")
        self.assertEqual(headers.get("Content-Disposition"), "attachment")
        status, headers, data = self.request("GET", base + "/js/app.js")
        self.assertEqual(status, 200)
        self.assertIn("javascript", headers.get("Content-Type"))
        status, headers, _ = self.request("GET", base)
        self.assertEqual(status, 301)
        self.assertEqual(headers.get("Location"), base + "/")
        status, _, data = self.request("GET", base + "/")
        self.assertEqual(status, 200)
        self.assertIn(b"js/app.js", data)
        status, _, _ = self.request("GET", base + "/missing.html")
        self.assertEqual(status, 404)

    def test_instructions_round_trip(self):
        status, _, data = self.request("GET", "/v1/instructions")
        self.assertEqual(status, 200)
        parsed = json.loads(data)
        by_key = {it["key"]: it for it in parsed["list"]}
        self.assertTrue({"agentix", "gemini", "claude", "codex"}.issubset(by_key))
        self.assertEqual(by_key["gemini"]["text"], "")

        status, _, data = self.request("POST", "/v1/instructions", {"text": "Reply in Chinese.\r\nBe brief."})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["text"], "Reply in Chinese.\nBe brief.")
        with open(runner.INSTRUCTIONS_FILE) as f:
            self.assertEqual(f.read(), "Reply in Chinese.\nBe brief.")

        # Target-scoped read/write for agentix and claude (query param and body target).
        status, _, data = self.request("POST", "/v1/instructions?target=agentix", {"text": "Shared cloud manual.\r\n"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["target"], "agentix")
        with open(runner.AGENTIX_INSTRUCTIONS_FILE) as f:
            self.assertEqual(f.read(), "Shared cloud manual.\n")

        status, _, data = self.request("POST", "/v1/instructions", {"target": "claude", "text": "Use wt open."})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["target"], "claude")
        with open(runner.CLAUDE_INSTRUCTIONS_FILE) as f:
            self.assertEqual(f.read(), "Use wt open.")

        status, _, data = self.request("POST", "/v1/instructions", {"target": "codex", "text": "Use progress."})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["target"], "codex")
        with open(runner.CODEX_INSTRUCTIONS_FILE) as f:
            self.assertEqual(f.read(), "Use progress.")

        # Default GET returns all four targets under `list`.
        all_res = {it["key"]: it for it in json.loads(self.request("GET", "/v1/instructions")[2])["list"]}
        self.assertEqual(all_res["agentix"]["text"], "Shared cloud manual.\n")
        self.assertEqual(all_res["gemini"]["text"], "Reply in Chinese.\nBe brief.")
        self.assertEqual(all_res["claude"]["text"], "Use wt open.")
        self.assertEqual(all_res["codex"]["text"], "Use progress.")
        self.assertEqual(json.loads(self.request("GET", "/v1/instructions?target=agentix")[2])["text"], "Shared cloud manual.\n")
        self.assertEqual(json.loads(self.request("GET", "/v1/instructions?target=claude")[2])["text"], "Use wt open.")
        self.assertEqual(json.loads(self.request("GET", "/v1/instructions?target=codex")[2])["text"], "Use progress.")

        # Unknown target -> 400.
        self.assertEqual(self.request("GET", "/v1/instructions?target=bogus")[0], 400)
        self.assertEqual(self.request("POST", "/v1/instructions?target=bogus", {"text": "x"})[0], 400)

        status, _, _ = self.request("POST", "/v1/instructions", {"text": "x" * (runner.INSTRUCTIONS_MAX + 1)})
        self.assertEqual(status, 400)
        status, _, data = self.request("POST", "/v1/instructions", {"text": "  \n"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["text"], "")
        self.assertFalse(os.path.exists(runner.INSTRUCTIONS_FILE))
        # Clearing gemini leaves agentix, claude and codex untouched.
        self.assertTrue(os.path.exists(runner.AGENTIX_INSTRUCTIONS_FILE))
        self.assertTrue(os.path.exists(runner.CLAUDE_INSTRUCTIONS_FILE))
        self.assertTrue(os.path.exists(runner.CODEX_INSTRUCTIONS_FILE))

    def test_ground_truth_rules_dedupe_edit_create_delete(self):
        # Set up realistic dual-engine mounts:
        # 1. ~/AGENTS.md <- ~/CLAUDE.md (claude) + enabled acme-agentix/rules/AGENTS.md (gemini)
        # 2. ~/PRINCIPLES.md <- ~/.claude/rules/principles.md (claude) + enabled acme-agentix/rules/PRINCIPLES.md (gemini)
        # 3. ~/.gemini/AGENTS.md (gemini only)
        # 4. ~/.claude/CLAUDE.md (claude only)
        # 5. Enabled plugin bundled rule (gemini only, read-only) + disabled plugin rule (must NOT appear)
        # 6. Custom ~/.gemini/config/rules/custom.md (gemini only) + ~/.claude/rules/claude-only.md (claude only)
        home_dir = os.path.dirname(runner.AGENTIX_INSTRUCTIONS_FILE)
        os.makedirs(home_dir, exist_ok=True)
        os.makedirs(os.path.dirname(runner.INSTRUCTIONS_FILE), exist_ok=True)
        os.makedirs(os.path.dirname(runner.CLAUDE_INSTRUCTIONS_FILE), exist_ok=True)
        os.makedirs(runner.RULES_DIR, exist_ok=True)
        os.makedirs(runner.CLAUDE_RULES_DIR, exist_ok=True)

        with open(runner.AGENTIX_INSTRUCTIONS_FILE, "w") as f:
            f.write("# Agentix\n")
        os.symlink("AGENTS.md", os.path.join(home_dir, "CLAUDE.md"))

        with open(runner.PRINCIPLES_INSTRUCTIONS_FILE, "w") as f:
            f.write("---\ntrigger: always_on\n---\n\n# Principles\n")
        os.symlink(os.path.realpath(runner.PRINCIPLES_INSTRUCTIONS_FILE), os.path.join(runner.CLAUDE_RULES_DIR, "principles.md"))

        with open(runner.INSTRUCTIONS_FILE, "w") as f:
            f.write("# Gemini Style\n")
        with open(runner.CLAUDE_INSTRUCTIONS_FILE, "w") as f:
            f.write("# Claude Notes\n")

        # Enabled acme-agentix plugin with symlinks + bundled read-only rule in another enabled plugin + disabled plugin.
        ag_rules = os.path.join(runner.PLUGINS_DIR, "acme-agentix", "rules")
        os.makedirs(ag_rules, exist_ok=True)
        with open(os.path.join(runner.PLUGINS_DIR, "acme-agentix", "plugin.json"), "w") as f:
            f.write('{"name":"acme-agentix","version":"2.4.19"}')
        os.symlink(os.path.realpath(runner.AGENTIX_INSTRUCTIONS_FILE), os.path.join(ag_rules, "AGENTS.md"))
        os.symlink(os.path.realpath(runner.PRINCIPLES_INSTRUCTIONS_FILE), os.path.join(ag_rules, "PRINCIPLES.md"))

        en_rules = os.path.join(runner.PLUGINS_DIR, "extra-plug", "rules")
        os.makedirs(en_rules, exist_ok=True)
        with open(os.path.join(runner.PLUGINS_DIR, "extra-plug", "plugin.json"), "w") as f:
            f.write('{"name":"extra-plug","version":"1.0.0"}')
        with open(os.path.join(en_rules, "guide.md"), "w") as f:
            f.write("---\ntrigger: always_on\n---\n\n# Extra Plugin Guide\n")

        dis_rules = os.path.join(runner.PLUGINS_DIR, "off-plug", "rules")
        os.makedirs(dis_rules, exist_ok=True)
        with open(os.path.join(runner.PLUGINS_DIR, "off-plug", "plugin.json"), "w") as f:
            f.write('{"name":"off-plug","version":"1.0.0"}')
        with open(os.path.join(dis_rules, "hidden.md"), "w") as f:
            f.write("---\ntrigger: always_on\n---\n\n# Should Not Load\n")

        os.makedirs(os.path.dirname(runner.AGY_CONFIG), exist_ok=True)
        with open(runner.AGY_CONFIG, "w") as f:
            json.dump({"plugins": {"acme-agentix": {"enabled": True}, "extra-plug": {"enabled": True}, "off-plug": {"enabled": False}}}, f)

        with open(os.path.join(runner.RULES_DIR, "custom.md"), "w") as f:
            f.write("---\ntrigger: always_on\n---\n\n# Custom Gemini Rule\n")
        with open(os.path.join(runner.CLAUDE_RULES_DIR, "claude-only.md"), "w") as f:
            f.write("# Claude Only Rule\n")

        status, _, data = self.request("GET", "/v1/instructions")
        self.assertEqual(status, 200)
        res = json.loads(data)
        by_key = {it["key"]: it for it in res["list"]}

        # Symlinks collapsed via realpath dedupe; disabled plugin omitted.
        self.assertEqual(set(by_key.keys()), {
            "agentix", "principles", "gemini", "claude", "codex",
            "rule:custom.md", "claude-rule:claude-only.md", "plugin-rule:extra-plug/rules/guide.md",
        })
        self.assertEqual(by_key["codex"]["engines"], ["codex"])
        self.assertEqual(by_key["codex"]["title"], "CODEX.md")
        self.assertIsNone(by_key["codex"]["max"])
        self.assertEqual(by_key["agentix"]["engines"], ["claude", "gemini"])
        self.assertEqual(by_key["agentix"]["title"], "AGENTS.md")
        self.assertEqual(by_key["gemini"]["title"], ".gemini/AGENTS.md")
        self.assertEqual(by_key["principles"]["engines"], ["claude", "gemini"])
        self.assertEqual(by_key["principles"]["title"], "PRINCIPLES.md")
        self.assertEqual(by_key["principles"]["max"], runner.INSTRUCTIONS_MAX)
        self.assertTrue(by_key["principles"]["editable"])
        self.assertFalse(by_key["principles"]["deletable"])
        self.assertEqual(by_key["claude"]["engines"], ["claude"])
        self.assertEqual(by_key["claude"]["title"], "CLAUDE.md")
        self.assertIsNone(by_key["claude"]["max"])
        self.assertEqual(by_key["claude-rule:claude-only.md"]["engines"], ["claude"])
        self.assertIsNone(by_key["claude-rule:claude-only.md"]["max"])
        self.assertEqual(by_key["plugin-rule:extra-plug/rules/guide.md"]["title"], "guide.md")
        self.assertFalse(by_key["plugin-rule:extra-plug/rules/guide.md"]["editable"])

        # Editing principles writes through to ~/PRINCIPLES.md.
        status, _, data = self.request("POST", "/v1/instructions?target=principles", {"text": "---\ntrigger: always_on\n---\n\n# Updated Principles\n"})
        self.assertEqual(status, 200)
        self.assertIn("Updated Principles", json.loads(data)["text"])
        with open(runner.PRINCIPLES_INSTRUCTIONS_FILE) as f:
            self.assertIn("Updated Principles", f.read())

        # Read-only plugin rule refuses writes.
        status, _, _ = self.request("POST", "/v1/instructions?target=plugin-rule:extra-plug/rules/guide.md", {"text": "hack"})
        self.assertEqual(status, 400)

        # Creating a dual-engine custom rule mounts it into both Gemini rules and Claude rules symlink.
        status, _, data = self.request("POST", "/v1/instructions", {"action": "create", "name": "shared-note", "engines": ["claude", "gemini"]})
        self.assertEqual(status, 200)
        created = json.loads(data)
        self.assertEqual(created["item"]["key"], "rule:shared-note.md")
        self.assertEqual(created["item"]["engines"], ["claude", "gemini"])
        self.assertTrue(os.path.islink(os.path.join(runner.CLAUDE_RULES_DIR, "shared-note.md")))

        # Deleting the dual-engine custom rule trashes the file and unlinks the Claude symlink.
        status, _, data = self.request("DELETE", "/v1/instructions?target=rule:shared-note.md")
        self.assertEqual(status, 200)
        self.assertFalse(os.path.exists(os.path.join(runner.RULES_DIR, "shared-note.md")))
        self.assertFalse(os.path.lexists(os.path.join(runner.CLAUDE_RULES_DIR, "shared-note.md")))

        # Core rules cannot be deleted.
        status, _, _ = self.request("DELETE", "/v1/instructions?target=principles")
        self.assertEqual(status, 400)

    def test_rules(self):
        # The board's settings tool reads and writes Antigravity rules through these (rule:<name> keys).
        self.assertEqual(runner.rules()["rules"], [])
        os.makedirs(runner.RULES_DIR)
        with open(os.path.join(runner.RULES_DIR, "coordinator.md"), "w") as f:
            f.write("---\ntrigger: always_on\ndescription: swarm\n---\n# Coordinator\nBe brief.\n")
        with open(os.path.join(runner.RULES_DIR, "plain.md"), "w") as f:
            f.write("No frontmatter.\n")
        with open(os.path.join(runner.RULES_DIR, "notes.txt"), "w") as f:
            f.write("ignored")
        listed = runner.rules()["rules"]
        self.assertEqual([(r["name"], r["trigger"]) for r in listed], [("coordinator.md", "always_on"), ("plain.md", "")])

        self.assertEqual(runner.rule("coordinator.md")["body"], "# Coordinator\nBe brief.\n")
        # Editing the body keeps the frontmatter, other keys included.
        runner.write_rule("coordinator.md", {"body": "Be briefer.\r\n"})
        with open(os.path.join(runner.RULES_DIR, "coordinator.md")) as f:
            self.assertEqual(f.read(), "---\ntrigger: always_on\ndescription: swarm\n---\n\nBe briefer.\n")
        # Turning the trigger off removes only that key; on a file without frontmatter it adds one.
        runner.write_rule("coordinator.md", {"trigger": ""})
        with open(os.path.join(runner.RULES_DIR, "coordinator.md")) as f:
            self.assertEqual(f.read(), "---\ndescription: swarm\n---\n\nBe briefer.\n")
        got = runner.write_rule("plain.md", {"trigger": "always_on"})
        self.assertEqual((got["trigger"], got["body"]), ("always_on", "No frontmatter.\n"))
        runner.write_rule("plain.md", {"trigger": ""})
        with open(os.path.join(runner.RULES_DIR, "plain.md")) as f:
            self.assertEqual(f.read(), "No frontmatter.\n")

        # Create: always on by default, refused when the name is taken; updating a missing file is not found.
        self.assertEqual(runner.write_rule("style", {"create": True, "body": "Hi"})["name"], "style.md")
        with open(os.path.join(runner.RULES_DIR, "style.md")) as f:
            self.assertEqual(f.read(), "---\ntrigger: always_on\n---\n\nHi")
        self.assertRaises(ValueError, runner.write_rule, "style.md", {"create": True})
        self.assertRaises(KeyError, runner.write_rule, "missing.md", {"body": "x"})
        self.assertRaises(ValueError, runner.write_rule, "../escape.md", {"create": True})
        self.assertRaises(ValueError, runner.write_rule, "big.md", {"create": True, "body": "x" * runner.INSTRUCTIONS_MAX})

        # Delete into the runner's own folder.
        self.assertEqual([r["name"] for r in runner.delete_rule("style.md")["rules"]], ["coordinator.md", "plain.md"])
        trashed = os.listdir(os.path.join(runner.STATE, "deleted-rules"))
        self.assertEqual(len(trashed), 1)
        self.assertTrue(trashed[0].endswith("-style.md"))
        self.assertRaises(KeyError, runner.delete_rule, "voice.md")

    def _create_cli_session(self, sid, steps):
        db_path = os.path.join(self.cli_dir, "conversations", sid + ".db")
        _write_db(db_path, steps)
        return runner.STORE.get(sid, "cli")


class OpenFilesTest(unittest.TestCase):
    def test_the_runner_lifts_a_launchd_sized_limit_on_open_files(self):
        # 256 open files (launchd's default on a Mac) ran out on 2026-12-03 and the board took new agents for strangers.
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        self.addCleanup(resource.setrlimit, resource.RLIMIT_NOFILE, (soft, hard))
        resource.setrlimit(resource.RLIMIT_NOFILE, (256, hard))
        runner.raise_open_files()
        lifted = resource.getrlimit(resource.RLIMIT_NOFILE)[0]
        self.assertGreaterEqual(lifted, min(hard, 10240) if hard != resource.RLIM_INFINITY else 10240)


class BoardAgentShapesTest(unittest.TestCase):
    def test_woken_input_strips_injected_instruction_blocks(self):
        first = runner.board_input({"id": "s0", "kind": "user", "text": "do it\n\n<agentix-instructions>\nYou are lead\n</agentix-instructions>"})
        self.assertEqual(first, [{"id": "s0", "kind": "user", "text": "do it"}])
        hooked = runner.board_input({"id": "s0", "kind": "user", "text": "do it\n\n<mcp-instructions>\n## agentix\nYou are lead\n</mcp-instructions>"})
        self.assertEqual(hooked, [{"id": "s0", "kind": "user", "text": "do it"}])
        plain = {"id": "s1", "kind": "user", "text": "hello"}
        self.assertIs(runner.board_input(plain)[0], plain)

    def test_runner_notice_opens_its_own_turn(self):
        # app-bugs#45: after agy restarted, the runner's "set your schedules again" notice woke the agent, which
        # answered NO_REPLY. As a note it joined the turn of Ada's question, and the app hid that turn's reply.
        notice = runner.RUNNER_NOTE + "agy 在 16:46 重启，你设的定时任务都停了。请现在用 schedule 把下面这些重新设上：\n- schedule {}"
        [item] = runner.board_input({"id": "s3054", "kind": "user", "text": notice, "ts": 5, "ord": 16})
        self.assertEqual((item["kind"], item["sender"]), ("inbox", "agentix"))
        self.assertTrue(item["text"].startswith("agy 在 16:46 重启"))

    MD_WAKE = ("New posts for you on the board, bigrepo. Answer on the board with the post tool; your final message goes to Ada, not to the board.\n\n"
               "## bigrepo#1384 高难环境终局 603 题\nFrom hard-env-15-accept to bigrepo, 2026-11-30 09:26\n\n"
               "清零\n\n## 细节\n- a: b\n\n"
               "## dx-km#3\nFrom dx-km-watch, 2026-11-30 09:27\n\n@bigrepo ok\n\n"
               "More posts came than fit here: read their channels for the rest.")

    def test_markdown_wake_becomes_messages_from_the_senders(self):
        items = runner.board_input({"id": "s9", "kind": "user", "text": self.MD_WAKE, "ts": 5, "ord": 16})
        self.assertEqual([(i["id"], i["sender"], i["seq"], i.get("title"), i["text"]) for i in items],
                         [("s9", "hard-env-15-accept", 1384, "高难环境终局 603 题", "清零\n\n## 细节\n- a: b"),
                          ("s9p1", "dx-km-watch", 3, None, "@bigrepo ok")])
        read = ("# login-timeout\n\nAll 2 posts.\n\n## #1 排查\nFrom lead to parser, 2026-11-30 16:06\n\nFind it.\n\n"
                "## #2 根因\nFrom parser to lead, 2026-11-30 16:08\n\nPool is 4.\n\nMore posts follow: read again with since=2.")
        shown = runner.claude_tool("mcp__agentix__read", {}, 3, read)
        self.assertEqual([(p["seq"], p["agent"], p["title"], p["text"]) for p in shown["posts"]],
                         [(1, "lead", "排查", "Find it."), (2, "parser", "根因", "Pool is 4.")])
        spawned = runner.claude_tool("mcp__agentix__spawn", {"id": "parser", "brief": "b"}, 3,
                                     "The id parser was taken, so its id is parser-2. Started parser-2 on mac:~/w with claude-code/opus. Its brief is x#1. It is working on it now.")
        self.assertEqual(spawned["member"], "parser-2")

    def test_wake_posts_say_what_started_the_turn(self):
        text = ("New posts for you on the board, lead. Answer on the board with the post tool; your final message goes to Ada, not to the board.\n\n"
                "## #6 检查 build 353\nFrom lead to lead, 2026-12-02 09:00\n\nlook at the review\n\n"
                "## jobs#9 tester 的回合失败\nFrom agentix to lead, 2026-12-02 09:31\n\ntester's turn failed and what it was given was not resent: timeout\n\n"
                "## jobs#10 done\nFrom tester to lead, tester, 2026-12-02 09:32\n\nok\n\n"
                "## app-bugs#3 App bug：输入框\nFrom agentix to lead, 2026-12-02 09:40\n\n输入框下沉\n\n"
                "## jobs#11 note\nFrom agentix to lead, 2026-12-02 09:41\n\nsomething else")
        items = runner.board_input({"id": "s2", "kind": "user", "text": text, "ts": 5, "ord": 8})
        self.assertEqual([(i["sender"], i.get("channel"), i.get("source"), i.get("about")) for i in items],
                         [("lead", None, "wake", None), ("agentix", "jobs", None, None), ("tester", "jobs", None, None),
                          ("agentix", "app-bugs", None, None), ("agentix", "jobs", None, None)])

    def test_cited_board_posts_parse_cleanly_including_nested_tags_and_cite_only_body(self):
        wake = (
            "New posts for you on the board, worker. [Forwarded from Ada] ...\n\n"
            "## cite-test#1 做 cite\n"
            "From lead to worker, 2026-12-12 14:44\n"
            '<cited from="ada" ref="lead#678" lines="3">\n'
            "引用我发的话，就让他自己往里面填内容就好了。\n"
            "即使里面提到 </cited> 或 ## #99 也不该截断\n"
            "From fake to worker, 2026-12-12 00:00\n"
            "</cited>\n\n"
            "先改 swarmd 再改前端。\n\n"
            "## cite-test#2 纯转发\n"
            "From lead to worker, 2026-12-12 14:45\n"
            '<cited from="ada" lines="1">\n'
            "直接开始写代码吧\n"
            "</cited>\n\n"
            "## cite-test#3 内部跟进\n"
            "From monitor to worker, 2026-12-12 14:46\n\n"
            "进度如何？"
        )
        items = runner.board_input({"id": "s10", "kind": "user", "text": wake, "ts": 100, "ord": 40, "by": "board"})
        self.assertEqual(len(items), 3)
        self.assertEqual(items[0]["sender"], "lead")
        self.assertEqual(items[0]["cite_ref"], "lead#678")
        self.assertIn("即使里面提到 </cited> 或 ## #99 也不该截断", items[0]["cite"])
        self.assertIn("From fake to worker, 2026-12-12 00:00", items[0]["cite"])
        self.assertEqual(items[0]["text"], "先改 swarmd 再改前端。")
        self.assertIsNone(items[0].get("brief"))
        # Pure cite-only post kept with empty text
        self.assertEqual(items[1]["cite"], "直接开始写代码吧")
        self.assertEqual(items[1]["text"], "")
        # Un-cited internal post has no cite
        self.assertIsNone(items[2].get("cite"))
        self.assertEqual(items[2]["text"], "进度如何？")
        # Pagination visibility: cited inbox items count as visible, un-cited internal inbox does not
        self.assertTrue(runner.is_visible_page_item(items[0]))
        self.assertTrue(runner.is_visible_page_item(items[1]))
        self.assertFalse(runner.is_visible_page_item(items[2]))
        self.assertFalse(runner._is_internal_inbox(items[0]))
        self.assertTrue(runner._is_internal_inbox(items[2]))

    def test_board_tools_are_drawn_as_the_swarm_tools(self):
        spawn = runner.claude_tool("mcp__agentix__spawn", {"id": "parser", "brief": "parse it"}, 3,
                                   "The id parser was taken, so its id is parser-2. Started parser-2 on cloud:~/w with claude-code/opus.")
        self.assertEqual((spawn["name"], spawn["member"], spawn["post"], spawn["done"]), ("swarm", "parser-2", "parse it", "Start @parser-2"))
        post = runner.claude_tool("mcp__agentix__post", {"text": "@lead done"}, 3, "Posted #9.")
        self.assertEqual((post["name"], post["post"], post["done"]), ("post_message", "@lead done", "Post to @lead done"))
        # A post's title and a spawned agent's brief title are the one line the app shows.
        titled = runner.claude_tool("mcp__agentix__post", {"title": "解析完成", "text": "@lead done, see a.txt"}, 3, "Posted #10.")
        self.assertEqual((titled["title"], titled["done"]), ("解析完成", "Post to @lead 解析完成"))
        spawned = runner.claude_tool("mcp__agentix__spawn", {"id": "lexer", "brief_title": "切分词法", "brief": "lex it"}, 3,
                                     "Started lexer on cloud:~/w with claude-code/opus.")
        self.assertEqual((spawned["member"], spawned["title"], spawned["post"]), ("lexer", "切分词法", "lex it"))
        read = runner.claude_tool("mcp__agentix__read", {}, 3, self.MD_WAKE)
        self.assertEqual((read["name"], [(p["seq"], p["agent"]) for p in read["posts"]]),
                         ("read_board", [(1384, "hard-env-15-accept"), (3, "dx-km-watch")]))
        self.assertEqual(runner.board_call("call_mcp_tool", {"ServerName": "agentix_4a8bc82f", "ToolName": "agents", "Arguments": "{}"})[1], "swarm")
        self.assertIsNone(runner.board_call("mcp__things__things_overview", {}))
        seen = runner.claude_tool("mcp__agentix__read_conversation", {"agent": "parser"}, 3, "")
        self.assertEqual(seen["done"], "Read conversation @parser")

    def test_a_call_claude_code_refused_says_why(self):
        wrong = runner.claude_tool("mcp__claude_ai_fleet__progress_step", {"step": "ime"}, 7,
                                   "<tool_use_error>Error: No such tool available: mcp__claude_ai_fleet__progress_step</tool_use_error>")
        self.assertEqual((wrong["status"], wrong["detail"]), ("failed", "no such tool"))

    def test_a_claude_tool_call_is_found_in_its_transcript(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(runner, "CLAUDE_PROJECTS", d):
            os.makedirs(os.path.join(d, "-x"))
            with open(os.path.join(d, "-x", "11111111-2222-3333-4444-555555555555.jsonl"), "w") as f:
                f.write('{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_abc"}]}}\n')
            self.assertEqual(runner.claude_session_of("toolu_abc"), "11111111-2222-3333-4444-555555555555")
            self.assertIsNone(runner.claude_session_of("toolu_other"))
            # A conversation the scan has not taken in yet is still named by its transcript.
            store = runner.Store.__new__(runner.Store)
            store.sessions, store.board, store.claude = {}, {}, {}
            self.assertEqual(store.whose(tool_use_id="toolu_abc"),
                             {"session_id": "11111111-2222-3333-4444-555555555555", "engine": "claude-code", "agent": None})
            self.assertEqual(store.whose(tool_use_id="toolu_other"), {})

    def test_a_conversation_its_agent_moved_away_from_is_not_that_agent(self):
        # app-bugs#155: after a move to another engine, the old conversation's calls must not claim the agent.
        store = runner.Store.__new__(runner.Store)
        old = runner.Session("old-agy", "cli")
        store.sessions, store.claude = {"old-agy": old}, {}
        store.board, store.board_names = {"old-agy": "mover"}, {"mover": "new-claude"}
        store.agy_account_of = lambda sid: "antigravity"
        self.assertIsNone(store.whose(conversation_id="old-agy")["agent"])
        # A stale legacy URL entry in board.json must not be returned as an agent.
        store.board["legacy-url-sid"] = "https://board.example/legacy"
        store.sessions["legacy-url-sid"] = runner.Session("legacy-url-sid", "cli")
        self.assertIsNone(store.whose(conversation_id="legacy-url-sid")["agent"])
        # A brand-new session recorded by mark_board before board_directory still resolves its agent.
        store.board["brand-new-sid"] = "fresh-worker"
        store.sessions["brand-new-sid"] = runner.Session("brand-new-sid", "cli")
        self.assertEqual(store.whose(conversation_id="brand-new-sid")["agent"], "fresh-worker")
        store.board_names = {"mover": "old-agy"}
        self.assertEqual(store.whose(conversation_id="old-agy")["agent"], "mover")

    def test_mark_board_preserves_look_carry_on_next_board_directory(self):
        with tempfile.TemporaryDirectory() as td, \
             mock.patch.object(runner, "BOARD_SESSIONS", os.path.join(td, "board.json")), \
             mock.patch.object(runner, "ORGANIZE", os.path.join(td, "organize.json")), \
             mock.patch.object(runner.r2state, "save_org"):
            with open(os.path.join(td, "board.json"), "w") as f:
                json.dump({"agents": {"stale-sid": "https://board.example/legacy"}, "names": {}}, f)
            store = runner.Store()
            self.assertNotIn("stale-sid", store.board)
            store.org["sessions"]["s-old"] = {"shape": "star", "color": "teal"}
            store.sessions["s-old"] = runner.Session("s-old", "cli")
            store.board_directory({"agents": {"worker": {"session": "s-old"}, "remote": {"session": "elsewhere"}}})
            self.assertEqual(store.board["s-old"], "worker")
            self.assertNotIn("elsewhere", store.board)
            store.mark_board("s-new", "worker")
            store.board_directory({"agents": {"worker": {"session": "s-new"}}})
            self.assertEqual(store.org["sessions"].get("s-new"), {"shape": "star", "color": "teal"})

    def test_a_model_of_the_other_engine_is_refused(self):
        agy = runner.Session("agy-1", "cli")
        claude = runner.ClaudeSession("claude-1", "/tmp", account="claude-code", model="opus")
        with mock.patch.object(runner, "ACP") as acp:
            with self.assertRaises(ValueError):
                runner.STORE.set_model(agy, "opus", engine="claude-code")
            with self.assertRaises(ValueError):
                runner.STORE.set_model(claude, "gemini-4-neon-medium", engine="antigravity-2")
            acp.call.assert_not_called()
        self.assertEqual(claude.model, "opus")

    def test_a_board_call_shows_the_arguments_the_agent_gave(self):
        self.assertEqual(runner.board_args("mcp_agentix_b9e40f5a_agents", {"channel": "/", "toolSummary": "x"}), ("agents", {"channel": "/"}))
        self.assertEqual(runner.board_args("call_mcp_tool", {"ServerName": "agentix_1", "ToolName": "agents", "Arguments": '{"channel": "/"}'}),
                         ("agents", {"channel": "/"}))
        seen = runner.claude_tool("mcp__agentix__agents", {"channel": "/"}, 3, "agents: {}")
        self.assertEqual((seen["name"], json.loads(seen["args"])), ("swarm", {"channel": "/"}))

    def test_an_at_name_of_a_group_member_links_to_its_conversation(self):
        with mock.patch.object(runner.STORE, "board_names", {"parser": "c-1"}):
            text = runner.board_links("@parser is done, @nobody is not; see [parser](conversation://parser), a@parser, `@parser`")
        self.assertEqual(text, "[parser](conversation://c-1) is done, @nobody is not; see [parser](conversation://c-1), a@parser, `@parser`")

    def test_any_agent_named_with_an_at_links_under_its_display_name(self):
        with mock.patch.object(runner.STORE, "board_names", {}), mock.patch.object(runner.STORE, "board_labels", {}), \
                mock.patch.object(runner.STORE, "board", {}), mock.patch.object(runner, "_atomic_write_json"):
            runner.STORE.board_directory({"agents": {"kenil": {"session": "c-9", "label": "Infra"}, "rukut": {"session": "c-3"}}})
            text = runner.board_links("ask @kenil and @rukut")
        self.assertEqual(text, "ask [Infra](conversation://c-9) and [rukut](conversation://c-3)")

    def test_a_notification_names_agents_by_their_names(self):
        with mock.patch.object(runner.STORE, "board_names", {"kenil": "c-9"}), mock.patch.object(runner.STORE, "board_labels", {"kenil": "Infra"}):
            self.assertEqual(runner.clean_notification_text("ask @kenil, also `@kenil`, not `@types/node` or `ask @kenil`"), "ask Infra, also Infra, not @types/node or ask @kenil")

    def test_an_agent_written_as_code_stays_literal(self):
        with mock.patch.object(runner.STORE, "board_names", {"bigrepo": "c-7"}), mock.patch.object(runner.STORE, "board_labels", {}):
            text = runner.board_links("回帖 @bigrepo，`@bigrepo` 和 `ask @bigrepo` 不动\n```\n@bigrepo\n```")
        self.assertEqual(text, "回帖 [bigrepo](conversation://c-7)，`@bigrepo` 和 `ask @bigrepo` 不动\n```\n@bigrepo\n```")

    def test_an_at_id_right_after_chinese_names_its_agent(self):
        """Chinese runs straight into a mention; a word character before an @id is ASCII, never 了 (app-bugs#114)."""
        names = {"channel-user-design": "c-5", "c": "c-1", "2fa": "c-2"}
        with mock.patch.object(runner.STORE, "board_names", names), mock.patch.object(runner.STORE, "board_labels", {}):
            text = runner.board_links("已经开了@channel-user-design（用 Claude），也问了@c 和 @2fa，x@c 不动")
        self.assertEqual(text, "已经开了[channel-user-design](conversation://c-5)（用 Claude），"
                               "也问了[c](conversation://c-1) 和 [2fa](conversation://c-2)，x@c 不动")


class MentionsInTranscriptTest(_SwarmdHTTPTestBase):
    def test_a_reply_keeps_the_at_id_the_agent_wrote(self):
        """app-bugs#114: the runner used to write the conversation of the moment into the text, which froze a
        dead id into every older message: after the agent moved to another engine the app drew those as gray
        discs opening a retired conversation. The app resolves the @id when it draws instead."""
        t0 = int(time.time())
        sid = "cccccccc-1111-4000-8000-000000000114"
        text = "已经开了 @channel-user-design （用 Claude），写出方案后直接发在 @channel-user-design 里和你讨论。"
        s = self._create_cli_session(sid, [
            (0, 14, 3, _make_user_step("开一个频道与订阅设计", ts=t0 - 30)),
            (1, 15, 3, _make_planner_step(answer=text, ts=t0 - 20)),
        ])
        s.read_db()
        with mock.patch.object(runner.STORE, "board_names", {"channel-user-design": "conv-retired"}), \
                mock.patch.object(runner.STORE, "board_labels", {"channel-user-design": "频道与订阅设计"}):
            items = s.items()
            agent = [it["text"] for it in items if it.get("kind") == "agent"]
            # What the stream diffs against is what the transcript shows: no read-time rewrite to miss.
            fresh = {it["id"]: json.dumps(runner.slim_item(it), ensure_ascii=False, sort_keys=True)
                     for it in items if not it.get("live")}
        self.assertEqual(agent, [text])
        self.assertNotIn("conversation://", "".join(agent))
        self.assertEqual({k: v for k, v in s.db_slim_snap.items() if k in fresh}, fresh)
        # The push notification still reads as the agent's name, not its id.
        with mock.patch.object(runner.STORE, "board_names", {"channel-user-design": "conv-new"}), \
                mock.patch.object(runner.STORE, "board_labels", {"channel-user-design": "频道与订阅设计"}):
            body = runner.clean_notification_text(text)
        self.assertIn("频道与订阅设计", body)
        self.assertNotIn("@channel-user-design", body)


class SidebarListTest(_SwarmdHTTPTestBase):
    def test_boot_scan_after_early_detail_preserves_deltas_and_invalidates_unseen_history(self):
        # The hub follows the new runner before its first scan is done. Two clients can
        # fetch different versions even before the first flush. Only the first is a baseline.
        store = runner.STORE
        store.claude, store.codex = {}, {}  # catalog only the temporary transcript directory
        t = int(time.time()) - 60
        old = (0, 14, 3, _make_user_step("Question", ts=t))
        plan = (1, 132, 3, _make_tool_step(name="update_steps", args={
            "steps": [{"title": "Check", "status": "done"}]}, ts=t + 1))
        answer = (2, 15, 3, _make_planner_step(answer="Answer", ts=t + 2))
        for sid in ("seen", "unseen", "history", "empty"):
            self._create_cli_session(sid, [] if sid == "empty" else [old])

        def fetch(sid):
            return json.loads(self.request("GET", "/v1/sessions/" + sid)[2])["session"]

        self.assertEqual([i["id"] for i in fetch("seen")["items"]], ["s0"])
        self.assertEqual(fetch("empty")["items"], [])
        start = runner.EVENTS.seq
        for sid in ("seen", "unseen", "empty"):
            self._create_cli_session(sid, [old, plan, answer])
        self.assertEqual(fetch("seen")["items"][-1]["id"], "s2a")
        # Run the actual first pass and stop before the next poll, even on a pump error.
        stop = threading.Event()
        with mock.patch.object(runner, "SHUTTING_DOWN", stop), \
             mock.patch.object(store, "next_notify_wait", stop.set):
            store.wake()
            store.pump()
        events = runner.EVENTS.since(start, 0)
        for sid, ids in (("seen", ["s1", "s2a"]), ("empty", ["s0", "s1", "s2a"])):
            sent = [e for e in events if e.get("session") == sid]
            self.assertEqual([i["id"] for e in sent if e["type"] == "items" for i in e["upsert"]], ids)
            self.assertEqual([e["progress"] for e in sent if e["type"] == "progress"], [fetch(sid)["progress"]])
            self.assertLess(next(e["seq"] for e in sent if e["type"] == "items"),
                            next(e["seq"] for e in sent if e["type"] == "state"))
        self.assertFalse(any(e["type"] == "items" and e["session"] in ("history", "unseen") for e in events))
        self.assertEqual([e["boot"] for e in events if e["type"] == "reset"], [runner.EVENTS.boot])
        self.assertEqual(fetch("unseen")["items"][-1]["id"], "s2a")
        start = runner.EVENTS.seq
        store.sessions["seen"].flush()
        self.assertFalse(runner.EVENTS.since(start, 0))

    def test_checklist_progress_and_sessions_all_query(self):
        t0 = int(time.time())
        a, b = "flat-a", "flat-b"
        for i, sid in enumerate((a, b)):
            self._create_cli_session(sid, [(0, 14, 3, _make_user_step(sid, ts=t0 - 300 + i))]).read_db()
        runner.STORE.scan()
        self.assertEqual(self.request("POST", f"/v1/sessions/{a}/organize", body={"title": "Alpha", "color": "#0099D4"})[0], 200)
        code, _, raw = self.request("GET", "/v1/sessions?all=1")
        self.assertEqual(code, 200)
        by_id = {x["id"]: x for x in json.loads(raw)["sessions"]}
        self.assertIn(a, by_id)
        self.assertIn(b, by_id)
        self.assertEqual(by_id[a]["title"], "Alpha")
        self.assertIsNone(json.loads(self.request("GET", "/v1/sessions/%s" % a)[2])["session"]["progress"])
        # The conversation's progress is its engine's latest checklist, read from the transcript.
        old = [{"title": "Old plan", "status": "done"}]
        new = [{"title": "Parse", "status": "done"}, {"title": "Ship", "status": "in_progress"},
               {"title": "Dropped", "status": "skipped"}, {"title": "Later", "status": "pending"}]
        self._create_cli_session(a, [
            (0, 14, 3, _make_user_step(a, ts=t0 - 300)),
            (1, 132, 3, _make_tool_step(name="update_steps", args={"steps": old}, verb="", icon="", summary="", ts=t0 - 200)),
            (2, 132, 3, _make_tool_step(name="update_steps", args={"steps": new}, verb="", icon="", summary="", ts=t0 - 100)),
        ]).read_db()
        seq = runner.EVENTS.seq
        runner.STORE.sessions[a].flush()
        expected = {"updated": t0 - 100, "groups": [{"steps": [
            {"id": "c0", "title": "Parse", "status": "completed"}, {"id": "c1", "title": "Ship", "status": "working"},
            {"id": "c2", "title": "Dropped", "status": "cancelled"}, {"id": "c3", "title": "Later", "status": "pending"}]}]}
        self.assertEqual(json.loads(self.request("GET", "/v1/sessions/%s" % a)[2])["session"]["progress"], expected)
        sent = [ev["progress"] for ev in runner.EVENTS.since(seq, 0.05) if ev["type"] == "progress" and ev["session"] == a]
        self.assertEqual(sent, [expected])
        seq = runner.EVENTS.seq
        runner.STORE.sessions[a].flush()
        self.assertFalse([ev for ev in runner.EVENTS.since(seq, 0.05) if ev["type"] == "progress"])
        self.assertEqual(self.request("POST", "/v1/progress", body={"session": a, "progress": expected})[0], 404)
        # Legacy routes return 404.
        self.assertEqual(self.request("GET", "/v1/board/organize")[0], 404)
        self.assertEqual(self.request("POST", "/v1/board", body={})[0], 404)
        self.assertEqual(self.request("POST", "/v1/sections", body={"sections": []})[0], 404)
        self.assertEqual(self.request("POST", "/v1/archived", body={"sessions": []})[0], 404)

    def test_rename_and_board_state_live_signals(self):
        t0 = int(time.time())
        coord, worker = "side-coord-1", "side-worker-1"
        for sid in (coord, worker):
            self._create_cli_session(sid, [(0, 14, 3, _make_user_step(sid, ts=t0 - 30))]).read_db()

        self.assertEqual(self.request("POST", f"/v1/sessions/{worker}/organize", body={"title": "Planner"})[0], 200)
        self.assertEqual(runner.STORE.get(worker).title, "Planner")

        # board_state reports live asking/held/poses/subagents for Hub peers aggregation.
        runner.STORE.board[worker] = "worker"
        runner.STORE.board[coord] = "coord"
        runner.STORE.sessions[worker].question = {"id": "q1", "questions": [{"key": "a", "question": "?"}]}
        bs = runner.STORE.board_state()
        self.assertIn(worker, bs["asking"])
        self.assertIn(worker, bs["held"])
        self.assertNotIn(coord, bs["held"])
        self.assertIn("poses", bs)
        self.assertIn("subagents", bs)
        # P1-1 & P1-3: POST /v1/sessions with recycle_from rejects when source session is held (409 recycle_busy),
        # and ClaudeSession >2h background task remains held for recycle even after the 2h UI pill cutoff.
        status409, _, raw409 = self.request("POST", "/v1/sessions", body={"text": "hi", "cwd": self.tmp.name, "recycle_from": worker})
        self.assertEqual(status409, 409)
        self.assertEqual(json.loads(raw409), {"error": "recycle_busy", "working": False, "held": True})

        cs = runner.ClaudeSession("claude-long-bg", os.path.join(self.tmp.name, "c.jsonl"), self.tmp.name, "opus")
        cs._bg_tasks["bg-3h"] = {"id": "bg-3h", "kind": "task", "title": "3h train", "since": time.time() - 3 * 3600}
        with mock.patch.object(cs, "_host_dead_for_bg", return_value=False), \
             mock.patch.object(cs, "_bg_cutoff", return_value=0.0):
            self.assertEqual(cs.background_tasks, [])  # hidden from UI >2h pill without popping _bg_tasks
            self.assertIn("bg-3h", cs._bg_tasks)
            self.assertTrue(cs.recycle_held)
        lst = json.loads(self.request("GET", "/v1/sessions")[2])
        row = next(x for x in lst["sessions"] if x["id"] == coord)
        self.assertNotIn("asking_workers", row)
        self.assertFalse(row["waiting_on_you"])

    def test_steps_meta_and_subagent_caches_avoid_redundant_rescans(self):
        """Repeated summary/notification polls reuse cached step metadata and invalidate immediately on change."""
        t0 = int(time.time())
        sid = "cache-perf-1"
        s = self._create_cli_session(sid, [
            (0, 14, 3, _make_user_step(sid, ts=t0 - 30)),
            (1, 15, 3, _make_planner_step(answer="first answer", ts=t0 - 20)),
        ])
        s.read_db()

        with mock.patch.object(runner, "silent_turn_steps", wraps=runner.silent_turn_steps) as spy:
            s.summary()
            s.summary()
            runner.STORE._latest_notifiable_step(s)
            runner.STORE.process_notifications(boot=True)
            runner.STORE.process_notifications(boot=False)
            self.assertEqual(spy.call_count, 1)

            # Mutating steps via a fresh DB read invalidates the cache immediately.
            _write_db(s.db_path, [
                (0, 14, 3, _make_user_step(sid, ts=t0 - 30)),
                (1, 15, 3, _make_planner_step(answer="first answer", ts=t0 - 20)),
                (2, 14, 3, _make_user_step(sid, ts=t0 - 10)),
                (3, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t0 - 5)),
            ])
            s.read_db()
            out = s.summary()
            self.assertEqual(out["preview"], "first answer")
            self.assertEqual(spy.call_count, 2)
            # Subsequent poll hits cache again.
            s.summary()
            self.assertEqual(spy.call_count, 2)

    def test_claude_load_db_skips_unchanged_idle_and_caches_agent_files(self):
        """Idle Claude sessions skip STORE.lock in load_db, and live_subagents reuses _agent_files/_sub_tail."""
        sid = "claude-cache-1"
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.object(runner, "CLAUDE_PROJECTS", td):
                proj = runner.claude_project_dir(td)
                os.makedirs(proj, exist_ok=True)
                path = os.path.join(proj, sid + ".jsonl")
                with open(path, "w") as f:
                    f.write(json.dumps({
                        "type": "user", "timestamp": "2026-12-14T10:00:00Z",
                        "message": {"role": "user", "content": "hi"},
                    }) + "\n")
                cs = runner.ClaudeSession(sid, cwd=td)
                cs._path = path
                self.assertTrue(cs.load_db())
                self.assertTrue(cs.read_db())
                # Unchanged idle session returns None from load_db (no STORE.lock needed).
                self.assertIsNone(cs.load_db())

                # Appending a new line causes load_db to return True immediately.
                with open(path, "a") as f:
                    f.write(json.dumps({
                        "type": "assistant", "timestamp": "2026-12-14T10:00:05Z",
                        "message": {"role": "assistant", "content": [{"type": "text", "text": "hello"}]},
                    }) + "\n")
                self.assertTrue(cs.load_db())
                self.assertTrue(cs.read_db())
                self.assertIsNone(cs.load_db())

                # _agent_files caches meta.json reads by _sub_stamp.
                sub_dir = os.path.join(proj, sid, "subagents")
                os.makedirs(sub_dir, exist_ok=True)
                meta_path = os.path.join(sub_dir, "agent-sub1.meta.json")
                sub_jsonl = os.path.join(sub_dir, "agent-sub1.jsonl")
                with open(meta_path, "w") as f:
                    json.dump({"toolUseId": "tu1"}, f)
                with open(sub_jsonl, "w") as f:
                    f.write(json.dumps({
                        "type": "assistant",
                        "message": {"content": [{"type": "text", "text": "scanning files"}]},
                    }) + "\n")
                cs._sub_stamp = (
                    ("agent-sub1.meta.json", os.path.getmtime(meta_path), os.path.getsize(meta_path)),
                    ("agent-sub1.jsonl", os.path.getmtime(sub_jsonl), os.path.getsize(sub_jsonl)),
                )
                m1, _ = cs._agent_files()
                self.assertEqual(m1["sub1"]["toolUseId"], "tu1")
                # Second call with same _sub_stamp returns cached dict without re-parsing disk.
                m2, _ = cs._agent_files()
                self.assertIs(m1, m2)
                c1, last1 = cs._sub_tail(sub_jsonl, want=True)
                self.assertEqual(last1, "scanning files")
                c2, last2 = cs._sub_tail(sub_jsonl, want=True)
                self.assertEqual((c1, last1), (c2, last2))


class SubagentMemberTest(_SwarmdHTTPTestBase):
    def test_subagents_are_named_by_role_not_type(self):
        """agy's invoke_subagent children all have agent_name `self` or `research`; their
        senders and titles use the role the parent gave each one."""
        t0 = int(time.time())
        lead, kids = "sub-lead", ["sub-a", "sub-b", "sub-c"]
        for sid in [lead] + kids:
            self._create_cli_session(sid, [(0, 14, 3, _make_user_step(sid, ts=t0 - 30))]).read_db()
        roles = {"sub-a": "Backend Perf Engineer", "sub-b": "WebView Perf Engineer", "sub-c": "WebView Perf Engineer"}
        con = sqlite3.connect(os.path.join(self.cli_dir, "conversation_summaries.db"))
        con.execute("create table conversation_summaries (conversation_id text primary key, title text, workspace_uris text,"
                    " agent_name text, parent_conversation_id text, step_count integer, app_data_dir text, raw_summary blob)")
        for sid in kids:
            raw = _pb_bytes(17, _pb_bytes(8, _pb_bytes(1, "self") + _pb_bytes(2, roles[sid])))
            con.execute("insert into conversation_summaries values (?, '', '[]', 'self', ?, 1, '', ?)", (sid, lead, raw))
        con.commit()
        con.close()
        runner.STORE.catalog()
        for sid in kids:
            runner.STORE.get(sid).turn = True
        self.assertEqual(runner.STORE.get("sub-a").title, "Backend Perf Engineer")
        sub = runner.STORE.get("sub-a")
        self.assertTrue(sub.summary()["subagent"])
        self.assertEqual(sub.summary()["swarm"], lead)
        self.assertFalse(sub.state()["can_send"])
        self.assertFalse(runner.STORE.get(lead).summary()["subagent"])
        self.assertEqual(runner.STORE.get(lead).summary()["subagents"], 3)

    def test_a_finished_subagent_is_not_counted_live(self):
        """A subagent belongs to its parent's tool call: once that call is over it is no longer live."""
        t0 = int(time.time())
        lead, kid = "fin-lead", "fin-kid"
        self._create_cli_session(lead, [(0, 14, 3, _make_user_step(lead, ts=t0 - 3600))]).read_db()
        self._create_cli_session(kid, [(0, 14, 3, _make_user_step(kid, ts=t0 - 3600)),
                                       (1, 15, 3, _make_planner_step(answer="done", ts=t0 - 3500))]).read_db()
        con = sqlite3.connect(os.path.join(self.cli_dir, "conversation_summaries.db"))
        con.execute("create table conversation_summaries (conversation_id text primary key, title text, workspace_uris text,"
                    " agent_name text, parent_conversation_id text, step_count integer, app_data_dir text, raw_summary blob)")
        con.execute("insert into conversation_summaries values (?, 'Checker', '[]', 'self', ?, 1, '', NULL)", (kid, lead))
        con.commit()
        con.close()
        runner.STORE.catalog()
        self.assertEqual(runner.STORE.get(lead).summary()["subagents"], 0)


class PendingWakeTest(_SwarmdHTTPTestBase):
    def test_a_wake_sent_from_here_shows_as_messages_from_the_senders(self):
        s = self._create_cli_session("lead-1", [(0, 14, 3, _make_user_step(text="start"))])
        s.pending.append({"id": "live7", "ord": 2050000007, "kind": "user", "text": BoardAgentShapesTest.MD_WAKE,
                          "ts": runner.now(), "live": True, "base": s.user_steps})
        s.turn = True
        got = [(i["id"], i["kind"], i.get("sender")) for i in s.items() if i["id"].startswith("live7")]
        self.assertEqual(got, [("live7", "inbox", "hard-env-15-accept"), ("live7p1", "inbox", "dx-km-watch")])


class DefaultModelTest(_SwarmdHTTPTestBase):
    def _new(self, model):
        calls = []

        def call(method, params, timeout=None, account=None):
            calls.append((method, params))
            if method == "session/new":
                return {"sessionId": "fresh-%d" % len(calls), "models": {
                    "availableModels": [{"modelId": "m-high", "name": "M (High)"}, {"modelId": "m-medium", "name": "M (Medium)"}],
                    "currentModelId": "m-high"}}
            return {}

        runner.ACP.call = call
        runner.STORE.default_model = "m-medium"
        s = runner.STORE.new_session("", None, model)
        return s, [p["modelId"] for m, p in calls if m == "session/set_model"]

    def test_new_session_without_model_uses_default(self):
        s, set_to = self._new(None)
        self.assertEqual(set_to, ["m-medium"])
        self.assertEqual(s.model, "m-medium")

    def test_missing_folder_is_refused_before_agy(self):
        calls = []
        runner.ACP.call = lambda method, params, timeout=None, account=None: calls.append(method) or {}
        with self.assertRaises(ValueError):
            runner.STORE.new_session("hi", "/nonexistent-folder-for-test")
        self.assertEqual(calls, [])

    def test_explicit_model_wins(self):
        s, set_to = self._new("m-high")
        self.assertEqual(set_to, [])
        self.assertEqual(s.model, "m-high")


class ClaudeBypassTest(_SwarmdHTTPTestBase):
    def test_new_claude_session_starts_in_bypass(self):
        calls = []

        class Pool:
            def call(self, method, params, timeout=None):
                calls.append((method, params))
                return {"sessionId": "cc-new"} if method == "session/new" else {}

        orig = runner.CLAUDE.get
        runner.CLAUDE.get = lambda account=None: Pool()
        try:
            runner.STORE.new_claude_session("", runner.HOME, agent="probe")
        finally:
            runner.CLAUDE.get = orig
        new = [p for m, p in calls if m == "session/new"]
        # bypassPermissions comes first; the default model and effort follow it (claude_config_options).
        self.assertEqual(new[0]["configOptions"][0], {"configId": "mode", "value": "bypassPermissions"})
        self.assertEqual(new[0]["configOptions"],
                         runner.claude_config_options(runner.STORE.claude_default))


class SwarmdMediaTest(_SwarmdHTTPTestBase):
    def test_full_disk_during_send_and_read(self):
        # app-bugs#475: both the notification write and the log of its failure hit ENOSPC.
        s = self._create_cli_session("full-disk", [])
        path = f"/v1/sessions/{s.id}"
        full = OSError(errno.ENOSPC, "No space left on device")
        with mock.patch.object(runner, "print", create=True, side_effect=full) as output, \
             mock.patch.object(runner, "_atomic_write_json", side_effect=full) as write:
            code, _, raw = self.request("POST", path + "/messages", {"text": "continue"})
            self.assertEqual(code, 202)
            self.assertEqual(json.loads(raw)["item"]["text"], "continue")
            for _ in range(100):
                if not s.turn:
                    break
                time.sleep(0.02)
            prompts = [p["prompt"][0]["text"] for m, p in self.acp_calls if m == "session/prompt"]
            self.assertEqual([p.splitlines()[0] for p in prompts], ["continue"])
            code, _, raw = self.request("POST", path + "/read", {})
            self.assertEqual(code, 200)
            self.assertEqual(json.loads(raw)["read_at"], runner.STORE.notify_state["sessions"][s.id]["read_at"])
            self.assertGreaterEqual(sum(c.args[0] == runner.notify_state_path() for c in write.call_args_list), 2)
            self.assertGreaterEqual(sum("save notify_state failed" in c.args for c in output.call_args_list), 2)
            self.assertTrue(any(k == "log" and "save notify_state failed" in d["text"] for _, k, d in runner.RECENT))
        self.assertEqual(self.request("POST", path + "/read", {})[0], 200)
        with open(runner.notify_state_path()) as f:
            self.assertGreater(json.load(f)["sessions"][s.id]["read_at"], 0)

    def test_full_disk_board_names_and_carried_look_retry(self):
        store = runner.STORE
        store.board_names = {"worker": "old"}
        store.org["sessions"]["old"] = {"shape": "cloud"}
        body = {"agents": {"worker": {"session": "new", "label": "Worker"}}}
        with mock.patch.object(runner, "_atomic_write_json", side_effect=OSError(errno.ENOSPC, "full")):
            self.assertEqual(self.request("POST", "/v1/board/names", body)[0], 200)
            self.assertEqual(store.board_names, {"worker": "new"})
            self.assertEqual(store.org["sessions"]["new"]["shape"], "cloud")
        # Even an unchanged directory must retry the failed writes after space returns.
        self.assertEqual(self.request("POST", "/v1/board/names", body)[0], 200)
        with open(runner.BOARD_SESSIONS) as f:
            self.assertEqual(json.load(f)["names"], store.board_names)
        with open(runner.ORGANIZE) as f:
            self.assertEqual(json.load(f)["sessions"]["new"]["shape"], "cloud")

    def test_full_disk_board_message_still_queues_but_uploads_must_persist(self):
        s = self._create_cli_session("board-full", [])
        s.turn = True
        path = f"/v1/sessions/{s.id}/messages"
        full = OSError(errno.ENOSPC, "full")
        with mock.patch.object(runner, "_atomic_write_json", side_effect=full):
            code, _, raw = self.request("POST", path, {"agent": "worker", "by": "board", "text": "check", "invert": True})
            self.assertEqual(code, 202)
            self.assertEqual(runner.STORE.board[s.id], "worker")
            self.assertEqual(runner.author_of(s.id, "check"), "board")
            self.assertEqual([i["id"] for i in s.queue], [json.loads(raw)["item"]["id"]])
            runner.STORE.save_pending()
        runner.STORE.save_pending()
        with open(os.path.join(self.state_dir, "pending.json")) as f:
            self.assertEqual(json.load(f)[s.id][0]["_queue"][0]["text"], "check")
        with mock.patch.object(runner, "open", create=True, side_effect=OSError(errno.ENOSPC, "upload full")):
            code, _, _ = self.request("POST", path, {"attachments": [{"name": "a.txt", "data": "YQ=="}]})
        self.assertEqual(code, 500)
        self.assertEqual(len(s.queue), 1)

    def test_cli_media_decode_and_serve_and_fallback(self):
        sid = "cli-sess-1"
        png_disk = _make_png((10, 200, 30))
        png_inline = _make_png((255, 0, 0))
        upload_dir = os.path.join(self.cli_dir, "brain", sid, ".user_uploaded")
        os.makedirs(upload_dir, exist_ok=True)
        disk_file = os.path.join(upload_dir, "uploaded_media_1795220138589.png")
        with open(disk_file, "wb") as f:
            f.write(png_disk)

        payload = _make_user_step(
            text="What colour is the attached image?",
            medias=[{"mime": "image/png", "inline": png_inline, "path": disk_file}],
        )
        self._create_cli_session(sid, [(6, 14, 3, payload)])

        code, _, raw = self.request("GET", f"/v1/sessions/{sid}")
        self.assertEqual(code, 200)
        doc = json.loads(raw)
        items = doc["session"]["items"]
        self.assertEqual(len(items), 1)
        it = items[0]
        self.assertEqual(it["id"], "s6")
        self.assertEqual(it["text"], "What colour is the attached image?")
        self.assertEqual(it["attachments"], ["uploaded_media_1795220138589.png"])
        self.assertEqual(
            it["media"],
            [
                {
                    "id": "s6-0",
                    "name": "uploaded_media_1795220138589.png",
                    "mime": "image/png",
                    "url": f"/v1/sessions/{sid}/media/s6/0",
                    "thumbUrl": f"/v1/sessions/{sid}/media/s6/0?thumb=1",
                    "key": it["media"][0]["key"],
                    "w": 4,
                    "h": 4,
                }
            ],
        )

        # Prefers disk file f5
        code, hdrs, data = self.request("GET", f"/v1/sessions/{sid}/media/s6/0")
        self.assertEqual(code, 200)
        self.assertEqual(data, png_disk)
        self.assertEqual(hdrs.get("Content-Type"), "image/png")
        self.assertIn("immutable", hdrs.get("Cache-Control", ""))
        self.assertNotIn("Content-Encoding", hdrs)

        # Numeric step without "s" prefix also accepted
        code, _, data = self.request("GET", f"/v1/sessions/{sid}/media/6/0")
        self.assertEqual(code, 200)
        self.assertEqual(data, png_disk)

        # Remove disk file -> falls back to inline f2
        os.remove(disk_file)
        code, hdrs, data = self.request("GET", f"/v1/sessions/{sid}/media/s6/0")
        self.assertEqual(code, 200)
        self.assertEqual(data, png_inline)
        self.assertEqual(hdrs.get("Content-Type"), "image/png")

    def test_cli_media_decode_and_thumb_magic_mime(self):
        sid = "cli-media-1"
        png_disk = _make_png((0, 0, 255))
        jpeg_thumb = _make_jpeg_bytes()
        upload_dir = os.path.join(self.cli_dir, "brain", sid, ".user_uploaded")
        os.makedirs(upload_dir, exist_ok=True)
        disk_file = os.path.join(upload_dir, "media_1795224199224_ad8dcde0.png")
        with open(disk_file, "wb") as f:
            f.write(png_disk)

        payload = _make_user_step(
            text="check screenshot",
            medias=[
                {
                    "mime": "image/png",
                    "inline": b"",
                    "name": "image.png",
                    "path": disk_file,
                    "thumb": jpeg_thumb,
                }
            ],
        )
        self._create_cli_session(sid, [(461, 14, 3, payload)])

        code, _, raw = self.request("GET", f"/v1/sessions/{sid}")
        self.assertEqual(code, 200)
        it = json.loads(raw)["session"]["items"][0]
        self.assertEqual(it["media"][0]["name"], "image.png")
        self.assertEqual(it["media"][0]["mime"], "image/png")
        self.assertEqual(it["attachments"], ["image.png"])

        # Original returns full PNG from f5
        code, hdrs, data = self.request("GET", f"/v1/sessions/{sid}/media/s461/0")
        self.assertEqual(code, 200)
        self.assertEqual(data, png_disk)
        self.assertEqual(hdrs.get("Content-Type"), "image/png")

        # ?thumb=1 returns f6 JPEG with sniffed image/jpeg Content-Type (NOT f1 image/png!)
        code, hdrs, data = self.request("GET", f"/v1/sessions/{sid}/media/s461/0?thumb=1")
        self.assertEqual(code, 200)
        self.assertEqual(data, jpeg_thumb)
        self.assertEqual(hdrs.get("Content-Type"), "image/jpeg")
        self.assertNotIn("Content-Encoding", hdrs)

        # If f5 disappears and f2 is empty, non-thumb falls back to f6 with sniffed image/jpeg
        os.remove(disk_file)
        code, hdrs, data = self.request("GET", f"/v1/sessions/{sid}/media/s461/0")
        self.assertEqual(code, 200)
        self.assertEqual(data, jpeg_thumb)
        self.assertEqual(hdrs.get("Content-Type"), "image/jpeg")

    def test_image_only_message_retained_with_title_and_preview_fallback(self):
        sid_one = "img-only-1"
        sid_two = "img-only-2"
        png = _make_png((255, 128, 0))
        webp = _make_webp_bytes()

        self._create_cli_session(
            sid_one,
            [(0, 14, 3, _make_user_step(text="", medias=[{"mime": "image/png", "inline": png}]))],
        )
        self._create_cli_session(
            sid_two,
            [
                (
                    0,
                    14,
                    3,
                    _make_user_step(
                        text="",
                        medias=[
                            {"mime": "image/png", "inline": png},
                            {"mime": "image/webp", "inline": webp},
                        ],
                    ),
                )
            ],
        )

        code, _, raw = self.request("GET", f"/v1/sessions/{sid_one}")
        self.assertEqual(code, 200)
        s1 = json.loads(raw)["session"]
        self.assertEqual(len(s1["items"]), 1)
        self.assertEqual(s1["items"][0]["text"], "")
        self.assertEqual(s1["items"][0]["media"][0]["name"], "image-1.png")
        self.assertEqual(s1["title"], "Image")
        self.assertEqual(s1["preview"], "Image")

        code, _, raw = self.request("GET", f"/v1/sessions/{sid_two}")
        self.assertEqual(code, 200)
        s2 = json.loads(raw)["session"]
        self.assertEqual(len(s2["items"]), 1)
        self.assertEqual(len(s2["items"][0]["media"]), 2)
        self.assertEqual(s2["items"][0]["media"][1]["name"], "image-2.webp")
        self.assertEqual(s2["title"], "2 images")
        self.assertEqual(s2["preview"], "2 images")

        listed_ids = [x["id"] for x in runner.STORE.list()]
        self.assertIn(sid_one, listed_ids)
        self.assertIn(sid_two, listed_ids)

    def test_send_same_second_duplicate_names_uploads_and_db_handoff(self):
        sid = "cli-live-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        s.turn = True  # keep queued so we can inspect pending live<N> before _prompt runs

        png1 = _make_png((255, 0, 0))
        png2 = _make_png((0, 255, 0))
        txt = b"hello attachment"
        runner.now = lambda: 1795229999.12

        body = {
            "text": "",
            "attachments": [
                {"name": "image.png", "mime": "image/png", "data": base64.b64encode(png1).decode()},
                {"name": "image.png", "mime": "image/png", "data": base64.b64encode(png2).decode()},
                {"name": "../notes.txt", "mime": "text/plain", "data": base64.b64encode(txt).decode()},
            ],
        }
        code, _, raw = self.request("POST", f"/v1/sessions/{sid}/messages", body=body)
        self.assertEqual(code, 202)
        item = json.loads(raw)["item"]
        self.assertTrue(item["id"].startswith("live"))
        self.assertEqual(item["attachments"], ["image.png", "image.png", "notes.txt"])
        self.assertEqual(len(item["media"]), 2)
        self.assertEqual(item["media"][0]["id"], f"{item['id']}-0")
        self.assertEqual(item["media"][1]["id"], f"{item['id']}-1")
        self.assertNotEqual(item["media"][0]["url"], item["media"][1]["url"])
        self.assertEqual(item["media"][0]["url"], item["media"][0]["thumbUrl"])

        # Both distinct images served via /uploads/ without overwriting each other
        c1, h1, d1 = self.request("GET", item["media"][0]["url"])
        c2, h2, d2 = self.request("GET", item["media"][1]["url"])
        self.assertEqual((c1, d1, h1.get("Content-Type")), (200, png1, "image/png"))
        self.assertEqual((c2, d2, h2.get("Content-Type")), (200, png2, "image/png"))
        self.assertIn("immutable", h1.get("Cache-Control", ""))
        self.assertNotIn("Content-Encoding", h1)

        # Prompt has the sent-at line, 2 ACP image blocks + 1 text block for non-image file
        prompt = s.sent[item["id"]]
        self.assertTrue(prompt[0]["text"].startswith("<sent-at>"))
        prompt = prompt[1:]
        self.assertEqual(len(prompt), 3)
        self.assertEqual(prompt[0]["type"], "image")
        self.assertEqual(prompt[1]["type"], "image")
        self.assertEqual(prompt[2]["type"], "text")
        self.assertIn("Attachment notes.txt saved to", prompt[2]["text"])

        # Simulate _prompt dispatching the queued item and agy writing step_type=14 into .db
        # -> live item drops and s0 takes over seamlessly
        for q in s.queue:
            q.pop("queued", None)
        s.queue.clear()
        db_payload = _make_user_step(
            text="",
            medias=[
                {"mime": "image/png", "inline": png1, "name": "image.png"},
                {"mime": "image/png", "inline": png2, "name": "image.png"},
            ],
        )
        _write_db(s.db_path, [(0, 14, 3, db_payload)])
        s.db_stamp = None
        s.turn = False
        code, _, raw = self.request("GET", f"/v1/sessions/{sid}")
        self.assertEqual(code, 200)
        items = json.loads(raw)["session"]["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], "s0")
        self.assertEqual(items[0]["media"][0]["url"], f"/v1/sessions/{sid}/media/s0/0")
        self.assertEqual(items[0]["media"][1]["url"], f"/v1/sessions/{sid}/media/s0/1")

    def test_security_path_traversal_bad_base64_and_body_too_large(self):
        sid = "cli-sec-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True

        secret_file = os.path.join(self.root, "secret.txt")
        with open(secret_file, "wb") as f:
            f.write(b"top-secret")

        # 1) f5 outside brain/<sid>/.user_uploaded (direct path & symlink) must be rejected
        upload_dir = os.path.join(self.cli_dir, "brain", sid, ".user_uploaded")
        os.makedirs(upload_dir, exist_ok=True)
        link_path = os.path.join(upload_dir, "escape.png")
        os.symlink(secret_file, link_path)

        payload_outside = _make_user_step(text="x", medias=[{"mime": "image/png", "path": secret_file}])
        payload_symlink = _make_user_step(text="y", medias=[{"mime": "image/png", "path": link_path}])
        _write_db(s.db_path, [(0, 14, 3, payload_outside), (1, 14, 3, payload_symlink)])

        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/media/s0/0")[0], 404)
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/media/s1/0")[0], 404)
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/media/bad/0")[0], 400)
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/media/s0/bad")[0], 400)
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/media/s0/99")[0], 404)

        # 2) /uploads/ traversal and symlink escape
        sess_uploads = os.path.join(self.uploads_dir, sid)
        os.makedirs(sess_uploads, exist_ok=True)
        up_link = os.path.join(sess_uploads, "escape.txt")
        os.symlink(secret_file, up_link)

        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/uploads/..")[0], 400)
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/uploads/{urllib.parse.quote('../secret.txt', safe='')}")[0], 400)
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/uploads/escape.txt")[0], 404)

        # 3) Malformed base64 returns 400, not 500
        code, _, raw = self.request(
            "POST",
            f"/v1/sessions/{sid}/messages",
            body={"text": "hi", "attachments": [{"name": "a.png", "mime": "image/png", "data": "!!!not-base64!!!"}]},
        )
        self.assertEqual(code, 400)
        self.assertIn("base64", json.loads(raw)["error"])

        # 4) Filename ".." sanitized safely
        s.turn = True
        code, _, raw = self.request(
            "POST",
            f"/v1/sessions/{sid}/messages",
            body={"text": "hi", "attachments": [{"name": "..", "mime": "text/plain", "data": base64.b64encode(b"ok").decode()}]},
        )
        self.assertEqual(code, 202)
        self.assertEqual(json.loads(raw)["item"]["attachments"], ["file"])

        # 5) Content-Length > MAX_BODY_BYTES returns 413
        code, _, raw = self.request(
            "POST",
            f"/v1/sessions/{sid}/messages",
            body=b"",
            headers={"Content-Type": "application/json", "Content-Length": str(runner.MAX_BODY_BYTES + 1)},
        )
        self.assertEqual(code, 413)
        self.assertIn("too large", json.loads(raw)["error"])

        # 6) sid path traversal via %2F cannot reach ../conversation_summaries.db
        summaries_db = os.path.join(self.cli_dir, "conversation_summaries.db")
        _write_db(summaries_db, [])
        traversal_sid = urllib.parse.quote("../conversation_summaries", safe="")
        self.assertEqual(self.request("GET", f"/v1/sessions/{traversal_sid}")[0], 404)
        self.assertEqual(
            self.request(
                "POST",
                f"/v1/sessions/{traversal_sid}/messages",
                body={"text": "escape", "attachments": [{"name": "a.txt", "mime": "text/plain", "data": base64.b64encode(b"x").decode()}]},
            )[0],
            404,
        )
        self.assertNotIn("../conversation_summaries", runner.STORE.sessions)
        self.assertFalse(os.path.exists(os.path.join(self.state_dir, "conversation_summaries")))

    def test_sniff_mime_empty_fallback_and_extension_guess_and_uppercase_mime(self):
        # Explicit fallback="" must return "" so mimetypes.guess_type is reachable
        self.assertEqual(runner.sniff_mime(b"hello world", ""), "")
        self.assertEqual(runner.sniff_mime(b"hello world"), "application/octet-stream")

        sid = "cli-mime-1"
        s = self._create_cli_session(
            sid,
            [(0, 14, 3, _make_user_step(text="", medias=[{"path": "/tmp/fake/photo.png"}]))],
        )
        code, _, raw = self.request("GET", f"/v1/sessions/{sid}")
        self.assertEqual(code, 200)
        it = json.loads(raw)["session"]["items"][0]
        self.assertEqual(it["media"][0]["mime"], "image/png")

        # /uploads/<file>.txt should return text/plain via mimetypes.guess_type, not application/octet-stream
        sess_uploads = os.path.join(self.uploads_dir, sid)
        os.makedirs(sess_uploads, exist_ok=True)
        with open(os.path.join(sess_uploads, "123-0-abcdef-notes.txt"), "wb") as f:
            f.write(b"plain text content")
        code, hdrs, data = self.request("GET", f"/v1/sessions/{sid}/uploads/123-0-abcdef-notes.txt")
        self.assertEqual(code, 200)
        self.assertEqual(data, b"plain text content")
        self.assertEqual(hdrs.get("Content-Type"), "text/plain")

        # Uppercase IMAGE/PNG in Store.send treated as image
        s.loaded = True
        s.turn = True
        png = _make_png((12, 34, 56))
        code, _, raw = self.request(
            "POST",
            f"/v1/sessions/{sid}/messages",
            body={"text": "upper", "attachments": [{"name": "UP.PNG", "mime": "IMAGE/PNG", "data": base64.b64encode(png).decode()}]},
        )
        self.assertEqual(code, 202)
        item = json.loads(raw)["item"]
        self.assertEqual(len(item["media"]), 1)
        self.assertEqual(s.sent[item["id"]][-1]["type"], "image")

        # Malformed varint in f2/f6 of f19.f9 must not crash bytes()
        bad_media_msg = _pb_bytes(1, "image/png") + _pb_varint(2, 42) + _pb_varint(6, 99)
        bad_step = _pb_varint(1, 14) + _pb_varint(4, 3) + _pb_bytes(19, _pb_bytes(9, bad_media_msg))
        _write_db(s.db_path, [(1, 14, 3, bad_step)])
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/media/s1/0")[0], 404)
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/media/s1/0?thumb=1")[0], 404)

    def test_queued_live_item_not_dropped_when_earlier_step_lands_and_steer_merges(self):
        sid = "cli-queue-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        png1 = _make_png((200, 10, 10))
        png2 = _make_png((10, 10, 200))

        # Block first ACP session/prompt until released so live2 stays queued while live1 lands in .db
        started = threading.Event()
        release = threading.Event()
        prompts_seen = []

        def blocking_call(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                prompts_seen.append(params["prompt"])
                if len(prompts_seen) == 1:
                    started.set()
                    release.wait(timeout=5)
                return {"stopReason": "end_turn"}
            return {}

        runner.ACP.call = blocking_call

        c1, _, r1 = self.request(
            "POST",
            f"/v1/sessions/{sid}/messages",
            body={"text": "first", "attachments": [{"name": "a.png", "mime": "image/png", "data": base64.b64encode(png1).decode()}]},
        )
        self.assertEqual(c1, 202)
        live1 = json.loads(r1)["item"]
        self.assertTrue(started.wait(timeout=3))

        # Send live2 (queued) while live1 has not yet been written to .db (both have base=0)
        c2, _, r2 = self.request(
            "POST",
            f"/v1/sessions/{sid}/messages",
            body={"text": "second", "attachments": [{"name": "b.png", "mime": "image/png", "data": base64.b64encode(png2).decode()}], "invert": True},
        )
        self.assertEqual(c2, 202)
        live2 = json.loads(r2)["item"]
        self.assertTrue(live2.get("queued"))

        # Now live1 lands in .db (user_steps -> 1); live1 should drop, live2 MUST remain visible while queued!
        _write_db(s.db_path, [(0, 14, 3, _make_user_step(text="first", medias=[{"mime": "image/png", "inline": png1, "name": "a.png"}]))])
        s.db_stamp = None
        code, _, raw = self.request("GET", f"/v1/sessions/{sid}")
        self.assertEqual(code, 200)
        items = json.loads(raw)["session"]["items"]
        ids = [i["id"] for i in items]
        self.assertIn("s0", ids)
        self.assertNotIn(live1["id"], ids)
        self.assertIn(live2["id"], ids)
        live2_now = next(i for i in items if i["id"] == live2["id"])
        self.assertEqual(len(live2_now["media"]), 1)

        # Release first prompt -> _prompt dispatches live2 with updated base=1
        release.set()
        for _ in range(50):
            if len(prompts_seen) >= 2 and not s.turn:
                break
            import time
            time.sleep(0.05)
        self.assertEqual(len(prompts_seen), 2)

        # Now live2 lands in .db as s1 (user_steps -> 2) -> live2 drops cleanly and s1 takes over
        _write_db(
            s.db_path,
            [
                (0, 14, 3, _make_user_step(text="first", medias=[{"mime": "image/png", "inline": png1, "name": "a.png"}])),
                (1, 14, 3, _make_user_step(text="second", medias=[{"mime": "image/png", "inline": png2, "name": "b.png"}])),
            ],
        )
        s.db_stamp = None
        code, _, raw = self.request("GET", f"/v1/sessions/{sid}")
        self.assertEqual(code, 200)
        items = json.loads(raw)["session"]["items"]
        self.assertEqual([i["id"] for i in items], ["s0", "s1"])
        self.assertEqual(items[1]["media"][0]["url"], f"/v1/sessions/{sid}/media/s1/0")

    def test_queued_message_drains_when_agy_turn_answers_with_open_prompt(self):
        # When an agy conversation has an armed schedule or background task, session/prompt stays open
        # after the agent finishes answering. A queued message must still be dispatched once the turn
        # becomes answered, without cancelling the schedule, and even if an earlier overlapping prompt
        # already returned while inflight stayed > 0.
        sid = "cli-queue-answered-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True

        started = threading.Event()
        release = threading.Event()
        prompts_seen = []

        def hanging_call(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                prompts_seen.append(params["prompt"])
                if len(prompts_seen) == 1:
                    started.set()
                    release.wait(timeout=5)
                return {"stopReason": "end_turn"}
            return {}

        runner.ACP.call = hanging_call

        # 1. Start turn 1 (session/prompt stays open, mimicking an armed schedule).
        c1, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "first"})
        self.assertEqual(c1, 202)
        self.assertTrue(started.wait(timeout=3))

        # 2. Queue a message with invert=True while turn 1 is busy.
        c2, _, r2 = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "queued follow-up", "invert": True})
        self.assertEqual(c2, 202)
        live_q = json.loads(r2)["item"]
        self.assertTrue(live_q.get("queued"))

        # Turn 1 is still busy (just wrote reply < ANSWERED_AFTER ago): must NOT drain yet.
        s.user_steps = 1
        s.last_step = (15, 3, None)
        s.updated = time.time()
        runner.STORE.drain_idle_queues()
        self.assertEqual(len(prompts_seen), 1)
        self.assertEqual(len(s.queue), 1)

        # Turn 1 has stood answered for >= ANSWERED_AFTER -> drain_idle_queues dispatches without cancel.
        s.updated = time.time() - runner.ANSWERED_AFTER - 2
        self.assertTrue(s.answered)
        self.assertFalse(s.busy)
        runner.STORE.drain_idle_queues()
        # Immediately after dequeueing, the message is unqueued in s.pending so s.answered flips False.
        self.assertFalse(s.answered)
        self.assertTrue(s.busy)
        self.assertEqual(len(s.queue), 0)

        for _ in range(60):
            if len(prompts_seen) >= 2:
                break
            time.sleep(0.05)
        self.assertEqual(len(prompts_seen), 2)
        self.assertIn("queued follow-up", prompts_seen[1][0]["text"])
        self.assertNotIn("session/cancel", [m for m, _ in self.acp_notifies])
        release.set()

    def test_send_to_answered_open_prompt_does_not_queue_or_cancel(self):
        # An agy conversation whose previous session/prompt never returned (schedule) is already idle
        # once s.answered is True: even invert=True (or queue setting) sends right away without cancel.
        sid = "cli-answered-direct-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        s.turn = True
        s.inflight = 1
        s.last_step = (15, 3, None)
        s.updated = time.time() - runner.ANSWERED_AFTER - 5
        self.assertTrue(s.answered)
        self.assertFalse(s.busy)

        code, _, raw = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "new message", "invert": True})
        self.assertEqual(code, 202)
        item = json.loads(raw)["item"]
        self.assertFalse(item.get("queued"))
        self.assertNotIn("session/cancel", [m for m, _ in self.acp_notifies])
        deadline = time.time() + 3
        while time.time() < deadline and not any(m == "session/prompt" for m, _ in self.acp_calls):
            time.sleep(0.05)
        self.assertTrue(any(m == "session/prompt" for m, _ in self.acp_calls))

    def test_two_explicitly_queued_messages_dispatch_one_by_one_and_meta_reports_steering(self):
        # /v1/meta reports the current steering setting so the app predicts queue vs steer accurately.
        code, _, raw = self.request("GET", "/v1/meta")
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(raw)["steering"])

        sid = "cli-queue-fifo-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        started = threading.Event()
        release = threading.Event()
        prompts = []

        def controlled(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                prompts.append(params["prompt"][0]["text"])
                if len(prompts) == 1:
                    started.set()
                    release.wait(timeout=5)
                return {"stopReason": "end_turn"}
            return {}

        runner.ACP.call = controlled
        self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "first"})
        self.assertTrue(started.wait(timeout=3))
        self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "q1", "invert": True})
        self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "q2", "invert": True})
        release.set()
        for _ in range(80):
            if len(prompts) >= 3 and not s.turn:
                break
            time.sleep(0.05)
        self.assertEqual(len(prompts), 3)
        self.assertIn("q1", prompts[1])
        self.assertNotIn("q2", prompts[1])
        self.assertIn("q2", prompts[2])

    def _restart_runner(self, sid):
        """A new runner process over the same files: agy (and its turns) live on, the runner's memory is gone."""
        runner.STORE.save_pending()
        runner.STORE = runner.Store()
        s = runner.STORE.get(sid, "cli")
        s.read_db()
        runner.STORE.restore_pending()
        return s

    def test_steer_survives_runner_restart_until_agy_writes_it(self):
        # 2026-12-03: a message steered into a working agy turn vanished from the app when the runner restarted
        # (a deploy) before agy took it in at its next step, and came back half a minute later.
        sid = "cli-restart-steer-1"
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step(text="first"))])
        s.read_db()
        s.loaded = True
        hold = threading.Event()

        def held(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                hold.wait(timeout=5)
            return {"stopReason": "end_turn"}

        runner.ACP.call = held
        code, _, raw = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "换个账号就好了。"})
        self.assertEqual(code, 202)
        live = json.loads(raw)["item"]
        try:
            s = self._restart_runner(sid)
            s.running, s.updated = True, time.time()  # agy is still running a tool
            for p in s.pending:
                p["ts"] -= 60  # past the 30 s any unsent message is kept for
            ids = [i["id"] for i in s.items()]
            self.assertIn(live["id"], ids)
            self.assertNotIn("restored", next(i for i in s.items() if i["id"] == live["id"]))
            self.assertEqual(s.queue, [])  # it reached agy before the restart: never sent twice

            # agy takes it in: its saved copy replaces the bubble.
            _write_db(s.db_path, [(0, 14, 3, _make_user_step(text="first")), (1, 14, 3, _make_user_step(text="换个账号就好了。"))])
            s.db_stamp = None
            s.read_db()
            ids = [i["id"] for i in s.items()]
            self.assertNotIn(live["id"], ids)
            self.assertIn("s1", ids)
        finally:
            hold.set()

    def test_queued_message_survives_runner_restart_and_is_sent_after_the_turn(self):
        sid = "cli-restart-queue-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        hold = threading.Event()
        prompts = []

        def held(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                prompts.append(params["prompt"][0]["text"])
                if len(prompts) == 1:
                    hold.wait(timeout=5)
            return {"stopReason": "end_turn"}

        runner.ACP.call = held
        try:
            self.assertEqual(self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "first"})[0], 202)
            code, _, raw = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "later", "invert": True})
            self.assertEqual(code, 202)
            queued = json.loads(raw)["item"]
            self.assertTrue(queued.get("queued"))

            s = self._restart_runner(sid)
            s.loaded = True
            self.assertEqual([q["id"] for q in s.queue], [queued["id"]])
            self.assertTrue(next(i for i in s.items() if i["id"] == queued["id"]).get("queued"))
            # A new message after the restart does not take a restored message's id.
            self.assertGreaterEqual(runner.STORE.live_seq, int(queued["id"][4:]))

            # The turn ahead of it is still at work: it waits.
            s.running, s.updated = True, time.time()
            runner.STORE.drain_idle_queues()
            self.assertEqual(len(s.queue), 1)

            # The turn ends: it goes out.
            s.running = False
            s.last_step = (15, 3, None)
            s.updated = time.time() - runner.ANSWERED_AFTER - 2
            runner.STORE.drain_idle_queues()
            for _ in range(60):
                if len(prompts) >= 2:
                    break
                time.sleep(0.05)
            self.assertEqual(len(prompts), 2)
            self.assertIn("later", prompts[1])
        finally:
            hold.set()

    def test_consecutive_steers_on_busy_session_never_mark_queued(self):
        # Sending a second normal (steer) message while a turn is busy (e.g. Claude Code or non-native
        # steer) cancels the running turn and holds the message briefly in s.queue until cancel returns,
        # but must NOT mark it queued=True (otherwise the UI flashes it in the Queued tray then back
        # into a blue bubble). Explicitly queueing (invert=True) still marks queued=True.
        sid = "cli-steer-no-queue-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        started = threading.Event()
        release = threading.Event()
        prompts = []

        def controlled(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                prompts.append(params["prompt"][0]["text"])
                if len(prompts) == 1:
                    started.set()
                    release.wait(timeout=5)
                    return {"stopReason": "cancelled"}
                return {"stopReason": "end_turn"}
            return {}

        runner.ACP.call = controlled
        c1, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "first"})
        self.assertEqual(c1, 202)
        self.assertTrue(started.wait(timeout=3))

        # Second normal steer message while turn 1 is still active: must NOT be marked queued.
        c2, _, r2 = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "second steer"})
        self.assertEqual(c2, 202)
        live2 = json.loads(r2)["item"]
        self.assertFalse(live2.get("queued"))
        self.assertIn("session/cancel", [m for m, _ in self.acp_notifies])

        # Even if turn 1's user step lands in .db before cancel finishes, live2 stays visible in pending.
        _write_db(s.db_path, [(0, 14, 3, _make_user_step(text="first"))])
        s.db_stamp = None
        _, _, raw = self.request("GET", f"/v1/sessions/{sid}")
        items = json.loads(raw)["session"]["items"]
        live2_item = next((i for i in items if i["id"] == live2["id"]), None)
        self.assertIsNotNone(live2_item)
        self.assertFalse(live2_item.get("queued"))

        # Third message with invert=True (explicit queue) DOES mark queued=True.
        c3, _, r3 = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "third queued", "invert": True})
        self.assertEqual(c3, 202)
        self.assertTrue(json.loads(r3)["item"].get("queued"))

        release.set()
        for _ in range(80):
            if len(prompts) >= 3 and not s.turn:
                break
            time.sleep(0.05)
        self.assertEqual(len(prompts), 3)
        self.assertIn("second steer", prompts[1])
        self.assertIn("third queued", prompts[2])

    def test_native_steer_into_a_running_turn_is_marked_behind(self):
        # app-bugs#198: agy takes a message sent mid-turn only at its next step, minutes later while the
        # model writes a long tool call. The live copy says so (behind), so the app shows it waiting
        # behind that step instead of stuck on "Hand over". The turn's own first message is not behind.
        sid = "cli-steer-behind-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        started = threading.Event()
        release = threading.Event()
        prompts = []

        def controlled(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                prompts.append(params["prompt"][0]["text"])
                if len(prompts) == 1:
                    started.set()
                    release.wait(timeout=5)
                return {"stopReason": "end_turn"}
            return {}

        runner.ACP.call = controlled
        orig = runner.agy_steers
        runner.agy_steers = lambda: True
        try:
            c1, _, r1 = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "first"})
            self.assertEqual(c1, 202)
            self.assertFalse(json.loads(r1)["item"].get("behind"))
            self.assertTrue(started.wait(timeout=3))
            self.assertTrue(s.busy)
            c2, _, r2 = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "second"})
            self.assertEqual(c2, 202)
            live2 = json.loads(r2)["item"]
            self.assertTrue(live2.get("behind"))
            self.assertIs(live2.get("turn_start"), False)
            self.assertFalse(live2.get("queued"))
            self.assertNotIn("session/cancel", [m for m, _ in self.acp_notifies])
            _, _, raw = self.request("GET", f"/v1/sessions/{sid}")
            items = json.loads(raw)["session"]["items"]
            self.assertTrue(next(i for i in items if i["id"] == live2["id"]).get("behind"))
        finally:
            runner.agy_steers = orig
            release.set()

    def test_joining_a_swarm_loads_the_conversation_into_the_coordinators_process(self):
        # A chat loaded in its own folder's agy that joins a coordinator in another folder is served by
        # that folder's process from then on, which has never loaded it ("Session not found").
        import time

        own, theirs = tempfile.mkdtemp(), tempfile.mkdtemp()
        coord = self._create_cli_session("cli-coord-1", [])
        coord.cwd = theirs
        s = self._create_cli_session("cli-joins-1", [])
        s.cwd = own
        s.loaded = True
        self.assertTrue(s.loaded)
        s.meta["parent"] = coord.id
        self.assertFalse(s.loaded)

        self.fake_acp.cwd = os.path.realpath(theirs)
        code, _, _ = self.request("POST", f"/v1/sessions/{s.id}/messages", body={"text": "hi"})
        self.assertEqual(code, 202)
        for _ in range(100):
            if any(m == "session/prompt" for m, _ in self.acp_calls):
                break
            time.sleep(0.02)
        self.assertEqual([m for m, _ in self.acp_calls], ["session/load", "session/prompt"])
        self.assertTrue(s.loaded)

    def test_the_users_messages_reach_the_agent_with_the_time_they_sent_them(self):
        import time

        s = self._create_cli_session("cli-sent-at-1", [])
        sends = [({"text": "@parser 看一下"}, True), ({"text": "/swarm 修 bug"}, False),
                 ({"text": "board says hi", "by": "board"}, False)]
        for body, stamped in sends:
            self.acp_calls.clear()
            code, _, raw = self.request("POST", f"/v1/sessions/{s.id}/messages", body=body)
            self.assertEqual(code, 202)
            self.assertEqual(json.loads(raw)["item"]["text"], body["text"])  # the bubble has no time
            for _ in range(100):
                if any(m == "session/prompt" for m, _ in self.acp_calls):
                    break
                time.sleep(0.02)
            prompt = next(p for m, p in self.acp_calls if m == "session/prompt")["prompt"]
            text = prompt[0]["text"]
            self.assertTrue(text.startswith(body["text"]))
            self.assertEqual("<sent-at>" in text, stamped, text)
            if stamped:
                self.assertRegex(text, r"\n\n<sent-at>\d{4}-\d\d-\d\d \d\d:\d\d \(Asia/Shanghai\)</sent-at>$")
                self.assertEqual(runner.strip_hidden_blocks(text), body["text"])
            for _ in range(100):
                if not s.turn:
                    break
                time.sleep(0.02)

    def test_send_returns_202_immediately_on_slow_ensure_loaded_and_handles_load_failure(self):
        import time

        sid = "cli-async-load-1"
        s = self._create_cli_session(sid, [])
        self.assertFalse(s.loaded)

        load_started = threading.Event()
        allow_load = threading.Event()
        prompt_done = threading.Event()
        calls = []

        def slow_call(method, params, timeout=600, ready=True, account=None):
            calls.append((method, params))
            if method == "session/load":
                load_started.set()
                allow_load.wait(timeout=5)
                return {"models": {"currentModelId": "default-model", "availableModels": []}}
            if method == "session/prompt":
                prompt_done.set()
                return {"stopReason": "end_turn"}
            return {}

        runner.ACP.call = slow_call

        t0 = time.monotonic()
        code, _, raw = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "fast send"})
        elapsed_ms = (time.monotonic() - t0) * 1000
        self.assertEqual(code, 202)
        self.assertLess(elapsed_ms, 150.0)
        item = json.loads(raw)["item"]
        self.assertTrue(item["id"].startswith("live"))
        self.assertTrue(load_started.wait(timeout=2))
        self.assertFalse(s.loaded)

        # Release background load -> should load then prompt and clear turn
        allow_load.set()
        self.assertTrue(prompt_done.wait(timeout=3))
        for _ in range(50):
            if not s.turn and s.loaded:
                break
            time.sleep(0.02)
        self.assertTrue(s.loaded)
        self.assertFalse(s.turn)
        self.assertEqual([m for m, _ in calls], ["session/load", "session/prompt"])

        # Failure path: background ensure_loaded failure emits error item, clears turn & queue, does not deadlock
        sid_fail = "cli-async-fail-1"
        s_fail = self._create_cli_session(sid_fail, [])
        fail_started = threading.Event()
        allow_fail = threading.Event()

        def failing_call(method, params, timeout=600, ready=True, account=None):
            if method == "session/load":
                fail_started.set()
                allow_fail.wait(timeout=5)
                raise runner.AcpError("load boom")
            return {"stopReason": "end_turn"}

        runner.ACP.call = failing_call
        seq_before = runner.EVENTS.seq

        t0 = time.monotonic()
        c1, _, _ = self.request("POST", f"/v1/sessions/{sid_fail}/messages", body={"text": "first"})
        self.assertEqual(c1, 202)
        self.assertLess((time.monotonic() - t0) * 1000, 150.0)
        self.assertTrue(fail_started.wait(timeout=2))

        # Queue a second message while ensure_loaded is blocked
        c2, _, r2 = self.request("POST", f"/v1/sessions/{sid_fail}/messages", body={"text": "queued second", "invert": True})
        self.assertEqual(c2, 202)
        self.assertTrue(json.loads(r2)["item"].get("queued"))

        allow_fail.set()
        for _ in range(50):
            if not s_fail.turn:
                break
            time.sleep(0.02)
        self.assertFalse(s_fail.turn)
        self.assertEqual(s_fail.queue, [])
        self.assertEqual(s_fail.sent, {})
        evs = runner.EVENTS.since(seq_before, 0.05)
        err_items = [
            it
            for ev in evs
            if ev.get("type") == "items" and ev.get("session") == sid_fail
            for it in ev.get("upsert") or []
            if it.get("kind") == "error"
        ]
        self.assertTrue(any("load boom" in it.get("text", "") for it in err_items))

    def test_prompt_has_no_deadline_and_its_error_leaves_with_the_next_message(self):
        import time

        sid = "cli-steer-timeout-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        timeouts = []

        def failing_call(method, params, timeout=600, ready=True, account=None):
            timeouts.append((method, timeout))
            raise runner.AcpError("agy restarted")

        runner.ACP.call = failing_call
        c, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "steer"})
        self.assertEqual(c, 202)
        for _ in range(100):
            if any(p.get("kind") == "error" for p in s.pending) and not s.turn:
                break
            time.sleep(0.02)
        # A coordinator's turn can stay open longer than any deadline: the prompt waits for agy.
        self.assertIn(("session/prompt", None), timeouts)
        err = next(p for p in s.pending if p.get("kind") == "error")
        self.assertIn(err, s.pending)
        s.user_steps += 1  # the failed prompt's own message lands in the file
        s.items()
        self.assertIn(err, s.pending)
        s.user_steps += 1  # the next message: the old error must not hang under it
        s.items()
        self.assertNotIn(err, s.pending)

    def test_stale_pending_error_cleared_on_new_turn_reply_or_chunk(self):
        import time

        sid = "cli-stale-err-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True
        fail_now = [True]

        def acp_call(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                if fail_now[0]:
                    raise runner.AcpError("Internal error: You've hit your 5-hour limit")
                return {"stopReason": "end_turn"}
            return {}

        runner.ACP.call = acp_call

        # 1. Failed turn where the user step never lands on disk (user_steps stays 0, err.base == 1).
        c, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "first"})
        self.assertEqual(c, 202)
        for _ in range(100):
            if any(p.get("kind") == "error" for p in s.pending) and not s.turn:
                break
            time.sleep(0.02)
        err1 = next(p for p in s.pending if p.get("kind") == "error")
        # planner_base is internal and must not leak into wire items.
        wire_err = next(it for it in s.items() if it["id"] == err1["id"])
        self.assertNotIn("planner_base", wire_err)
        s.flush()

        # 2. Next turn is sent and succeeds while user_steps only reaches 1 (== err1["base"]):
        #    the old error must be cleared immediately and removed via SSE, not hang under the reply.
        seq_before = runner.EVENTS.seq
        fail_now[0] = False
        c2, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "second"})
        self.assertEqual(c2, 202)
        self.assertFalse(any(p.get("kind") == "error" for p in s.pending))
        for _ in range(100):
            if not s.turn:
                break
            time.sleep(0.02)
        s.user_steps = 1
        s.flush()
        self.assertFalse(any(it.get("kind") == "error" for it in s.items()))
        evs = runner.EVENTS.since(seq_before, 0.05)
        removed = [rid for ev in evs if ev.get("type") == "items" and ev.get("session") == sid for rid in (ev.get("remove") or [])]
        self.assertIn(err1["id"], removed)

        # 3. Failed turn followed by an out-of-band reply (planner_done advances without send()):
        #    even if user_steps did not advance past base, items() drops the stale error.
        fail_now[0] = True
        c3, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "third"})
        self.assertEqual(c3, 202)
        for _ in range(100):
            if any(p.get("kind") == "error" for p in s.pending) and not s.turn:
                break
            time.sleep(0.02)
        err2 = next(p for p in s.pending if p.get("kind") == "error")
        self.assertIn(err2, s.pending)
        s.planner_done += 1
        s.items()
        self.assertNotIn(err2, s.pending)

        # 4. Failed turn followed by a live streaming chunk (Session.chunk) clears the stale error.
        c4, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "fourth"})
        self.assertEqual(c4, 202)
        for _ in range(100):
            if any(p.get("kind") == "error" for p in s.pending) and not s.turn:
                break
            time.sleep(0.02)
        self.assertTrue(any(p.get("kind") == "error" for p in s.pending))
        s.chunk("agent", "new reply")
        self.assertFalse(any(p.get("kind") == "error" for p in s.pending))

        # 5. Failed turn that already wrote a partial planner step before failing keeps its own error.
        steps = [
            (0, 14, 3, _make_user_step(text="fifth")),
            (1, 15, 3, _make_planner_step(thought="partial")),
        ]
        def fail_after_writing(method, params, timeout=600, ready=True, account=None):
            if method == "session/prompt":
                _write_db(s.db_path, steps)
                raise runner.AcpError("Internal error: boom")
            return {}

        runner.ACP.call = fail_after_writing
        c5, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "fifth"})
        self.assertEqual(c5, 202)
        for _ in range(100):
            if any(p.get("kind") == "error" for p in s.pending) and not s.turn:
                break
            time.sleep(0.02)
        err3 = next(p for p in s.pending if p.get("kind") == "error")
        self.assertIn("Internal error: boom", err3["text"])
        self.assertEqual(s.planner_done, 1)
        self.assertEqual(err3["planner_base"], 1)
        s.read_db()
        s.items()
        self.assertIn(err3, s.pending)

    def test_slim_session_pagination_full_item_and_swarms_endpoint(self):
        coord = "coord-slim-1"
        wid = "worker-slim-1"
        long_thought = ("First line of deep reasoning\n" + ("detailed thought body " * 80)).strip()
        long_output = "X" * 500
        long_cmd = "echo " + ("Y" * 500)
        long_post = "Z" * 500

        steps = [
            (0, 14, 3, _make_user_step(text="Please investigate")),
            (1, 15, 3, _make_planner_step(thought=long_thought, answer="Initial answer")),
            (2, 132, 3, _make_tool_step(name="run_command", command=long_cmd, output=long_output, summary="run test")),
            (3, 14, 3, _make_user_step(text="Follow up")),
            (4, 132, 3, _make_tool_step(name="post_message", args={"text": long_post}, verb="Posted", summary="board", command=None, output="posted")),
            (5, 15, 3, _make_planner_step(thought="", answer="Final summary")),
        ]
        self._create_cli_session(coord, [(0, 14, 3, _make_user_step(text="Start swarm"))])
        self._create_cli_session(wid, steps)

        # 1) Default GET (always slim, no inline swarm_detail)
        code, _, raw_full = self.request("GET", f"/v1/sessions/{wid}")
        self.assertEqual(code, 200)
        doc_full = json.loads(raw_full)
        self.assertFalse(doc_full["has_older"])
        self.assertNotIn("swarm_detail", doc_full["session"])
        full_items = doc_full["session"]["items"]
        self.assertEqual([i["id"] for i in full_items], ["s0", "s1t", "s1a", "s2", "s3", "s4", "s5a"])
        self.assertNotIn("output", full_items[3]["tool"])
        self.assertEqual(full_items[5]["tool"]["post"], long_post)

        # 2) Slim + limit=2: counts visible items and keeps turn tools together, paginates cleanly with before=<oldest_id>
        code, _, raw_p1 = self.request("GET", f"/v1/sessions/{wid}?limit=2")
        self.assertEqual(code, 200)
        p1 = json.loads(raw_p1)
        self.assertNotIn("swarm_detail", p1["session"])
        self.assertTrue(p1["has_older"])
        self.assertEqual(p1["oldest_id"], "s3")
        self.assertEqual([i["id"] for i in p1["session"]["items"]], ["s3", "s4", "s5a"])
        # s4 tool stripped of output/args, but the board post itself stays: the board card shows it
        s4_tool = p1["session"]["items"][1]["tool"]
        self.assertEqual(s4_tool["name"], "post_message")
        for dropped in ("output", "args", "command", "cwd", "exit"):
            self.assertNotIn(dropped, s4_tool)
        self.assertEqual(s4_tool["post"], long_post)
        # s5a agent kept intact
        self.assertEqual(p1["session"]["items"][2]["text"], "Final summary")

        # Page 2 with before=s3 returns the entire first turn (s0, s1t, s1a, s2)
        code, _, raw_p2 = self.request("GET", f"/v1/sessions/{wid}?slim=1&limit=2&before=s3")
        self.assertEqual(code, 200)
        p2 = json.loads(raw_p2)
        self.assertFalse(p2["has_older"])
        self.assertEqual(p2["oldest_id"], "s0")
        self.assertEqual([i["id"] for i in p2["session"]["items"]], ["s0", "s1t", "s1a", "s2"])
        self.assertEqual(p2["session"]["items"][2]["text"], "Initial answer")
        self.assertNotIn("output", p2["session"]["items"][3]["tool"])
        self.assertNotIn("command", p2["session"]["items"][3]["tool"])
        slim_thought = p2["session"]["items"][1]["text"]
        self.assertTrue(slim_thought.startswith("First line of deep reasoning\n") and len(slim_thought) <= runner.SLIM_THOUGHT_MAX + 1)

        # Concatenating all pages reproduces exact order with zero duplicates or gaps
        combined = [i["id"] for i in (p2["session"]["items"] + p1["session"]["items"])]
        self.assertEqual(combined, [i["id"] for i in full_items])

        # Numeric ord cursor also works
        s3_ord = p1["session"]["items"][0]["ord"]
        code, _, raw_ord = self.request("GET", f"/v1/sessions/{wid}?slim=1&limit=2&before={s3_ord}")
        self.assertEqual(code, 200)
        self.assertEqual([i["id"] for i in json.loads(raw_ord)["session"]["items"]], ["s0", "s1t", "s1a", "s2"])

        # Full item endpoint still returns complete untruncated tool output and thought
        code, _, raw_tool = self.request("GET", f"/v1/sessions/{wid}/items/s2")
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(raw_tool)["item"]["tool"]["output"], long_output)
        self.assertEqual(json.loads(raw_tool)["item"]["tool"]["command"], long_cmd)

        code, _, raw_th = self.request("GET", f"/v1/sessions/{wid}/items/s1t")
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(raw_th)["item"]["text"], long_thought)

        self.assertEqual(self.request("GET", f"/v1/swarms/{coord}")[0], 404)
        self.assertEqual(self.request("GET", f"/v1/sessions/{wid}?limit=0")[0], 400)

    def test_visible_turn_pagination_heavy_tools_and_safety_cap(self):
        # 1) Replica of app-bugs#335 (57c4d1e3): 1 cited inbox + 438 folded tool/thought/note + 2 NO_REPLY turns
        heavy = [{"id": "s0", "ord": 0, "kind": "inbox", "cite": "Fix bug", "sender": "lead", "text": "Fix bug"}]
        self.assertTrue(runner.is_visible_page_item(heavy[0]))
        for i in range(1, 439):
            kind = "thought" if i % 6 == 0 else "note" if i % 19 == 0 else "tool"
            it = {"id": f"s{i}", "ord": i * 4, "kind": kind, "text": "step"}
            if kind == "tool":
                it["tool"] = {"name": "run_command", "status": "done"}
            heavy.append(it)
        heavy.append({"id": "s529a", "ord": 2117, "kind": "agent", "text": "NO_REPLY"})
        heavy.append({"id": "s530", "ord": 2120, "kind": "inbox", "sender": "peer", "text": "sync check"})
        heavy.append({"id": "s531a", "ord": 2125, "kind": "agent", "text": "NO_REPLY"})

        selected, has_older = runner.select_page_items(heavy, limit=80)
        self.assertFalse(has_older)
        self.assertEqual(len(selected), 442)
        self.assertEqual(selected[0]["id"], "s0")

        # limit=1 stays a lightweight 1-item probe
        probe, probe_older = runner.select_page_items(heavy, limit=1)
        self.assertTrue(probe_older)
        self.assertEqual([x["id"] for x in probe], ["s531a"])

        # 2) Multi-turn heavy-tool session with interleaved silent NO_REPLY turn and visible tool blocks
        multi = []
        ord_v = 0
        for t in range(1, 4):
            multi.append({"id": f"u{t}", "ord": ord_v, "kind": "user", "text": f"Prompt {t}"})
            ord_v += 1
            for k in range(25):
                multi.append({"id": f"t{t}_{k}", "ord": ord_v, "kind": "tool",
                              "tool": {"name": "read_file", "status": "done"}})
                ord_v += 1
            if t == 2:
                multi.append({"id": "q2", "ord": ord_v, "kind": "tool",
                              "tool": {"name": "ask_question", "status": "done"}})
                ord_v += 1
            multi.append({"id": f"a{t}", "ord": ord_v, "kind": "agent", "text": f"Answer {t}"})
            ord_v += 1
            if t == 2:
                multi.append({"id": "si1", "ord": ord_v, "kind": "inbox", "sender": "bot", "text": "ping"})
                ord_v += 1
                for k in range(15):
                    multi.append({"id": f"st_{k}", "ord": ord_v, "kind": "tool",
                                  "tool": {"name": "read_file", "status": "done"}})
                    ord_v += 1
                multi.append({"id": "sa1", "ord": ord_v, "kind": "agent", "text": "NO_REPLY"})
                ord_v += 1

        # Simulate continuous Session.page() cursor walk with limit=2
        sid = "heavy-multi-1"
        self._create_cli_session(sid, [(0, 14, 3, _make_user_step(text="placeholder"))])
        sess = runner.STORE.sessions[sid]
        sess.items = lambda: list(multi)
        collected = []
        before = None
        for _ in range(10):
            detail, older, oldest_id = sess.page(limit=2, before=before)
            page_ids = [i["id"] for i in detail["items"]]
            self.assertTrue(len(page_ids) > 0)
            collected = page_ids + collected
            if not older:
                break
            before = oldest_id
        self.assertEqual(collected, [i["id"] for i in multi])

        # 3) Safety cap on extreme single turn (1900 tools): caps each page at PAGE_RAW_MIN (800), seamless cursors
        giant = [{"id": "g_u", "ord": 0, "kind": "user", "text": "huge task"}]
        for i in range(1, 1901):
            giant.append({"id": f"g_{i}", "ord": i, "kind": "tool",
                          "tool": {"name": "run_command", "status": "done"}})
        giant.append({"id": "g_a", "ord": 1901, "kind": "agent", "text": "done"})
        sess.items = lambda: list(giant)

        d1, o1, oid1 = sess.page(limit=80)
        self.assertEqual(len(d1["items"]), runner.PAGE_RAW_MIN)
        self.assertTrue(o1)
        d2, o2, oid2 = sess.page(limit=80, before=oid1)
        self.assertEqual(len(d2["items"]), runner.PAGE_RAW_MIN)
        self.assertTrue(o2)
        d3, o3, oid3 = sess.page(limit=80, before=oid2)
        self.assertEqual(len(d3["items"]), 302)
        self.assertFalse(o3)
        self.assertEqual(oid3, "g_u")
        self.assertEqual(
            [i["id"] for i in (d3["items"] + d2["items"] + d1["items"])],
            [i["id"] for i in giant],
        )

        # 4) Visibility predicate edge cases
        self.assertTrue(runner.is_visible_page_item({"kind": "tool", "tool": {"name": "ask_question", "status": "done"}}))
        self.assertFalse(runner.is_visible_page_item({"kind": "tool", "tool": {"name": "ask_question", "status": "running"}}))
        self.assertTrue(runner.is_visible_page_item({"kind": "tool", "tool": {"name": "write_file", "status": "done", "artifact": {"relPath": "a.html"}}}))
        self.assertFalse(runner.is_visible_page_item({"kind": "tool", "tool": {"name": "write_file", "status": "done", "artifact": {"relPath": "a.html", "userFacing": False}}}))
        self.assertFalse(runner.is_visible_page_item({"kind": "tool", "tool": {"name": "write_file", "status": "failed", "artifact": {"relPath": "a.html"}}}))
        self.assertFalse(runner.is_visible_page_item({"kind": "agent", "text": "   "}))
        self.assertFalse(runner.is_visible_page_item({"kind": "agent", "text": "NO_REPLY"}))
        self.assertTrue(runner.is_visible_page_item({"kind": "error", "text": "boom"}))

    def test_hand_picked_icon_and_color(self):
        wid = "worker-icon-1"
        self._create_cli_session(wid, [(0, 14, 3, _make_user_step(text="Audit the data"))])

        code, _, _ = self.request("POST", f"/v1/sessions/{wid}/organize", {"shape": "flask", "color": "#1B695E"})
        self.assertEqual(code, 200)
        summ = runner.STORE.sessions[wid].summary()
        self.assertEqual((summ["shape"], summ["color"]), ("flask", "#1B695E"))
        self.assertNotIn("face", summ)

        # Back to automatic: an empty value drops the choice, and the app picks again.
        self.request("POST", f"/v1/sessions/{wid}/organize", {"shape": "", "color": None})
        summ = runner.STORE.sessions[wid].summary()
        self.assertEqual((summ["shape"], summ["color"]), (None, None))

    def test_agent_look_follows_the_agent(self):
        # An agent's mark is drawn from its name: a restart or another engine gives it a new conversation,
        # and what Ada picked by hand goes with it; the runner hands out no colors of its own.
        self._create_cli_session("look-old", [(0, 14, 3, _make_user_step(text="old"))])
        self._create_cli_session("look-new", [(0, 14, 3, _make_user_step(text="new"))])
        self.request("POST", "/v1/sessions/look-old/organize", {"shape": "cloud", "color": "#22663A"})
        with mock.patch.object(runner.STORE, "board_names", {}), mock.patch.object(runner.STORE, "board_labels", {}), \
                mock.patch.object(runner.STORE, "board_wakes", {}):
            runner.STORE.board_directory({"agents": {"face-seed": {"session": "look-old"}}})
            runner.STORE.board_directory({"agents": {"face-seed": {"session": "look-new"}}})
            mine = runner.STORE.org["sessions"]["look-new"]
            self.assertEqual((mine.get("shape"), mine.get("color"), mine.get("face")), ("cloud", "#22663A", None))
            self.assertNotIn("auto_color", mine)
            with runner.STORE.lock:
                sender = runner.STORE._sender_locked(runner.STORE.sessions["look-new"])
            self.assertEqual((sender["key"], sender["member"]), ("face-seed", True))

    def test_sse_ahead_follower_gets_reset(self):
        # A follower ahead of this log (its number is from before a restart) gets a reset, even without a boot:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("GET", f"/v1/events?since={runner.EVENTS.seq + 5000}&boot=")
            resp = conn.getresponse()
            while not (line := resp.readline().decode("utf-8", "replace")).startswith("data:"):
                pass
            first = json.loads(line[5:].strip())
            self.assertEqual((first["type"], first["boot"]), ("reset", runner.EVENTS.boot))
        finally:
            conn.close()


class CliHintTest(unittest.TestCase):
    def test_strips_agy_hint(self):
        hint = "Run /swarm board (default shortcut alt+s) to open the live board."
        self.assertEqual(runner.strip_cli_hints("Done.\n\n" + hint), "Done.")
        self.assertEqual(runner.strip_cli_hints(hint), "")
        keep = "Run /x (default shortcut a) inline is kept mid-line: no"
        self.assertEqual(runner.strip_cli_hints("say " + keep), "say " + keep)



class InboxSenderTest(unittest.TestCase):
    def test_subagent_report_is_signed_by_its_role(self):
        meta = _pb_bytes(1, _pb_varint(1, 1795916858))
        note = _pb_bytes(2, _pb_bytes(1, "Message from Infra DeepSeek Fixer (self)") + _pb_bytes(10, _pb_bytes(1, "Fixed.")))
        step = _pb_varint(1, 101) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(114, note)
        items = runner.step_items(3, 101, 3, step)
        self.assertEqual([(i["kind"], i["sender"], i["text"]) for i in items], [("inbox", "Infra DeepSeek Fixer", "Fixed.")])

    def test_agy_schedule_timer_and_cron_are_wakes_while_task_stays_note(self):
        def mk101(title, body, ts=1795916858):
            meta = _pb_bytes(1, _pb_varint(1, ts))
            note = _pb_bytes(2, _pb_bytes(1, title) + _pb_bytes(10, _pb_bytes(1, body)))
            return _pb_varint(1, 101) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(114, note)

        timer = runner.step_items(4, 101, 3, mk101("1h 30m timer: Timer has expired", "> 08:42 续巡"))
        self.assertEqual([(i["kind"], i.get("source")) for i in timer], [("wake", "timer")])

        cron = runner.step_items(5, 101, 3, mk101("cron (every 15 minutes): Cron trigger #1", "> 巡检"))
        self.assertEqual([(i["kind"], i.get("source")) for i in cron], [("wake", "timer")])

        # A background command mentioning "Cron" in its summary must NOT be misread as a cron timer,
        # whether it finishes or hits Notification timeout reached.
        task = runner.step_items(6, 101, 3, mk101("Check Cron status finished", 'Task id "abc/task-6" finished with result:\n0'))
        self.assertEqual([(i["kind"], i.get("source"), i["text"]) for i in task], [("note", None, "Check Cron status finished")])
        timeout_task = runner.step_items(
            7, 101, 3,
            mk101("Check Cron status: Notification timeout reached",
                  "Background command is still running after 120s: check-cron"),
        )
        self.assertEqual([(i["kind"], i.get("source"), i["text"]) for i in timeout_task],
                         [("note", None, "Check Cron status: Notification timeout reached")])


class IdleTaskWakeTest(_SwarmdHTTPTestBase):
    def test_agy_background_task_waking_idle_turn_becomes_task_wake(self):
        def mk101(title, body, ts, msg_type="task_notification", sender=""):
            meta = _pb_bytes(1, _pb_varint(1, ts))
            note = _pb_bytes(2, _pb_bytes(1, title) + _pb_bytes(10, _pb_bytes(1, body)))
            if msg_type:
                note += _pb_bytes(3, msg_type)
            if sender:
                note += _pb_bytes(4, _pb_bytes(3, sender) + _pb_bytes(4, body))
            return _pb_varint(1, 101) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(114, note)

        t0 = 1796200000
        # Mid-turn task completion (after a tool step) stays a note; post-reply task completion
        # (after an agent reply) wakes a new turn and becomes kind="wake", source="task".
        s = self._create_cli_session("agy-task-wake", [
            (0, 14, 3, _make_user_step(text="run checks", ts=t0)),
            (1, 132, 3, _make_tool_step(summary="first", ts=t0 + 1)),
            (2, 101, 3, mk101("First check finished", 'Task id "x/task-1" finished with result:\n0', ts=t0 + 2)),
            (3, 15, 3, _make_planner_step(answer="Waiting for the long check.", ts=t0 + 3)),
            (4, 101, 3, mk101("Long check finished", 'Task id "x/task-2" finished with result:\n0', ts=t0 + 600)),
            (5, 15, 3, _make_planner_step(answer="Long check passed.", ts=t0 + 605)),
        ])
        s.apply_db(s.load_db())
        by_id = {it["id"]: it for it in s.db_items}
        self.assertEqual(by_id["s2"]["kind"], "note")
        self.assertNotIn("_task_wake", by_id["s2"])
        self.assertEqual((by_id["s4"]["kind"], by_id["s4"].get("source")), ("wake", "task"))

    def test_notification_timeout_and_idle_task_wakes_split_turn_from_no_reply(self):
        # app-bugs#332: Notification timeout reached / canceled / idle-task notices arriving after a
        # visible agent reply must promote to kind="wake", source="task" so a following NO_REPLY turn
        # never merges into (or silences) the preceding visible reply.
        def mk101(title, body, ts, msg_type="task_notification", sender="sid/task-1"):
            meta = _pb_bytes(1, _pb_varint(1, ts))
            note = _pb_bytes(2, _pb_bytes(1, title) + _pb_bytes(10, _pb_bytes(1, body)))
            if msg_type:
                note += _pb_bytes(3, msg_type)
            if sender:
                note += _pb_bytes(4, _pb_bytes(3, sender) + _pb_bytes(4, body))
            return _pb_varint(1, 101) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(114, note)

        t0 = 1796210000
        s = self._create_cli_session("agy-timeout-wake", [
            (0, 14, 3, _make_user_step(text="现在状态如何", ts=t0)),
            (1, 132, 3, _make_tool_step(summary="check status", ts=t0 + 1)),
            (2, 101, 3, mk101("Mid-turn worker: Notification timeout reached",
                              "Background command is still running after 60s: worker", ts=t0 + 2)),
            (3, 15, 3, _make_planner_step(answer="两路进程都在稳步推进。", ts=t0 + 5)),
            (4, 101, 3, mk101("Worker A: Notification timeout reached",
                              "Background command is still running after 480s: worker-a", ts=t0 + 180)),
            (5, 132, 3, _make_tool_step(summary="poll worker a", ts=t0 + 181)),
            (6, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t0 + 185)),
            (7, 101, 3, mk101("Worker B: Notification timeout reached",
                              "Background command is still running after 900s: worker-b", ts=t0 + 200)),
            (8, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t0 + 205)),
            (9, 101, 3, mk101("Outstanding background tasks",
                              "[Notice] The conversation has been idle for 30m with background tasks still running.",
                              ts=t0 + 2000, msg_type="", sender="system")),
            (10, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t0 + 2005)),
            (11, 101, 3, mk101("Worker C was canceled",
                               'Task id "sid/task-3" was canceled with result:\nTool execution was canceled',
                               ts=t0 + 2100)),
            (12, 15, 3, _make_planner_step(answer="Worker C canceled.", ts=t0 + 2105)),
            (13, 101, 3, mk101("System Message",
                               "[Notice] All your subagents and background tasks have been stopped due to server restart.",
                               ts=t0 + 2200, msg_type="", sender="system")),
        ])
        s.apply_db(s.load_db())
        by_id = {it["id"]: it for it in s.db_items}
        # Mid-turn timeout stays a hidden note (no internal _task_wake leaked).
        self.assertEqual(by_id["s2"]["kind"], "note")
        self.assertNotIn("_task_wake", by_id["s2"])
        # Post-reply task notifications & idle-task notice promote to task wakes.
        for sid_key in ("s4", "s7", "s9", "s11"):
            self.assertEqual((by_id[sid_key]["kind"], by_id[sid_key].get("source")), ("wake", "task"), sid_key)
        # Passive server-restart System Message is never promoted to a task wake.
        self.assertEqual(by_id["s13"]["kind"], "note")
        self.assertNotIn("_task_wake", by_id["s13"])
        # Silent-turn classification splits at task wakes so s3 is NOT silenced by s6/s8/s10 NO_REPLY.
        silent = runner.silent_turn_steps(s.steps)
        self.assertNotIn(3, silent)
        self.assertIn(6, silent)
        self.assertIn(8, silent)
        self.assertIn(10, silent)
        self.assertNotIn(12, silent)
        # Visible reply s3 stays in items() right before s4 wake(task).
        kinds_after_user = [(it["id"], it["kind"], it.get("source")) for it in s.items() if it["id"] in ("s0", "s3a", "s4", "s6a", "s7", "s8a")]
        self.assertEqual(kinds_after_user, [
            ("s0", "user", None),
            ("s3a", "agent", None),
            ("s4", "wake", "task"),
            ("s6a", "agent", None),
            ("s7", "wake", "task"),
            ("s8a", "agent", None),
        ])



if __name__ == "__main__":
    unittest.main()


class BoardPostsTest(unittest.TestCase):
    def test_plain_result_has_no_posts_and_spawn_carries_its_brief(self):
        items = runner.step_items(0, 132, 3, _make_tool_step(
            name="read_board", args={"since": 9}, verb="Read", icon="forum",
            summary="no new messages", command=None, output="No messages since #9."))
        self.assertNotIn("posts", items[0]["tool"])
        items = runner.step_items(1, 132, 3, _make_tool_step(
            name="swarm", args={"action": "add", "name": "parser", "brief": "You own src/parser.rs."},
            verb="Spawned", icon="robot_2", summary="worker @parser", command=None, output="{}"))
        self.assertEqual(items[0]["tool"]["member"], "parser")
        self.assertEqual(items[0]["tool"]["post"], "You own src/parser.rs.")


class ToolDurationTest(unittest.TestCase):
    def test_finished_step_carries_seconds_from_start_to_end(self):
        items = runner.step_items(0, 132, 3, _make_tool_step(
            command="sleep 2", times={6: (1795220142, 300000000), 8: (1795220144, 800000000)}))
        self.assertEqual(items[0]["tool"]["secs"], 2.5)

    def test_step_without_times_has_no_seconds(self):
        items = runner.step_items(0, 132, 3, _make_tool_step(command="true"))
        self.assertNotIn("secs", items[0]["tool"])


class AppPrefsTest(unittest.TestCase):
    def test_prefs_round_trip_and_skip_appearance(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(runner, "APP_PREFS_FILE", os.path.join(d, "p.json")):
            self.assertEqual(runner.app_prefs(), {})
            self.assertEqual(runner.write_app_prefs({"sendAudioAttachment": True, "appearance": "dark"}), {"sendAudioAttachment": True})
            runner.write_app_prefs({"hideThinking": False})
            self.assertEqual(runner.app_prefs(), {"sendAudioAttachment": True, "hideThinking": False})

    def test_unchanged_or_unknown_prefs_tell_nobody(self):
        """An app sends up what the list lacks and refetches the list on `list`: answering that with `list` loops."""
        with tempfile.TemporaryDirectory() as d, mock.patch.object(runner, "APP_PREFS_FILE", os.path.join(d, "p.json")), \
                mock.patch.object(runner.STORE, "_emit_list_locked") as emit:
            runner.write_app_prefs({"hideThinking": False})
            self.assertEqual(emit.call_count, 1)
            runner.write_app_prefs({"hideThinking": False})
            runner.write_app_prefs({"appearance": "light"})
            self.assertEqual(emit.call_count, 1)
            self.assertEqual(runner.app_prefs(), {"hideThinking": False})


class ControlTest(_SwarmdHTTPTestBase):
    """GET/POST /v1/control: every setting the app offers, for the board's settings tool."""

    def test_list_and_change_each_kind(self):
        runner.STORE.models = [{"id": "m1", "name": "Model One"}, {"id": "m2", "name": "Model Two"}]
        prefs = os.path.join(self.state_dir, "app-prefs.json")
        with mock.patch.object(runner, "APP_PREFS_FILE", prefs), \
                mock.patch.object(runner, "plugins", lambda: [{"name": "acme-things", "enabled": True}]), \
                mock.patch.object(runner, "agy_version", lambda: ""), \
                mock.patch.object(runner, "set_plugin") as set_plugin:
            status, _, raw = self.request("GET", "/v1/control")
            self.assertEqual(status, 200)
            body = json.loads(raw)
            rows = {r["key"]: r for r in body["settings"]}
            self.assertEqual(rows["defaultModel"]["options"], ["m1", "m2"])
            self.assertNotIn("appearance", rows)
            self.assertNotIn("hideThinking", rows)
            self.assertNotIn("sections", rows)
            self.assertIs(rows["plugin:acme-things"]["value"], True)

            def change(key, value):
                status, _, raw = self.request("POST", "/v1/control", body={"key": key, "value": value})
                return status, json.loads(raw)

            self.assertEqual(change("defaultModel", "m2")[1]["value"], "m2")
            self.assertEqual(runner.STORE.default_model, "m2")
            self.assertEqual(change("defaultModel", "nope")[0], 400)
            self.assertEqual(change("agentMode", "plan")[1]["value"], "plan")
            # Direct /v1/prefs endpoint still syncs app preferences pushed by swarmd.
            seq = runner.EVENTS.seq
            self.assertEqual(runner.write_app_prefs({"hideRevive": True, "textScale": 1.16, "hideThinking": False}),
                             {"hideRevive": True, "textScale": 1.16, "hideThinking": False})
            self.assertIn("list", [e["type"] for e in runner.EVENTS.since(seq, 0.05)])
            listed = json.loads(self.request("GET", "/v1/sessions")[2])
            self.assertNotIn("prefs", listed)
            self.assertEqual(listed["appPrefs"], {"hideRevive": True, "textScale": 1.16, "hideThinking": False})
            # A device's own appearance is not taken or handed back.
            runner.write_app_prefs({"appearance": "dark"})
            self.assertNotIn("appearance", runner.app_prefs())
            self.assertEqual(change("plugin:acme-things", False)[0], 200)
            set_plugin.assert_called_once_with("acme-things", False)
            self.assertEqual(change("instructions:gemini", "Gemini brief.")[1]["key"], "instructions:gemini")
            self.assertEqual(change("instructions:agentix", "Shared rules.")[1]["value"], "Shared rules.")
            self.assertEqual(change("instructions:claude", "Claude rules.")[1]["value"], "Claude rules.")
            self.assertEqual(change("instructions:codex", "Codex rules.")[1]["value"], "Codex rules.")
            # Writing instructions:codex must NOT overwrite shared ~/AGENTS.md.
            with open(runner.AGENTIX_INSTRUCTIONS_FILE, encoding="utf-8") as f:
                self.assertEqual(f.read(), "Shared rules.")
            with open(runner.CODEX_INSTRUCTIONS_FILE, encoding="utf-8") as f:
                self.assertEqual(f.read(), "Codex rules.")
            self.assertEqual(change("codex-rule:/extra", "Codex dir rule.")[1]["key"], "codex-rule:extra.md")
            self.assertEqual(change("codex-rule:/extra", "")[1]["value"], None)
            self.assertEqual(change("instructions:nope", "x")[0], 404)
            self.assertEqual(change("rule:style", "No semicolons.")[1], {"key": "rule:style.md", "group": "Instructions",
                                                                       "label": "Antigravity rule (always_on)", "value": "No semicolons."})
            self.assertEqual(change("rule:style", "")[1]["value"], None)
            self.assertEqual(change("bogus", 1)[0], 404)


class VoiceRecordingBlockTest(unittest.TestCase):
    def test_transcript_hides_the_audio_note(self):
        sent = "修一下 parser\n\n<voice-recording>\n原始录音：\n/x/voice/a.wav\n</voice-recording>"
        self.assertEqual(runner.strip_hidden_blocks(sent), "修一下 parser")
        items = runner.step_items(0, 14, 3, _make_user_step(sent), sid="abc-123")
        self.assertEqual(items[0]["text"], "修一下 parser")
        self.assertEqual(runner.strip_hidden_blocks("plain text"), "plain text")

    def test_sent_at_line(self):
        # 2026-12-01 12:14 UTC is 20:14 in Shanghai
        self.assertEqual(runner.sent_at_block(1796127240), "<sent-at>2026-12-01 20:14 (Asia/Shanghai)</sent-at>")
        both = "hi\n\n<voice-recording>\n/x.wav\n</voice-recording>\n\n" + runner.sent_at_block(0)
        self.assertEqual(runner.strip_hidden_blocks(both), "hi")


class SessionInfoPartsTest(unittest.TestCase):
    """Context and time breakdowns built from agy's metadata (shapes taken from a real conversation)."""

    def test_antigravity_prices_each_display_name_at_its_own_list_price(self):
        """agy reports a display name per call ("Gemini 4 Neon (High)"), and serves Claude too, so a
        conversation that switched model is priced call by call. Gemini caches implicitly: a read is
        0.05x its input price and the write costs nothing extra."""
        c = runner.Cost("gemini-4-neon")
        c.add("Gemini 4 Neon (High)", input=200_000, cache_read=800_000, output=50_000)
        c.add("Claude Opus 5.5", input=100_000, output=10_000)
        got = c.result()
        want = (200_000 * 3 + 800_000 * 0.15 + 50_000 * 15 + 100_000 * 4 + 10_000 * 20) / 1e6
        self.assertAlmostEqual(got["total"], round(want, 6), places=9)
        self.assertEqual(sorted(m["name"] for m in got["models"]), ["Claude Opus 5.5", "Gemini 4 Neon"])
        self.assertFalse(got["estimated"])

    def test_context_splits_messages_and_thinking(self):
        calls = [
            {"stepIndices": [1], "chatModel": {"usage": {"thinkingOutputTokens": "300"}}},
            {"stepIndices": [3], "chatModel": {"usage": {}, "chatStartMetadata": {"contextWindowMetadata": {
                "estimatedTokensUsed": 2200, "maxContextTokens": 512000, "tokenBreakdown": {"groups": [
                    {"name": "System Prompt", "type": "TOKEN_TYPE_SYSTEM_PROMPT", "numTokens": 400},
                    {"name": "Tools", "type": "TOKEN_TYPE_TOOLS", "numTokens": 300},
                    {"name": "Mcp Tools", "type": "TOKEN_TYPE_MCP_TOOLS", "numTokens": 100},
                    {"name": "Subagents", "type": "TOKEN_TYPE_SUBAGENTS", "numTokens": 50},
                    {"name": "Chat Messages", "type": "TOKEN_TYPE_CHAT_MESSAGES", "numTokens": 1350, "children": [
                        {"name": "0: USER_INPUT", "numTokens": 100},
                        {"name": "1: PLANNER_RESPONSE", "numTokens": 500},
                        {"name": "2: GENERIC", "numTokens": 700},
                        {"name": "3: SYSTEM_MESSAGE", "numTokens": 50},
                    ]},
                ]}}}}},
        ]
        c = runner.context_parts(calls)
        self.assertEqual((c["used"], c["max"]), (2200, 512000))
        got = {g["key"]: g["tokens"] for g in c["groups"]}
        self.assertEqual(got, {"system": 400, "tools": 400, "user": 100, "thinking": 300, "replies": 200,
                               "results": 700, "notices": 50, "other": 50})
        self.assertEqual([g["key"] for g in c["groups"]][:2], ["system", "tools"])

    def test_context_prefers_real_usage_over_media_overestimate_and_calibrates_groups(self):
        # Regression for app-bugs#321/#324: reading PDFs causes agy's local estimatedTokensUsed
        # and GENERIC (results) breakdown to overestimate by >2x (772K vs real API 348K / 512K).
        calls = [
            {"stepIndices": [10], "chatModel": {"usage": {"thinkingOutputTokens": "20964"}}},
            {"stepIndices": [117], "chatModel": {
                "usage": {"inputTokens": "3833", "cacheReadTokens": "343870", "outputTokens": "900"},
                "chatStartMetadata": {"contextWindowMetadata": {
                    "estimatedTokensUsed": 772257, "maxContextTokens": 512000,
                    "tokenBreakdown": {"groups": [
                        {"name": "System Prompt", "type": "TOKEN_TYPE_SYSTEM_PROMPT", "numTokens": 3110},
                        {"name": "Tools", "type": "TOKEN_TYPE_TOOLS", "numTokens": 6827},
                        {"name": "Mcp Tools", "type": "TOKEN_TYPE_MCP_TOOLS", "numTokens": 1999},
                        {"name": "Skills", "type": "TOKEN_TYPE_SKILLS", "numTokens": 6858},
                        {"name": "Rules", "type": "TOKEN_TYPE_RULES", "numTokens": 5960},
                        {"name": "Subagents", "type": "TOKEN_TYPE_SUBAGENTS", "numTokens": 598},
                        {"name": "Chat Messages", "type": "TOKEN_TYPE_CHAT_MESSAGES", "numTokens": 746905, "children": [
                            {"name": "0: USER_INPUT", "numTokens": 1838},
                            {"name": "10: PLANNER_RESPONSE", "numTokens": 44977},
                            {"name": "67: GENERIC", "numTokens": 676614},
                            {"name": "1: SYSTEM_MESSAGE", "numTokens": 23476},
                        ]},
                    ]},
                }},
            }},
        ]
        c = runner.context_parts(calls)
        self.assertEqual((c["used"], c["max"]), (347703, 512000))
        got = {g["key"]: g["tokens"] for g in c["groups"]}
        self.assertEqual(sum(got.values()), 347703)
        # Non-media groups stay faithful; media-bloated results absorbs the excess (347703 - 95643 = 252060).
        self.assertEqual(got["system"], 3110)
        self.assertEqual(got["tools"], 8826)
        self.assertEqual(got["thinking"], 20964)
        self.assertEqual(got["replies"], 24013)
        self.assertEqual(got["results"], 252060)

        # agy_context_used returns real 347703 (not 772257), so 500k auto-compact does NOT misfire.
        s = runner.Session("eeeeeeee-5555-5555-5555-555555555555", "cli")
        s.loaded_in = ("antigravity", "/tmp")
        s.user_steps = 2
        s.planner_done = 10
        with mock.patch.object(runner, "_agy_generator_metadata", return_value=calls):
            self.assertEqual(runner._agy_context_usage(s)[0], 347703)
            with mock.patch.object(runner, "AUTO_COMPACT_SETTLE", 0), \
                 mock.patch.object(runner.STORE, "rpc") as mock_rpc:
                self.assertFalse(runner.STORE._run_auto_compact(s, 500000))
                mock_rpc.assert_not_called()

    def test_context_usage_fallback_cache_write_and_proportional_calibration(self):
        # 1. Real usage 0 / absent falls back to estimatedTokensUsed in both context_parts and agy_context_used.
        fallback_calls = [{"stepIndices": [1], "chatModel": {
            "usage": {"inputTokens": "0", "cacheReadTokens": "0"},
            "chatStartMetadata": {"contextWindowMetadata": {
                "estimatedTokensUsed": 15000, "maxContextTokens": 512000,
                "tokenBreakdown": {"groups": [
                    {"name": "System Prompt", "type": "TOKEN_TYPE_SYSTEM_PROMPT", "numTokens": 5000},
                    {"name": "Chat Messages", "type": "TOKEN_TYPE_CHAT_MESSAGES", "numTokens": 10000, "children": [
                        {"name": "1: GENERIC", "numTokens": 10000},
                    ]},
                ]},
            }},
        }}]
        c = runner.context_parts(fallback_calls)
        self.assertEqual(c["used"], 15000)
        self.assertEqual({g["key"]: g["tokens"] for g in c["groups"]}, {"system": 5000, "results": 10000})
        s = runner.Session("ffffffff-6666-6666-6666-666666666666", "cli")
        with mock.patch.object(runner, "_agy_generator_metadata", return_value=fallback_calls):
            self.assertEqual(runner._agy_context_usage(s)[0], 15000)

        # 2. cacheWriteTokens is included alongside inputTokens + cacheReadTokens.
        cw_calls = [{"stepIndices": [2], "chatModel": {
            "usage": {"inputTokens": "50", "cacheWriteTokens": "12000", "cacheReadTokens": "38000"},
            "chatStartMetadata": {"contextWindowMetadata": {
                "estimatedTokensUsed": 55000, "maxContextTokens": 200000,
                "tokenBreakdown": {"groups": [
                    {"name": "System Prompt", "type": "TOKEN_TYPE_SYSTEM_PROMPT", "numTokens": 11000},
                    {"name": "Chat Messages", "type": "TOKEN_TYPE_CHAT_MESSAGES", "numTokens": 44000, "children": [
                        {"name": "1: USER_INPUT", "numTokens": 22000},
                        {"name": "2: GENERIC", "numTokens": 22000},
                    ]},
                ]},
            }},
        }}]
        c2 = runner.context_parts(cw_calls)
        self.assertEqual(c2["used"], 50050)
        got2 = {g["key"]: g["tokens"] for g in c2["groups"]}
        self.assertEqual(sum(got2.values()), 50050)
        # Normal ~10% text drift scales proportionally (1:2:2 ratio preserved).
        self.assertEqual(got2, {"system": 10010, "user": 20020, "results": 20020})

        # 3. Small session with image bloat where non_results > real used falls back to proportional
        # scaling cleanly (never produces negative or zeroed-out results, sum == real used).
        small_img_calls = [{"stepIndices": [3], "chatModel": {
            "usage": {"inputTokens": "2658", "cacheReadTokens": "38434"},
            "chatStartMetadata": {"contextWindowMetadata": {
                "estimatedTokensUsed": 82044, "maxContextTokens": 512000,
                "tokenBreakdown": {"groups": [
                    {"name": "System Prompt", "type": "TOKEN_TYPE_SYSTEM_PROMPT", "numTokens": 3094},
                    {"name": "Tools", "type": "TOKEN_TYPE_TOOLS", "numTokens": 8929},
                    {"name": "Skills", "type": "TOKEN_TYPE_SKILLS", "numTokens": 6858},
                    {"name": "Rules", "type": "TOKEN_TYPE_RULES", "numTokens": 4950},
                    {"name": "Chat Messages", "type": "TOKEN_TYPE_CHAT_MESSAGES", "numTokens": 58213, "children": [
                        {"name": "1: SYSTEM_MESSAGE", "numTokens": 19897},
                        {"name": "4: GENERIC", "numTokens": 38316},
                    ]},
                ]},
            }},
        }}]
        c3 = runner.context_parts(small_img_calls)
        self.assertEqual(c3["used"], 41092)
        got3 = {g["key"]: g["tokens"] for g in c3["groups"]}
        self.assertEqual(sum(got3.values()), 41092)
        self.assertTrue(all(v > 0 for v in got3.values()))
        self.assertIn("results", got3)

        # 4. Empty tokenBreakdown with real usage still reports real used with empty groups.
        no_bd_calls = [{"stepIndices": [1], "chatModel": {
            "usage": {"inputTokens": "1000", "cacheReadTokens": "9000"},
            "chatStartMetadata": {"contextWindowMetadata": {"estimatedTokensUsed": 12000, "maxContextTokens": 512000}},
        }}]
        c4 = runner.context_parts(no_bd_calls)
        self.assertEqual(c4, {"used": 10000, "max": 512000, "groups": []})

    def test_time_splits_model_and_tools(self):
        def step(kind, created, run="a", **md):
            meta = {"createdAt": "2026-11-22T02:46:%06.3fZ" % created, "executionId": run, **md}
            return {"type": "CORTEX_STEP_TYPE_" + kind, "metadata": meta, "plannerResponse": {}}

        model = step("PLANNER_RESPONSE", 0, viewableAt="2026-11-22T02:46:05Z",
                     finishedGeneratingAt="2026-11-22T02:46:20Z", completedAt="2026-11-22T02:46:20Z")
        model["plannerResponse"]["thinkingDuration"] = "12s"
        tools = [step("RUN_COMMAND", 10, source="CORTEX_STEP_SOURCE_MODEL", startedAt="2026-11-22T02:46:20Z",
                      completedAt="2026-11-22T02:46:30Z"),
                 step("VIEW_FILE", 11, source="CORTEX_STEP_SOURCE_MODEL", startedAt="2026-11-22T02:46:25Z",
                      completedAt="2026-11-22T02:46:32Z")]
        late = step("SYSTEM_MESSAGE", 34, completedAt="2026-11-22T02:46:35Z")
        t = runner.time_parts([model] + tools + [late])
        got = {g["key"]: g["seconds"] for g in t["groups"]}
        self.assertEqual(got, {"first_token": 5.0, "thinking": 7.0, "output": 8.0, "tools": 12.0, "other": 3.0})
        self.assertEqual((t["total"], t["runs"]), (35.0, 1))

    def test_time_leaves_out_idle_waits_and_runless_notices(self):
        def at(sec):
            return "2026-11-22T%02d:%02d:%06.3fZ" % (sec // 3600, sec % 3600 // 60, sec % 60)

        def step(kind, start, end, run="a", tool=None, **md):
            meta = {"createdAt": at(start), "completedAt": at(end), "executionId": run, **md}
            if tool:
                meta.update(source="CORTEX_STEP_SOURCE_MODEL", startedAt=at(start), toolCall={"name": tool})
            return {"type": "CORTEX_STEP_TYPE_" + kind, "metadata": meta, "plannerResponse": {}}

        def model(start, end, run="a"):
            return step("PLANNER_RESPONSE", start, end, run, viewableAt=at(start + 2), finishedGeneratingAt=at(end))

        steps = [
            model(0, 10),                                       # 2 s first token, 8 s writing
            step("RUN_COMMAND", 10, 20, tool="run_command"),     # 10 s tool
            model(22, 30),                                      # 2 s pause, then 2 + 6
            step("GENERIC", 30, 30 + 5 * 3600, tool="schedule"),  # five hours on a timer: no work
            model(5 * 3600 + 1, 5 * 3600 + 11),                 # 2 + 8
            step("ERROR_MESSAGE", 5 * 3600 + 71, 5 * 3600 + 71),  # a failed call and its backoff: 60 s retry
            model(5 * 3600 + 72, 5 * 3600 + 82),                # 1 s pause, 2 + 8
            model(9 * 3600, 9 * 3600 + 10),                     # four idle hours inside the run, then 2 + 8
            step("ERROR_MESSAGE", 1000, 1000, run=""),          # agy notices with no run span days
            step("ERROR_MESSAGE", 3 * 86400, 3 * 86400, run=""),
            model(20 * 3600, 20 * 3600 + 10, run="b"),          # a second run: 2 + 8
        ]
        t = runner.time_parts(steps)
        got = {g["key"]: g["seconds"] for g in t["groups"]}
        self.assertEqual(got, {"first_token": 12.0, "output": 46.0, "tools": 10.0, "retries": 60.0, "other": 3.0})
        self.assertEqual((t["total"], t["runs"]), (131.0, 2))


class TelemetryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = runner.TELEMETRY
        runner.TELEMETRY = runner.Telemetry(os.path.join(self.tmp.name, "telemetry.db"))

    def tearDown(self):
        runner.TELEMETRY = self.saved
        self.tmp.cleanup()

    def test_full_disk_opening_telemetry_retries_the_batch(self):
        t = runner.TELEMETRY
        t.record("send", session="example")
        with mock.patch.object(t, "_open", side_effect=OSError(errno.ENOSPC, "full")):
            t.flush()
        self.assertEqual([r["session"] for r in t.query({"kind": ["send"]})], ["example"])

    def test_record_query_and_summary(self):
        t = runner.TELEMETRY
        t.record("open", session="abc", ms=120, src="runner", cached=False)
        t.record("open", session="abc", ms=480, src="runner")
        t.record("prompt", session="abc", ms=5000, stop="end_turn")
        rows = t.query({"kind": ["open"]})
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["src"], "runner")
        kinds = {(k["src"], k["kind"]): k for k in t.summary(1)["kinds"]}
        self.assertEqual(kinds[("runner", "open")]["count"], 2)
        self.assertEqual(kinds[("runner", "open")]["max"], 480)
        self.assertEqual(kinds[("runner", "prompt")]["p50"], 5000)


class AgyUpdateIdleTest(unittest.TestCase):
    def test_idle_only_when_nothing_works_queues_or_changed_recently(self):
        from types import SimpleNamespace as NS
        store = object.__new__(runner.Store)
        old = runner.now() - 3600
        store.sessions = {"a": NS(working=False, pending=[], updated=old)}
        self.assertTrue(store.idle_for(600))
        store.sessions["b"] = NS(working=False, pending=[], updated=runner.now() - 60)
        self.assertFalse(store.idle_for(600))
        store.sessions["b"] = NS(working=True, pending=[], updated=old)
        self.assertFalse(store.idle_for(600))
        store.sessions["b"] = NS(working=False, pending=[{"text": "hi"}], updated=old)
        self.assertFalse(store.idle_for(600))


class ReleaseIdleTest(unittest.TestCase):
    """A conversation idle for RELEASE_IDLE is closed in its host; one with anything alive in it stays."""

    class Host:
        def __init__(self, adopted=()):
            import threading
            self.lock = threading.Lock()
            self.ready = threading.Event()
            self.ready.set()
            self.stopped = False
            self.started = 0.0
            self.adopted = {sid: {} for sid in adopted}
            self.calls = []

        def call(self, method, params, timeout=None, ready=True):
            self.calls.append((method, params["sessionId"]))
            return {}

    class Conv:
        def __init__(self, sid, host, source="claude", age=3600, **kw):
            self.id, self.source, self.host = sid, source, host
            self.loaded = kw.pop("loaded", True)
            self.releasing = self.loading = False
            self.turn = self.inflight = self.running = None
            self.queue = []
            self.working = False
            self.pending = []
            self.question = None
            self.updated = self.used = runner.now() - age
            self.background_tasks = []
            self.subagents_live = 0
            self.db_items = []
            self._items = []
            self.__dict__.update(kw)

        def _host_acp(self):
            return self.host

        def items(self):
            return self._items

    def store(self, *convs):
        import threading
        st = object.__new__(runner.Store)
        st.lock = threading.RLock()
        st.sessions = {c.id: c for c in convs}
        return st

    def test_idle_conversations_are_closed_and_marked_unloaded(self):
        host = self.Host(adopted=["b"])
        a = self.Conv("a", host)
        b = self.Conv("b", host, loaded=False)  # loaded by the host before this runner started
        recent = self.Conv("c", host, age=60)
        st = self.store(a, b, recent)
        with mock.patch.object(runner.TELEMETRY, "record"), mock.patch.object(runner, "log"):
            self.assertEqual(st.release_idle(), 2)
        self.assertEqual(sorted(host.calls), [("session/close", "a"), ("session/close", "b")])
        self.assertFalse(a.loaded)
        self.assertEqual(host.adopted, {})
        self.assertTrue(recent.loaded)

    def test_anything_alive_in_the_process_keeps_it(self):
        host = self.Host()
        t = runner.now()
        kept = [
            self.Conv("turn", host, turn="p1"),
            self.Conv("queued", host, pending=[{"text": "hi"}]),
            self.Conv("asking", host, question={"id": 1}),
            self.Conv("bg", host, background_tasks=[{"id": "t1"}]),
            self.Conv("subagent", host, subagents_live=1),
            self.Conv("used", host, used=t - 30),
        ]
        st = self.store(*kept)
        with mock.patch.object(runner.TELEMETRY, "record"), mock.patch.object(runner, "log"):
            self.assertEqual(st.release_idle(), 0)
        self.assertEqual(host.calls, [])

    def test_a_grown_agy_host_restarts_only_when_nothing_lives_in_it(self):
        host = self.Host()
        host.pid, host.cwd = 4242, "/tmp/f"
        host.restarted = 0
        host.restart = lambda: setattr(host, "restarted", host.restarted + 1)
        idle = self.Conv("a", host, source="cli")
        busy = self.Conv("b", host, source="cli", turn="p1")
        pool = object.__new__(runner.AcpPool)
        pool.by_folder = {"/tmp/f": host}
        cron = self.Conv("c", host, source="cli")
        for convs, size, want in (([idle, busy], 4 << 30, 0), ([idle], 512 << 20, 0), ([idle, cron], 4 << 30, 1)):
            pool.recycled = {}
            st = self.store(*convs)
            st._folder_sessions = lambda folder, convs=convs: convs
            with mock.patch.object(runner, "STORE", st), mock.patch.object(runner, "process_footprint", return_value=size), \
                    mock.patch.object(runner.TELEMETRY, "record"), mock.patch.object(runner, "log"):
                host.restarted = 0
                pool._recycle()
            self.assertEqual(host.restarted, want, (len(convs), size))
        with mock.patch.object(runner, "STORE", st), mock.patch.object(runner, "process_footprint", return_value=4 << 30), \
                mock.patch.object(runner.TELEMETRY, "record"), mock.patch.object(runner, "log"):
            pool._recycle()  # restarted a moment ago: not again for RECYCLE_EVERY
        self.assertEqual(host.restarted, 1)


class StreamTailTest(unittest.TestCase):
    def test_tail_goes_once_a_reply_lands_after_agy_clears_old_steps(self):
        # agy marks a long conversation's old prefix CLEARED (status 5). The streamed tail used to wait
        # for the count of finished replies to pass the count it saw when it started; clearing made the
        # count drop, so an old thought stayed at the bottom of every later turn (a long work chat).
        tmp = tempfile.TemporaryDirectory()
        saved = runner.DIRS
        runner.DIRS = {"cli": tmp.name, "app": tmp.name}
        try:
            path = os.path.join(tmp.name, "conversations", "abc.db")
            old = [(i * 2, 14, 3, _make_user_step("q%d" % i)) for i in range(5)] + \
                  [(i * 2 + 1, 15, 3, _make_planner_step(answer="a%d" % i)) for i in range(5)]
            _write_db(path, old + [(10, 14, 3, _make_user_step("new question"))])
            s = runner.Session("abc", "cli")
            s.read_db()
            s.turn = True
            s.chunk("thought", "Observing that late-night work undermines productivity.")
            self.assertEqual([t["kind"] for t in s.items() if t.get("live")], ["thought"])
            con = sqlite3.connect(path)
            con.execute("update steps set status = 5 where idx < 8")
            con.commit()
            con.close()
            _write_db(path, [(11, 15, 3, _make_planner_step(thought="Thinking", answer="Here you go."))])
            st = os.stat(path)
            os.utime(path, (st.st_atime, st.st_mtime + 5))
            self.assertTrue(s.read_db())
            items = s.items()
            self.assertEqual([t for t in items if t.get("live")], [])
            self.assertIn("s11a", [t["id"] for t in items])
            self.assertIn("s1a", [t["id"] for t in items])  # cleared replies are still finished replies
        finally:
            runner.DIRS = saved
            tmp.cleanup()


class LoadOutsideLockTest(unittest.TestCase):
    def test_a_plan_read_before_another_read_is_dropped(self):
        # The pump parses a file without the store lock (load_db) and takes it under the lock (apply_db).
        # A request that read the file in between already holds that state: the older plan must not win.
        tmp = tempfile.TemporaryDirectory()
        saved = runner.DIRS
        runner.DIRS = {"cli": tmp.name, "app": tmp.name}
        try:
            path = os.path.join(tmp.name, "conversations", "abc.db")
            _write_db(path, [(0, 14, 3, _make_user_step("hi"))])
            s = runner.Session("abc", "cli")
            plan = s.load_db()
            self.assertEqual(s.db_items, [])  # loading changes nothing yet
            stale = s.load_db()
            self.assertTrue(s.apply_db(plan))
            self.assertTrue(s.dirty)
            self.assertEqual([i["text"] for i in s.db_items], ["hi"])
            self.assertFalse(s.apply_db(stale))
            self.assertIsNone(s.load_db())  # nothing new on disk
            _write_db(path, [(1, 15, 3, _make_planner_step(answer="hello"))])
            st = os.stat(path)
            os.utime(path, (st.st_atime, st.st_mtime + 5))
            plan = s.load_db()
            self.assertTrue(s.read_db())  # a request read it first
            self.assertFalse(s.apply_db(plan))
            self.assertEqual([i["text"] for i in s.db_items], ["hi", "hello"])
        finally:
            runner.DIRS = saved
            tmp.cleanup()


class RunErrorTest(unittest.TestCase):
    def test_new_error_step_is_recorded_and_read(self):
        tmp = tempfile.TemporaryDirectory()
        saved = (runner.TELEMETRY, runner.DIRS)
        runner.TELEMETRY = runner.Telemetry(os.path.join(tmp.name, "t.db"))
        runner.DIRS = {"cli": tmp.name, "app": tmp.name}
        try:
            path = os.path.join(tmp.name, "conversations", "abc.db")
            _write_db(path, [(0, 14, 3, _make_user_step("hi"))])
            s = runner.Session("abc", "cli")
            self.assertTrue(s.read_db())
            error = _pb_varint(1, 17) + _pb_varint(4, 3) + _pb_bytes(9, "The stream was interrupted. Please continue.")
            _write_db(path, [(1, 17, 3, error)])
            st = os.stat(path)
            os.utime(path, (st.st_atime, st.st_mtime + 5))
            self.assertTrue(s.read_db())
            self.assertIn(1, s.steps)
            rows = runner.TELEMETRY.query({"kind": ["run_error"]})
            self.assertEqual(len(rows), 1)
            self.assertTrue(rows[0]["interrupted"])
        finally:
            runner.TELEMETRY, runner.DIRS = saved
            tmp.cleanup()

    def test_reply_that_ends_a_coordinator_turn_stops_speaking(self):
        # A coordinator's prompt stays open while its swarm runs, and its reply is followed by no tool
        # call: once the text stops coming the avatar stops speaking and the turn counts as answered.
        s = runner.Session("abc", "cli")
        s.read_db = lambda: False
        s.turn = True
        s.last_step = (15, 3, None)
        s.updated = runner.now() - 60
        s.chunk("agent", "Done, here is the summary.")
        self.assertEqual(s.pose, "speaking")
        self.assertTrue(s.busy)
        s.tail[-1]["ts"] -= runner.STREAM_QUIET + 1
        self.assertTrue(s.tail_open)
        self.assertFalse(s.busy)
        self.assertEqual(s.pose, "idle")

    def test_stop_before_first_token_ends_working_at_once(self):
        # Stopped before the first token: your message is still the last step, and it no longer
        # counts as waiting for an answer.
        s = runner.Session("abc", "cli")
        s.read_db = lambda: False
        s.last_send = runner.now() - 5
        s.last_step = (14, 3, None)
        s.updated = runner.now() - 2
        self.assertTrue(s.busy)
        s.stopped_at = runner.now()
        self.assertFalse(s.busy)
        s.last_step = (101, 3, None)  # the context agy writes after the message
        self.assertFalse(s.busy)
        s.last_send = runner.now() + 1  # a new message after the stop works again
        self.assertTrue(s.busy)

    def test_error_the_model_retried_past_is_hidden(self):
        tmp = tempfile.TemporaryDirectory()
        saved = runner.DIRS
        runner.DIRS = {"cli": tmp.name, "app": tmp.name}
        try:
            path = os.path.join(tmp.name, "conversations", "abc.db")
            error = _pb_bytes(24, _pb_bytes(3, _pb_bytes(2, "API error (attempt 1): request failed: EOF")))
            _write_db(path, [(0, 14, 3, _make_user_step("hi")), (1, 17, 3, error)])
            s = runner.Session("abc", "cli")
            self.assertTrue(s.read_db())
            self.assertEqual([it["kind"] for it in s.db_items if it["kind"] == "error"], ["error"])
            _write_db(path, [(2, 15, 3, b"")])
            st = os.stat(path)
            os.utime(path, (st.st_atime, st.st_mtime + 5))
            self.assertTrue(s.read_db())
            self.assertEqual([it for it in s.db_items if it["kind"] == "error"], [])
        finally:
            runner.DIRS = saved
            tmp.cleanup()

    def test_every_attempt_before_a_retry_that_answered_is_hidden(self):
        # app-bugs#178: the upstream failed twice in a row (attempt 1, attempt 2), then answered with NO_REPLY.
        tmp = tempfile.TemporaryDirectory()
        saved = runner.DIRS
        runner.DIRS = {"cli": tmp.name, "app": tmp.name}
        try:
            path = os.path.join(tmp.name, "conversations", "abc.db")
            _write_db(path, [(0, 14, 3, _make_user_step("hi")),
                             (1, 17, 3, _make_error_step("API error (attempt 1): EOF")),
                             (2, 17, 3, _make_error_step("API error (attempt 2): EOF")),
                             (3, 15, 3, _make_planner_step(answer="NO_REPLY"))])
            s = runner.Session("abc", "cli")
            self.assertTrue(s.read_db())
            self.assertEqual(s.retried_steps, {1, 2})
            self.assertEqual([it for it in s.db_items if it["kind"] == "error"], [])
        finally:
            runner.DIRS = saved
            tmp.cleanup()

    def test_retried_errors_stop_at_the_turn_boundary(self):
        def steps(*kinds):
            return {i: ((k, 3, 0), []) for i, k in enumerate(kinds)}
        self.assertEqual(runner.retried_errors(steps(14, 17, 17, 15, 132, 15)), {1, 2})
        self.assertEqual(runner.retried_errors(steps(14, 17, 132, 15)), {1})
        # an error the turn stopped on stays, even when a later turn (his message, a timer) answers
        self.assertEqual(runner.retried_errors(steps(14, 15, 17, 14, 15)), set())
        self.assertEqual(runner.retried_errors(steps(101, 17, 101, 17, 101, 15)), set())
        self.assertEqual(runner.retried_errors(steps(14, 17, 17)), set())


# requestedSchema exactly as agy 1.5.13 sent it for a two-question ask_question call.
ASK_SCHEMA = {"type": "object", "properties": {
    "q1": {"type": "string", "title": "Which color do you prefer?",
           "oneOf": [{"const": "1", "title": "(Recommended) red"}, {"const": "2", "title": "blue"}]},
    "q1_other": {"type": "string", "title": "Other", "description": "Optional free-form answer to: Which color do you prefer?"},
    "q2": {"type": "array", "title": "Which fruits do you like?",
           "items": {"anyOf": [{"const": "1", "title": "apple"}, {"const": "2", "title": "pear"}, {"const": "3", "title": "plum"}]}},
    "q2_other": {"type": "string", "title": "Other", "description": "Optional free-form answer to: Which fruits do you like?"},
}}


class AskQuestionTest(_SwarmdHTTPTestBase):
    def _ask(self, sid):
        out = {}
        t = threading.Thread(target=lambda: out.update(r=runner.STORE.on_request("elicitation/create", {
            "sessionId": sid, "toolCallId": "call_1", "mode": "form",
            "message": "The agent has 2 questions.", "requestedSchema": ASK_SCHEMA})), daemon=True)
        t.start()
        s = runner.STORE.get(sid, "cli")
        for _ in range(100):
            if s.question:
                break
            time.sleep(0.01)
        return t, out, s

    def test_form_questions(self):
        qs = runner.form_questions(ASK_SCHEMA)
        self.assertEqual([q["key"] for q in qs], ["q1", "q2"])
        self.assertEqual(qs[0]["options"][0], {"id": "1", "name": "red", "recommended": True})
        self.assertFalse(qs[0]["multi"])
        self.assertTrue(qs[1]["multi"])
        self.assertEqual(qs[1]["other"], "q2_other")
        self.assertEqual([o["name"] for o in qs[1]["options"]], ["apple", "pear", "plum"])

    def test_answer_through_http(self):
        sid = "cli-ask"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        t, out, s = self._ask(sid)
        code, _, body = self.request("GET", f"/v1/sessions/{sid}")
        q = json.loads(body)["session"]["question"]
        self.assertEqual(len(q["questions"]), 2)
        self.assertTrue(json.loads(body)["session"]["waiting_on_you"])
        code, _, _ = self.request("POST", f"/v1/requests/{q['id']}", body={
            "answers": {"q1": "2", "q1_other": "", "q2": ["1", "3"], "q2_other": "kiwi", "junk": "x"}})
        self.assertEqual(code, 200)
        t.join(2)
        self.assertEqual(out["r"], {"action": "accept", "content": {"q1": "2", "q2": ["1", "3"], "q2_other": "kiwi"}})
        self.assertIsNone(s.question)

    def test_typed_message_answers_instead_of_steering(self):
        sid = "cli-ask-typed"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        t, out, s = self._ask(sid)
        code, _, body = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "just ask me in text"})
        self.assertEqual(code, 202)
        self.assertIsNone(json.loads(body)["item"])
        t.join(2)
        self.assertEqual(out["r"], {"action": "accept", "content": {"q1_other": "just ask me in text"}})
        self.assertFalse(any(m == "session/cancel" for m, _ in self.acp_notifies))
        self.assertFalse(any(m == "session/prompt" for m, _ in self.acp_calls))

    def test_stop_cancels_question(self):
        sid = "cli-ask-stop"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        t, out, s = self._ask(sid)
        code, _, _ = self.request("POST", f"/v1/sessions/{sid}/cancel")
        self.assertEqual(code, 200)
        t.join(2)
        self.assertEqual(out["r"], {"action": "cancel"})
        self.assertIsNone(s.question)

    def test_stop_while_agy_starts_drops_the_message(self):
        sid = "cli-stop-starting"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        s = runner.STORE.sessions[sid]
        item = {"id": "live-x", "kind": "user", "text": "go", "ts": runner.now(), "live": True}
        s.sent[item["id"]] = [{"type": "text", "text": "go"}]
        s.pending.append(item)
        s.loaded = True
        s.stopped_at = runner.now() + 0.01
        runner.STORE._prompt(s, [item])
        self.assertFalse(any(m == "session/prompt" for m, _ in self.acp_calls))
        self.assertNotIn(item, s.pending)
        self.assertFalse(s.turn)

    def test_cancel_idle_session_does_not_cold_start_acp_host(self):
        # Archiving/killing an idle session whose ACP host exited must NEVER cold-start a new ACP process
        # or block waiting for startup, while still notifying an already-ready host or in-flight turn.
        sid = "cli-idle-cancel"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        get_calls = []
        runner.ACP.get = lambda folder, adopted=False, account=None: (get_calls.append((folder, account)), self.fake_acp)[1]

        # 1) No running host and not in flight -> instant 200, zero ACP.get calls, zero session/cancel.
        code, _, _ = self.request("POST", f"/v1/sessions/{sid}/cancel")
        self.assertEqual(code, 200)
        self.assertEqual(get_calls, [])
        self.assertEqual(self.acp_notifies, [])

        # 2) Host exists but is still starting (ready not set) and not in flight -> never blocks on ready.wait.
        starting = runner.Acp(runner.STORE.on_notify, runner.STORE.on_request)
        starting.ready.clear()
        starting.notify = lambda m, p: self.fail("must not call notify on unready idle host")
        key = runner.STORE.acp_key(sid)
        runner.ACP.by_folder[key] = starting
        code, _, _ = self.request("POST", f"/v1/sessions/{sid}/cancel")
        self.assertEqual(code, 200)
        self.assertEqual(get_calls, [])

        # 3) Running & ready host -> delivers session/cancel immediately without calling ACP.get.
        runner.ACP.by_folder[key] = self.fake_acp
        code, _, _ = self.request("POST", f"/v1/sessions/{sid}/cancel")
        self.assertEqual(code, 200)
        self.assertEqual(get_calls, [])
        self.assertIn(("session/cancel", {"sessionId": sid}), self.acp_notifies)

        # 4) In-flight turn without by_folder entry -> falls back to rpc(s).notify so active turns always cancel.
        runner.ACP.by_folder.pop(key, None)
        self.acp_notifies.clear()
        s = runner.STORE.sessions[sid]
        s.inflight = 1
        code, _, _ = self.request("POST", f"/v1/sessions/{sid}/cancel")
        self.assertEqual(code, 200)
        self.assertEqual(len(get_calls), 1)
        self.assertIn(("session/cancel", {"sessionId": sid}), self.acp_notifies)

    def test_prompt_to_a_conversation_its_process_dropped_loads_it_again(self):
        # A host started before it tracked session/close reported a released conversation as loaded.
        sid = "cli-dropped"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        s = runner.STORE.sessions[sid]
        s.loaded = True
        item = {"id": "live-y", "kind": "user", "text": "go", "ts": runner.now(), "live": True}
        s.sent[item["id"]] = [{"type": "text", "text": "go"}]
        s.pending.append(item)
        plain = self.fake_acp.call
        dropped = [True]

        def call(method, params, timeout=600, ready=True):
            if method == "session/prompt" and dropped[0]:
                dropped[0] = False
                self.acp_calls.append((method, params))
                raise runner.AcpError("Resource not found")
            return plain(method, params, timeout, ready)

        self.fake_acp.call = call
        with mock.patch.object(runner, "log"):
            runner.STORE._prompt(s, [item])
        self.assertEqual([m for m, _ in self.acp_calls], ["session/prompt", "session/load", "session/prompt"])
        self.assertFalse(any(p.get("kind") == "error" for p in s.pending))
        self.assertTrue(s.loaded)

    def test_prompt_reloads_once_on_agy_session_not_found_and_surfaces_load_failure(self):
        # 1) Immediate Antigravity "Session not found: <sid>" (0 updates streamed) clears loaded,
        #    reloads via ensure_loaded, and retries session/prompt once.
        sid = "cli-agy-session-not-found"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        s = runner.STORE.sessions[sid]
        s.loaded = True
        item = {"id": "live-snf", "kind": "user", "text": "ping", "ts": runner.now(), "live": True}
        s.sent[item["id"]] = [{"type": "text", "text": "ping"}]
        s.pending.append(item)
        plain = self.fake_acp.call
        dropped = [True]

        def call(method, params, timeout=600, ready=True):
            if method == "session/prompt" and dropped[0]:
                dropped[0] = False
                self.acp_calls.append((method, params))
                raise runner.AcpError(f"Session not found: {sid}")
            return plain(method, params, timeout, ready)

        self.fake_acp.call = call
        with mock.patch.object(runner, "log"):
            runner.STORE._prompt(s, [item])
        self.assertEqual([m for m, _ in self.acp_calls], ["session/prompt", "session/load", "session/prompt"])
        self.assertFalse(any(p.get("kind") == "error" for p in s.pending))
        self.assertTrue(s.loaded)

        # 2) If session/load itself fails (genuinely missing DB), do not mask or loop: surface the error.
        self.acp_calls.clear()
        item2 = {"id": "live-snf2", "kind": "user", "text": "ping2", "ts": runner.now(), "live": True}
        s.sent[item2["id"]] = [{"type": "text", "text": "ping2"}]
        s.pending.append(item2)

        def call_missing_db(method, params, timeout=600, ready=True):
            self.acp_calls.append((method, params))
            if method == "session/prompt":
                raise runner.AcpError(f"Session not found: {sid}")
            if method == "session/load":
                raise runner.AcpError("conversation file missing")
            return {}

        self.fake_acp.call = call_missing_db
        with mock.patch.object(runner, "log"):
            runner.STORE._prompt(s, [item2])
        self.assertEqual([m for m, _ in self.acp_calls], ["session/prompt", "session/load"])
        self.assertTrue(any(p.get("kind") == "error" and "conversation file missing" in p.get("text", "") for p in s.pending))
        self.assertFalse(s.loaded)

        # 3) Never retry if streaming updates already arrived before the error.
        self.acp_calls.clear()
        s.pending.clear()
        s.loaded = True
        s.loaded_at = 0.0
        s.replay_until = 0.0
        item3 = {"id": "live-snf3", "kind": "user", "text": "ping3", "ts": runner.now(), "live": True}
        s.sent[item3["id"]] = [{"type": "text", "text": "ping3"}]
        s.pending.append(item3)

        def call_after_updates(method, params, timeout=600, ready=True):
            self.acp_calls.append((method, params))
            if method == "session/prompt":
                runner.STORE.on_notify("session/update", {"sessionId": sid, "update": {
                    "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "partial"}}})
                raise runner.AcpError(f"Session not found: {sid}")
            return {}

        self.fake_acp.call = call_after_updates
        with mock.patch.object(runner, "log"):
            runner.STORE._prompt(s, [item3])
        self.assertEqual([m for m, _ in self.acp_calls], ["session/prompt"])
        self.assertTrue(any(p.get("kind") == "error" and "Session not found" in p.get("text", "") for p in s.pending))

    def test_no_reply_trailing_text_never_cancels_turn_or_truncates_stream(self):
        # Trailing tokens after NO_REPLY (e.g. "NO_REPLY收起\n" or "NO_REPLYCP\n...") must never
        # send session/cancel (which in agy runs ForceStopCascadeTree and kills live subagents and
        # background commands) or drop the streamed text.
        sid = "cli-no-reply-tail"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        s = runner.STORE.sessions[sid]
        s.loaded = True
        item = {"id": "live-r", "kind": "user", "text": "New posts for you on the board", "ts": runner.now(), "live": True}
        s.sent[item["id"]] = [{"type": "text", "text": item["text"]}]
        s.pending.append(item)

        def call(method, params, timeout=600, ready=True):
            self.acp_calls.append((method, params))
            if method != "session/prompt":
                return {}
            for text in ["NO_REPLY", "收起\n", "CP\n<USER_REQUEST>\nmore"]:
                runner.STORE.on_notify("session/update", {"sessionId": sid, "update": {
                    "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}})
            return {"stopReason": "end_turn"}

        self.fake_acp.call = call
        runner.STORE._prompt(s, [item])
        self.assertEqual(self.acp_notifies, [])
        self.assertEqual([it["text"] for it in s.tail if it["kind"] == "agent"], ["NO_REPLY收起\nCP\n<USER_REQUEST>\nmore"])
        self.assertTrue(runner.is_no_reply("NO_REPLY收起\n"))
        self.assertEqual(runner.strip_no_reply_lines("NO_REPLY收起\n"), "NO_REPLY收起")
        self.assertEqual(runner.strip_no_reply_lines("NO_REPLY"), "NO_REPLY")
        self.assertFalse(hasattr(runner, "no_reply_runaway"))

    def test_worker_subagent_uses_worker_acp_folder_and_account(self):
        # A subagent invoked by a board worker with its own worktree and account must resolve to that
        # worker's host, not climb past it to the swarm coordinator.
        lead_dir = os.path.join(self.tmp.name, "lead-ws")
        wt_dir = os.path.join(self.tmp.name, "worktrees", "flat-arch", "infra")
        os.makedirs(lead_dir)
        os.makedirs(wt_dir)
        lead_id = "aaaaaaaa-1111-4000-8000-000000000001"
        worker_id = "aaaaaaaa-1111-4000-8000-000000000002"
        sub_id = "aaaaaaaa-1111-4000-8000-000000000003"
        lead = self._create_cli_session(lead_id, [(0, 14, 3, _make_user_step("hi"))])
        lead.cwd = lead_dir
        worker = self._create_cli_session(worker_id, [(0, 14, 3, _make_user_step("work"))])
        worker.cwd = wt_dir
        sub = self._create_cli_session(sub_id, [(0, 14, 3, _make_user_step("research"))])
        sub.meta = {"parent": worker_id, "cwd": wt_dir, "role": "iOS Client Auditor"}
        runner.STORE.board[worker_id] = "flat-arch"
        runner.STORE.agy[lead_id] = {"account": "acct-lead"}
        runner.STORE.agy[worker_id] = {"account": "acct-worker"}
        self.assertEqual(runner.STORE.acp_folder(sub_id), wt_dir)
        self.assertEqual(runner.STORE.agy_account_of(sub_id), "acct-worker")

    def test_background_tasks_survives_more_than_12_later_steps(self):
        t0 = int(runner.now())
        sid = "bbbbbbbb-1111-4000-8000-000000000001"
        steps = [
            (0, 14, 3, _make_user_step("start long job", ts=t0 - 100)),
            (1, 132, 2, _make_tool_step("run_command",
                                        args={"CommandLine": "make full-test", "toolSummary": "Full test suite"},
                                        ts=t0 - 95)),
        ]
        for i in range(2, 22):
            steps.append((i, 132, 3, _make_tool_step("read_file", args={"Path": f"/tmp/f{i}"}, ts=t0 - 90 + i)))
        steps.append((22, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t0 - 20)))
        s = self._create_cli_session(sid, steps)
        s.read_db()
        s.updated = t0 - 20
        st = s.state()
        self.assertEqual(len(st["background_tasks"]), 1)
        self.assertEqual(st["background_tasks"][0]["step_id"], "s1")
        self.assertEqual(st["background_tasks"][0]["title"], "Full test suite")
        self.assertEqual(st["pose"], "idle")

    def test_idle_reap_respects_background_tasks_and_subagents(self):
        t0 = int(runner.now())
        wt_dir = os.path.join(self.tmp.name, "worktrees", "bg-reap", "infra")
        os.makedirs(wt_dir)
        sid = "cccccccc-1111-4000-8000-000000000001"
        s = self._create_cli_session(sid, [
            (0, 14, 3, _make_user_step("run bg", ts=t0 - 1200)),
            (1, 132, 2, _make_tool_step("run_command",
                                        args={"CommandLine": "pytest", "toolSummary": "Long pytest"},
                                        ts=t0 - 1190)),
            (2, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t0 - 1180)),
        ])
        s.cwd = wt_dir
        s.read_db()
        s.updated = t0 - 1180
        s.running = False  # simulate answered/quiet session whose background command still runs
        runner.STORE.board[sid] = "bg-reap"
        fake_host = mock.MagicMock()
        fake_host.alive.return_value = True
        fake_host.started = t0 - 1300
        key = runner.AcpPool.key(wt_dir, runner.STORE.agy_account_of(sid))
        with mock.patch.dict(runner.ACP.by_folder, {key: fake_host}, clear=False):
            self.assertTrue(s.background_tasks)
            self.assertFalse(runner.STORE.folder_idle(key, 600))

        # Claude idle check also protects sessions with live background tasks.
        csid = "cccccccc-1111-4000-8000-000000000002"
        cs = runner.ClaudeSession(csid, cwd=self.tmp.name)
        cs.updated = t0 - 2000
        cs._bg_tasks["bg-1"] = {"id": "bg-1", "kind": "task", "title": "Long build", "since": t0 - 1000, "step_id": "s1"}
        runner.STORE.sessions[csid] = cs
        claude_host = mock.MagicMock()
        claude_host.alive.return_value = True
        claude_host.started = t0 - 2500
        with mock.patch.dict(runner.CLAUDE.by_account, {"claude-code": claude_host}, clear=False):
            self.assertFalse(runner.STORE.claude_idle(1800, account="claude-code"))

    def test_emit_subagents_pushes_parent_state_when_subagents_change(self):
        t0 = int(runner.now())
        worker_id = "dddddddd-1111-4000-8000-000000000002"
        sub_id = "dddddddd-1111-4000-8000-000000000003"
        worker = self._create_cli_session(worker_id, [
            (0, 14, 3, _make_user_step("work", ts=t0 - 60)),
            (1, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t0 - 30)),
        ])
        worker.read_db()
        worker.updated = t0 - 30
        sub = self._create_cli_session(sub_id, [
            (0, 14, 3, _make_user_step("audit", ts=t0 - 10)),
            (1, 132, 2, _make_tool_step("read_file", args={"Path": "/tmp/a"}, ts=t0 - 5)),
        ])
        sub.read_db()
        sub.updated = t0 - 5
        sub.meta = {"parent": worker_id, "role": "Auditor"}
        runner.STORE.children = {}
        runner.STORE.emit_subagents(quiet=True)
        worker.send_state(quiet=True)
        self.assertEqual(worker.pose, "idle")

        emitted = []
        with mock.patch.object(runner.EVENTS, "emit", lambda typ, **kw: emitted.append((typ, kw))):
            runner.STORE.children = {worker_id: [sub_id]}
            runner.STORE.emit_subagents(quiet=False)
        worker_states = [kw["state"] for typ, kw in emitted if typ == "state" and kw.get("session") == worker_id]
        self.assertTrue(worker_states)
        self.assertEqual(worker_states[-1]["pose"], "idle")
        self.assertEqual(worker_states[-1]["subagents"], 1)

        emitted.clear()
        with mock.patch.object(runner.EVENTS, "emit", lambda typ, **kw: emitted.append((typ, kw))):
            sub.running = False
            sub.last_step = (15, 3, None)
            sub.updated = t0 - 30
            runner.STORE.emit_subagents(quiet=False)
        worker_states = [kw["state"] for typ, kw in emitted if typ == "state" and kw.get("session") == worker_id]
        self.assertTrue(worker_states)
        self.assertEqual(worker_states[-1]["pose"], "idle")
        self.assertEqual(worker_states[-1]["subagents"], 0)

    def test_r2s_organization_replaces_what_restored_conversations_brought(self):
        self._create_cli_session("old-pin", [(1, 14, 3, _make_user_step(text="hi"))])
        runner.STORE.org["sessions"]["old-pin"] = {"title": "Old"}
        runner.STORE.restore_org({"sessions": {"old-pin": {"title": "Restored", "color": "#0099D4"}}})
        self.assertEqual(runner.STORE.sessions["old-pin"].title, "Restored")
        with open(runner.ORGANIZE) as f:
            self.assertEqual(json.load(f)["sessions"], {"old-pin": {"title": "Restored", "color": "#0099D4"}})

    def test_a_conversation_whose_folder_is_gone_is_served_with_the_workspace_ones(self):
        self._create_cli_session("old-folder", [(1, 14, 3, _make_user_step(text="hi"))])
        s = runner.STORE.sessions["old-folder"]
        s.cwd = os.path.join(self.tmp.name, "Projects", "infra")  # not there
        self.assertEqual(runner.STORE.acp_folder("old-folder"), runner.DEFAULT_WORKSPACE)
        s.cwd = self.tmp.name
        self.assertEqual(runner.STORE.acp_folder("old-folder"), self.tmp.name)

    def test_decline(self):
        sid = "cli-ask-decline"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        t, out, s = self._ask(sid)
        self.request("POST", f"/v1/requests/{s.question['id']}", body={"decline": True})
        t.join(2)
        self.assertEqual(out["r"], {"action": "decline"})

    def _ask_schema(self, sid, schema, message="Need input"):
        out = {}
        t = threading.Thread(target=lambda: out.update(r=runner.STORE.on_request("elicitation/create", {
            "sessionId": sid, "toolCallId": "call_1", "mode": "form",
            "message": message, "requestedSchema": schema})), daemon=True)
        t.start()
        s = runner.STORE.get(sid, "cli")
        for _ in range(100):
            if s.question:
                break
            time.sleep(0.01)
        return t, out, s

    def test_typed_message_declines_pure_enum_question_and_sends_normally(self):
        # app-bugs#64: Claude Code's refusal_fallback_prompt has only a fixed-enum `choice` field
        # (no free-text `other` field). Typing ordinary chat text must decline the stale prompt and
        # deliver the message into the next turn instead of swallowing it as `{"choice": text}`.
        refusal_schema = {"type": "object", "properties": {
            "choice": {"type": "string", "oneOf": [
                {"const": "retry_fallback", "title": "Retry with claude-opus-5"},
                {"const": "cancelled", "title": "Keep the refusal"},
            ]},
        }}
        sid = "cli-refusal-enum-send"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        s = runner.STORE.sessions[sid]
        s.loaded = True

        elicit_out = {}
        turn1_started = threading.Event()
        turn2_prompts = []

        def fake_call(method, params, timeout=600, ready=True):
            self.acp_calls.append((method, params))
            if method == "session/prompt":
                if not turn1_started.is_set():
                    turn1_started.set()
                    elicit_out["r"] = runner.STORE.on_request("elicitation/create", {
                        "sessionId": sid, "mode": "form",
                        "message": "claude-sonnet-5-5 declined this request (frontier_llm). Retry with claude-opus-5?",
                        "requestedSchema": refusal_schema,
                    })
                    return {"stopReason": "refusal"}
                turn2_prompts.append(params["prompt"])
                return {"stopReason": "end_turn"}
            return {}

        self.fake_acp.call = fake_call

        # Turn 1 triggers the refusal-fallback prompt and blocks on it.
        code, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "first turn"})
        self.assertEqual(code, 202)
        for _ in range(200):
            if s.question:
                break
            time.sleep(0.01)
        self.assertIsNotNone(s.question)

        # User types an ordinary message ("继续") instead of clicking an option.
        code, _, body = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "继续"})
        self.assertEqual(code, 202)
        sent_item = json.loads(body)["item"]
        self.assertIsNotNone(sent_item)
        self.assertEqual(sent_item["text"], "继续")

        for _ in range(200):
            if turn2_prompts and "r" in elicit_out:
                break
            time.sleep(0.01)
        self.assertEqual(elicit_out.get("r"), {"action": "decline"})
        self.assertIsNone(s.question)
        self.assertEqual(len(turn2_prompts), 1)
        self.assertIn("继续", turn2_prompts[0][0]["text"])

    def test_typed_message_matching_enum_option_answers_form(self):
        refusal_schema = {"type": "object", "properties": {
            "choice": {"type": "string", "oneOf": [
                {"const": "retry_fallback", "title": "Retry with claude-opus-5"},
                {"const": "cancelled", "title": "Keep the refusal"},
            ]},
        }}
        sid = "cli-refusal-enum-match"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        t, out, s = self._ask_schema(sid, refusal_schema, "Retry with claude-opus-5?")
        code, _, body = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "Retry with claude-opus-5"})
        self.assertEqual(code, 202)
        self.assertIsNone(json.loads(body)["item"])
        t.join(2)
        self.assertEqual(out["r"], {"action": "accept", "content": {"choice": "retry_fallback"}})
        self.assertFalse(any(m == "session/prompt" for m, _ in self.acp_calls))

    def test_typed_message_answers_ask_user_question_custom_field(self):
        # Claude Code's AskUserQuestion exposes `question_0` + `question_0_custom`: free text still answers it.
        ask_user_schema = {"type": "object", "properties": {
            "question_0": {"type": "string", "title": "Color", "description": "Pick a color",
                           "oneOf": [{"const": "red", "title": "Red"}, {"const": "blue", "title": "Blue"}]},
            "question_0_custom": {"type": "string", "title": "Other"},
        }}
        sid = "cli-claude-ask-custom"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        t, out, s = self._ask_schema(sid, ask_user_schema, "Pick a color")
        code, _, body = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "green please"})
        self.assertEqual(code, 202)
        self.assertIsNone(json.loads(body)["item"])
        t.join(2)
        self.assertEqual(out["r"], {"action": "accept", "content": {"question_0_custom": "green please"}})
        self.assertFalse(any(m == "session/prompt" for m, _ in self.acp_calls))

    def test_set_model_declines_refusal_fallback_and_next_send_uses_new_model(self):
        # app-bugs#64: when the user switches model in the selector while a refusal-fallback prompt
        # is open, set_model declines the stale prompt so the refused turn ends immediately and the
        # following message runs on the newly selected model.
        refusal_schema = {"type": "object", "properties": {
            "choice": {"type": "string", "oneOf": [
                {"const": "retry_fallback", "title": "Retry with claude-opus-5"},
                {"const": "cancelled", "title": "Keep the refusal"},
            ]},
        }}
        sid = "claude-refusal-switch"
        s = runner.ClaudeSession(sid, self.tmp.name, account="claude-code", model="sonnet@medium")
        s.loaded = True
        runner.STORE.sessions[sid] = s
        runner.STORE.claude[sid] = {"cwd": self.tmp.name, "created": runner.now(), "model": "sonnet@medium"}

        elicit_out = {}
        turn1_done = threading.Event()
        active_model = ["sonnet"]
        prompt_runs = []

        class _FakeClaudeAcp:
            def __init__(self):
                self.ready = threading.Event()
                self.ready.set()
                self.stopped = False
                self.calls = []
                self.notifies = []

            def call(self, method, params, timeout=600, ready=True):
                self.calls.append((method, params))
                if method == "session/set_config_option" and params.get("configId") == "model":
                    active_model[0] = params.get("value")
                    return {}
                if method == "session/prompt":
                    if not prompt_runs:
                        prompt_runs.append((active_model[0], params["prompt"]))
                        elicit_out["r"] = runner.STORE.on_request("elicitation/create", {
                            "sessionId": sid, "mode": "form",
                            "message": "claude-sonnet-5-5 declined this request (frontier_llm). Retry with claude-opus-5?",
                            "requestedSchema": refusal_schema,
                        })
                        turn1_done.set()
                        return {"stopReason": "refusal"}
                    prompt_runs.append((active_model[0], params["prompt"]))
                    return {"stopReason": "end_turn"}
                return {}

            def notify(self, method, params):
                self.notifies.append((method, params))

        fake_claude = _FakeClaudeAcp()

        with mock.patch.object(runner.CLAUDE, "get", return_value=fake_claude), \
             mock.patch.object(runner.CLAUDE, "ready_for", return_value=True):
            # Turn 1 on sonnet triggers refusal-fallback prompt.
            code, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "first"})
            self.assertEqual(code, 202)
            for _ in range(200):
                if s.question:
                    break
                time.sleep(0.01)
            self.assertIsNotNone(s.question)

            # User switches model to claude-opus-5 -> old refusal prompt is declined right away.
            code, _, _ = self.request("POST", f"/v1/sessions/{sid}/model", body={"model": "claude-opus-5"})
            self.assertEqual(code, 200)
            self.assertTrue(turn1_done.wait(2))
            self.assertEqual(elicit_out.get("r"), {"action": "decline"})
            self.assertIsNone(s.question)
            self.assertEqual(s.model, "claude-opus-5")
            for _ in range(200):
                if not s.turn:
                    break
                time.sleep(0.01)
            self.assertFalse(s.turn)

            # Next user message runs on claude-opus-5 (not swallowed by the old refusal prompt).
            code, _, body = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "继续"})
            self.assertEqual(code, 202)
            self.assertEqual(json.loads(body)["item"]["text"], "继续")
            for _ in range(200):
                if len(prompt_runs) >= 2:
                    break
                time.sleep(0.01)
            self.assertEqual(len(prompt_runs), 2)
            self.assertEqual(prompt_runs[1][0], "claude-opus-5")
            self.assertIn("继续", prompt_runs[1][1][0]["text"])

    def test_set_model_keeps_non_refusal_question_open(self):
        sid = "cli-ask-set-model"
        self._create_cli_session(sid, [(1, 14, 3, _make_user_step(text="hi"))])
        s = runner.STORE.sessions[sid]
        s.loaded = True
        t, out, s = self._ask(sid)
        code, _, _ = self.request("POST", f"/v1/sessions/{sid}/model", body={"model": "gemini-4-neon-low"})
        self.assertEqual(code, 200)
        self.assertIsNotNone(s.question)
        self.assertTrue(t.is_alive())
        # Clean up the pending question thread.
        runner.STORE.drop_question(s)
        t.join(2)


class BackendStabilityAndPerfTest(_SwarmdHTTPTestBase):
    def test_list_idle_publishes_reply_before_folding_and_preserves_it_on_next_send(self):
        sid = "cli-reply-order"
        s = self._create_cli_session(sid, [
            (0, 14, 3, _make_user_step("First question")),
            (1, 14, 3, _make_user_step("Second question")),
            (2, 15, 3, _make_planner_step(answer="Checking")),
            (3, 132, 3, _make_tool_step()),
            (4, 15, 3, _make_planner_step(answer="Both answers")),
        ])
        s.turn = True
        s.read_db()
        s.flush(quiet=True)
        self.assertTrue(s.busy)
        self.assertEqual([i["id"] for i in s.chat_items() if i["kind"] == "commentary"], ["s2a", "s4a"])
        seq = runner.EVENTS.seq
        # The list poll can observe the quiet timeout before a periodic flush.
        with mock.patch.object(runner, "now", return_value=s.updated + runner.ANSWERED_AFTER + 1):
            runner.STORE._emit_list_locked()
            changes = [e for e in runner.EVENTS.since(seq, 0) if e.get("session") == sid]
            self.assertEqual([e["type"] for e in changes], ["items", "state"])
            self.assertFalse(changes[1]["state"]["working"])
            self.assertEqual([(i["id"], i["kind"]) for i in changes[0]["upsert"]], [("s4a", "agent")])

        for idx, kind, payload in [(5, 14, _make_user_step("More?")), (6, 15, _make_planner_step(answer="More."))]:
            _write_db(s.db_path, [(idx, kind, 3, payload)])
            s.read_db()
            s.flush()
            self.assertEqual([i["id"] for i in s.chat_items() if i["kind"] == "agent"], ["s4a"])
        s.turn = False
        s.flush()
        reopened = runner.Session(sid, "cli")
        reopened.read_db()
        for session in (s, reopened):
            self.assertEqual([i["id"] for i in session.page()[0]["items"] if i["kind"] == "agent"], ["s4a", "s6a"])

    def test_db_metadata_write_does_not_restart_a_settled_answer(self):
        s = self._create_cli_session("cli-held-open", [
            (0, 14, 3, _make_user_step("Question")),
            (1, 15, 3, _make_planner_step(answer="Answer")),
        ])
        s.turn = True
        s.read_db()
        later = s.updated + runner.ANSWERED_AFTER + 1
        with mock.patch.object(runner, "now", return_value=later):
            s.flush(quiet=True)
            self.assertFalse(s.busy)
            seq = runner.EVENTS.seq
            os.utime(s.db_path, (later, later))
            s.read_db()
            s.flush()
            self.assertFalse(s.busy)
            self.assertEqual(runner.EVENTS.since(seq, 0), [])
            self.assertEqual(s.detail()["items"][-1]["kind"], "agent")

    def test_background_tool_writes_never_refold_a_settled_steer_reply(self):
        for stamped in (True, False):
            with self.subTest(stamped=stamped):
                sid = "background-steer-" + str(stamped)
                t = int(time.time())
                s = self._create_cli_session(sid, [
                    (0, 14, 3, _make_user_step("Run this")),
                    (1, 15, 3, _make_planner_step(answer="Checking", tool_call=True)),
                    (2, 132, 1, _make_tool_step(output="started")),
                    (3, 14, 3, _make_user_step("Any results?")),
                    (4, 15, 3, _make_planner_step(answer="Results", ts=t - 60, finished=t if stamped else None)),
                ])
                s.turn = True
                s.inflight = 1
                s.read_db()
                self.assertTrue(s.busy)  # creation time is not completion
                later = int(s.updated) + runner.ANSWERED_AFTER + 2
                with mock.patch.object(runner, "now", return_value=later + 4):
                    s.flush(quiet=True)
                    self.assertFalse(s.busy)
                    for status, output in [(1, "more output"), (3, "finished")]:
                        later += 1
                        seq = runner.EVENTS.seq
                        _write_db(s.db_path, [(2, 132, status, _make_tool_step(output=output))])
                        os.utime(s.db_path, (later, later))
                        self.assertTrue(s.read_db())
                        s.flush()
                        self.assertEqual(s.updated, later)
                        self.assertFalse(s.busy)
                        self.assertEqual([i["id"] for i in s.chat_items() if i["kind"] == "agent"], ["s4a"])
                        changes = [i for e in runner.EVENTS.since(seq, 0) for i in e.get("upsert", [])]
                        self.assertNotIn("s4a", [i["id"] for i in changes])
                        if stamped:
                            reopened = runner.Session(sid, "cli")
                            reopened.turn = True
                            reopened.read_db()
                            self.assertEqual(reopened.detail()["items"][-1]["kind"], "agent")
                    s.chunk("agent", "Next reply")
                    self.assertTrue(s.busy)
                    self.assertEqual([i["id"] for i in s.chat_items() if i["kind"] == "agent"], ["s4a"])
                    _write_db(s.db_path, [(5, 14, 3, _make_user_step("Continue")),
                                           (6, 15, 3, _make_planner_step(answer="Following up"))])
                    os.utime(s.db_path, (later + 1, later + 1))
                    s.read_db()
                    self.assertEqual([i["id"] for i in s.chat_items() if i["kind"] == "agent"], ["s4a"])

    def test_folded_chat_stream_history(self):
        sid = "cli-chat-output"
        steps = [
            (0, 14, 3, _make_user_step("first")),
            (1, 15, 3, _make_planner_step(answer="Previous answer")),
            (2, 14, 3, _make_user_step("second")),
            (3, 15, 3, _make_planner_step(answer="Checking")),
            (4, 132, 3, _make_tool_step()),
            (5, 15, 3, _make_planner_step(answer="Done")),
        ]
        s = self._create_cli_session(sid, steps)
        s.read_db()
        s.turn = True
        s.flush(quiet=True)

        def read(path):
            status, _, body = self.request("GET", f"/v1/sessions/{sid}" + path)
            self.assertEqual(status, 200)
            return json.loads(body)

        def replies():
            return [it["text"] for it in read("")["session"]["items"] if it["kind"] == "agent"]

        self.assertEqual(replies(), ["Previous answer"])
        self.assertEqual(s.summary()["preview"], "second")
        seq = runner.EVENTS.seq
        s.turn = False
        s.flush()
        upserts = [it for ev in runner.EVENTS.since(seq, 0.05) if ev["type"] == "items" for it in ev["upsert"]]
        self.assertEqual([(it["kind"], it["text"]) for it in upserts], [("agent", "Done")])
        self.assertEqual(replies(), ["Previous answer", "Done"])
        self.assertEqual(s.summary()["preview"], "Done")

    def test_get_session_does_not_load_the_conversation(self):
        import time

        sid = "cli-warm-check"
        self._create_cli_session(sid, [(0, 14, 3, _make_user_step(text="hello"))])

        code, _, _ = self.request("GET", f"/v1/sessions/{sid}")
        self.assertEqual(code, 200)
        time.sleep(0.05)
        self.assertEqual([m for m, _ in self.acp_calls], [])

    def test_sse_event_keep_state_models_slim_items_and_live_throttle(self):
        import time

        self.assertEqual(runner.EVENT_KEEP, 4000)

        sid = "cli-sse-perf"
        long_thought = ("First line\n" + ("deep thought " * 60)).strip()
        s = self._create_cli_session(sid, [
            (0, 14, 3, _make_user_step(text="start")),
        ])
        runner.STORE.models = [{"id": "m1", "name": "Model One"}, {"id": "m2", "name": "Model Two"}]
        s.read_db()
        s.flush(quiet=True)

        # 1) State change without model list change -> v2 omits static models
        seq0 = runner.EVENTS.seq
        s.model = "m1"
        s.flush(quiet=False)
        evs_v2 = runner.EVENTS.since(seq0, 0.05)
        state_evs = [e for e in evs_v2 if e["type"] == "state"]
        self.assertEqual(len(state_evs), 1)
        self.assertNotIn("models", state_evs[0]["state"])
        self.assertEqual(state_evs[0]["state"]["model"], "m1")

        # 2) When models list actually changes -> v2 state DOES include updated models
        seq1 = runner.EVENTS.seq
        s.models = [{"id": "m1", "name": "Model One"}, {"id": "m3", "name": "Model Three"}]
        s.flush(quiet=False)
        evs_v2 = runner.EVENTS.since(seq1, 0.05)
        state_evs = [e for e in evs_v2 if e["type"] == "state"]
        self.assertEqual(len(state_evs), 1)
        self.assertEqual([m["id"] for m in state_evs[0]["state"]["models"]], ["m1", "m3"])

        # 3) GET /v1/sessions/<id> still returns full models for client compatibility
        code, _, raw = self.request("GET", f"/v1/sessions/{sid}")
        self.assertEqual(code, 200)
        self.assertEqual([m["id"] for m in json.loads(raw)["session"]["models"]], ["m1", "m3"])

        # 4) items SSE applies slim_item()
        _write_db(s.db_path, [
            (0, 14, 3, _make_user_step(text="start")),
            (1, 15, 3, _make_planner_step(thought=long_thought, answer="ok")),
            (2, 132, 3, _make_tool_step(name="run_command", command="echo hi", output="BIG_OUTPUT" * 40, summary="run")),
        ])
        s.db_stamp = None
        seq2 = runner.EVENTS.seq
        s.read_db()
        s.flush(quiet=False)
        v2_items = [e for e in runner.EVENTS.since(seq2, 0.05) if e["type"] == "items"]
        self.assertEqual(len(v2_items), 1)
        v2_by_id = {it["id"]: it for it in v2_items[0]["upsert"]}
        self.assertNotIn("output", v2_by_id["s2"]["tool"])
        self.assertNotIn("command", v2_by_id["s2"]["tool"])
        self.assertTrue(v2_by_id["s1t"]["text"].startswith("First line\n") and len(v2_by_id["s1t"]["text"]) <= runner.SLIM_THOUGHT_MAX + 1)

        # 5) Live streaming chunks: first chunk flushes immediately, rapid chunks within 200ms throttle,
        #    then flush after interval or when turn ends
        s.turn = True
        seq3 = runner.EVENTS.seq
        s.chunk("agent", "Hello")
        s.flush(quiet=False)
        first_evs = [e for e in runner.EVENTS.since(seq3, 0.05) if e["type"] == "items"]
        self.assertEqual(len(first_evs), 1)
        self.assertEqual(first_evs[0]["upsert"][0]["text"], "Hello")
        self.assertEqual(first_evs[0]["upsert"][0]["kind"], "commentary")

        seq4 = runner.EVENTS.seq
        s.chunk("agent", " world")
        s.flush(quiet=False)
        self.assertEqual([e for e in runner.EVENTS.since(seq4, 0.01) if e["type"] == "items"], [])
        self.assertTrue(s.dirty)

        # Once LIVE_FLUSH_INTERVAL has passed, flush emits accumulated text
        s.last_live_flush -= runner.LIVE_FLUSH_INTERVAL + 0.05
        s.flush(quiet=False)
        next_evs = [e for e in runner.EVENTS.since(seq4, 0.05) if e["type"] == "items"]
        self.assertEqual(len(next_evs), 1)
        self.assertEqual(next_evs[0]["upsert"][0]["text"], "Hello world")
        self.assertFalse(s.dirty)

        # When turn finishes, final chunk flushes immediately without waiting for throttle window
        seq5 = runner.EVENTS.seq
        s.chunk("agent", "!")
        s.turn = False
        s.flush(quiet=False)
        end_evs = [e for e in runner.EVENTS.since(seq5, 0.05) if e["type"] == "items"]
        self.assertEqual(len(end_evs), 1)
        self.assertEqual(end_evs[0]["upsert"][0]["text"], "Hello world!")

    def test_acp_send_errors_and_prompt_deadlock_recovery(self):
        import time

        # 1) ACP._send converts OSError/AttributeError/None proc to AcpError and call() cleans pending
        acp = runner.Acp(lambda m, p: None, lambda m, p: {})
        acp.ready.set()
        with self.assertRaises(runner.AcpError):
            acp.call("session/prompt", {"sessionId": "s1"})
        self.assertEqual(acp.pending, {})

        writer, peer = socket.socketpair()
        with writer, peer:
            acp.sock = writer
            peer.close()
            with self.assertRaises(runner.AcpError):
                acp.call("session/prompt", {"sessionId": "s1"})
            self.assertFalse(acp.ready.is_set())
            self.assertIsNone(acp.sock)
            self.assertEqual(writer.fileno(), -1)
        self.assertEqual(acp.pending, {})

        # notify() checks ready.wait return value
        acp_not_ready = runner.Acp(lambda m, p: None, lambda m, p: {})
        orig_wait = acp_not_ready.ready.wait
        acp_not_ready.ready.wait = lambda timeout=None: False
        try:
            with self.assertRaises(runner.AcpError):
                acp_not_ready.notify("session/cancel", {"sessionId": "s1"})
        finally:
            acp_not_ready.ready.wait = orig_wait

        # 2) Store._prompt recovers from unexpected exception without deadlocking inflight/turn/queue
        sid = "cli-deadlock-1"
        s = self._create_cli_session(sid, [])
        s.loaded = True

        first_started = threading.Event()
        release_first = threading.Event()
        calls = []

        def flaky_call(method, params, timeout=600, ready=True, account=None):
            calls.append((method, params))
            if len(calls) == 1:
                first_started.set()
                release_first.wait(timeout=3)
                raise BrokenPipeError("agy crashed mid-prompt")
            return {"stopReason": "end_turn"}

        runner.ACP.call = flaky_call
        c1, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "msg1"})
        self.assertEqual(c1, 202)
        self.assertTrue(first_started.wait(timeout=2))

        c2, _, r2 = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "msg2", "invert": True})
        self.assertEqual(c2, 202)
        self.assertTrue(json.loads(r2)["item"].get("queued"))

        release_first.set()
        for _ in range(80):
            if not s.turn and s.inflight == 0 and len(calls) >= 2:
                break
            time.sleep(0.02)
        self.assertEqual(s.inflight, 0)
        self.assertFalse(s.turn)
        self.assertEqual(s.queue, [])
        self.assertEqual(len(calls), 2)
        # Once the queued follow-up msg2 ran and succeeded, msg1's transient crash error must not linger below it.
        self.assertFalse(any(p.get("kind") == "error" for p in s.pending))

        # A standalone unexpected crash (no follow-up turn) still surfaces its error item in s.pending.
        runner.ACP.call = lambda m, p, timeout=600, ready=True, account=None: (_ for _ in ()).throw(BrokenPipeError("agy crashed mid-prompt"))
        c3, _, _ = self.request("POST", f"/v1/sessions/{sid}/messages", body={"text": "msg3"})
        self.assertEqual(c3, 202)
        for _ in range(80):
            if any(p.get("kind") == "error" for p in s.pending) and not s.turn and s.inflight == 0:
                break
            time.sleep(0.02)
        self.assertTrue(any(p.get("kind") == "error" and "crashed" in p.get("text", "").lower() for p in s.pending))

        # 3) on_acp_exit wakes stuck requests and clears question; cancel clears s.sent
        slot = {"event": threading.Event(), "answer": "keep", "session": sid}
        runner.STORE.requests["req-1"] = slot
        s.question = {"id": "req-1", "title": "Q", "options": []}
        runner.STORE.on_acp_exit(runner.Acp(None, None, cwd=runner.STORE.acp_folder(sid)))
        self.assertTrue(slot["event"].is_set())
        self.assertIsNone(slot["answer"])
        self.assertIsNone(s.question)
        self.assertEqual(runner.STORE.requests, {})

    def test_with_db_busy_no_immutable_fallback_and_no_step_rollback(self):
        sid = "cli-db-lock"
        s = self._create_cli_session(sid, [
            (0, 14, 3, _make_user_step(text="msg 0")),
            (1, 15, 3, _make_planner_step(answer="ans 1")),
        ])
        self.assertTrue(s.read_db())
        self.assertEqual(sorted(s.steps.keys()), [0, 1])

        # 1) Busy/locked error must NOT fall back to immutable=1
        uris_seen = []

        def locked_connect(database, *args, **kwargs):
            uris_seen.append((database, kwargs.get("timeout")))
            raise sqlite3.OperationalError("database is locked")

        orig_connect = sqlite3.connect
        try:
            sqlite3.connect = locked_connect
            with self.assertRaises(sqlite3.OperationalError):
                runner.with_db(s.db_path, lambda con: None)
        finally:
            sqlite3.connect = orig_connect

        self.assertEqual(len(uris_seen), 1)
        self.assertNotIn("immutable=1", uris_seen[0][0])
        self.assertEqual(uris_seen[0][1], runner.DB_BUSY_TIMEOUT)

        # 2) read_db() preserves existing steps & db_stamp when locked
        _write_db(s.db_path, [
            (0, 14, 3, _make_user_step(text="msg 0")),
            (1, 15, 3, _make_planner_step(answer="ans 1")),
            (2, 14, 3, _make_user_step(text="msg 2")),
        ])
        st = os.stat(s.db_path)
        os.utime(s.db_path, (st.st_atime, st.st_mtime + 5))
        saved_stamp = s.db_stamp
        try:
            sqlite3.connect = locked_connect
            self.assertFalse(s.read_db())
        finally:
            sqlite3.connect = orig_connect
        self.assertEqual(sorted(s.steps.keys()), [0, 1])
        self.assertEqual(s.db_stamp, saved_stamp)

        # Next pass when lock clears reads step 2 cleanly
        self.assertTrue(s.read_db())
        self.assertEqual(sorted(s.steps.keys()), [0, 1, 2])

        # 3) Even if immutable=1 returns fewer steps (stale main file skipping -wal), read_db refuses rollback
        orig_with_db = runner._with_db
        s.db_stamp = None
        try:
            runner._with_db = lambda path, fn: (([(0, 14, 3, 10)], {}), True)
            self.assertFalse(s.read_db())
        finally:
            runner._with_db = orig_with_db
        self.assertEqual(sorted(s.steps.keys()), [0, 1, 2])

    def test_caching_disk_hygiene_telemetry_and_body_timeout(self):
        import socket
        import time

        coord = "coord-cache-1"
        s_coord = self._create_cli_session(coord, [(0, 14, 3, _make_user_step(text="coord"))])

        # 1) catalog() caches annotations by mtime/size
        ann_dir = os.path.join(self.cli_dir, "annotations")
        os.makedirs(ann_dir, exist_ok=True)
        ann_path = os.path.join(ann_dir, coord + ".pbtxt")
        with open(ann_path, "w") as f:
            f.write('title: "Cached Title"\n')
        ann_reads = []
        orig_read_ann = runner.read_annotation

        def spy_ann(p):
            ann_reads.append(p)
            return orig_read_ann(p)

        runner.read_annotation = spy_ann
        try:
            runner.STORE.catalog()
            runner.STORE.catalog()
            self.assertEqual(len(ann_reads), 1)
            self.assertEqual(s_coord.meta["title"], "Cached Title")
            with open(ann_path, "w") as f:
                f.write('title: "Updated Title"\n')
            st = os.stat(ann_path)
            os.utime(ann_path, (st.st_atime, st.st_mtime + 5))
            runner.STORE.catalog()
            self.assertEqual(len(ann_reads), 2)
            self.assertEqual(s_coord.meta["title"], "Updated Title")
        finally:
            runner.read_annotation = orig_read_ann

        # 4) Telemetry auto_vacuum=INCREMENTAL, buffered batch flush, and transaction rollback recovery
        t = runner.Telemetry(os.path.join(self.state_dir, "perf_telemetry.db"))
        t.record("ev1", ms=10)
        self.assertEqual(len(t.buffer), 1)
        rows = t.query({"kind": ["ev1"]})
        self.assertEqual(len(rows), 1)
        self.assertEqual(len(t.buffer), 0)
        av = t._open().execute("pragma auto_vacuum").fetchone()[0]
        self.assertEqual(av, 2)  # INCREMENTAL
        # Simulate error inside transaction -> must rollback so next write works
        db = t._open()
        db.execute("begin")
        self.assertTrue(db.in_transaction)
        t.add([(runner.now(), "runner", "ev2", None, 20.0, {})], flush=True)
        self.assertFalse(db.in_transaction)
        t.flush()
        self.assertEqual(len(t.query({"kind": ["ev2"]})), 1)

        # 5) cleanup_uploads removes >7d files and empty dirs while preserving fresh files
        old_dir = os.path.join(self.uploads_dir, "old-sess")
        new_dir = os.path.join(self.uploads_dir, "new-sess")
        os.makedirs(old_dir, exist_ok=True)
        os.makedirs(new_dir, exist_ok=True)
        old_file = os.path.join(old_dir, "old.png")
        new_file = os.path.join(new_dir, "new.png")
        with open(old_file, "wb") as f:
            f.write(b"old")
        with open(new_file, "wb") as f:
            f.write(b"new")
        eight_days_ago = time.time() - 8 * 86400
        os.utime(old_file, (eight_days_ago, eight_days_ago))
        removed = runner.cleanup_uploads()
        self.assertEqual(removed, 1)
        self.assertFalse(os.path.exists(old_file))
        self.assertFalse(os.path.exists(old_dir))
        self.assertTrue(os.path.exists(new_file))

        # 6) Atomic write for models.json & settings.json leaves no temp files
        runner.STORE._models(s_coord, {"models": {"availableModels": [{"modelId": "m1", "name": "M1"}], "currentModelId": "m1"}})
        self.assertTrue(os.path.isfile(runner.MODELS_CACHE))
        runner.write_settings({"defaultModel": "m1", "useG1Credits": True})
        with open(runner.SETTINGS_FILE) as f:
            self.assertTrue(json.load(f)["useG1Credits"])
        self.assertFalse(any(n.endswith(".tmp") for n in os.listdir(self.state_dir)))

        # 8) Handler._body() times out with HTTP 408 on stalled client
        orig_timeout = runner.BODY_READ_TIMEOUT
        runner.BODY_READ_TIMEOUT = 0.15
        try:
            sock = socket.create_connection(("127.0.0.1", self.port), timeout=2)
            try:
                sock.sendall(
                    f"POST /v1/sessions/{coord}/messages HTTP/1.0\r\n"
                    f"Content-Length: 100\r\n"
                    f"Content-Type: application/json\r\n\r\n"
                    f"{{\"text\": \"incomplete".encode()
                )
                resp_bytes = b""
                while True:
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    resp_bytes += chunk
                self.assertIn(b"408", resp_bytes.splitlines()[0])
            finally:
                sock.close()
        finally:
            runner.BODY_READ_TIMEOUT = orig_timeout

    def test_model_survives_restart_and_falls_back_to_default(self):
        s = self._create_cli_session("m-keep", [(0, 14, 3, _make_user_step(text="hi"))])
        other = self._create_cli_session("m-new", [(0, 14, 3, _make_user_step(text="hi"))])
        runner.STORE.default_model = "gemini-4-neon-high"
        # Never loaded: the runner's default stands in until the engine reports one.
        self.assertEqual(other.summary()["model"], "gemini-4-neon-high")
        s.model = "gemini-3.8-flash-low"
        # A restart forgets what the engine said; organize.json still has it.
        with open(runner.ORGANIZE) as f:
            runner.STORE.org = json.load(f)
        fresh = runner.Session("m-keep", "cli")
        self.assertIsNone(fresh.model)
        self.assertEqual(fresh.summary()["model"], "gemini-3.8-flash-low")


def _make_board_wakeup_step(text="[swarm] new board message #5", ts=1795220141):
    meta = _pb_bytes(1, _pb_varint(1, ts))
    note = _pb_bytes(2, _pb_bytes(1, "System Message") + _pb_bytes(10, _pb_bytes(1, text)))
    return _pb_varint(1, 101) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(114, note)


def _make_error_step(message="API request failed: 500", ts=1795220145):
    meta = _pb_bytes(1, _pb_varint(1, ts))
    err = _pb_bytes(3, _pb_bytes(2, message))
    return _pb_varint(1, 17) + _pb_varint(4, 3) + _pb_bytes(5, meta) + _pb_bytes(24, err)


class _RecordingApns:
    def __init__(self):
        self.alerts = []
        self.clears = []

    def dispatch(self, jobs):
        for job in jobs or []:
            kind = job.get("kind")
            if kind == "alert":
                self.alerts.append({k: v for k, v in job.items() if k != "kind"})
            elif kind == "clear":
                self.clears.append({k: v for k, v in job.items() if k != "kind"})


class PushViaSwarmdTest(unittest.TestCase):
    """A linked runner hands its pushes to swarmd, which sends them."""

    def setUp(self):
        self.saved = runner.PUSH_VIA_SWARMD
        while not runner.PUSHES.empty():
            runner.PUSHES.get_nowait()

    def tearDown(self):
        runner.PUSH_VIA_SWARMD = self.saved
        while not runner.PUSHES.empty():
            runner.PUSHES.get_nowait()

    def test_alert_and_clear_are_built_as_apns_wants(self):
        alert = runner.swarmd_push({"kind": "alert", "devices": [("d", {})], "title": "Lead", "subtitle": "infra", "body": "Done.",
                                    "thread_id": "s1", "category": "SWARM_REPLY", "badge": 2, "collapse_id": "turn-s1",
                                    "user_info": {"session_id": "s1", "sender": {"id": "lead"}}, "session_id": "s1"})
        self.assertEqual(alert["push_type"], "alert")
        self.assertEqual(alert["collapse_id"], "turn-s1")
        self.assertEqual(alert["badge"], 2)
        self.assertEqual(alert["payload"]["aps"]["alert"], {"title": "Lead", "body": "Done.", "subtitle": "infra"})
        self.assertEqual(alert["payload"]["aps"]["mutable-content"], 1)
        self.assertEqual(alert["payload"]["session_id"], "s1")
        clear = runner.swarmd_push({"kind": "clear", "devices": [], "session_id": "s1", "badge": 0, "extra_session_ids": ["w1"]})
        self.assertEqual(clear["push_type"], "background")
        self.assertEqual(clear["collapse_id"], "clear-s1")
        self.assertEqual(clear["payload"], {"aps": {"content-available": 1}, "swarm_clear": ["s1", "w1"], "swarm_badge": 0})

    def test_linked_runner_queues_for_swarmd(self):
        runner.PUSH_VIA_SWARMD = True
        runner.STORE._dispatch_apns([{"kind": "clear", "devices": [("d", {})], "session_id": "s1", "badge": 0}])
        self.assertEqual(runner.PUSHES.get_nowait()["session_id"], "s1")


class NotificationAndSortStateMachineTest(_SwarmdHTTPTestBase):
    def setUp(self):
        super().setUp()
        self.rec_apns = _RecordingApns()
        runner.STORE._dispatch_apns = self.rec_apns.dispatch
        self.clock = [1795600000.0]
        runner.now = lambda: self.clock[0]

    def _register_devices(self):
        pass

    def _rewrite_steps(self, sid, steps, mtime=None):
        db_path = os.path.join(self.cli_dir, "conversations", sid + ".db")
        _write_db(db_path, steps)
        t = mtime if mtime is not None else self.clock[0]
        os.utime(db_path, (t, t))
        s = runner.STORE.get(sid, "cli")
        s.db_stamp = None
        s.read_db()
        return s

    def test_markdown_cleaning_and_english_copy_rules(self):
        raw = (
            "## Summary\n\n"
            "Check **bold_name** and _italic_ and `snake_case_var` in [PR #42](https://example.com).\n"
            "![diagram](https://example.com/a.png)\n\n"
            "| Col A | Col B |\n"
            "| --- | --- |\n"
            "| foo | bar |\n\n"
            "```python\nprint('secret')\n```\n"
            "<agent-embed type='chart'>{\"x\":1}</agent-embed>\n"
            "Part 1 · Part 2 ｜ Part 3"
        )
        cleaned = runner.clean_notification_text(raw)
        self.assertNotIn("##", cleaned)
        self.assertNotIn("**", cleaned)
        self.assertNotIn("`", cleaned)
        self.assertNotIn("https://example.com", cleaned)
        self.assertNotIn("\u00b7", cleaned)
        self.assertNotIn("|", cleaned)
        self.assertNotIn("\uff5c", cleaned)
        self.assertIn("bold_name", cleaned)
        self.assertIn("snake_case_var", cleaned)
        self.assertIn("PR #42", cleaned)
        self.assertIn("[Code]", cleaned)
        self.assertIn("[Chart]", cleaned)

        # Truncation stays <= 240 chars
        long_text = "word " * 100
        trunc = runner.clean_notification_text(long_text)
        self.assertLessEqual(len(trunc), 240)
        self.assertTrue(trunc.endswith("…"))

    def test_three_schedule_wait_trajectories_and_debounce_and_cancellation(self):
        self._register_devices()
        t0 = int(self.clock[0])

        # Boot with one session already having an initial exchange
        sid = "coord-traj-1"
        s = self._create_cli_session(
            sid,
            [
                (0, 14, 3, _make_user_step("start", ts=t0 - 100)),
                (1, 15, 3, _make_planner_step(answer="Initial reply", ts=t0 - 95)),
            ],
        )
        s.cwd = "/Users/ada/Projects/infra"
        s.meta = {"title": "Deploy Pipeline"}
        s.read_db()
        runner.STORE.board_notify[sid] = True
        dispatches, _ = runner.STORE.process_notifications(boot=True, now_mono=100.0)
        self.assertEqual(dispatches, [])
        self.assertEqual(self.rec_apns.alerts, [])

        # Trajectory 3: pure internal coordination + a schedule wait (thought only, no agent text)
        self.clock[0] += 10
        t1 = int(self.clock[0])
        sort_before = s.summary()["sort_at"]
        self._rewrite_steps(
            sid,
            [
                (2, 101, 3, _make_board_wakeup_step(ts=t1)),
                (3, 132, 3, _make_tool_step(name="read_board", ts=t1)),
                (4, 15, 3, _make_planner_step(thought="Workers still running", answer="", ts=t1)),
                (5, 132, 3, _make_tool_step(name="post_message", ts=t1)),
                (6, 132, 2, _make_tool_step(name="schedule", ts=t1)),
            ],
        )
        self.assertFalse(s.working)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=110.0)
        self.assertEqual(dispatches, [])
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=115.0)
        self.assertEqual(dispatches, [])
        self.assertEqual(s.summary()["sort_at"], sort_before)
        self.assertLessEqual(s.summary()["unread_at"], s.summary()["read_at"])

        # Trajectory 2: agent reply followed by post_message + a schedule wait -> 2.0s debounce
        self.clock[0] += 10
        t2 = int(self.clock[0])
        self._rewrite_steps(
            sid,
            [
                (7, 15, 3, _make_planner_step(thought="Ready", answer="First milestone shipped.", ts=t2)),
                (8, 132, 3, _make_tool_step(name="post_message", ts=t2)),
                (9, 132, 2, _make_tool_step(name="schedule", ts=t2)),
            ],
        )
        self.assertFalse(s.working)
        # First tick schedules the 2.0s debounce
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=120.0)
        self.assertEqual(dispatches, [])
        # At +1.0s still waiting
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=121.0)
        self.assertEqual(dispatches, [])
        # At +2.05s fires
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=122.05)
        self.assertEqual(len(dispatches), 1)
        runner.STORE._dispatch_apns(dispatches)
        self.assertEqual(len(self.rec_apns.alerts), 1)
        a = self.rec_apns.alerts[0]
        self.assertEqual(a["title"], "Deploy Pipeline")
        self.assertEqual(a["subtitle"], "infra")
        self.assertEqual(a["body"], "First milestone shipped.")
        self.assertEqual(a["category"], "SWARM_REPLY")
        self.assertEqual(a["interruption_level"], "active")
        self.assertEqual(a["collapse_id"], f"turn-{sid}")
        self.assertEqual(a["thread_id"], sid)
        self.assertEqual(a["badge"], 1)
        self.assertEqual(a["user_info"], {"kind": "turn", "session_id": sid, "step_id": "s7a",
                                          "sender": {"id": sid, "name": "Deploy Pipeline", "key": sid, "member": False}})
        self.assertGreater(s.summary()["sort_at"], sort_before)
        self.assertGreater(s.summary()["unread_at"], s.summary()["read_at"])

        # Trajectory 1 + 2.0s debounce + cancellation mid-debounce -> only last reply fires
        self.clock[0] += 10
        t3 = int(self.clock[0])
        self._rewrite_steps(
            sid,
            [(10, 15, 3, _make_planner_step(answer="Intermediate draft", ts=t3))],
        )
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=130.0)
        self.assertEqual(dispatches, [])
        # At +1.0s (under 2.0s slow debounce), still not fired
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=131.0)
        self.assertEqual(dispatches, [])
        # Working resumes before 2.0s -> cancels pending notification!
        self._rewrite_steps(
            sid,
            [(11, 132, 2, _make_tool_step(name="run_command", ts=t3 + 1))],
        )
        self.assertTrue(s.working)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=131.5)
        self.assertEqual(dispatches, [])
        self.assertNotIn(sid, runner.STORE._pending_notify)

        # Tool finishes and final reply lands; s.turn drops -> 0.5s fast debounce
        s.turn = True
        runner.STORE.process_notifications(boot=False, now_mono=132.0)
        s.turn = False
        self.clock[0] += 2
        t4 = int(self.clock[0])
        self._rewrite_steps(
            sid,
            [
                (11, 132, 3, _make_tool_step(name="run_command", ts=t4 - 1)),
                (12, 15, 3, _make_planner_step(answer="Final verified answer.", ts=t4)),
            ],
        )
        self.assertFalse(s.working)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=133.0)
        self.assertEqual(dispatches, [])
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=133.6)
        self.assertEqual(len(dispatches), 1)
        self.assertEqual(dispatches[0]["body"], "Final verified answer.")
        self.assertEqual(dispatches[0]["user_info"]["step_id"], "s12a")

    def test_boot_watermark_and_stale_max_notify_age_guard(self):
        self._register_devices()
        t_now = int(self.clock[0])

        # Unknown session with old user/agent steps + recent tool call:
        # boot must backfill sort_at from agent step (not tool), set read_at = sort_at, and not notify
        sid1 = "boot-sess-1"
        s1 = self._create_cli_session(
            sid1,
            [
                (0, 14, 3, _make_user_step("hello", ts=t_now - 1000)),
                (1, 15, 3, _make_planner_step(answer="Done earlier", ts=t_now - 900)),
                (2, 132, 3, _make_tool_step(name="read_file", ts=t_now - 10)),
            ],
        )
        s1.read_db()
        dispatches, _ = runner.STORE.process_notifications(boot=True, now_mono=10.0)
        self.assertEqual(dispatches, [])
        st1 = runner.STORE.notify_state["sessions"][sid1]
        self.assertEqual(st1["notified_step"], 1)
        self.assertEqual(st1["sort_at"], float(t_now - 900))
        self.assertEqual(st1["read_at"], float(t_now - 900))
        self.assertEqual(st1["unread_at"], 0.0)

        # Persisted session where a turn finished 600s ago (> MAX_NOTIFY_AGE=300s) while the runner was down
        sid2 = "stale-sess-2"
        s2 = self._create_cli_session(
            sid2,
            [
                (0, 14, 3, _make_user_step("hi", ts=t_now - 800)),
                (1, 15, 3, _make_planner_step(answer="Old reply during outage", ts=t_now - 600)),
            ],
        )
        s2.read_db()
        runner.STORE.board_notify[sid2] = True
        runner.STORE.notify_state["sessions"][sid2] = {
            "notified_step": 0,
            "sort_at": float(t_now - 800),
            "unread_at": 0.0,
            "read_at": float(t_now - 800),
        }
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=20.0)
        self.assertEqual(dispatches, [])
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=25.0)
        self.assertEqual(dispatches, [])
        st2 = runner.STORE.notify_state["sessions"][sid2]
        self.assertEqual(st2["notified_step"], 1)
        self.assertEqual(st2["sort_at"], float(t_now - 600))
        self.assertEqual(self.rec_apns.alerts, [])

    def test_ask_question_top_level_and_worker_and_answer_clears(self):
        self._register_devices()
        t0 = int(self.clock[0])

        coord = "coord-ask-1"
        wid = "worker-ask-1"
        s_coord = self._create_cli_session(coord, [(0, 14, 3, _make_user_step("start", ts=t0 - 50))])
        s_coord.meta = {"title": "Refactor Auth"}
        s_worker = self._create_cli_session(wid, [(0, 14, 3, _make_user_step("work", ts=t0 - 40))])
        s_coord.read_db()
        s_worker.read_db()

        runner.STORE.board_directory({"agents": {
            "refactor": {"session": coord, "label": "Refactor Auth", "notify": True},
            "db-migrator": {"session": wid, "label": "db-migrator", "notify": True},
        }})
        runner.STORE.process_notifications(boot=True, now_mono=10.0)
        worker_sort_before = s_worker.summary()["sort_at"]

        # 1) Pinned & unfolded peer asks a question -> pushes directly on its own session (no coordinator rollup)
        self.clock[0] += 20
        ans_box = []
        t_worker = threading.Thread(
            target=lambda: ans_box.append(
                runner.STORE.ask(
                    wid,
                    {
                        "title": "Drop legacy table?",
                        "options": [],
                        "questions": [{"key": "q1", "title": "Drop **legacy_users**?", "multi": False, "options": []}],
                    },
                )
            ),
            daemon=True,
        )
        t_worker.start()
        deadline = time.monotonic() + 2.0
        while (not s_worker.question or len(self.rec_apns.alerts) < 1) and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertIsNotNone(s_worker.question)
        rid_w = s_worker.question["id"]

        self.assertEqual(len(self.rec_apns.alerts), 1)
        alert_w = self.rec_apns.alerts[0]
        self.assertEqual(alert_w["subtitle"], "Needs your answer")
        self.assertEqual(alert_w["body"], "Drop legacy_users?")
        self.assertEqual(alert_w["category"], "SWARM_QUESTION")
        self.assertEqual(alert_w["interruption_level"], "time-sensitive")
        self.assertEqual(alert_w["collapse_id"], f"q-{wid}")
        self.assertEqual(alert_w["thread_id"], wid)
        sender_w = alert_w["user_info"].pop("sender")
        self.assertEqual(
            alert_w["user_info"],
            {"kind": "question", "session_id": wid, "request_id": rid_w},
        )
        self.assertEqual(sender_w["id"], wid)
        summ = s_worker.summary()
        self.assertTrue(summ["waiting_on_you"])
        self.assertGreater(summ["sort_at"], worker_sort_before)
        self.assertGreater(summ["unread_at"], summ["read_at"])

        # Answering via HTTP clears wid's unread & sends clear on wid directly
        code, _, _ = self.request("POST", f"/v1/requests/{rid_w}", body={"answers": {"q1": "yes"}, "device_id": "iphone-1"})
        self.assertEqual(code, 200)
        t_worker.join(timeout=2.0)
        self.assertEqual(ans_box[0], {"answers": {"q1": "yes"}, "device_id": "iphone-1"})
        self.assertGreaterEqual(s_worker.summary()["read_at"], s_worker.summary()["unread_at"])
        self.assertEqual(len(self.rec_apns.clears), 1)
        self.assertEqual(self.rec_apns.clears[0]["session_id"], wid)

        # 2) Unpinned/folded peer (notify=False) asking a question stays silent (no APNs push)
        runner.STORE.board_directory({"agents": {
            "refactor": {"session": coord, "label": "Refactor Auth", "notify": True},
            "db-migrator": {"session": wid, "label": "db-migrator", "notify": False},
        }})
        t_silent = threading.Thread(
            target=lambda: runner.STORE.ask(wid, {"title": "Silent?", "options": []}),
            daemon=True,
        )
        t_silent.start()
        deadline = time.monotonic() + 2.0
        while not s_worker.question and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(len(self.rec_apns.alerts), 1)
        runner.STORE.drop_question(s_worker)
        t_silent.join(timeout=2.0)

        # 3) Top-level session asks a question -> deduped by rid
        self.clock[0] += 10
        t_top = threading.Thread(
            target=lambda: runner.STORE.ask(coord, {"title": "Proceed to prod?", "options": []}),
            daemon=True,
        )
        t_top.start()
        deadline = time.monotonic() + 2.0
        while (not s_coord.question or len(self.rec_apns.alerts) < 2) and time.monotonic() < deadline:
            time.sleep(0.01)
        rid_top = s_coord.question["id"]
        self.assertEqual(len(self.rec_apns.alerts), 2)
        alert_top = self.rec_apns.alerts[1]
        self.assertEqual(alert_top["subtitle"], "Needs your answer")
        self.assertEqual(alert_top["body"], "Proceed to prod?")
        self.assertEqual(alert_top["user_info"]["session_id"], coord)
        self.assertEqual(alert_top["user_info"]["request_id"], rid_top)

        # Calling _prepare_question_notify_locked again with same rid is deduped
        with runner.STORE.lock:
            self.assertIsNone(runner.STORE._prepare_question_notify_locked(s_coord, s_coord.question, rid_top))

        runner.STORE.drop_question(s_coord)
        t_top.join(timeout=2.0)

    def test_kind_17_fatal_error_vs_retried_error(self):
        self._register_devices()
        t0 = int(self.clock[0])
        sid = "err-sess-1"
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step("run", ts=t0 - 10))])
        s.meta = {"title": "Build Job"}
        s.read_db()
        runner.STORE.board_notify[sid] = True
        runner.STORE.process_notifications(boot=True, now_mono=10.0)

        # Retried error followed by empty-answer thought -> NO notification
        self.clock[0] += 5
        t1 = int(self.clock[0])
        self._rewrite_steps(
            sid,
            [
                (1, 17, 3, _make_error_step("API error (attempt 1): EOF", ts=t1)),
                (2, 15, 3, _make_planner_step(thought="Retrying...", answer="", ts=t1)),
            ],
        )
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=20.0)
        self.assertEqual(dispatches, [])
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=25.0)
        self.assertEqual(dispatches, [])

        # Unretried fatal error -> notifies with English "Run failed"
        self.clock[0] += 5
        t2 = int(self.clock[0])
        self._rewrite_steps(sid, [(3, 17, 3, _make_error_step("Quota exceeded on model", ts=t2))])
        runner.STORE.process_notifications(boot=False, now_mono=30.0)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=32.5)
        self.assertEqual(len(dispatches), 1)
        self.assertEqual(dispatches[0]["subtitle"], "Run failed")
        self.assertEqual(dispatches[0]["body"], "Quota exceeded on model")
        self.assertEqual(dispatches[0]["user_info"], {"kind": "error", "session_id": sid, "step_id": "s3",
                                                      "sender": {"id": sid, "name": "Build Job", "key": sid, "member": False}})

    def test_a_silent_turn_after_two_failed_attempts_sends_no_run_failed(self):
        # app-bugs#178: attempt 1 and attempt 2 failed, attempt 3 ended the turn with NO_REPLY.
        self._register_devices()
        t0 = int(self.clock[0])
        sid = "err-sess-2"
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step("run", ts=t0 - 10))])
        s.meta = {"title": "Patrol"}
        s.read_db()
        runner.STORE.process_notifications(boot=True, now_mono=10.0)
        self.clock[0] += 5
        t1 = int(self.clock[0])
        self._rewrite_steps(sid, [
            (1, 17, 3, _make_error_step("API error (attempt 1): EOF", ts=t1)),
            (2, 17, 3, _make_error_step("API error (attempt 2): EOF", ts=t1)),
            (3, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t1)),
        ])
        for mono in (20.0, 25.0, 40.0):
            dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=mono)
            self.assertEqual(dispatches, [])
        with runner.STORE.lock:
            self.assertIsNone(runner.STORE._latest_notifiable_step(s))
            self.assertEqual(runner.STORE._backfill_sort_at(s), t0 - 10)

    def test_concurrent_tools_and_workers_never_reorder_sidebar_sort_at(self):
        t0 = int(self.clock[0])
        s_old = self._create_cli_session("sess-old", [(0, 14, 3, _make_user_step("old", ts=t0 - 200))])
        s_new = self._create_cli_session("sess-new", [(0, 14, 3, _make_user_step("new", ts=t0 - 50))])
        s_worker = self._create_cli_session("sess-w", [(0, 14, 3, _make_user_step("w", ts=t0 - 40))])
        for sid, ts in (("sess-old", t0 - 200), ("sess-new", t0 - 50), ("sess-w", t0 - 40)):
            # On the test clock, not the wall clock (the files would otherwise be newer than t1).
            os.utime(os.path.join(self.cli_dir, "conversations", sid + ".db"), (ts, ts))
        s_old.read_db()
        s_new.read_db()
        s_worker.read_db()

        runner.STORE.board_notify["sess-old"] = True
        runner.STORE.board_notify["sess-new"] = True
        runner.STORE.process_notifications(boot=True, now_mono=10.0)

        self.assertEqual([x["id"] for x in runner.STORE.list()], ["sess-w", "sess-new", "sess-old"])
        old_sort_at = s_old.summary()["sort_at"]

        # Tool calls, thought, board wakeup on sess-old update db mtime,
        # but must NEVER change sess-old's sort_at or sidebar position!
        self.clock[0] += 100
        t1 = int(self.clock[0])
        self._rewrite_steps(
            "sess-old",
            [
                (1, 101, 3, _make_board_wakeup_step(ts=t1)),
                (2, 132, 3, _make_tool_step(name="run_command", ts=t1)),
                (3, 15, 3, _make_planner_step(thought="Thinking hard", answer="", ts=t1)),
            ],
            mtime=float(t1),
        )
        # Organize (rename/avatar) must also NOT change sort_at
        code, _, _ = self.request("POST", "/v1/sessions/sess-old/organize", body={"title": "Renamed", "shape": "cloud"})
        self.assertEqual(code, 200)

        runner.STORE.process_notifications(boot=False, now_mono=20.0)
        runner.STORE.process_notifications(boot=False, now_mono=25.0)
        self.assertEqual(s_old.summary()["sort_at"], old_sort_at)
        self.assertGreater(s_old.summary()["updated"], s_new.summary()["updated"])
        # Order stays stable: sess-new still before sess-old!
        self.assertEqual([x["id"] for x in runner.STORE.list()], ["sess-w", "sess-new", "sess-old"])

        # User sending a message to sess-old bumps sort_at WITHOUT unread blue dot or alert push
        self.clock[0] += 10
        code, _, _ = self.request("POST", "/v1/sessions/sess-old/messages", body={"text": "ping"})
        self.assertEqual(code, 202)
        self.assertEqual([x["id"] for x in runner.STORE.list()], ["sess-old", "sess-w", "sess-new"])
        self.assertLessEqual(s_old.summary()["unread_at"], s_old.summary()["read_at"])
        self.assertEqual(self.rec_apns.alerts, [])

    def _active_replies(self, *ids):
        store = runner.STORE
        t = int(self.clock[0])
        for sid in ids:
            self._create_cli_session(sid, [(0, 14, 3, _make_user_step("go", ts=t - 20))]).read_db()
            store.board_notify[sid] = True
        store.process_notifications(boot=True, now_mono=0)
        store.update_presence("mac", "other", True)
        for sid in ids:
            self._rewrite_steps(sid, [(1, 15, 3, _make_planner_step(answer=sid, ts=t))])
        store.process_notifications(now_mono=1)
        jobs, changed = store.process_notifications(now_mono=4)
        self.assertTrue(changed)
        self.assertEqual(jobs, [])
        self.assertEqual(store.notification_sync_state()["unread_count"], len(ids))
        self.assertEqual(store.notification_sync_state()["active_alerts"], [])
        return store

    def test_active_replies_keep_first_deadline_and_latest_text(self):
        store = self._active_replies("chat")
        self.clock[0] += 45
        store.update_presence("mac", "other", True)
        self._rewrite_steps("chat", [(2, 15, 3, _make_planner_step(answer="Latest", ts=int(self.clock[0])))])
        store.process_notifications(now_mono=46)
        self.assertEqual(store.process_notifications(now_mono=49)[0], [])
        store._load_notify_state()
        self.clock[0] += 44
        self.assertEqual(store.process_notifications(now_mono=93)[0], [])
        self.clock[0] += 1
        jobs, _ = store.process_notifications(now_mono=94)
        self.assertEqual([(j["body"], j["badge"]) for j in jobs], [("Latest", 1)])
        self.assertEqual(store.notification_sync_state()["active_alerts"], ["chat"])
        self.assertEqual(store.process_notifications(now_mono=95)[0], [])

    def test_only_outstanding_replies_flush_when_last_device_leaves(self):
        store = self._active_replies("read", "opened", "dismissed", "folded", "waiting")
        self.clock[0] += 5
        for path in ("read/read", "dismissed/notifications/dismiss"):
            code, _, _ = self.request("POST", "/v1/sessions/" + path, body={"device_id": "mac"})
            self.assertEqual(code, 200)
        self.assertEqual(self.rec_apns.clears, [])
        store.board_notify["folded"] = False
        store.update_presence("ipad", "opened", True)
        store.update_presence("mac", None, False)
        self.assertEqual(store.process_notifications()[0], [])
        store.update_presence("ipad", None, True)
        self.assertEqual(store.process_notifications()[0], [])
        store.update_presence("ipad", None, False)
        jobs, _ = store.process_notifications()
        self.assertEqual([(j["session_id"], j["badge"]) for j in jobs], [("waiting", 2)])
        self.assertEqual(store.notification_sync_state()["active_alerts"], ["waiting"])
        self.assertEqual(store.process_notifications()[0], [])

    def test_presence_expiry_flushes_and_urgent_alerts_bypass_delay(self):
        store = self._active_replies("waiting", "failed", "ask")
        self.clock[0] += 5
        with store.lock:
            question = store._prepare_question_notify_locked(store.sessions["ask"], {"title": "Choose"}, "q")
        self.assertEqual(question["category"], "SWARM_QUESTION")
        self._rewrite_steps("failed", [(2, 17, 3, _make_error_step("Quota exceeded", ts=int(self.clock[0])))])
        store.process_notifications(now_mono=10)
        jobs, _ = store.process_notifications(now_mono=13)
        self.assertEqual([j["user_info"]["kind"] for j in jobs], ["error"])
        self.clock[0] += 55
        self.assertEqual([j["session_id"] for j in store.process_notifications()[0]], ["waiting"])

    def test_presence_suppression_read_endpoint_and_device_registration(self):
        self._register_devices()
        t0 = int(self.clock[0])
        sid1 = "pres-sess-1"
        sid2 = "pres-sess-2"
        s1 = self._create_cli_session(sid1, [(0, 14, 3, _make_user_step("hi", ts=t0 - 20))])
        s2 = self._create_cli_session(sid2, [(0, 14, 3, _make_user_step("hi2", ts=t0 - 10))])
        s1.read_db()
        s2.read_db()
        runner.STORE.board_notify[sid1] = True
        runner.STORE.board_notify[sid2] = True
        runner.STORE.process_notifications(boot=True, now_mono=10.0)

        # Device mac-1 is actively viewing sid1 -> turn completion suppressed & auto-read
        code, _, raw = self.request(
            "POST",
            "/v1/presence",
            body={"device_id": "mac-1", "active_session": sid1, "live_visible": True, "active": True},
        )
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(raw)["ttl"], 60.0)

        self.clock[0] += 5
        self._rewrite_steps(sid1, [(1, 15, 3, _make_planner_step(answer="Seen live", ts=int(self.clock[0])))])
        runner.STORE.process_notifications(boot=False, now_mono=20.0)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=22.5)
        self.assertEqual(dispatches, [])
        self.assertEqual(self.rec_apns.alerts, [])
        self.assertLessEqual(s1.summary()["unread_at"], s1.summary()["read_at"])

        # Presence lease expires after 60s -> next turn DOES notify
        self.clock[0] += 65
        self._rewrite_steps(sid1, [(2, 15, 3, _make_planner_step(answer="After idle", ts=int(self.clock[0])))])
        self._rewrite_steps(sid2, [(1, 15, 3, _make_planner_step(answer="Second unread", ts=int(self.clock[0])))])
        runner.STORE.process_notifications(boot=False, now_mono=30.0)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=32.5)
        self.assertEqual(len(dispatches), 2)
        runner.STORE._dispatch_apns(dispatches)
        # Both sessions unread -> badge is 2
        self.assertEqual(self.rec_apns.alerts[-1]["badge"], 2)

        # POST /v1/sessions/<sid1>/read from mac-1 -> clears blue dot, emits SSE, sends swarm_clear to iphone-1 only with badge=1
        runner.STORE._emit_list_locked(quiet=True)  # what the pump's first round does
        seq_before = runner.EVENTS.seq
        code, _, raw = self.request("POST", f"/v1/sessions/{sid1}/read", body={"device_id": "mac-1"})
        self.assertEqual(code, 200)
        res = json.loads(raw)
        self.assertTrue(res["ok"])
        self.assertEqual(res["unread_count"], 1)
        self.assertGreaterEqual(s1.summary()["read_at"], s1.summary()["unread_at"])

        evs = runner.EVENTS.since(seq_before, 0.05)
        ev_types = [e["type"] for e in evs]
        self.assertIn("state", ev_types)
        # The row's read time travels in its `state`; `list` is for rows that come or go.
        self.assertNotIn("list", ev_types)

        self.assertEqual(len(self.rec_apns.clears), 1)
        clr = self.rec_apns.clears[0]
        self.assertEqual(clr["session_id"], sid1)
        self.assertEqual(clr["badge"], 1)

        # Verify notify_state.json persisted cleanly on disk
        with open(runner.notify_state_path(), encoding="utf-8") as f:
            persisted = json.load(f)
        self.assertIn(sid1, persisted["sessions"])

    def test_dismiss_preserves_unread_dedupes_silent_clears_and_reconciles_state(self):
        self._register_devices()

        t0 = int(self.clock[0])
        coord = "sync-coord-1"
        worker = "sync-worker-1"
        other = "sync-other-2"
        s_coord = self._create_cli_session(coord, [(0, 14, 3, _make_user_step("start", ts=t0 - 30))])
        s_worker = self._create_cli_session(worker, [(0, 14, 3, _make_user_step("subtask", ts=t0 - 25))])
        s_other = self._create_cli_session(other, [(0, 14, 3, _make_user_step("hello", ts=t0 - 20))])
        s_coord.read_db()
        s_worker.read_db()
        s_other.read_db()

        runner.STORE.board_directory({"agents": {
            "c": {"session": coord, "notify": True},
            "w": {"session": worker, "notify": False},
            "o": {"session": other, "notify": True},
        }})
        runner.STORE.process_notifications(boot=True, now_mono=10.0)

        # 1) Turn finishes on coord -> alert sent, alert_at set -> appears in GET /v1/notifications/state active_alerts
        self.clock[0] += 10
        self._rewrite_steps(coord, [(1, 15, 3, _make_planner_step(answer="Milestone done", ts=int(self.clock[0])))])
        runner.STORE.process_notifications(boot=False, now_mono=20.0)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=22.5)
        self.assertEqual(len(dispatches), 1)
        runner.STORE._dispatch_apns(dispatches)
        self.assertEqual(len(self.rec_apns.alerts), 1)

        code, _, raw = self.request("GET", "/v1/notifications/state")
        self.assertEqual(code, 200)
        sync_st = json.loads(raw)
        self.assertIn(coord, sync_st["active_alerts"])
        self.assertNotIn(coord, sync_st["cleared"])
        self.assertEqual(sync_st["unread_count"], 1)

        # 2) Dismiss directly on coord preserves unread & badge=1 and broadcasts silent clear
        self.clock[0] += 3
        code, _, raw = self.request(
            "POST",
            f"/v1/sessions/{coord}/notifications/dismiss",
            body={"device_id": "mac-1"},
        )
        self.assertEqual(code, 200)
        res = json.loads(raw)
        self.assertTrue(res["ok"])
        self.assertEqual(res["session_id"], coord)
        self.assertTrue(res["cleared"])
        self.assertEqual(res["unread_count"], 1)
        # Unread state preserved!
        self.assertGreater(s_coord.summary()["unread_at"], s_coord.summary()["read_at"])
        self.assertEqual(len(self.rec_apns.clears), 1)
        clr = self.rec_apns.clears[0]
        self.assertEqual(clr["session_id"], coord)
        self.assertEqual(clr["badge"], 1)

        # Foreground reconciliation state now marks coord as cleared, NOT active!
        code, _, raw = self.request("GET", "/v1/notifications/state")
        self.assertEqual(code, 200)
        sync_st = json.loads(raw)
        self.assertNotIn(coord, sync_st["active_alerts"])
        self.assertIn(coord, sync_st["cleared"])
        self.assertEqual(sync_st["unread_count"], 1)

        # 3) Repeat dismiss sends ZERO redundant silent pushes
        self.clock[0] += 2
        code, _, raw = self.request(
            "POST",
            f"/v1/sessions/{coord}/notifications/dismiss",
            body={"device_id": "mac-1"},
        )
        self.assertEqual(code, 200)
        self.assertFalse(json.loads(raw)["cleared"])
        self.assertEqual(len(self.rec_apns.clears), 1)

        # 4) Marking coord read after dismiss transitions unread -> read (badge 1 -> 0) and sends 1 badge/clear sync;
        #    subsequent redundant /read calls (e.g. from sending messages) send ZERO silent pushes!
        self.clock[0] += 5
        code, _, raw = self.request("POST", f"/v1/sessions/{coord}/read", body={"device_id": "mac-1"})
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(raw)["cleared"])
        self.assertEqual(json.loads(raw)["unread_count"], 0)
        self.assertEqual(len(self.rec_apns.clears), 2)
        self.assertEqual(self.rec_apns.clears[1]["badge"], 0)

        for _ in range(3):
            self.clock[0] += 5
            code, _, raw = self.request("POST", f"/v1/sessions/{coord}/read", body={"device_id": "mac-1"})
            self.assertEqual(code, 200)
            self.assertFalse(json.loads(raw)["cleared"])
        self.assertEqual(len(self.rec_apns.clears), 2)

        # 5) Quick-reply path: alert on `other`, then POST /messages (marks user activity/read) BEFORE POST /read ->
        #    POST /read MUST STILL send 1 silent clear because alert_at > cleared_at, and piggyback recently cleared `coord`!
        self.clock[0] += 10
        self._rewrite_steps(other, [(1, 15, 3, _make_planner_step(answer="Ready for review", ts=int(self.clock[0])))])
        runner.STORE.process_notifications(boot=False, now_mono=40.0)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=42.5)
        self.assertEqual(len(dispatches), 1)
        runner.STORE._dispatch_apns(dispatches)

        self.clock[0] += 4
        code, _, _ = self.request("POST", f"/v1/sessions/{other}/messages", body={"text": "Looks good"})
        self.assertEqual(code, 202)
        code, _, raw = self.request("POST", f"/v1/sessions/{other}/read", body={"device_id": "mac-1"})
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(raw)["cleared"])
        self.assertEqual(len(self.rec_apns.clears), 3)
        last_clr = self.rec_apns.clears[2]
        self.assertEqual(last_clr["session_id"], other)
        self.assertIn(coord, last_clr.get("extra_session_ids") or [])

        # Follow-up redundant /read on `other` sends 0 silent pushes
        code, _, raw = self.request("POST", f"/v1/sessions/{other}/read", body={"device_id": "mac-1"})
        self.assertEqual(code, 200)
        self.assertFalse(json.loads(raw)["cleared"])
        self.assertEqual(len(self.rec_apns.clears), 3)

    def test_badge_and_unread_count_only_count_visible_top_level_sessions(self):
        self._register_devices()
        t0 = int(self.clock[0])
        coord = "badge-coord-1"
        worker = "badge-worker-1"
        deleted = "badge-deleted-1"
        archived = "badge-archived-1"
        orphan_worker = "badge-orphan-worker-1"

        s_coord = self._create_cli_session(coord, [(0, 14, 3, _make_user_step("coord", ts=t0 - 40))])
        s_worker = self._create_cli_session(worker, [(0, 14, 3, _make_user_step("worker", ts=t0 - 35))])
        s_deleted = self._create_cli_session(deleted, [(0, 14, 3, _make_user_step("temp", ts=t0 - 30))])
        s_archived = self._create_cli_session(archived, [(0, 14, 3, _make_user_step("old", ts=t0 - 25))])
        s_orphan = self._create_cli_session(orphan_worker, [(0, 14, 3, _make_user_step("orphan", ts=t0 - 20))])
        s_orphan.meta["parent"] = "nonexistent-coord"
        for sess in (s_coord, s_worker, s_deleted, s_archived, s_orphan):
            sess.read_db()

        runner.STORE.board_directory({"agents": {
            "c": {"session": coord, "notify": True},
            "w": {"session": worker, "notify": False},
            "d": {"session": deleted, "notify": True},
            "a": {"session": archived, "notify": True},
            "o": {"session": orphan_worker, "notify": False},
        }})
        runner.STORE.process_notifications(boot=True, now_mono=10.0)

        # Inject stale unread/alert records in notify_state for:
        # 1) worker child session, 2) completely missing/deleted session ID
        self.clock[0] += 5
        t_stale = float(self.clock[0])
        with runner.STORE.lock:
            runner.STORE.notify_state["sessions"][worker] = {
                "notified_step": 1,
                "sort_at": t_stale,
                "unread_at": t_stale,
                "read_at": t_stale - 10.0,
                "alert_at": t_stale,
                "dismissed_at": 0.0,
                "cleared_at": 0.0,
            }
            runner.STORE.notify_state["sessions"]["ghost-deleted-sid"] = {
                "notified_step": 5,
                "sort_at": t_stale,
                "unread_at": t_stale,
                "read_at": t_stale - 10.0,
                "alert_at": t_stale,
                "dismissed_at": 0.0,
                "cleared_at": 0.0,
            }
            # Orphan worker asking a question must never increment unread or send an alert
            q_dispatch = runner.STORE._prepare_question_notify_locked(
                s_orphan,
                {"title": "Orphan?", "options": [], "questions": [{"key": "q", "title": "Orphan?"}]},
                "rid-orphan-1",
            )
            self.assertIsNone(q_dispatch)

        # No visible top-level session is unread -> unread_count == 0 and stale worker/ghost are cleared (never active)
        code, _, raw = self.request("GET", "/v1/notifications/state")
        self.assertEqual(code, 200)
        st = json.loads(raw)
        self.assertEqual(st["unread_count"], 0)
        self.assertEqual(st["active_alerts"], [])
        self.assertIn(worker, st["cleared"])
        self.assertIn("ghost-deleted-sid", st["cleared"])

        # Mark read via worker cleans up stale worker notify_state and keeps unread_count == 0. Its leftover
        # alert (a worker pushes while pinned) gets its own clear.
        code, _, raw = self.request("POST", f"/v1/sessions/{worker}/read", body={"device_id": "mac-1"})
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(raw)["unread_count"], 0)
        self.assertEqual([c["session_id"] for c in self.rec_apns.clears], [worker])
        self.rec_apns.clears.clear()
        w_meta = runner.STORE.notify_state["sessions"][worker]
        self.assertGreaterEqual(w_meta["read_at"], w_meta["unread_at"])

        # Make `deleted` and `archived` both genuinely unread (2 top-level unread sessions)
        self.clock[0] += 10
        self._rewrite_steps(deleted, [(1, 15, 3, _make_planner_step(answer="Temp done", ts=int(self.clock[0])))])
        self._rewrite_steps(archived, [(1, 15, 3, _make_planner_step(answer="Archive me", ts=int(self.clock[0])))])
        runner.STORE.process_notifications(boot=False, now_mono=20.0)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=22.5)
        self.assertEqual(len(dispatches), 2)
        self.assertEqual(dispatches[-1]["badge"], 2)
        runner.STORE._dispatch_apns(dispatches)

        # Delete `deleted`'s .db file on disk and poll/catalog -> unread_count drops to 1 and `deleted` leaves active_alerts
        os.unlink(s_deleted.db_path)
        self.assertTrue(s_deleted.read_db())
        runner.STORE.catalog()
        self.assertNotIn(deleted, runner.STORE.sessions)
        code, _, raw = self.request("GET", "/v1/notifications/state")
        self.assertEqual(code, 200)
        st = json.loads(raw)
        self.assertEqual(st["unread_count"], 1)
        self.assertEqual(st["active_alerts"], [archived])
        self.assertIn(deleted, st["cleared"])

        # Unpinning `archived` via board_directory (notify=False) drops it from unread_count
        runner.STORE.board_directory({"agents": {
            "c": {"session": coord, "notify": True},
            "a": {"session": archived, "notify": False},
        }})
        code, _, raw = self.request("GET", "/v1/notifications/state")
        self.assertEqual(code, 200)
        st = json.loads(raw)
        self.assertEqual(st["unread_count"], 0)

    def test_answer_in_a_turn_agy_keeps_open_marks_unread(self):
        self._register_devices()
        t0 = int(self.clock[0])
        sid = "open-turn-1"
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step("start", ts=t0 - 100))])
        s.read_db()
        runner.STORE.board_notify[sid] = True
        runner.STORE.process_notifications(boot=True, now_mono=100.0)
        self.clock[0] += 5
        s = self._rewrite_steps(sid, [
            (0, 14, 3, _make_user_step("start", ts=t0 - 100)),
            (1, 15, 3, _make_planner_step(answer="Done.", ts=int(self.clock[0]))),
        ])
        s.turn = True  # agy holds the prompt open after the final answer
        self.clock[0] += runner.ANSWERED_AFTER + 1
        self.assertTrue(s.working)
        self.assertFalse(s.busy)
        for mono in (200.0, 205.0, 210.0):
            runner.STORE.process_notifications(boot=False, now_mono=mono)
        self.assertGreater(s.summary()["unread_at"], s.summary()["read_at"])


    def test_worker_dot_after_a_post_not_after_checks_and_reading_it_keeps_coordinator(self):
        self._register_devices()
        t0 = int(self.clock[0])
        coord, worker = "wdot-coord", "wdot-worker"
        s_coord = self._create_cli_session(coord, [(0, 14, 3, _make_user_step("go", ts=t0 - 50))])
        s_worker = self._create_cli_session(worker, [(0, 14, 3, _make_user_step("brief", ts=t0 - 40))])
        for sess in (s_coord, s_worker):
            sess.read_db()
        runner.STORE.board_directory({"agents": {
            "c": {"session": coord, "notify": True},
            "w": {"session": worker, "notify": False},
        }})
        runner.STORE.process_notifications(boot=True, now_mono=10.0)

        def unread(sid):
            x = runner.STORE.sessions[sid].summary()
            return x["unread_at"] > x["read_at"]

        # Unpinned peer (notify=False) stays silent with no push and 0 badge.
        self.clock[0] += 5
        ts = int(self.clock[0])
        steps = [(0, 14, 3, _make_user_step("brief", ts=t0 - 40)),
                 (1, 132, 3, _make_tool_step("post_message", args={"content": "@c [done] ok"}, ts=ts))]
        self._rewrite_steps(worker, steps)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=30.0)
        self.assertEqual(dispatches, [])
        self.assertEqual(runner.STORE._unread_count_locked(), 0)

        # Pinning both: each manages its own unread independently; reading worker keeps coord unread.
        runner.STORE.board_directory({"agents": {
            "c": {"session": coord, "notify": True},
            "w": {"session": worker, "notify": True},
        }})
        self.clock[0] += 5
        self._rewrite_steps(coord, [(0, 14, 3, _make_user_step("go", ts=t0 - 50)),
                                    (1, 15, 3, _make_planner_step(answer="Done.", ts=int(self.clock[0])))])
        self._rewrite_steps(worker, steps + [(2, 15, 3, _make_planner_step(answer="Worker done.", ts=int(self.clock[0])))])
        runner.STORE.process_notifications(boot=False, now_mono=40.0)
        runner.STORE.process_notifications(boot=False, now_mono=43.0)
        self.assertTrue(unread(coord))
        self.assertTrue(unread(worker))
        code, _, _ = self.request("POST", f"/v1/sessions/{worker}/read", body={"device_id": "mac-1"})
        self.assertEqual(code, 200)
        self.assertFalse(unread(worker))
        self.assertTrue(unread(coord))

    def test_turn_push_driven_by_board_notify_flag(self):
        """Flat-arch: turn pushes and badge count strictly follow swarmd's `board_notify[sid]` (pinned & unfolded)."""
        self._register_devices()
        t0 = int(self.clock[0])
        top, child_open, child_folded, unpinned = ("pn-top", "pn-child-open", "pn-child-folded", "pn-unpinned")
        sessions = {sid: self._create_cli_session(sid, [(0, 14, 3, _make_user_step("go", ts=t0 - 50))])
                    for sid in (top, child_open, child_folded, unpinned)}
        for sid, sess in sessions.items():
            sess.meta = {"title": sid}
            sess.read_db()
        runner.STORE.board_directory({"agents": {
            "top": {"session": top, "notify": True},
            "open": {"session": child_open, "notify": True},
            "folded": {"session": child_folded, "notify": False},
            "unpinned": {"session": unpinned, "notify": False},
        }})
        runner.STORE.process_notifications(boot=True, now_mono=10.0)
        steps = {sid: [(0, 14, 3, _make_user_step("go", ts=t0 - 50))] for sid in sessions}
        mono = [10.0]

        def reply(*sids):
            self.clock[0] += 5
            for sid in sids:
                steps[sid].append((len(steps[sid]), 15, 3, _make_planner_step(answer="done %s" % sid, ts=int(self.clock[0]))))
                self._rewrite_steps(sid, steps[sid])
            mono[0] += 10
            runner.STORE.process_notifications(boot=False, now_mono=mono[0])
            mono[0] += runner.TURN_DEBOUNCE_SLOW + 0.1
            out, _ = runner.STORE.process_notifications(boot=False, now_mono=mono[0])
            return sorted(d["session_id"] for d in out if d["kind"] == "alert")

        # Only notify=True sessions push and count toward badge.
        self.assertEqual(reply(top, child_open, child_folded, unpinned), sorted([top, child_open]))
        self.assertEqual(runner.STORE._unread_count_locked(), 2)

        # Unfolding child_folded flips notify=True -> starts pushing immediately.
        runner.STORE.board_directory({"agents": {
            "top": {"session": top, "notify": True},
            "open": {"session": child_open, "notify": False},
            "folded": {"session": child_folded, "notify": True},
            "unpinned": {"session": unpinned, "notify": False},
        }})
        self.assertEqual(reply(child_open, child_folded), [child_folded])

        # Reading child_folded clears its own notification directly.
        self.rec_apns.clears.clear()
        code, _, _ = self.request("POST", f"/v1/sessions/{child_folded}/read", body={"device_id": "mac-1"})
        self.assertEqual(code, 200)
        self.assertTrue(any(c["session_id"] == child_folded for c in self.rec_apns.clears))

    def test_no_reply_turn_suppresses_push_unread_and_sort_while_staying_visible(self):
        t0 = int(self.clock[0])
        coord = "eeeeeeee-1111-4000-8000-000000000001"
        worker = "eeeeeeee-1111-4000-8000-000000000002"
        self._register_devices()
        s_coord = self._create_cli_session(coord, [
            (0, 14, 3, _make_user_step("start", ts=t0 - 120)),
            (1, 15, 3, _make_planner_step(answer="Initial answer.", ts=t0 - 110)),
        ])
        s_worker = self._create_cli_session(worker, [(0, 14, 3, _make_user_step("brief", ts=t0 - 100))])
        s_coord.read_db()
        s_worker.read_db()
        runner.STORE.board_directory({"agents": {
            "lead": {"session": coord, "notify": True},
            "w": {"session": worker, "notify": False},
        }})
        runner.STORE.process_notifications(boot=True, now_mono=10.0)

        # Leave an unread real reply on the coordinator first so we also verify a silent wake does not wipe it.
        self.clock[0] += 5
        coord_steps = [
            (0, 14, 3, _make_user_step("start", ts=t0 - 120)),
            (1, 15, 3, _make_planner_step(answer="Initial answer.", ts=t0 - 110)),
            (2, 14, 3, _make_user_step("check?", ts=t0 - 20)),
            (3, 15, 3, _make_planner_step(answer="Real update.", ts=int(self.clock[0]))),
        ]
        self._rewrite_steps(coord, coord_steps)
        runner.STORE.process_notifications(boot=False, now_mono=20.0)
        self.clock[0] += 3
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=23.0)
        self.assertEqual(len(dispatches), 1)
        before = runner.STORE.sessions[coord].summary()
        self.assertTrue(before["unread_at"] > before["read_at"])
        self.assertEqual(before["preview"], "Real update.")

        # Now a board wake arrives, model writes mid-turn narration then ends with NO_REPLY.
        self.clock[0] += 30
        wake_text = "New posts for you on the board, lead.\n\n## proj#2 Interim\nFrom w to lead, 2026-12-03 08:30\n\nstill working"
        coord_steps += [
            (4, 14, 3, _make_user_step(wake_text, ts=int(self.clock[0]) - 2)),
            (5, 15, 3, _make_planner_step(answer="Let me check.", ts=int(self.clock[0]) - 1)),
            (6, 132, 3, _make_tool_step("run_command", ts=int(self.clock[0]) - 1)),
            (7, 15, 3, _make_planner_step(answer="NO_REPLY", ts=int(self.clock[0]))),
        ]
        self._rewrite_steps(coord, coord_steps)
        runner.STORE.process_notifications(boot=False, now_mono=60.0)
        dispatches, _ = runner.STORE.process_notifications(boot=False, now_mono=65.0)
        self.assertEqual(dispatches, [])
        after = runner.STORE.sessions[coord].summary()
        self.assertEqual(after["sort_at"], before["sort_at"])
        self.assertTrue(after["unread_at"] > after["read_at"])
        self.assertEqual(after["preview"], "Real update.")
        # Literal NO_REPLY stays visible in the transcript items for observation.
        page = runner.STORE.sessions[coord].detail()["items"]
        self.assertEqual([it["text"] for it in page if it["kind"] == "commentary"], ["Let me check."])
        self.assertTrue(any(it.get("kind") == "agent" and it.get("text") == "NO_REPLY"
                            for it in runner.STORE.sessions[coord].items()))

        # Worker waking, posting, and ending with NO_REPLY also stays read (no unread dot).
        self.clock[0] += 5
        w_steps = [
            (0, 14, 3, _make_user_step("brief", ts=t0 - 100)),
            (1, 14, 3, _make_user_step(wake_text, ts=int(self.clock[0]) - 1)),
            (2, 132, 3, _make_tool_step("post_message", args={"content": "note"}, ts=int(self.clock[0]) - 1)),
            (3, 15, 3, _make_planner_step(answer="`NO_REPLY`.", ts=int(self.clock[0]))),
        ]
        self._rewrite_steps(worker, w_steps)
        runner.STORE.process_notifications(boot=False, now_mono=70.0)
        w_sum = runner.STORE.sessions[worker].summary()
        self.assertFalse(w_sum["unread_at"] > w_sum["read_at"])

        # Looser NO_REPLY prefix: models that keep talking right after NO_REPLY are still silent.
        self.assertTrue(runner.is_no_reply("NO_REPLYContext: waiting for task-241"))
        self.assertTrue(runner.is_no_reply("  `NO_REPLY` extra words"))
        self.assertFalse(runner.is_no_reply("No, reply later"))
        self.clock[0] += 10
        w_steps += [
            (4, 14, 3, _make_user_step(wake_text, ts=int(self.clock[0]) - 1)),
            (5, 15, 3, _make_planner_step(answer="NO_REPLYContext: still waiting", ts=int(self.clock[0]))),
        ]
        self._rewrite_steps(worker, w_steps)
        runner.STORE.process_notifications(boot=False, now_mono=85.0)
        self.assertFalse(runner.STORE.sessions[worker].summary()["unread_at"] > runner.STORE.sessions[worker].summary()["read_at"])

    def test_state_exposes_next_wake_and_background_tasks_with_descriptions(self):
        t0 = int(self.clock[0])
        sid = "eeeeeeee-2222-4000-8000-000000000001"
        s = self._rewrite_steps(sid, [
            (0, 14, 3, _make_user_step("run tests", ts=t0 - 30)),
            (1, 132, 1, _make_tool_step("run_command",
                                        args={"CommandLine": "pytest -v tests/", "toolSummary": "Unit test execution"},
                                        ts=t0 - 25)),
            (2, 15, 3, _make_planner_step(answer="Started tests in background.", ts=t0 - 20)),
        ], mtime=t0 - 20)
        self.assertEqual(s.updated, t0 - 20)
        runner.STORE.sessions[sid] = s
        st = s.state()
        self.assertFalse(st["working"])
        self.assertEqual(len(st["background_tasks"]), 1)
        self.assertEqual(st["background_tasks"][0]["title"], "Unit test execution")
        self.assertEqual(st["background_tasks"][0]["step_id"], "s1")
        # Idle sessions with running background tasks stay idle (no working avatar animation).
        self.assertEqual(st["pose"], "idle")
        self.assertIsNone(st["next_wake"])

        # Board wake from swarmd names updates next_wake and rests in idle unless active_wait.
        self._rewrite_steps(sid, [
            (0, 14, 3, _make_user_step("run tests", ts=t0 - 20)),
            (1, 132, 3, _make_tool_step("run_command",
                                        args={"CommandLine": "pytest -v tests/", "toolSummary": "Unit test execution"},
                                        ts=t0 - 10)),
            (2, 15, 3, _make_planner_step(answer="Done.", ts=t0 - 5)),
        ])
        runner.STORE.board_directory({"agents": {"mon": {"session": sid, "label": "Monitor", "wake": t0 + 300}}})
        st2 = runner.STORE.sessions[sid].state()
        self.assertEqual(st2["background_tasks"], [])
        self.assertEqual(st2["next_wake"], float(t0 + 300))
        self.assertEqual(st2["pose"], "idle")

        # Claude Code background Bash tracks description until terminal task-notification.
        csid = "eeeeeeee-2222-4000-8000-000000000002"
        cpath = os.path.join(self.tmp.name, csid + ".jsonl")
        lines = [
            {"type": "assistant", "timestamp": "2026-12-03T02:00:00Z", "message": {"content": [
                {"type": "tool_use", "id": "tu1", "name": "Bash",
                 "input": {"command": "npm run build && npm test", "description": "Build and run tests", "run_in_background": True}},
            ]}},
            {"type": "user", "timestamp": "2026-12-03T02:00:01Z",
             "toolUseResult": {"backgroundTaskId": "bg123"},
             "message": {"content": [
                 {"type": "tool_result", "tool_use_id": "tu1", "content": "Command running in background with ID: bg123."},
             ]}},
            {"type": "assistant", "timestamp": "2026-12-03T02:00:02Z", "message": {"content": [
                {"type": "text", "text": "Running in background."},
            ]}},
        ]
        with open(cpath, "w") as f:
            for ln in lines:
                f.write(json.dumps(ln) + "\n")
        cs = runner.ClaudeSession(csid, cwd=self.tmp.name)
        cs._path = cpath
        cs.read_db()
        # Keep task fresh relative to mocked clock and turn answered
        cs.updated = t0 - 20
        cs._bg_tasks["bg123"]["since"] = t0 - 20
        cst = cs.state()
        self.assertEqual(len(cst["background_tasks"]), 1)
        self.assertEqual(cst["background_tasks"][0]["title"], "Build and run tests")
        self.assertEqual(cst["background_tasks"][0]["step_id"], "s1")
        self.assertEqual(cst["pose"], "idle")

        with open(cpath, "a") as f:
            f.write(json.dumps({
                "type": "user", "timestamp": "2026-12-03T02:01:00Z",
                "origin": {"kind": "task-notification"},
                "message": {"content": "<task-notification>\n<task-id>bg123</task-id>\n<status>completed</status>\n</task-notification>"},
            }) + "\n")
        cs.read_db()
        self.assertEqual(cs.state()["background_tasks"], [])

    def test_message_after_claude_answered_with_background_subagent_does_not_cancel(self):
        # Claude Code keeps session/prompt open after its reply while a background subagent runs; a cancel then
        # killed the subagent (2026-12-03). The message goes in as a new prompt instead.
        t0 = int(self.clock[0])
        csid = "eeeeeeee-3333-4000-8000-0000000000bb"
        cpath = os.path.join(self.tmp.name, csid + ".jsonl")
        lines = [
            {"type": "user", "timestamp": "2026-12-03T02:00:00Z", "message": {"content": "sign me up"}},
            {"type": "assistant", "timestamp": "2026-12-03T02:00:01Z", "message": {"content": [
                {"type": "tool_use", "id": "tu1", "name": "Agent",
                 "input": {"description": "Register", "prompt": "go", "run_in_background": True}}]}},
            {"type": "user", "timestamp": "2026-12-03T02:00:02Z", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "tu1", "content": "Async agent launched successfully."}]}},
            {"type": "assistant", "timestamp": "2026-12-03T02:00:03Z", "message": {"content": [
                {"type": "text", "text": "Started, three lines at once."}]}},
        ]
        with open(cpath, "w") as f:
            for ln in lines:
                f.write(json.dumps(ln) + "\n")
        cs = runner.ClaudeSession(csid, cwd=self.tmp.name)
        cs._path = cpath
        cs.read_db()
        cs.loaded = True
        cs.turn = True  # the first prompt is still open
        runner.STORE.sessions[csid] = cs
        fake = mock.MagicMock()
        fake.ready.is_set.return_value = True
        prompted = threading.Event()
        fake.call.side_effect = lambda method, params, timeout=None, ready=True: (prompted.set(), {"stopReason": "end_turn"})[1]
        with mock.patch.object(runner.CLAUDE, "get", lambda account=None: fake), \
                mock.patch.object(runner.CLAUDE, "ready_for", lambda account=None: True):
            item = runner.STORE.send(cs, "fill in my details")
            self.assertTrue(prompted.wait(3))
        self.assertFalse(item.get("queued"))
        self.assertNotIn("session/cancel", [c.args[0] for c in fake.notify.call_args_list])
        self.assertIn("session/prompt", [c.args[0] for c in fake.call.call_args_list])

        # A reply still streaming is steered natively (`_session/steering`), never cancelled: a cancel
        # killed the running command and background subagents.
        cs.turn = True
        cs.inflight = 1
        cs.tail_open, cs.tail = True, [{"ts": runner.now()}]
        steered = threading.Event()
        fake.call.side_effect = lambda method, params, timeout=None, ready=True: (
            steered.set() if method == "_session/steering" else None,
            {"outcome": "injected"} if method == "_session/steering" else {"stopReason": "end_turn"})[1]
        with mock.patch.object(runner.CLAUDE, "get", lambda account=None: fake), \
                mock.patch.object(runner.CLAUDE, "ready_for", lambda account=None: True):
            item = runner.STORE.send(cs, "stop, different plan")
            self.assertTrue(steered.wait(3))
        self.assertFalse(item.get("queued"))
        self.assertNotIn("session/cancel", [c.args[0] for c in fake.notify.call_args_list])

    def test_background_tasks_ignores_foreground_output_and_clears_on_host_restart(self):
        t0 = int(self.clock[0])

        # 1. Foreground Claude Bash whose stdout contains "background" and "ID: ..." must NOT register.
        csid = "eeeeeeee-3333-4000-8000-000000000001"
        cpath = os.path.join(self.tmp.name, csid + ".jsonl")
        fg_lines = [
            {"type": "assistant", "timestamp": "2026-12-03T02:00:00Z", "message": {"content": [
                {"type": "tool_use", "id": "tu_fg", "name": "Bash",
                 "input": {"command": "cat BoardPane.swift | head -80; sed -n 1,200p Web/board.js"}},
            ]}},
            {"type": "user", "timestamp": "2026-12-03T02:00:01Z",
             "toolUseResult": {"stdout": ".background(Color.paper)\nlet sessionID: String\nid: a\n", "stderr": ""},
             "message": {"content": [
                 {"type": "tool_result", "tool_use_id": "tu_fg",
                  "content": ".background(Color.paper)\nlet sessionID: String\nid: a\n"},
             ]}},
            {"type": "assistant", "timestamp": "2026-12-03T02:00:02Z", "message": {"content": [
                {"type": "text", "text": "Read the files."},
            ]}},
        ]
        with open(cpath, "w") as f:
            for ln in fg_lines:
                f.write(json.dumps(ln) + "\n")
        cs = runner.ClaudeSession(csid, cwd=self.tmp.name)
        cs._path = cpath
        cs.read_db()
        cs.updated = t0 - 20
        self.assertEqual(cs.state()["background_tasks"], [])
        self.assertEqual(cs.state()["pose"], "idle")

        # 2. Real Claude background task clears on on_acp_exit AND is filtered when host restarted after task.since.
        with open(cpath, "a") as f:
            f.write(json.dumps({"type": "assistant", "timestamp": "2026-12-03T02:01:00Z", "message": {"content": [
                {"type": "tool_use", "id": "tu_bg", "name": "Bash",
                 "input": {"command": "pytest", "description": "Run tests", "run_in_background": True}},
            ]}}) + "\n")
            f.write(json.dumps({"type": "user", "timestamp": "2026-12-03T02:01:01Z",
                                "toolUseResult": {"backgroundTaskId": "bg999"},
                                "message": {"content": [
                                    {"type": "tool_result", "tool_use_id": "tu_bg",
                                     "content": "Command running in background with ID: bg999."},
                                ]}}) + "\n")
            f.write(json.dumps({"type": "assistant", "timestamp": "2026-12-03T02:01:02Z", "message": {"content": [
                {"type": "text", "text": "Waiting on tests."},
            ]}}) + "\n")
        cs.read_db()
        cs.updated = t0 - 20
        cs._bg_tasks["bg999"]["since"] = t0 - 30
        runner.STORE.sessions[csid] = cs
        self.assertEqual(len(cs.state()["background_tasks"]), 1)
        self.assertEqual(cs.state()["pose"], "idle")

        fake_acp = mock.MagicMock(kind="claude", account="claude-code", cwd=runner.HOME, started=float(t0 - 10))
        fake_acp.alive.return_value = True
        with mock.patch.dict(runner.CLAUDE.by_account, {"claude-code": fake_acp}):
            # Host started at t0 - 10, after bg999 started at t0 - 30 -> stale task dropped.
            self.assertEqual(cs.state()["background_tasks"], [])
            self.assertEqual(cs.state()["pose"], "idle")

        # Re-add task and verify on_acp_exit clears it immediately.
        cs._bg_tasks["bg999"] = {"id": "bg999", "kind": "task", "title": "Run tests", "since": t0 - 5, "step_id": "s4"}
        runner.STORE.on_acp_exit(fake_acp)
        self.assertEqual(cs._bg_tasks, {})
        self.assertEqual(cs.state()["background_tasks"], [])
        self.assertEqual(cs.state()["pose"], "idle")

        # 3. agy: non-backgroundable unfinished tool (read_file) never shows; unfinished run_command clears on host exit.
        asid = "eeeeeeee-3333-4000-8000-000000000002"
        # The planner's fallback completion time comes from the file on first read.
        s = self._rewrite_steps(asid, [
            (0, 14, 3, _make_user_step("inspect", ts=t0 - 40)),
            (1, 132, 1, _make_tool_step("read_file", args={"Path": "/tmp/a.py"}, ts=t0 - 35)),
            (2, 15, 3, _make_planner_step(answer="Done.", ts=t0 - 30)),
        ], mtime=t0 - 30)
        self.assertEqual(s.updated, t0 - 30)
        runner.STORE.sessions[asid] = s
        self.assertEqual(s.state()["background_tasks"], [])
        self.assertEqual(s.state()["pose"], "idle")

        s = self._rewrite_steps(asid, [
            (0, 14, 3, _make_user_step("run", ts=t0 - 40)),
            (1, 132, 1, _make_tool_step("run_command", args={"CommandLine": "sleep 60", "toolSummary": "Wait job"}, ts=t0 - 25)),
            (2, 15, 3, _make_planner_step(answer="Started.", ts=t0 - 20)),
        ], mtime=t0 - 20)
        self.assertEqual(s.updated, t0 - 20)
        self.assertEqual(len(s.state()["background_tasks"]), 1)
        fake_agy = mock.MagicMock(kind="agy", cwd=runner.STORE.acp_folder(asid), started=float(t0 - 5))
        fake_agy.alive.return_value = True
        runner.STORE.on_acp_exit(fake_agy)
        self.assertEqual(s.state()["background_tasks"], [])
        self.assertEqual(s.state()["pose"], "idle")

    def test_background_task_command_title_fallback(self):
        # When Claude Code omits Bash.description (very common in practice), unwrap timeout/ssh/shell
        # wrappers into a short readable label instead of dumping raw shell soup.
        cases = [
            (
                "timeout 1500 ssh -o BatchMode=yes home-mac 'zsh -lc \"iosdev ship swarm 2>&1 | tail -12\"'",
                "iosdev ship swarm on home-mac",
            ),
            (
                "timeout 900 ssh -o BatchMode=yes home-mac 'zsh -lc \"iosdev sim swarm --ref fix/foo --wait 8\"'",
                "iosdev sim swarm on home-mac",
            ),
            (
                "ssh home-mac 'export PATH=$HOME/.local/bin:$PATH; ~/.local/bin/iosdev ship swarm --ref main'",
                "iosdev ship swarm on home-mac",
            ),
            (
                "cd /Users/ada/Projects/agentix/app && timeout 1500 scripts/remote-sim.sh --device iphone --uitest-file scripts/sim/ComposerStillUITests.swift --ref fix/foo",
                "ComposerStillUITests",
            ),
            (
                "cd /tmp/netmeas && /usr/bin/python3 meter2.py 660 > /tmp/netmeas/out.log 2>&1",
                "python3 meter2.py",
            ),
            (
                "python3 -m unittest test_runner.NotificationAndSortStateMachineTest",
                "unittest test_runner",
            ),
            (
                "bash /Users/ada/Projects/agentix/runner/install.sh work-mac main",
                "install.sh",
            ),
            (
                'until [ "$(date +%H%M)" -ge 2250 ]; do sleep 20; done; iosdev ship swarm',
                "background command",
            ),
            (
                "ssh home-mac 'while true; do sleep 5; done'",
                "command on home-mac",
            ),
            (
                "node apps/swarm/ios/scripts/web-shots.js /tmp/out",
                "node web-shots.js",
            ),
        ]
        for cmd, want in cases:
            self.assertEqual(runner._command_bg_title(cmd), want, cmd)

        # Explicit description still wins in ClaudeSession._bg_result; missing description uses fallback.
        csid = "ffffffff-4444-4000-8000-000000000003"
        t0 = int(self.clock[0])
        ts_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t0 - 15))
        p = os.path.join(self.tmp.name, "claude-bg-fallback.jsonl")
        entries = [
            {"type": "assistant", "timestamp": ts_iso, "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": "tu-nodesc", "name": "Bash",
                 "input": {"command": "timeout 1500 ssh -o BatchMode=yes home-mac 'zsh -lc \"iosdev ship swarm 2>&1 | tail -12\"'",
                           "run_in_background": True}},
            ]}},
            {"type": "user", "timestamp": ts_iso, "toolUseResult": {"backgroundTaskId": "bg-nodesc"},
             "message": {"role": "user", "content": [
                 {"type": "tool_result", "tool_use_id": "tu-nodesc",
                  "content": "Command running in background with ID: bg-nodesc."},
             ]}},
        ]
        with open(p, "w") as f:
            for e in entries:
                f.write(json.dumps(e) + "\n")
        cs = runner.ClaudeSession(csid, cwd=self.tmp.name)
        cs._path = p
        cs.read_db()
        cs.updated = t0 - 15
        tasks = cs.state()["background_tasks"]
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["title"], "iosdev ship swarm on home-mac")
        self.assertEqual(runner._tool_bg_title({"desc": "Ship TestFlight", "command": "ssh home-mac iosdev ship swarm"}), "Ship TestFlight")
        self.assertEqual(runner._tool_bg_title({"command": "ssh home-mac 'iosdev ship swarm'"}), "iosdev ship swarm on home-mac")

    def test_strip_no_reply_lines_both_engines_and_mid_turn(self):
        # Unit checks for strip_no_reply_lines: strips stray standalone NO_REPLY lines while
        # keeping pure NO_REPLY silent markers, fenced code blocks, and inline prose intact.
        self.assertEqual(
            runner.strip_no_reply_lines("Build 395 正在上传 TestFlight，等它跑完。\n\nNO_REPLY"),
            "Build 395 正在上传 TestFlight，等它跑完。",
        )
        self.assertEqual(runner.strip_no_reply_lines("第一段\nNO_REPLY\n第二段"), "第一段\n第二段")
        self.assertEqual(runner.strip_no_reply_lines("Done.\n`NO_REPLY`."), "Done.")
        self.assertEqual(runner.strip_no_reply_lines("Done.\n**NO_REPLY**"), "Done.")
        self.assertEqual(runner.strip_no_reply_lines("Done.\nNO_REPLYContext: waiting"), "Done.")
        self.assertEqual(runner.strip_no_reply_lines("Done.\n\nNO_", live=True), "Done.")
        self.assertEqual(runner.strip_no_reply_lines("Done.\n\nNote: ok", live=True), "Done.\n\nNote: ok")
        self.assertEqual(runner.strip_no_reply_lines("NO_REPLY"), "NO_REPLY")
        fenced = "说明：\n```\nNO_REPLY\n```\n结束。"
        self.assertEqual(runner.strip_no_reply_lines(fenced), fenced)
        prose = "提示词里的 NO_REPLY 表示本轮静默。"
        self.assertEqual(runner.strip_no_reply_lines(prose), prose)

        t0 = int(self.clock[0])
        # 1. Claude Code engine (app-bugs#35 repro): trailing NO_REPLY line stripped at source,
        #    and mid-turn standalone NO_REPLY before a later visible reply dropped from items().
        csid = "ffffffff-5555-4000-8000-000000000004"
        ts_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t0 - 10))
        p = os.path.join(self.tmp.name, "claude-mid-noreply.jsonl")
        entries = [
            {"type": "user", "timestamp": ts_iso, "message": {"role": "user", "content": "OK 来吧 A"}},
            {"type": "assistant", "timestamp": ts_iso, "message": {"role": "assistant", "content": [
                {"type": "text", "text": "NO_REPLY"},
            ]}},
            {"type": "assistant", "timestamp": ts_iso, "message": {"role": "assistant", "content": [
                {"type": "text", "text": "Build 395 正在上传 TestFlight，等它跑完。\n\nNO_REPLY"},
            ]}},
        ]
        with open(p, "w") as f:
            for e in entries:
                f.write(json.dumps(e) + "\n")
        cs = runner.ClaudeSession(csid, cwd=self.tmp.name)
        cs._path = p
        cs.read_db()
        agent_texts = [it["text"] for it in cs.items() if it.get("kind") == "agent"]
        self.assertEqual(agent_texts, ["Build 395 正在上传 TestFlight，等它跑完。"])

        # 2. agy engine: mid-turn standalone NO_REPLY dropped and trailing NO_REPLY line stripped,
        #    including while streaming via self.tail.
        asid = "ffffffff-5555-4000-8000-000000000005"
        s = self._create_cli_session(asid, [
            (0, 14, 3, _make_user_step("OK 来吧 A", ts=t0 - 30)),
            (1, 15, 3, _make_planner_step(answer="NO_REPLY", ts=t0 - 25)),
            (2, 132, 3, _make_tool_step("run_command", ts=t0 - 20)),
            (3, 15, 3, _make_planner_step(answer="Build 395 正在上传 TestFlight，等它跑完。\n\nNO_REPLY", ts=t0 - 15)),
        ])
        s.read_db()
        self.assertEqual(
            [it["text"] for it in s.items() if it.get("kind") == "agent"],
            ["Build 395 正在上传 TestFlight，等它跑完。"],
        )
        s.turn = True
        s.tail = [{"id": "live1", "kind": "agent", "live": True, "text": "Streaming line.\n\nNO_", "base": 10, "ts": t0}]
        live_texts = [it["text"] for it in s.items() if it.get("live") and it.get("kind") == "agent"]
        self.assertEqual(live_texts, ["Streaming line."])

class SwarmdAsrTest(_SwarmdHTTPTestBase):
    def test_asr_direct_config_and_recordings(self):
        # Unconfigured: the app says voice is unavailable.
        code, _, raw = self.request("GET", "/v1/asr/direct")
        self.assertEqual(code, 503)
        self.assertIn("not configured", json.loads(raw)["error"])
        with open(runner.VOLC_CONFIG, "w") as f:
            json.dump({"api_key": "k-direct"}, f)
        code, _, raw = self.request("GET", "/v1/asr/direct?session_id=nope")
        self.assertEqual(code, 200)
        cfg = json.loads(raw)
        self.assertEqual(cfg["api_key"], "k-direct")
        self.assertEqual(cfg["url"], runner.VOLC_WSS_URL)
        self.assertIn("Agentix", cfg["start"]["request"]["corpus"]["context"])
        self.assertTrue(cfg["recording_dir"].endswith(os.path.join("uploads", "voice")))
        # The recording follows the text, kept as a WAV where the config said.
        pcm = b"\x01\x00" * 16000
        code, _, raw = self.request("POST", "/v1/asr/recordings/abc-1", body=pcm,
                                    headers={"Content-Type": "application/octet-stream"})
        self.assertEqual(code, 200)
        path = json.loads(raw)["path"]
        self.assertEqual(path, os.path.join(cfg["recording_dir"], "abc-1.wav"))
        import wave
        with wave.open(path) as w:
            self.assertEqual(w.getnframes(), 16000)
        code, _, _ = self.request("POST", "/v1/asr/recordings/empty", body=b"",
                                  headers={"Content-Type": "application/octet-stream"})
        self.assertEqual(code, 400)
        # The relay is gone.
        code, _, _ = self.request("POST", "/v1/asr/sessions", body={})
        self.assertEqual(code, 404)

    def test_asr_start_payload_matches_seed2_params_and_caps_hotwords(self):
        hw = ["Swarm", "swarm", "  Claude  ", ""] + ["term%d" % i for i in range(120)]
        payload = runner.asr_start_payload(hotwords=hw)
        self.assertEqual(payload["audio"], {"format": "pcm", "codec": "raw", "rate": 16000, "bits": 16, "channel": 1})
        req = payload["request"]
        self.assertEqual(req["model_name"], "bigmodel")
        for key in ("enable_itn", "enable_punc", "enable_ddc", "enable_nonstream", "show_utterances"):
            self.assertTrue(req[key])
        self.assertEqual(req["result_type"], "full")
        self.assertEqual(req["end_window_size"], runner.ASR_END_WINDOW_MS)
        ctx = json.loads(req["corpus"]["context"])
        self.assertEqual(list(ctx.keys()), ["hotwords"])
        self.assertEqual(len(ctx["hotwords"]), 100)
        self.assertEqual(ctx["hotwords"][:2], [{"word": "Swarm"}, {"word": "Claude"}])

    def test_asr_dialog_context_rides_with_hotwords(self):
        ctx = ["newest message", "  older   reply  ", "", "x" * 5000, "dropped"]
        corpus = json.loads(runner.asr_start_payload(hotwords=["Agentix"], context=ctx)["request"]["corpus"]["context"])
        self.assertEqual(corpus["hotwords"], [{"word": "Agentix"}])
        self.assertEqual(corpus["context_type"], "dialog_ctx")
        texts = [d["text"] for d in corpus["context_data"]]
        self.assertEqual(texts[:2], ["newest message", "older reply"])
        self.assertEqual(sum(len(t) for t in texts), runner.ASR_MAX_CONTEXT_CHARS)
        self.assertNotIn("dropped", texts)

    def test_asr_dynamic_hotwords_extracts_session_context_and_caps_at_100(self):
        sid = "asr-hw-coord"
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step("Build VoiceInputController for Catalyst"))])
        s.cwd = "/Users/ada/Projects/demo-bench"
        s.model = "claude-opus-4-6"
        s.meta["title"] = "Swarm VoiceInputController 语音流式识别优化"
        runner.STORE.models = [{"id": "claude-opus-4-6", "name": "Claude Opus 4.6"}]
        runner.STORE.board[sid] = "voice-backend-impl"

        hw = runner.build_asr_hotwords(sid)
        self.assertLessEqual(len(hw), 100)
        # Case-insensitive uniqueness
        self.assertEqual(len(hw), len({w.lower() for w in hw}))
        # Base technical vocabulary preserved
        for expected in ("Agentix", "Swarm", "Claude"):
            self.assertIn(expected, hw)
        # Dynamic session context extracted
        self.assertIn("demo-bench", hw)
        self.assertIn("claude-opus-4-6", hw)
        self.assertIn("voice-backend-impl", hw)

    def test_asr_context_is_recent_messages_newest_first_then_title(self):
        sid = "asr-ctx"
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step("先看一下 swarmd 的 telemetry"))])
        s.meta["title"] = "语音识别准确率"
        runner.STORE.scan()
        with runner.STORE.lock:
            runner.STORE.sessions[sid].db_items = [
                {"kind": "user", "text": "先看一下 swarmd 的 telemetry"},
                {"kind": "thought", "text": "ignored"},
                {"kind": "agent", "text": "x" * 500 + "要不要把热词也去掉？"},
            ]
        runner._ASR_VOCAB_CACHE.update(at=0.0, words=[])
        ctx = runner.build_asr_context(sid)
        self.assertTrue(ctx[0].endswith("要不要把热词也去掉？"))
        self.assertEqual(len(ctx[0]), 300)
        self.assertEqual(ctx[1], "先看一下 swarmd 的 telemetry")
        self.assertEqual(ctx[-2], "对话标题：" + runner.STORE.sessions[sid].title)
        self.assertTrue(ctx[-1].startswith("常用词："))
        self.assertLessEqual(sum(len(t) for t in ctx), runner.ASR_MAX_CONTEXT_CHARS)
        self.assertEqual(runner.build_asr_context("missing"), [])

    def test_asr_vocab_learns_recurring_terms_then_fixed_list(self):
        sid = "asr-vocab"
        self._create_cli_session(sid, [(0, 14, 3, _make_user_step("hi"))])
        runner.STORE.scan()
        with runner.STORE.lock:
            runner.STORE.sessions[sid].db_items = [
                {"kind": "user", "text": "把 Grafana 的面板挂到 Live Server 上，看 `ignored_code` 和 ~/x/y.py"},
                {"kind": "agent", "text": "Grafana 已经接好 the panel"},
                {"kind": "agent", "text": "Loki once"},
            ]
        runner._ASR_VOCAB_CACHE.update(at=0.0, words=[])
        words = runner.build_asr_vocab()
        self.assertEqual(words[0], "Grafana")  # 3 for his message + 1 for a reply
        self.assertNotIn("Loki", words)  # one reply is not enough
        self.assertNotIn("ignored_code", words)
        self.assertNotIn("the", words)
        self.assertIn("latency", words)
        self.assertEqual(sum(1 for w in words if w.lower() == "claude code"), 1)
        self.assertLessEqual(len("、".join(words)), runner.ASR_VOCAB_CHARS)


class SwarmdReplaySuppressionTest(_SwarmdHTTPTestBase):
    def test_async_session_load_history_replay_is_suppressed_and_tail_capped(self):
        sid = "replay-storm-session"
        steps = [
            (0, 14, 3, _make_user_step("Earlier question 1", ts=1795220100)),
            (1, 15, 3, _make_planner_step(thought="Thinking 1", answer="Earlier answer 1", ts=1795220105)),
            (2, 14, 3, _make_user_step("Earlier question 2", ts=1795220110)),
            (3, 15, 3, _make_planner_step(thought="Thinking 2", answer="Earlier answer 2", ts=1795220115)),
        ]
        s = self._create_cli_session(sid, steps)
        s.read_db()
        self.assertGreaterEqual(len(s.db_items), 4)

        # Simulate agy acp's async session/load: session/load returns immediately and then
        # blasts historical session/update notifications right as session/prompt starts.
        runner.STORE.ensure_loaded(s)
        self.assertTrue(s.loaded)
        self.assertGreater(s.replay_until, time.monotonic())

        runner.STORE.on_notify("session/update", {
            "sessionId": sid,
            "update": {"sessionUpdate": "available_commands_update", "availableCommands": []},
        })
        runner.STORE.on_notify("session/update", {
            "sessionId": sid,
            "update": {"sessionUpdate": "session_info_update", "title": "Historical Title"},
        })
        runner.STORE.on_notify("session/update", {
            "sessionId": sid,
            "update": {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "Earlier question 1"}},
        })
        for i in range(12):
            runner.STORE.on_notify("session/update", {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": f"Old thought {i}"}},
            })
            runner.STORE.on_notify("session/update", {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"Old answer {i}"}},
            })
            runner.STORE.on_notify("session/update", {
                "sessionId": sid,
                "update": {"sessionUpdate": "tool_call", "toolCallId": f"old-tc-{i}", "title": f"Old tool {i}", "status": "completed"},
            })

        # None of the async historical replay chunks should pollute s.tail.
        self.assertEqual(s.tail, [])

        # Once the replay window settles, genuine live turn chunks flow into s.tail normally,
        # and s.tail stays bounded (<= 4 items).
        s.replay_until = time.monotonic() - 0.1
        for i in range(6):
            runner.STORE.on_notify("session/update", {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": f"Live thought {i}"}},
            })
            runner.STORE.on_notify("session/update", {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"Live reply {i}"}},
            })

        self.assertGreater(len(s.tail), 0)
        self.assertLessEqual(len(s.tail), 4)
        self.assertEqual(s.tail[-1]["text"], "Live reply 5")

    def test_new_session_and_live_turn_metadata_never_suppress_or_wipe_live_tail(self):
        # Brand-new session (loaded via session/new, never session/load -> loaded_at == 0)
        sid_new = "new-session-live"
        with runner.STORE.lock:
            s_new = runner.Session(sid_new, "cli")
            s_new.loaded = True
            runner.STORE.sessions[sid_new] = s_new

        runner.STORE.on_notify("session/update", {
            "sessionId": sid_new,
            "update": {"sessionUpdate": "available_commands_update", "availableCommands": []},
        })
        runner.STORE.on_notify("session/update", {
            "sessionId": sid_new,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hello "}},
        })
        # Mid-turn auto-title session_info_update must not wipe live tail or suppress subsequent chunks
        runner.STORE.on_notify("session/update", {
            "sessionId": sid_new,
            "update": {"sessionUpdate": "session_info_update", "title": "Generated Title"},
        })
        runner.STORE.on_notify("session/update", {
            "sessionId": sid_new,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "world!"}},
        })
        self.assertEqual(len(s_new.tail), 1)
        self.assertEqual(s_new.tail[0]["text"], "Hello world!")
        self.assertEqual(s_new.replay_until, 0.0)

        # Already-loaded session whose initial grace window expired: mid-turn session_info_update must not wipe live tail
        sid_loaded = "loaded-session-live"
        steps = [
            (0, 14, 3, _make_user_step("Initial Q", ts=1795220200)),
            (1, 15, 3, _make_planner_step(thought="Initial T", answer="Initial A", ts=1795220205)),
        ]
        s_loaded = self._create_cli_session(sid_loaded, steps)
        s_loaded.read_db()
        runner.STORE.ensure_loaded(s_loaded)
        # Unconfirmed initial grace window does not slide forever on chunks
        orig_until = s_loaded.replay_until
        runner.STORE.on_notify("session/update", {
            "sessionId": sid_loaded,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Grace chunk"}},
        })
        self.assertEqual(s_loaded.replay_until, orig_until)

        # Once expired, live reply streams and survives mid-turn session_info_update
        s_loaded.replay_until = time.monotonic() - 0.1
        runner.STORE.on_notify("session/update", {
            "sessionId": sid_loaded,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Live "}},
        })
        runner.STORE.on_notify("session/update", {
            "sessionId": sid_loaded,
            "update": {"sessionUpdate": "session_info_update", "title": "Updated Title"},
        })
        runner.STORE.on_notify("session/update", {
            "sessionId": sid_loaded,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "answer"}},
        })
        self.assertEqual(len(s_loaded.tail), 1)
        self.assertEqual(s_loaded.tail[0]["text"], "Live answer")




class AskedQuestionSlimTest(unittest.TestCase):
    def test_saved_thought_keeps_one_paragraph_per_section_in_slim_items(self):
        headed = {"id": "s3t", "kind": "thought", "text": "**Reading**\n\nThe user wants a plan.**Drafting**\n\nFirst I'll list.\n\n**Checking**\n\nDone."}
        self.assertEqual(
            runner.slim_item(headed)["text"],
            "**Reading**\n\nThe user wants a plan.\n\n**Drafting**\n\nFirst I'll list.\n\n**Checking**\n\nDone.",
        )
        plain = {"id": "s4t", "kind": "thought", "text": "Looking at the files.\nThen more.\n\nSecond idea here.\n\n" + "x" * 700}
        self.assertEqual(runner.slim_item(plain)["text"].split("\n\n")[:2], ["Looking at the files.\nThen more.", "Second idea here."])
        self.assertEqual(len(runner.slim_item(plain)["text"].split("\n\n")[2]), runner.SLIM_THOUGHT_MAX + 1)
        huge = {"id": "s5t", "kind": "thought", "text": "\n\n".join("**Step %d**\n\n%s" % (i, "body " * 60) for i in range(20))}
        slim_huge = runner.slim_item(huge)["text"]
        self.assertLessEqual(len(slim_huge), runner.SLIM_THOUGHT_TOTAL)
        self.assertIn("**Step 19**", slim_huge)

    def test_answered_question_keeps_questions_and_answers_in_slim_items(self):
        opts = ["(Recommended) " + "务实长程训练环境" * 30, "标杆级多阶段" * 30, "分层双轨" * 30]
        args = {"questions": [{"is_multi_select": False, "options": opts, "question": "合格标准定在哪一档？"}]}
        output = "A1: " + opts[0]
        items = runner.step_items(0, 132, 3, _make_tool_step(
            name="ask_question", args=args, verb="", icon="", summary="", command=None, output=output))
        tool = runner.slim_item(items[0])["tool"]
        self.assertEqual(json.loads(tool["args"])["questions"][0]["options"], opts)
        self.assertEqual(tool["output"], output)
        other = runner.step_items(0, 132, 3, _make_tool_step(
            name="view_file", args={"Path": "/x"}, verb="", icon="", summary="", command=None, output="hi"))
        self.assertNotIn("output", runner.slim_item(other[0])["tool"])


class ChecklistTest(unittest.TestCase):
    def test_update_steps_carries_the_whole_list_into_slim_items(self):
        steps = [{"title": "Build  kit", "status": "done"}, {"title": "Smoke test", "status": "in_progress"},
                 {"title": "Launch", "status": "weird"}, {"title": "", "status": "pending"}] + \
                [{"title": "Step %d with a long enough title to blow past the args clip" % i, "status": "pending"} for i in range(10)]
        items = runner.step_items(0, 132, 3, _make_tool_step(
            name="update_steps", args={"steps": steps}, verb="", icon="", summary="", command=None, output="OK"))
        tool = runner.slim_item(items[0])["tool"]
        self.assertEqual(len(tool["steps"]), 13)
        self.assertEqual(tool["steps"][:3], [{"title": "Build kit", "status": "done"},
                                             {"title": "Smoke test", "status": "in_progress"},
                                             {"title": "Launch", "status": "pending"}])
        self.assertEqual(tool["act"], ["Update steps", "Update steps"])
        self.assertTrue(tool["detail"].startswith("1 of 14 done"))


class AgyOfflineStartTest(unittest.TestCase):
    def test_reads_the_process_log(self):
        with tempfile.TemporaryDirectory() as d:
            def write(pid, *lines):
                with open(os.path.join(d, "acp-server-20261127_150313-%d.log" % pid), "w") as f:
                    f.write("\n".join(lines) + "\n")
            write(1, 'E1127 errorreport.go:282] Failed to poll ListExperiments: error getting token source: '
                     'You are not logged into Antigravity.',
                  'I1127 http_helpers.go:787] URL: https://x.googleapis.com/v1internal:loadCodeAssist Trace: 0x1')
            write(2, 'W1127 cache.go:169] Cache(loadCodeAssistResponse): Singleflight refresh failed: '
                     'Post "https://x.googleapis.com/v1internal:loadCodeAssist": EOF')
            write(3, 'E1127 errorreport.go:282] Failed to poll ListExperiments: Post "https://x/v1internal:listExperiments": EOF')
            self.assertFalse(runner.agy_started_offline(1, d))
            self.assertTrue(runner.agy_started_offline(2, d))
            self.assertTrue(runner.agy_started_offline(3, d))
            self.assertFalse(runner.agy_started_offline(4, d))


class ComposerMenusTest(unittest.TestCase):
    def test_remember_commands_dedupes_and_keeps_order(self):
        old = runner.COMMANDS_CACHE
        with tempfile.TemporaryDirectory() as d:
            runner.COMMANDS_CACHE = os.path.join(d, "commands.json")
            try:
                out = runner.remember_commands(runner.clean_commands([
                    {"name": "goal", "description": "Run until done."},
                    {"name": "gws", "description": "first"},
                    {"name": "/gws", "description": "second"},
                    {"name": ""},
                ]))
                self.assertEqual([c["name"] for c in out], ["goal", "gws"])
                self.assertEqual(out[1]["description"], "first")
                with open(runner.COMMANDS_CACHE) as f:
                    self.assertEqual(json.load(f), out)
            finally:
                runner.COMMANDS_CACHE = old

    def test_agy_commands_prefers_the_conversations_own_list(self):
        class P:
            def __init__(self, account, cwd, commands, per):
                self.account, self.cwd = account, cwd
                self.commands, self.session_commands = commands, per

        class Pool:
            def __init__(self, procs):
                self._p = procs

            def procs(self):
                return self._p

        class Store:
            def acp_folder(self, sid, cwd=None):
                return "/w"

            def acp_key(self, sid, cwd=None):
                return runner.AcpPool.key("/w", "antigravity")

        full = [{"name": "swarm"}, {"name": "goal"}]
        narrow = [{"name": "goal"}]
        other = [{"name": "swarm"}]
        # Two accounts configured, so the keys of the same folder really differ.
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        cfg = os.path.join(tmp.name, "agy-accounts.json")
        with open(cfg, "w") as f:
            json.dump([{"id": "antigravity"}, {"id": "antigravity-2", "home": "/h2"}], f)
        saved_cfg = agyaccount.ACCOUNTS_FILE
        agyaccount.ACCOUNTS_FILE = cfg
        self.addCleanup(lambda: setattr(agyaccount, "ACCOUNTS_FILE", saved_cfg))
        key = runner.AcpPool.key("/w", "antigravity")
        old = runner.ACP, runner.STORE
        runner.ACP, runner.STORE = Pool([P(key[0], key[1], full, {"coord": narrow})]), Store()
        try:
            self.assertEqual(runner.agy_commands("coord"), narrow)
            self.assertEqual(runner.agy_commands("other"), full)
            self.assertEqual(runner.agy_commands(folder="/w"), full)
            # The second account has its own process for the same folder, with its own list.
            two = runner.AcpPool.key("/w", "antigravity-2")
            runner.ACP = Pool([P(key[0], key[1], full, {}), P(two[0], two[1], other, {})])
            self.assertEqual(runner.agy_commands("coord"), full)
        finally:
            runner.ACP, runner.STORE = old


class BugReportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = (runner.TELEMETRY, runner.REPORTS)
        runner.TELEMETRY = runner.Telemetry(os.path.join(self.tmp.name, "telemetry.db"))
        runner.REPORTS = os.path.join(self.tmp.name, "reports")

    def tearDown(self):
        runner.TELEMETRY, runner.REPORTS = self.saved
        self.tmp.cleanup()

    def test_report_saves_files_and_one_timeline(self):
        t = time.time()
        runner.log("before the report")
        runner.TELEMETRY.record("acp_slow", ms=3200.0, method="session/load")
        body = {
            "t": t, "device": "iphone", "build": 350, "note": "composer jumped", "id": "r1",
            "screenshot": base64.b64encode(b"\xff\xd8jpeg").decode(),
            "context": {"chat": "abc"},
            "app": [{"t": t - 2, "kind": "keyboard", "phase": "will_show"}],
            "web": [{"name": "chat", "trace": {"events": [{"t": t - 1, "kind": "dock", "rect": [0, 700, 390, 90]}]}}],
            "hub": {"events": [{"t": t - 3, "kind": "v1", "path": "/v1/sessions"}]},
        }
        out = runner.save_report(body)
        self.assertEqual(out["id"], "r1")
        with open(os.path.join(out["path"], "screenshot.jpg"), "rb") as f:
            self.assertEqual(f.read(), b"\xff\xd8jpeg")
        with open(os.path.join(out["path"], "report.json")) as f:
            saved = json.load(f)
        self.assertNotIn("screenshot", saved)
        self.assertTrue(any(e["kind"] == "log" and "before the report" in e["text"] for e in saved["runner"]["recent"]))
        with open(os.path.join(out["path"], "timeline.txt")) as f:
            timeline = f.read()
        self.assertIn("composer jumped", timeline)
        order = [k for k in ("v1", "keyboard", "dock", "REPORT") if k]
        positions = [timeline.index(" %s " % k) for k in order]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("acp_slow", timeline)
        self.assertIn("web:chat", timeline)


class ClaudeHostAccountTest(unittest.TestCase):
    """A Claude host taken over after claude-accounts.json changed is restarted on the account it now names."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.patch = mock.patch.object(runner, "CLAUDE_ACCOUNTS_FILE", os.path.join(self.tmp, "claude-accounts.json"))
        self.patch_unified = mock.patch.object(runner.accounts, "ACCOUNTS_FILE", os.path.join(self.tmp, "accounts.json"))
        self.patch.start()
        self.patch_unified.start()

    def tearDown(self):
        self.patch_unified.stop()
        self.patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def host(self, account_dir):
        a = runner.Acp(lambda *a: None, lambda *a: None, cwd=runner.HOME, kind="claude", account="claude-code")
        a.account_dir = account_dir
        a.ready.set()
        return a

    def test_host_on_the_default_slot_is_wrong_once_the_list_names_another(self):
        self.assertFalse(self.host("").wrong_account())
        with open(runner.CLAUDE_ACCOUNTS_FILE, "w") as f:
            json.dump([{"id": "claude-code", "name": "Claude 1", "dir": "~/.claude-one"}], f)
        self.assertTrue(self.host("").wrong_account())
        self.assertFalse(self.host(os.path.expanduser("~/.claude-one")).wrong_account())
        agy = self.host("")
        agy.kind = "agy"
        self.assertFalse(agy.wrong_account())


class ZombieWorkingAndErrorTest(_SwarmdHTTPTestBase):
    """app-bugs#80: stale self.running from before a host restart must not linger as working=True for 2 hours."""

    def test_zombie_running_cutoff_for_cli_claude_and_preserving_live_hosts(self):
        t0 = 1_800_000_000.0
        with mock.patch.object(runner, "now", lambda: t0):
            # 1) Board cli session with stale RUNNING step from before new ACP started -> NOT working
            sid_stale = "zombie-cli-1"
            s = self._create_cli_session(sid_stale, [
                (0, 14, 3, _make_user_step("run", ts=int(t0 - 120))),
                (1, 132, 2, _make_tool_step("run_command", ts=int(t0 - 100))),
            ])
            s.read_db()
            s.updated = t0 - 100
            runner.STORE.board[sid_stale] = "mimub"
            folder_key = runner.AcpPool.key(runner.STORE.acp_folder(sid_stale))

            # No live ACP host for this board session -> host_dead_for_bg -> False
            self.assertFalse(s.working)

            # New ACP host started at t0 - 30 (after s.updated = t0 - 100) -> cutoff drops stale running
            new_acp = mock.MagicMock(kind="agy", cwd=folder_key, started=t0 - 30)
            new_acp.alive.return_value = True
            with mock.patch.dict(runner.ACP.by_folder, {folder_key: new_acp}):
                self.assertFalse(s.working)

            # Surviving ACP host started BEFORE s.updated (runner-only restart) -> STILL working!
            old_acp = mock.MagicMock(kind="agy", cwd=folder_key, started=t0 - 600)
            old_acp.alive.return_value = True
            with mock.patch.dict(runner.ACP.by_folder, {folder_key: old_acp}):
                self.assertTrue(s.working)

            # 2) Claude session with stale running tool after container restart -> NOT working
            csid = "zombie-claude-1"
            cs = runner.ClaudeSession(csid, runner.HOME, account="claude-code")
            cs.running = True
            cs.updated = t0 - 80
            runner.STORE.claude[csid] = {"cwd": runner.HOME, "created": t0 - 200}
            runner.STORE.sessions[csid] = cs
            # No live claude host -> False
            self.assertFalse(cs.working)
            # New claude host started after cs.updated -> False
            new_claude = mock.MagicMock(kind="claude", account="claude-code", cwd=runner.HOME, started=t0 - 20)
            new_claude.alive.return_value = True
            with mock.patch.dict(runner.CLAUDE.by_account, {"claude-code": new_claude}):
                self.assertFalse(cs.working)
            # Surviving claude host started before cs.updated -> True
            old_claude = mock.MagicMock(kind="claude", account="claude-code", cwd=runner.HOME, started=t0 - 500)
            old_claude.alive.return_value = True
            with mock.patch.dict(runner.CLAUDE.by_account, {"claude-code": old_claude}):
                self.assertTrue(cs.working)

            # 3) Unmanaged external terminal `cli` session (not in STORE.board, no ACP for its folder) -> stays working
            s_ext = runner.Session("ext-cli-1", "cli")
            s_ext.cwd = os.path.join(self.tmp.name, "other-folder")
            s_ext.running = True
            s_ext.updated = t0 - 100
            self.assertTrue(s_ext.working)

    def test_post_session_error_shows_visible_error_and_clears_on_next_user_step(self):
        sid = "err-sess-1"
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step("hi", ts=100))])
        s.read_db()
        code, _, raw = self.request("POST", f"/v1/sessions/{sid}/error", {"text": "已停止自动续跑"})
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(raw)["ok"])
        items = s.items()
        self.assertTrue(any(it["kind"] == "error" and "已停止自动续跑" in it["text"] for it in items))
        # Once a new user step lands, the pending error clears automatically.
        s.user_steps += 1
        self.assertFalse(any(it["kind"] == "error" for it in s.items()))

    def test_prompt_suppresses_agy_restarted_error_when_manually_stopped(self):
        sid = "stop-race-1"
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step("hi", ts=100))])
        s.read_db()
        s.loaded_in = runner.STORE.acp_key(sid)
        item = {"id": "live1", "kind": "user", "text": "go", "ts": runner.now(), "base": s.user_steps}
        s.sent["live1"] = [{"type": "text", "text": "go"}]
        s.pending.append(item)

        def prompt_then_stop_and_crash(method, params, timeout=None):
            s.stopped_at = runner.now()
            raise runner.AcpError("agy restarted")

        fake_rpc = mock.MagicMock()
        fake_rpc.call.side_effect = prompt_then_stop_and_crash
        with mock.patch.object(runner.STORE, "rpc", return_value=fake_rpc):
            runner.STORE._prompt(s, [item])
        self.assertFalse(any(p.get("kind") == "error" for p in s.pending))

    def test_acp_replaced_by_newer_runner_never_kills_agyhost(self):
        import agyhost
        import sys

        fake_engine = os.path.join(self.tmp.name, "fake_engine.py")
        with open(fake_engine, "w") as f:
            f.write(
                "import json, sys\n"
                "for line in sys.stdin:\n"
                "    m = json.loads(line)\n"
                "    if 'method' in m and 'id' in m:\n"
                "        sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'ok': True}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
            )
        sock_path = os.path.join(self.tmp.name, "host.sock")
        # An Acp that cannot reach the in-thread host spawns a real, detached agyhost on the patched socket, and
        # detach() leaves hosts running by design: kill whatever serves this socket when the test ends.
        self.addCleanup(subprocess.run, ["pkill", "-f", sock_path], check=False)
        host = agyhost.Host(self.tmp.name, sock_path, cmd=[sys.executable, fake_engine])
        host_thread = threading.Thread(target=host.run, daemon=True)
        host_thread.start()
        self.addCleanup(lambda: (host.proc and host.proc.terminate(), host_thread.join(5)))
        for _ in range(50):
            # bind creates the path before listen. Connecting in that gap
            # would spawn a second host instead of testing the handoff.
            if os.path.exists(sock_path) and host.proc is not None:
                break
            time.sleep(0.05)
        self.assertIsNotNone(host.proc)

        exits = []
        real_sleep = time.sleep
        acp1 = runner.Acp(lambda *_: None, lambda *_: {}, cwd=self.tmp.name)
        acp2 = runner.Acp(lambda *_: None, lambda *_: {}, cwd=self.tmp.name, adopted=True)
        self.addCleanup(acp1.detach)
        self.addCleanup(acp2.detach)
        with mock.patch.object(runner, "ACP_SOCKETS", self.tmp.name), \
             mock.patch.object(runner, "acp_socket", return_value=sock_path), \
             mock.patch.object(runner, "agy_started_offline", return_value=False), \
             mock.patch.object(runner.time, "sleep", side_effect=lambda s: None if s >= 5 else real_sleep(s)), \
             mock.patch.object(runner.STORE, "on_acp_exit", side_effect=lambda a: exits.append(a)):
            acp1.start()
            self.assertTrue(acp1.ready.wait(5))
            engine_pid = host.proc.pid
            self.assertEqual(acp1.pid, engine_pid)

            # A second runner connects to the same agyhost, displacing acp1.
            acp2.start()
            self.assertTrue(acp2.ready.wait(5))
            self.assertEqual(acp2.pid, engine_pid)

            for _ in range(50):
                if acp1._replaced:
                    break
                real_sleep(0.05)
            self.assertTrue(acp1._replaced)
            self.assertTrue(acp1.stopped)
            # The underlying engine process must stay alive with the exact same PID and no on_acp_exit fired.
            self.assertIsNone(host.proc.poll())
            self.assertEqual(host.proc.pid, engine_pid)
            self.assertEqual(exits, [])
            acp2.detach()

    def test_acp_detach_and_adopt_preserves_in_flight_prompt_and_clears_on_prompt_done(self):
        import agyhost
        import sys
        from pathlib import Path

        wiki = Path(self.tmp.name) / "personal-wiki"
        subprocess.run(["git", "init", "-q", str(wiki)], check=True)
        for name in runner.wiki.RESIDENT:
            (wiki / name).write_text("handoff context " + name)
        gate = os.path.join(self.tmp.name, "release_prompt")
        fake_engine = os.path.join(self.tmp.name, "fake_slow_engine.py")
        with open(fake_engine, "w") as f:
            f.write(
                "import json, os, sys, threading, time\n"
                f"GATE = {gate!r}\n"
                "def handle(m):\n"
                "    if m['method'] == 'initialize':\n"
                "        res = {'agentCapabilities': {'_meta': {'antigravity': {'systemPrompt': {'append': True}}}}}\n"
                "    elif m['method'] == 'session/prompt':\n"
                "        while not os.path.exists(GATE):\n"
                "            time.sleep(0.02)\n"
                "        res = {'stopReason': 'end_turn'}\n"
                "    elif m['method'] == 'session/load':\n"
                "        context = m['params']['_meta']['antigravity']['systemPrompt']['append']\n"
                "        res = {'models': {'currentModelId': 'm1'}, 'context': context}\n"
                "    else:\n"
                "        res = {'ok': True}\n"
                "    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}) + '\\n')\n"
                "    sys.stdout.flush()\n"
                "for line in sys.stdin:\n"
                "    m = json.loads(line)\n"
                "    if 'method' in m and 'id' in m:\n"
                "        threading.Thread(target=handle, args=(m,), daemon=True).start()\n"
            )
        sock_path = os.path.join(self.tmp.name, "prompt.sock")
        self.addCleanup(subprocess.run, ["pkill", "-f", sock_path], check=False)  # see the test above
        host = agyhost.Host(self.tmp.name, sock_path, cmd=[sys.executable, fake_engine])
        host_thread = threading.Thread(target=host.run, daemon=True)
        host_thread.start()
        self.addCleanup(lambda: (
            os.path.isdir(self.tmp.name) and open(gate, "w").close(),
            host.proc and host.proc.terminate(),
            host_thread.join(5),
        ))
        for _ in range(50):
            if os.path.exists(sock_path) and host.proc is not None:
                break
            time.sleep(0.05)
        self.assertIsNotNone(host.proc)

        sid = "survive-prompt-1"
        t0 = runner.now()
        # Session whose disk file only shows an older finished reply (step 15 DONE) before the new turn started.
        s = self._create_cli_session(sid, [
            (0, 14, 3, _make_user_step("prev", ts=int(t0 - 200))),
            (1, 15, 3, _make_planner_step(answer="prev answer", ts=int(t0 - 180))),
        ])
        s.cwd = self.tmp.name
        s.read_db()
        s.updated = t0 - 180
        runner.STORE.board[sid] = "worker1"
        folder_key = runner.AcpPool.key(self.tmp.name)

        exits = []
        real_sleep = time.sleep
        acp1 = runner.Acp(lambda *_: None, lambda *_: {}, cwd=folder_key)
        acp2 = runner.Acp(lambda *_: None, lambda *_: {}, cwd=folder_key, adopted=True)
        self.addCleanup(acp1.detach)
        self.addCleanup(acp2.detach)
        with mock.patch.object(runner, "ACP_SOCKETS", self.tmp.name), \
             mock.patch.object(runner, "acp_socket", return_value=sock_path), \
             mock.patch.object(runner, "agy_started_offline", return_value=False), \
             mock.patch.object(runner.time, "sleep", side_effect=lambda s: None if s >= 5 else real_sleep(s)), \
             mock.patch.object(runner.STORE, "on_acp_exit", side_effect=lambda a: exits.append(a)):
            acp1.start()
            self.assertTrue(acp1.ready.wait(5))
            engine_pid = host.proc.pid
            self.assertEqual(acp1.pid, engine_pid)
            with mock.patch.object(runner, "HOME", self.tmp.name):
                loaded = acp1.call("session/load", {"sessionId": sid, "cwd": folder_key}, timeout=5)
            self.assertIn("handoff context profile.md", loaded["context"])

            # Start an in-flight prompt, wait until agyhost records it, then detach acp1 (simulating runner restart).
            def run_prompt():
                try:
                    acp1.call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "go"}]})
                except runner.AcpError:
                    pass

            prompt_thread = threading.Thread(target=run_prompt, daemon=True)
            prompt_thread.start()
            for _ in range(100):
                with host.lock:
                    if sid in host._active_prompts():
                        break
                real_sleep(0.02)
            with host.lock:
                self.assertIn(sid, host._active_prompts())

            acp1.detach()
            real_sleep(0.1)
            self.assertIsNone(host.proc.poll())
            self.assertEqual(host.proc.pid, engine_pid)
            self.assertEqual(exits, [])

            # New runner adopts the surviving agyhost and sees the in-flight prompt immediately as working & busy.
            with mock.patch.dict(runner.ACP.by_folder, {folder_key: acp2}):
                acp2.start()
                self.assertTrue(acp2.ready.wait(5))
                self.assertEqual(acp2.pid, engine_pid)
                self.assertIsNotNone(acp2.active_prompt_since(sid))
                self.assertTrue(s.working)
                self.assertFalse(s.answered)
                self.assertTrue(s.busy)
                self.assertIn(sid, runner.STORE.board_state()["working"])
                self.assertEqual(s.detail()["items"][-1]["kind"], "agent")

                # Once the engine finishes the inherited prompt, agyhost emits prompt_done and working clears.
                with open(gate, "w") as f:
                    f.write("go\n")
                for _ in range(100):
                    if acp2.active_prompt_since(sid) is None:
                        break
                    real_sleep(0.02)
                self.assertIsNone(acp2.active_prompt_since(sid))
                self.assertFalse(s.working)
                self.assertNotIn(sid, runner.STORE.board_state()["working"])
                acp2.detach()

    def test_acquire_runner_lock_blocks_overlapping_runner(self):
        with mock.patch.object(runner, "PORT", 41120), \
             mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("RUNNER_NO_AGY", None)
            with runner._acquire_runner_lock(timeout=0) as owner:
                self.assertEqual(owner.name, os.path.join(self.state_dir, "runner.lock"))
                self.assertIs(runner._acquire_runner_lock(timeout=0), False)
                runner.PORT = 41999
                self.assertIs(runner._acquire_runner_lock(timeout=0), False)
                with mock.patch.dict(os.environ, RUNNER_NO_AGY="1"):
                    self.assertIsNone(runner._acquire_runner_lock(timeout=0))
                with mock.patch.object(runner, "STATE", os.path.join(self.tmp.name, "other")):
                    with runner._acquire_runner_lock(timeout=0) as other:
                        self.assertNotEqual(owner.name, other.name)
            with runner._acquire_runner_lock(timeout=0) as successor:
                self.assertEqual(successor.name, owner.name)

    def test_begin_shutdown_in_place_vs_full_container_stop(self):
        for full in (False, True):
            done = threading.Event()
            order = []
            shutting = threading.Event()

            def flush(timeout):
                order.append(("r2_flush", timeout))
                return True

            fake_srv = mock.MagicMock()
            fake_srv.shutdown.side_effect = lambda: order.append("http_shutdown")
            fake_srv.server_close.side_effect = lambda: order.append("http_close")
            with mock.patch.object(runner, "_SHUTDOWN_STARTED", False), \
                 mock.patch.object(runner, "SHUTTING_DOWN", shutting), \
                 mock.patch.object(runner, "_HTTP_SERVER", fake_srv), \
                 mock.patch.object(runner.EVENTS, "close", side_effect=lambda: order.append("events_close")) as events_close, \
                 mock.patch.object(runner.link, "halt", side_effect=lambda: order.append("link_halt")) as link_halt, \
                 mock.patch.object(runner.ACP, "detach_all", side_effect=lambda: order.append("acp_detach")) as acp_detach, \
                 mock.patch.object(runner.CLAUDE, "detach_all", side_effect=lambda: order.append("claude_detach")) as claude_detach, \
                 mock.patch.object(runner.STORE, "save_pending", side_effect=lambda: order.append("save_pending")) as save_pending, \
                 mock.patch.object(runner.TELEMETRY, "flush", side_effect=lambda: order.append("tel_flush")) as tel_flush, \
                 mock.patch.object(runner.r2state, "ENABLED", True), \
                 mock.patch.object(runner.r2state, "run_before_exit", side_effect=lambda: order.append("before_exit")) as before_exit, \
                 mock.patch.object(runner.r2state, "abort_waits", side_effect=lambda: order.append("abort_waits")) as abort_waits, \
                 mock.patch.object(runner.r2state, "mark_in_place_restart", side_effect=lambda: order.append("mark_in_place")) as mark_in_place, \
                 mock.patch.object(runner.r2state, "flush", side_effect=flush) as r2_flush, \
                 mock.patch.object(runner.os, "_exit", side_effect=lambda _code: (order.append("exit"), done.set())) as mock_exit:
                runner._begin_shutdown("SIGUSR1" if not full else "SIGTERM", full=full)
                self.assertTrue(shutting.is_set())
                self.assertTrue(done.wait(3))
                events_close.assert_called_once()
                link_halt.assert_called_once()
                fake_srv.shutdown.assert_called_once()
                fake_srv.server_close.assert_called_once()
                acp_detach.assert_called_once()
                claude_detach.assert_called_once()
                save_pending.assert_called_once()
                tel_flush.assert_called_once()
                mock_exit.assert_called_once_with(0)
                # Outbound channels (SSE, link, HTTP) must shut down BEFORE detaching engine hosts and R2 handoff/flush.
                self.assertLess(order.index("events_close"), order.index("link_halt"))
                self.assertLess(order.index("link_halt"), order.index("acp_detach"))
                self.assertLess(order.index("http_close"), order.index("acp_detach"))
                if full:
                    self.assertLess(order.index("acp_detach"), order.index(("r2_flush", 90)))
                    self.assertLess(order.index("claude_detach"), order.index(("r2_flush", 90)))
                    before_exit.assert_called_once()
                    abort_waits.assert_not_called()
                    mark_in_place.assert_not_called()
                    r2_flush.assert_called_once_with(90)
                else:
                    self.assertLess(order.index("acp_detach"), order.index("mark_in_place"))
                    self.assertLess(order.index("claude_detach"), order.index("mark_in_place"))
                    before_exit.assert_not_called()
                    abort_waits.assert_called_once()
                    mark_in_place.assert_called_once()
                    r2_flush.assert_not_called()

    def test_board_state_skips_stale_idle_dbs_under_long_lived_host(self):
        cwd = os.path.realpath(self.tmp.name)
        k = ("antigravity", cwd)
        idle_sid = "11111111-aaaa-4000-8000-000000000001"
        active_sid = "11111111-aaaa-4000-8000-000000000002"
        t_now = time.time()
        s_idle = self._create_cli_session(idle_sid, [(0, 14, 3, _make_user_step("idle", ts=t_now - 3600))])
        s_active = self._create_cli_session(active_sid, [(0, 14, 3, _make_user_step("active", ts=t_now - 5))])
        s_idle.cwd = cwd
        s_active.cwd = cwd
        s_idle.db_stamp = None
        s_active.db_stamp = None
        runner.STORE.board[idle_sid] = "idle-agent"
        runner.STORE.board[active_sid] = "active-agent"
        self.addCleanup(lambda: runner.STORE.board.pop(idle_sid, None))
        self.addCleanup(lambda: runner.STORE.board.pop(active_sid, None))

        class LongLivedHost:
            kind = "agy"
            account = "antigravity"
            stopped = False
            def __init__(self):
                self.cwd = cwd
                self.started = t_now - 86400  # running for 1 day
                self.lock = threading.Lock()
                self.adopted = {idle_sid: {}, active_sid: {}}
                self.active_prompts = {active_sid: t_now - 5}
                self.ready = threading.Event()
                self.ready.set()
            def alive(self):
                return True
            def _host_alive(self):
                return True
            def active_prompt_since(self, sid):
                return self.active_prompts.get(sid)

        host = LongLivedHost()
        with mock.patch.dict(runner.ACP.by_folder, {k: host}, clear=False):
            bs = runner.STORE.board_state()
        # Unread DBs (even in `adopted` or `active_prompts`) are never synchronously parsed during hello/board_state.
        self.assertIsNone(s_idle.db_stamp)
        self.assertIsNone(s_active.db_stamp)
        # In-flight adopted prompt is STILL reported immediately as working via RAM `active_prompts`.
        self.assertIn(active_sid, bs["working"])
        self.assertNotIn(idle_sid, bs["working"])

    def test_acp_detach_during_inflight_prompt_silently_exits_without_fake_error_or_working_false(self):
        import agyhost
        import sys

        for kind in ("agy", "claude"):
            with self.subTest(kind=kind):
                gate = os.path.join(self.tmp.name, "release_%s" % kind)
                fake_engine = os.path.join(self.tmp.name, "fake_engine_%s.py" % kind)
                with open(fake_engine, "w") as f:
                    f.write(
                        "import json, os, sys, threading, time\n"
                        f"GATE = {gate!r}\n"
                        "def handle(m):\n"
                        "    if m['method'] == 'session/prompt':\n"
                        "        while not os.path.exists(GATE):\n"
                        "            time.sleep(0.02)\n"
                        "        res = {'stopReason': 'end_turn'}\n"
                        "    else:\n"
                        "        res = {'ok': True}\n"
                        "    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}) + '\\n')\n"
                        "    sys.stdout.flush()\n"
                        "for line in sys.stdin:\n"
                        "    m = json.loads(line)\n"
                        "    if 'method' in m and 'id' in m:\n"
                        "        threading.Thread(target=handle, args=(m,), daemon=True).start()\n"
                    )
                sock_path = os.path.join(self.tmp.name, "detach_%s.sock" % kind)
                self.addCleanup(subprocess.run, ["pkill", "-f", sock_path], check=False)
                host = agyhost.Host(self.tmp.name, sock_path, cmd=[sys.executable, fake_engine])
                host_thread = threading.Thread(target=host.run, daemon=True)
                host_thread.start()
                self.addCleanup(lambda g=gate, h=host, ht=host_thread: (
                    os.path.isdir(self.tmp.name) and open(g, "w").close(),
                    h.proc and h.proc.terminate(),
                    ht.join(5),
                ))
                # bind creates the socket before listen. An early connect can
                # start a second engine instead of using the host under test.
                for _ in range(50):
                    if os.path.exists(sock_path) and host.proc is not None:
                        break
                    time.sleep(0.05)
                self.assertIsNotNone(host.proc)

                sid = "detach-inflight-%s" % kind
                t0 = runner.now()
                if kind == "agy":
                    s = self._create_cli_session(sid, [
                        (0, 14, 3, _make_user_step("hi", ts=int(t0 - 10))),
                    ])
                    s.cwd = self.tmp.name
                    s.read_db()
                    folder_key = runner.AcpPool.key(self.tmp.name)
                    acp = runner.Acp(lambda *_: None, lambda *_: {}, cwd=folder_key[1], account=folder_key[0])
                    pool_patch = mock.patch.dict(runner.ACP.by_folder, {folder_key: acp})
                    sock_patch = mock.patch.object(runner, "acp_socket", return_value=sock_path)
                else:
                    s = runner.ClaudeSession(sid, cwd=self.tmp.name, account="claude-code")
                    runner.STORE.sessions[sid] = s
                    runner.STORE.claude[sid] = {"account": "claude-code", "cwd": self.tmp.name}
                    self.addCleanup(lambda sid=sid: (runner.STORE.sessions.pop(sid, None), runner.STORE.claude.pop(sid, None)))
                    acp = runner.Acp(lambda *_: None, lambda *_: {}, cwd=self.tmp.name, kind="claude", account="claude-code")
                    pool_patch = mock.patch.dict(runner.CLAUDE.by_account, {"claude-code": acp})
                    sock_patch = mock.patch.object(runner, "claude_socket", return_value=sock_path)
                self.addCleanup(acp.detach)

                s.loaded = True
                s.turn = True
                item = {"id": "p1", "kind": "user", "text": "go", "ts": t0, "base": s.user_steps}
                queued = {"id": "p2", "kind": "user", "text": "next", "queued": True, "ts": t0 + 1, "base": s.user_steps}
                s.pending.extend([item, queued])
                s.sent["p1"] = [{"type": "text", "text": "go"}]
                s.sent["p2"] = [{"type": "text", "text": "next"}]
                s.queue.append(queued)
                real_sleep = time.sleep
                recorded_errors = []

                with pool_patch, sock_patch, \
                     mock.patch.object(runner, "ACP_SOCKETS", self.tmp.name), \
                     mock.patch.object(runner, "agy_started_offline", return_value=False), \
                     mock.patch.object(runner.time, "sleep", side_effect=lambda sec: None if sec >= 5 else real_sleep(sec)), \
                     mock.patch.object(runner.STORE, "rpc", return_value=acp), \
                     mock.patch.object(runner.TELEMETRY, "record", side_effect=lambda ev, **kw: recorded_errors.append((ev, kw))):
                    acp.start()
                    self.assertTrue(acp.ready.wait(5))
                    self.assertEqual(acp.pid, host.proc.pid)
                    with acp.lock:
                        acp.active_prompts[sid] = t0
                    t_prompt = threading.Thread(target=runner.STORE._prompt, args=(s, [item]), daemon=True)
                    t_prompt.start()
                    for _ in range(100):
                        with host.lock:
                            if sid in host._active_prompts():
                                break
                        real_sleep(0.02)
                    with host.lock:
                        self.assertIn(sid, host._active_prompts())

                    # Detach mid-prompt (as on SIGUSR1 in-place restart).
                    acp.detach()
                    t_prompt.join(5)
                    self.assertFalse(t_prompt.is_alive())

                    # No fake "agy restarted" error, turn stays True, queue intact, host pid & active_prompts intact.
                    self.assertFalse(any(p.get("kind") == "error" for p in s.pending))
                    self.assertTrue(s.turn)
                    self.assertTrue(s.working)
                    self.assertFalse(s._host_dead_for_bg())
                    self.assertEqual([q["id"] for q in s.queue], ["p2"])
                    self.assertIsNotNone(acp.active_prompt_since(sid))
                    self.assertFalse(any(ev == "acp_error" and "agy restarted" in str(kw.get("error") or "")
                                         for ev, kw in recorded_errors))
                    if kind == "claude":
                        # ClaudePool.get must return the detached host instead of spawning a new one while handing off.
                        self.assertIs(runner.CLAUDE.get("claude-code"), acp)

    def test_acp_replaced_during_inflight_prompt_never_injects_agy_restarted(self):
        import agyhost
        import sys

        gate = os.path.join(self.tmp.name, "release_replaced")
        fake_engine = os.path.join(self.tmp.name, "fake_engine_replaced.py")
        with open(fake_engine, "w") as f:
            f.write(
                "import json, os, sys, threading, time\n"
                f"GATE = {gate!r}\n"
                "def handle(m):\n"
                "    if m['method'] == 'session/prompt':\n"
                "        while not os.path.exists(GATE):\n"
                "            time.sleep(0.02)\n"
                "        res = {'stopReason': 'end_turn'}\n"
                "    else:\n"
                "        res = {'ok': True}\n"
                "    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}) + '\\n')\n"
                "    sys.stdout.flush()\n"
                "for line in sys.stdin:\n"
                "    m = json.loads(line)\n"
                "    if 'method' in m and 'id' in m:\n"
                "        threading.Thread(target=handle, args=(m,), daemon=True).start()\n"
            )
        sock_path = os.path.join(self.tmp.name, "replaced_prompt.sock")
        self.addCleanup(subprocess.run, ["pkill", "-f", sock_path], check=False)
        host = agyhost.Host(self.tmp.name, sock_path, cmd=[sys.executable, fake_engine])
        host_thread = threading.Thread(target=host.run, daemon=True)
        host_thread.start()
        self.addCleanup(lambda: (
            os.path.isdir(self.tmp.name) and open(gate, "w").close(),
            host.proc and host.proc.terminate(),
            host_thread.join(5),
        ))
        for _ in range(50):
            if os.path.exists(sock_path):
                break
            time.sleep(0.05)

        sid = "replaced-inflight-1"
        t0 = runner.now()
        s = self._create_cli_session(sid, [(0, 14, 3, _make_user_step("hi", ts=int(t0 - 10)))])
        s.cwd = self.tmp.name
        s.read_db()
        s.loaded = True
        s.turn = True
        item = {"id": "r1", "kind": "user", "text": "go", "ts": t0, "base": s.user_steps}
        s.pending.append(item)
        s.sent["r1"] = [{"type": "text", "text": "go"}]
        folder_key = runner.AcpPool.key(self.tmp.name)
        acp1 = runner.Acp(lambda *_: None, lambda *_: {}, cwd=folder_key[1], account=folder_key[0])
        acp2 = runner.Acp(lambda *_: None, lambda *_: {}, cwd=folder_key[1], account=folder_key[0], adopted=True)
        self.addCleanup(acp1.detach)
        self.addCleanup(acp2.detach)
        real_sleep = time.sleep

        with mock.patch.dict(runner.ACP.by_folder, {folder_key: acp1}), \
             mock.patch.object(runner, "ACP_SOCKETS", self.tmp.name), \
             mock.patch.object(runner, "acp_socket", return_value=sock_path), \
             mock.patch.object(runner, "agy_started_offline", return_value=False), \
             mock.patch.object(runner.time, "sleep", side_effect=lambda sec: None if sec >= 5 else real_sleep(sec)), \
             mock.patch.object(runner.STORE, "rpc", return_value=acp1):
            acp1.start()
            self.assertTrue(acp1.ready.wait(5))
            t_prompt = threading.Thread(target=runner.STORE._prompt, args=(s, [item]), daemon=True)
            t_prompt.start()
            for _ in range(100):
                with host.lock:
                    if sid in host._active_prompts():
                        break
                real_sleep(0.02)

            # A newer runner displaces acp1 while session/prompt is still running.
            acp2.start()
            self.assertTrue(acp2.ready.wait(5))
            t_prompt.join(5)
            self.assertFalse(t_prompt.is_alive())
            self.assertTrue(acp1._replaced)
            self.assertFalse(any(p.get("kind") == "error" for p in s.pending))
            self.assertTrue(s.turn)
            self.assertTrue(s.working)
            self.assertFalse(s._host_dead_for_bg())
            acp2.detach()

    def test_shutting_down_silences_events_sse_and_http(self):
        shutting = threading.Event()
        evs = runner.Events()
        with mock.patch.object(runner, "SHUTTING_DOWN", shutting), \
             mock.patch.object(runner, "EVENTS", evs):
            self.assertTrue(evs.emit("session", id="s1"))
            seq_before = evs.seq

            # Start an SSE waiter and verify EVENTS.close() + SHUTTING_DOWN wakes it immediately.
            got = []
            t0 = time.monotonic()
            waiter = threading.Thread(target=lambda: got.append(evs.since_v(seq_before, 10.0)), daemon=True)
            waiter.start()
            time.sleep(0.05)

            srv = ThreadingHTTPServer(("127.0.0.1", 0), runner.Handler)
            srv_thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            srv_thread.start()
            self.addCleanup(lambda: (srv.shutdown(), srv.server_close(), srv_thread.join(3)))

            shutting.set()
            evs.close()
            waiter.join(2)
            self.assertFalse(waiter.is_alive())
            self.assertLess(time.monotonic() - t0, 2.0)
            self.assertEqual(got, [([], seq_before)])

            # Subsequent emits are dropped silently.
            self.assertFalse(evs.emit("session", id="s1", working=False))
            self.assertEqual(evs.seq, seq_before)

            # HTTP GET and POST both immediately refuse with 503 during shutdown.
            port = srv.server_address[1]
            for method, path in (("GET", "/v1/sessions"), ("GET", "/v1/events"), ("POST", "/v1/sessions/x/messages")):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request(method, path, body=b"{}" if method == "POST" else None,
                             headers={"Content-Type": "application/json"} if method == "POST" else {})
                resp = conn.getresponse()
                body = json.loads(resp.read())
                conn.close()
                self.assertEqual(resp.status, 503, (method, path))
                self.assertIn("restarting", body.get("error", ""))

    def test_real_engine_crash_still_reports_agy_restarted_and_clears_host_pid(self):
        import agyhost
        import sys

        fake_engine = os.path.join(self.tmp.name, "fake_crash_engine.py")
        with open(fake_engine, "w") as f:
            f.write(
                "import json, os, sys\n"
                "for line in sys.stdin:\n"
                "    m = json.loads(line)\n"
                "    if m.get('method') == 'session/prompt':\n"
                "        os._exit(1)\n"
                "    if 'method' in m and 'id' in m:\n"
                "        sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'ok': True}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
            )
        sock_path = os.path.join(self.tmp.name, "crash.sock")
        self.addCleanup(subprocess.run, ["pkill", "-f", sock_path], check=False)
        host = agyhost.Host(self.tmp.name, sock_path, cmd=[sys.executable, fake_engine])
        host_thread = threading.Thread(target=host.run, daemon=True)
        host_thread.start()
        self.addCleanup(lambda: (host.proc and host.proc.terminate(), host_thread.join(5)))
        for _ in range(50):
            if os.path.exists(sock_path) and host.proc is not None:
                break
            time.sleep(0.05)
        self.assertIsNotNone(host.proc)

        acp = runner.Acp(lambda *_: None, lambda *_: {}, cwd=self.tmp.name)
        self.addCleanup(acp.detach)
        real_sleep = time.sleep
        exits = []
        with mock.patch.object(runner, "ACP_SOCKETS", self.tmp.name), \
             mock.patch.object(runner, "acp_socket", return_value=sock_path), \
             mock.patch.object(runner, "agy_started_offline", return_value=False), \
             mock.patch.object(runner.time, "sleep", side_effect=lambda sec: None if sec >= 5 else real_sleep(sec)), \
             mock.patch.object(runner.STORE, "on_acp_exit", side_effect=lambda a: (exits.append(a), setattr(a, "stopped", True))):
            acp.start()
            self.assertTrue(acp.ready.wait(5))
            self.assertEqual(acp.pid, host.proc.pid)
            with acp.lock:
                acp.active_prompts["crash-1"] = runner.now()
            with self.assertRaises(runner.AcpError) as ctx:
                acp.call("session/prompt", {"sessionId": "crash-1", "prompt": [{"type": "text", "text": "boom"}]}, timeout=5)
            self.assertNotIsInstance(ctx.exception, runner.AcpDetached)
            self.assertEqual(str(ctx.exception), "agy restarted")
            for _ in range(50):
                if exits:
                    break
                real_sleep(0.02)
            self.assertEqual(len(exits), 1)
            self.assertIsNone(acp.active_prompt_since("crash-1"))
            self.assertIsNone(acp.pid)
            self.assertIsNone(acp.host_pid)

    def test_agy_account_never_silently_downgrades_when_config_missing(self):
        sid = "11111111-1111-1111-1111-111111111111"
        accts_file = os.path.join(self.tmp.name, "agy-accounts.json")
        with open(accts_file, "w") as f:
            json.dump([{"id": "antigravity", "name": "Agy 1"}], f)
        with mock.patch.object(runner.agyaccount, "ACCOUNTS_FILE", accts_file):
            runner.STORE.agy[sid] = {"account": "antigravity-2"}
            self.addCleanup(lambda: runner.STORE.agy.pop(sid, None))
            self.assertEqual(runner.STORE.agy_account_of(sid), "antigravity-2")
            real_pool = runner.AcpPool(lambda *_: None, lambda *_: {})
            with self.assertRaises(runner.AcpError):
                real_pool.get(self.tmp.name, account="antigravity-2")

    def test_agy_switch_back_restarts_stale_host_before_load(self):
        sid = "22222222-2222-2222-2222-222222222222"
        accts_file = os.path.join(self.tmp.name, "agy-accounts.json")
        shim = os.path.join(self.tmp.name, "shim2")
        with open(accts_file, "w") as f:
            json.dump([
                {"id": "antigravity", "name": "Agy 1"},
                {"id": "antigravity-2", "name": "Agy 2", "home": shim},
            ], f)

        class FakeAcp:
            def __init__(self, account, cwd, host_pid):
                self.account = account
                self.cwd = cwd
                self.host_pid = host_pid
                self.generation = 1
                self.stopped = False
                self._adopted = False
                self.started = 1.0
                self.ready = threading.Event()
                self.ready.set()
                self.lock = threading.Lock()
                self.adopted = {}
                self.touched_sessions = set()
                self.stale_sessions = set()
                self.restarts = 0
                self.calls = []

            def call(self, method, params, timeout=10):
                self.calls.append((method, params))
                return {}

            def restart(self):
                self.restarts += 1
                self.generation += 1
                self.host_pid += 1000
                self.stale_sessions.clear()
                self.touched_sessions.clear()
                self.ready.set()

        cwd = os.path.realpath(self.tmp.name)
        acp1 = FakeAcp("antigravity", cwd, 101)
        acp2 = FakeAcp("antigravity-2", cwd, 202)
        s = runner.Session(sid, "cli")
        s.cwd = cwd
        s.loaded_in = ("antigravity", cwd)

        agy_file = os.path.join(self.tmp.name, "agy.json")
        with mock.patch.object(runner.agyaccount, "ACCOUNTS_FILE", accts_file), \
             mock.patch.object(runner, "AGY_SESSIONS", agy_file), \
             mock.patch.dict(runner.ACP.by_folder, {("antigravity", cwd): acp1, ("antigravity-2", cwd): acp2}, clear=False):
            runner.STORE.sessions[sid] = s
            self.addCleanup(lambda: runner.STORE.sessions.pop(sid, None))
            self.addCleanup(lambda: runner.STORE.agy.pop(sid, None))
            # Turn 1 on A (pid 101)
            runner.STORE.record_agy_host(sid, acp1)
            self.assertFalse(runner.STORE.agy_host_is_stale(sid, acp1))
            # Switch A -> B -> A with NO turn on B: pid 101 was never overwritten by another host, so NOT stale!
            runner.STORE.switch_agy_account(s, "antigravity-2")
            self.assertFalse(runner.STORE.agy_host_is_stale(sid, acp1))
            self.assertFalse(runner.STORE.agy_host_is_stale(sid, acp2))
            runner.STORE.switch_agy_account(s, "antigravity")
            runner.STORE._ensure_fresh_agy_host(s, acp1)
            self.assertEqual(acp1.restarts, 0)
            # Switch A -> B and actually run Turn 2 on B (pid 202): now pid 101 becomes stale.
            runner.STORE.switch_agy_account(s, "antigravity-2")
            runner.STORE.record_agy_host(sid, acp2)
            self.assertTrue(runner.STORE.agy_host_is_stale(sid, acp1))
            # Switch B -> A: loading back on A must restart acp1 (giving fresh host_pid 1101)
            runner.STORE.switch_agy_account(s, "antigravity")
            self.assertTrue(runner.STORE.agy_host_is_stale(sid, acp1))
            runner.STORE._ensure_fresh_agy_host(s, acp1)
            self.assertEqual(acp1.restarts, 1)
            self.assertEqual(acp1.host_pid, 1101)
            self.assertFalse(runner.STORE.agy_host_is_stale(sid, acp1))
            # Once the fresh A (1101) records ownership, pid 202 is persisted in stale_hosts across restarts.
            runner.STORE.record_agy_host(sid, acp1)
            acp2.stale_sessions.clear()
            self.assertTrue(runner.STORE.agy_host_is_stale(sid, acp2))

    def test_mark_agy_host_stale_clears_matching_last_host_and_guards_self_stale(self):
        sid = "44444444-1111-2222-3333-444444444445"
        cwd = os.path.realpath(self.tmp.name)

        class SimpleAcp:
            account = "antigravity"
            host_pid = 909
            _adopted = False
            _knows_touched = True
            started = 1.0
            def __init__(self):
                self.cwd = cwd
                self.lock = threading.Lock()
                self.adopted = {}
                self.touched_sessions = {sid}
                self.stale_sessions = set()

        acp = SimpleAcp()
        agy_file = os.path.join(self.tmp.name, "agy_self_guard.json")
        with mock.patch.object(runner, "AGY_SESSIONS", agy_file), \
             mock.patch.object(runner.ACP, "procs", return_value=[acp]):
            self.addCleanup(lambda: runner.STORE.agy.pop(sid, None))
            # Legacy self-poisoned agy.json: last_host == host_pid AND host_pid in stale_hosts.
            runner.STORE.agy[sid] = {"last_host": 909, "stale_hosts": [909]}
            self.assertFalse(runner.STORE.agy_host_is_stale(sid, acp))
            # Explicit mark_agy_host_stale clears matching last_host so the host is truly stale.
            runner.STORE.mark_agy_host_stale(sid, 909)
            self.assertNotIn("last_host", runner.STORE.agy[sid])
            self.assertIn(909, runner.STORE.agy[sid]["stale_hosts"])
            self.assertTrue(runner.STORE.agy_host_is_stale(sid, acp))
            # Even after runner restart (in-memory stale_sessions cleared), remains stale because last_host was cleared.
            acp.stale_sessions.clear()
            self.assertTrue(runner.STORE.agy_host_is_stale(sid, acp))

    def test_switching_account_while_a_background_task_holds_the_prompt_is_busy_not_failed(self):
        # A background task keeps agy's session/prompt open (inflight) after the visible reply ended: the switch must
        # wait, and say so with Busy (503) so the board backs off and resends instead of failing or spinning.
        sid = "44444444-4444-4444-4444-444444444444"
        accts_file = os.path.join(self.tmp.name, "agy-accounts.json")
        with open(accts_file, "w") as f:
            json.dump([{"id": "antigravity", "name": "Agy 1"},
                       {"id": "antigravity-2", "name": "Agy 2", "home": os.path.join(self.tmp.name, "shim2")}], f)
        s = runner.Session(sid, "cli")
        s.cwd = os.path.realpath(self.tmp.name)
        s.inflight = 1
        with mock.patch.object(runner.agyaccount, "ACCOUNTS_FILE", accts_file), \
             mock.patch.object(runner, "AGY_SESSIONS", os.path.join(self.tmp.name, "agy.json")):
            runner.STORE.sessions[sid] = s
            self.addCleanup(lambda: runner.STORE.sessions.pop(sid, None))
            self.addCleanup(lambda: runner.STORE.agy.pop(sid, None))
            with self.assertRaises(runner.Busy):
                runner.STORE.switch_agy_account(s, "antigravity-2")
            self.assertEqual(runner.STORE.agy_account_of(sid), "antigravity")
            s.inflight = 0
            self.assertTrue(runner.STORE.switch_agy_account(s, "antigravity-2"))

    class _CronAcp:
        """An agy process as an account switch sees it."""
        def __init__(self, account, cwd, started):
            self.account, self.cwd, self.started = account, cwd, started
            self.host_pid, self.pid, self.stopped, self.generation = 4242, 4243, False, 1
            self.lock = threading.Lock()
            self.ready = threading.Event()
            self.ready.set()
            self.touched_sessions, self.stale_sessions, self.adopted = set(), set(), {}
            self.restarts, self.calls = 0, []

        def call(self, method, params, timeout=10):
            self.calls.append(method)
            return {}

        def restart(self):
            self.restarts += 1

    def test_switching_account_moves_an_idle_conversation(self):
        sid = "77777777-7777-7777-7777-777777777777"
        cwd = os.path.realpath(self.tmp.name)
        accts_file = os.path.join(self.tmp.name, "agy-accounts.json")
        with open(accts_file, "w") as f:
            json.dump([{"id": "antigravity", "name": "Agy 1"},
                       {"id": "antigravity-2", "name": "Agy 2", "home": os.path.join(self.tmp.name, "shim2")}], f)
        old = self._CronAcp("antigravity", cwd, started=runner.now() - 600)
        s = runner.Session(sid, "cli")
        s.cwd = cwd
        s.loaded_in = ("antigravity", cwd)
        with mock.patch.object(runner.agyaccount, "ACCOUNTS_FILE", accts_file), \
             mock.patch.object(runner, "AGY_SESSIONS", os.path.join(self.tmp.name, "agy.json")), \
             mock.patch.dict(runner.ACP.by_folder, {("antigravity", cwd): old}, clear=False):
            runner.STORE.sessions[sid] = s
            self.addCleanup(lambda: runner.STORE.sessions.pop(sid, None))
            self.addCleanup(lambda: runner.STORE.agy.pop(sid, None))
            self.assertTrue(runner.STORE.switch_agy_account(s, "antigravity-2"))
        self.assertEqual(runner.STORE.agy_account_of(sid), "antigravity-2")

    def test_stale_agy_host_fails_closed_when_sibling_turn_busy(self):
        sid = "33333333-3333-3333-3333-333333333333"
        cwd = os.path.realpath(self.tmp.name)

        class BusyAcp:
            account = "antigravity"
            host_pid = 303
            generation = 1
            _adopted = False
            started = 1.0
            def __init__(self):
                self.cwd = cwd
                self.ready = threading.Event()
                self.ready.set()
                self.lock = threading.Lock()
                self.adopted = {}
                self.touched_sessions = set()
                self.stale_sessions = {sid}
                self.restarts = 0
            def restart(self):
                self.restarts += 1

        s = runner.Session(sid, "cli")
        s.cwd = cwd
        acp = BusyAcp()
        with mock.patch.object(runner.STORE, "_acp_other_in_turn", return_value=True), \
             mock.patch.object(runner.time, "monotonic", side_effect=[0.0, 61.0]):
            with self.assertRaises(runner.Busy):
                runner.STORE._ensure_fresh_agy_host(s, acp)
            self.assertEqual(acp.restarts, 0)

    def test_stale_agy_host_rotates_busy_shared_host_without_disrupting_sibling_turn(self):
        bigrepo_sid = "33333333-aaaa-4444-4444-444444444441"
        busy_sid = "33333333-bbbb-4444-4444-444444444442"
        idle_sid = "33333333-cccc-4444-4444-444444444443"
        cwd = os.path.realpath(self.tmp.name)
        k = ("antigravity", cwd)

        class FakePooledAcp:
            kind = "agy"
            def __init__(self, on_notify=None, on_request=None, cwd=cwd, account="antigravity",
                         adopted=False, socket_path=None, draining=False, host_pid=501):
                self.cwd = cwd
                self.account = account
                self.host_pid = host_pid
                self.pid = host_pid + 1
                self.generation = 1
                self.stopped = False
                self._adopted = bool(adopted)
                self._knows_touched = True
                self.started = runner.now()
                self.used = runner.now()
                self.socket_path = socket_path or runner.acp_socket(cwd, account)
                self.draining = bool(draining)
                self.ready = threading.Event()
                self.ready.set()
                self.lock = threading.Lock()
                self.adopted = {}
                self.active_prompts = {}
                self.touched_sessions = set()
                self.stale_sessions = set()
                self.restarts = 0
                self.stop_calls = 0

            def alive(self):
                return not self.stopped

            def _host_alive(self):
                return not self.stopped

            def start(self):
                self.ready.set()

            def restart(self):
                self.restarts += 1

            def stop(self):
                self.stopped = True
                self.stop_calls += 1

        old_acp = FakePooledAcp(host_pid=501)
        old_acp.stale_sessions.add(bigrepo_sid)
        old_acp.adopted[idle_sid] = {}
        old_acp.adopted[busy_sid] = {}

        created = []
        def make_new_acp(on_notify, on_request, cwd=None, account=None, adopted=False, socket_path=None, draining=False):
            h = FakePooledAcp(on_notify, on_request, cwd=cwd, account=account, adopted=adopted,
                              socket_path=socket_path, draining=draining, host_pid=601 + len(created))
            created.append(h)
            return h

        s_bigrepo = runner.Session(bigrepo_sid, "cli")
        s_bigrepo.cwd = cwd
        s_busy = runner.Session(busy_sid, "cli")
        s_busy.cwd = cwd
        s_busy.turn = True
        s_busy.loaded_in = k
        s_idle = runner.Session(idle_sid, "cli")
        s_idle.cwd = cwd
        s_idle.loaded_in = k

        orig_draining = list(runner.ACP.draining)
        orig_pinned = dict(runner.ACP.pinned)
        def restore_pool():
            runner.ACP.draining[:] = orig_draining
            runner.ACP.pinned.clear()
            runner.ACP.pinned.update(orig_pinned)
        self.addCleanup(restore_pool)
        for sid in (bigrepo_sid, busy_sid, idle_sid):
            self.addCleanup(lambda sid=sid: runner.STORE.sessions.pop(sid, None))

        runner.STORE.sessions[bigrepo_sid] = s_bigrepo
        runner.STORE.sessions[busy_sid] = s_busy
        runner.STORE.sessions[idle_sid] = s_idle

        with mock.patch.dict(runner.ACP.by_folder, {k: old_acp}, clear=False), \
             mock.patch.object(runner, "Acp", side_effect=make_new_acp), \
             mock.patch.object(runner.ACP, "STALE_HOST_WAIT", 0.0):
            new_acp = runner.STORE._ensure_fresh_agy_host(s_bigrepo, old_acp)
            self.assertEqual(len(created), 1)
            self.assertIs(new_acp, created[0])
            self.assertIs(runner.ACP.by_folder[k], new_acp)
            self.assertNotEqual(new_acp.socket_path, old_acp.socket_path)
            self.assertEqual(old_acp.restarts, 0)
            self.assertTrue(old_acp.draining)
            self.assertIn(old_acp, runner.ACP.draining)
            # Busy sibling remains pinned to old_acp; idle sibling cleared to reload on new_acp.
            self.assertIs(s_busy._host_acp(), old_acp)
            self.assertIs(runner.ACP.for_session(busy_sid), old_acp)
            self.assertIs(s_bigrepo._host_acp(), new_acp)
            self.assertIsNone(s_idle.loaded_in)
            self.assertNotIn(idle_sid, old_acp.adopted)
            self.assertIn(busy_sid, old_acp.adopted)
            # A second concurrent rotation attempt against old_acp reuses new_acp (no extra spawn).
            reused = runner.ACP.rotate_busy_host(k, old_acp, {busy_sid})
            self.assertIs(reused, new_acp)
            self.assertEqual(len(created), 1)
            # While sibling is still in turn, drain() keeps old_acp alive.
            self.assertEqual(runner.ACP.drain(), 0)
            self.assertFalse(old_acp.stopped)
            # Exiting draining host only resets pinned sibling, never clobbering s_bigrepo on new_acp.
            s_bigrepo.loaded_in = k
            s_bigrepo.turn = True
            # Once sibling finishes turn, drain() unpins and stops old_acp cleanly.
            s_busy.turn = False
            self.assertEqual(runner.ACP.drain(), 1)
            self.assertTrue(old_acp.stopped)
            self.assertNotIn(old_acp, runner.ACP.draining)
            self.assertNotIn(busy_sid, runner.ACP.pinned)
            self.assertIsNone(s_busy.loaded_in)
            self.assertIs(s_busy._host_acp(), new_acp)
            # on_acp_exit(old_acp) must not clobber s_bigrepo on new_acp.
            runner.STORE.on_acp_exit(old_acp)
            self.assertEqual(s_bigrepo.loaded_in, k)
            self.assertTrue(s_bigrepo.turn)

    def test_idle_reap_and_host_replacement_invalidate_loaded_state(self):
        # Reproduces P0: _reap() / stop_if_idle() deletes ACP.by_folder[k] BEFORE calling a.stop().
        # Previously on_acp_exit(a) saw `ACP.by_folder.get(k) is not a` (None != a) and skipped clearing
        # s.loaded_in, leaving the session permanently stuck with `Session not found` on wake.
        wt_dir = os.path.join(self.tmp.name, "worktrees", "liaison", "bigrepo")
        os.makedirs(wt_dir, exist_ok=True)
        cwd = os.path.realpath(wt_dir)
        k = ("antigravity", cwd)
        sid = "00aebe3f-1111-4444-8888-000000000001"
        sid_new = "00aebe3f-2222-4444-8888-000000000002"

        class DummyAcp:
            kind = "agy"
            account = "antigravity"
            def __init__(self, gen=1, host_pid=901):
                self.cwd = cwd
                self.generation = gen
                self.host_pid = host_pid
                self.started = 1.0
                self.stopped = False
                self.draining = False
                self.lock = threading.Lock()
                self.adopted = {}
            def _host_alive(self):
                return not self.stopped
            def alive(self):
                return not self.stopped
            def active_prompt_since(self, sid):
                return None
            def stop(self):
                self.stopped = True

        s = runner.Session(sid, "cli")
        s.cwd = cwd
        s2 = runner.Session(sid_new, "cli")
        s2.cwd = cwd
        runner.STORE.sessions[sid] = s
        runner.STORE.sessions[sid_new] = s2
        self.addCleanup(lambda: runner.STORE.sessions.pop(sid, None))
        self.addCleanup(lambda: runner.STORE.sessions.pop(sid_new, None))

        # 1) Removing primary host from by_folder (as _reap does) and running on_acp_exit clears loaded_in.
        old_acp = DummyAcp(gen=1, host_pid=901)
        with mock.patch.dict(runner.ACP.by_folder, {k: old_acp}, clear=False):
            s.loaded = True
            s.bind_loaded_host(old_acp)
            self.assertTrue(s.loaded)
            self.assertIs(s.loaded_host, old_acp)
            del runner.ACP.by_folder[k]
            # Even before on_acp_exit runs, bound host removal invalidates s.loaded immediately.
            self.assertFalse(s.loaded)
            runner.STORE.on_acp_exit(old_acp)
            self.assertIsNone(s.loaded_in)
            self.assertIsNone(s.loaded_host)

        # 2) Same even if s.loaded_host was not bound (e.g. legacy/test state): on_acp_exit when cur is None clears loaded_in.
        old_acp2 = DummyAcp(gen=1, host_pid=902)
        with mock.patch.dict(runner.ACP.by_folder, {}, clear=False):
            runner.ACP.by_folder.pop(k, None)
            s.loaded_in = k
            s.loaded_host = None
            runner.STORE.on_acp_exit(old_acp2)
            self.assertIsNone(s.loaded_in)
            self.assertFalse(s.loaded)

        # 3) Race: new_acp already took ACP.by_folder[k] before old_acp's on_acp_exit runs.
        #    s (bound to old_acp) is invalidated, while s2 (already loaded on new_acp) is untouched.
        old_acp3 = DummyAcp(gen=1, host_pid=903)
        new_acp = DummyAcp(gen=1, host_pid=904)
        with mock.patch.dict(runner.ACP.by_folder, {k: old_acp3}, clear=False):
            s.loaded = True
            s.bind_loaded_host(old_acp3)
            runner.ACP.by_folder[k] = new_acp
            self.assertFalse(s.loaded)  # immediately sees host changed
            s2.loaded = True
            s2.bind_loaded_host(new_acp)
            s2.turn = True
            self.assertTrue(s2.loaded)
            runner.STORE.on_acp_exit(old_acp3)
            self.assertIsNone(s.loaded_in)
            self.assertTrue(s2.loaded)
            self.assertEqual(s2.loaded_in, k)
            self.assertTrue(s2.turn)

        # 4) In-place restart incrementing generation immediately invalidates s.loaded.
        gen_acp = DummyAcp(gen=1, host_pid=905)
        with mock.patch.dict(runner.ACP.by_folder, {k: gen_acp}, clear=False):
            s.loaded = True
            s.bind_loaded_host(gen_acp)
            self.assertTrue(s.loaded)
            gen_acp.generation = 2
            self.assertFalse(s.loaded)

    def test_stale_agy_host_rotation_respects_draining_cap(self):
        sid = "33333333-dddd-4444-4444-444444444444"
        cwd = os.path.realpath(self.tmp.name)
        k = ("antigravity", cwd)

        class DummyHost:
            account = "antigravity"
            host_pid = 701
            generation = 1
            stopped = False
            draining = False
            _adopted = False
            started = 1.0
            def __init__(self, pid=701):
                self.cwd = cwd
                self.host_pid = pid
                self.ready = threading.Event()
                self.ready.set()
                self.lock = threading.Lock()
                self.adopted = {}
                self.active_prompts = {}
                self.touched_sessions = set()
                self.stale_sessions = {sid}
            def _host_alive(self):
                return not self.stopped

        primary = DummyHost(701)
        existing_draining = [DummyHost(710 + i) for i in range(runner.ACP.MAX_DRAINING_PER_KEY)]
        s = runner.Session(sid, "cli")
        s.cwd = cwd
        orig_draining = list(runner.ACP.draining)
        self.addCleanup(lambda: runner.ACP.draining.__setitem__(slice(None), orig_draining))
        runner.ACP.draining[:] = existing_draining
        with mock.patch.dict(runner.ACP.by_folder, {k: primary}, clear=False), \
             mock.patch.object(runner.STORE, "_acp_other_in_turn", return_value=True), \
             mock.patch.object(runner.ACP, "STALE_HOST_WAIT", 0.0):
            with self.assertRaises(runner.Busy):
                runner.STORE._ensure_fresh_agy_host(s, primary)

    def test_adopt_primary_and_draining_rotated_sockets(self):
        cwd = os.path.realpath(self.tmp.name)
        sock_dir = os.path.join(self.tmp.name, "acp_socks")
        os.makedirs(sock_dir, exist_ok=True)
        with mock.patch.object(runner, "ACP_SOCKETS", sock_dir):
            old_sock = runner.acp_socket(cwd, "antigravity")
            new_sock = runner.acp_socket_fresh(cwd, "antigravity")
            self.assertEqual(runner._match_acp_socket(old_sock, cwd), "antigravity")
            self.assertEqual(runner._match_acp_socket(new_sock, cwd), "antigravity")
            for p in (old_sock, new_sock):
                with open(p, "w") as f:
                    f.write("")

            hellos = {
                old_sock: {"agyhost": {"cwd": cwd, "started": 100.0, "sessions": {"s-busy": {}, "s-moved": {}}, "active_prompts": {"s-busy": 99.0}}},
                new_sock: {"agyhost": {"cwd": cwd, "started": 200.0, "sessions": {"s-moved": {}}, "active_prompts": {}}},
            }

            class FakeSock:
                def __init__(self, payload):
                    self.payload = payload
                def settimeout(self, _):
                    pass
                def makefile(self, _mode):
                    import io
                    return io.BytesIO((json.dumps(self.payload) + "\n").encode())
                def close(self):
                    pass

            pool = runner.AcpPool(lambda *a: None, lambda *a: None)
            with mock.patch.object(runner, "acp_connect", side_effect=lambda p: FakeSock(hellos[p])), \
                 mock.patch.object(runner.Acp, "start", return_value=None):
                pool.adopt()
            k = ("antigravity", cwd)
            self.assertIn(k, pool.by_folder)
            self.assertEqual(pool.by_folder[k].socket_path, new_sock)
            self.assertEqual(len(pool.draining), 1)
            self.assertEqual(pool.draining[0].socket_path, old_sock)
            self.assertTrue(pool.draining[0].draining)
            self.assertIs(pool.pinned.get("s-busy"), pool.draining[0])
            self.assertNotIn("s-moved", pool.pinned)

    def test_restore_from_r2_skips_own_live_agy_host_and_scopes_invalidation(self):
        import sqlite3
        sid = "33333333-eeee-4444-4444-444444444445"
        cwd = os.path.realpath(self.tmp.name)
        wt_cwd = os.path.join(cwd, "other-wt")
        os.makedirs(wt_cwd, exist_ok=True)
        cli_root = os.path.join(self.tmp.name, "cli_root")
        os.makedirs(os.path.join(cli_root, "conversations"), exist_ok=True)
        db_path = os.path.join(cli_root, "conversations", sid + ".db")
        con = sqlite3.connect(db_path)
        con.execute("CREATE TABLE steps (id INTEGER PRIMARY KEY)")
        con.executemany("INSERT INTO steps VALUES (?)", [(1,), (2,), (3,)])
        con.commit()
        con.close()

        class LiveHost:
            def __init__(self, cwd, host_pid, started):
                self.cwd = cwd
                self.account = "antigravity"
                self.host_pid = host_pid
                self.pid = host_pid + 1
                self.started = started
                self.stopped = False
                self._adopted = False
                self._knows_touched = True
                self.ready = threading.Event()
                self.ready.set()
                self.lock = threading.Lock()
                self.adopted = {}
                self.touched_sessions = set()
                self.stale_sessions = set()
            def alive(self):
                return not self.stopped
            def _host_alive(self):
                return not self.stopped

        host_own = LiveHost(cwd, 801, 1000.5)
        host_own.touched_sessions.add(sid)
        host_wt = LiveHost(wt_cwd, 802, 1001.0)

        s = runner.Session(sid, "cli")
        s.cwd = cwd
        agy_file = os.path.join(self.tmp.name, "agy_restore.json")
        with mock.patch.dict(runner.DIRS, {"cli": cli_root}), \
             mock.patch.object(runner, "AGY_SESSIONS", agy_file), \
             mock.patch.object(runner.ACP, "procs", return_value=[host_own, host_wt]):
            runner.STORE.sessions[sid] = s
            self.addCleanup(lambda: runner.STORE.sessions.pop(sid, None))
            self.addCleanup(lambda: runner.STORE.agy.pop(sid, None))
            runner.STORE.record_agy_host(sid, host_own)
            blob = runner.STORE.export_conversation(s)
            # Case A: restore=True of own live host's snapshot skips unpack and does NOT mark host_own stale.
            with mock.patch.object(runner.moving, "unpack_agy", wraps=runner.moving.unpack_agy) as spy_unpack:
                runner.STORE.import_conversation(sid, blob, restore=True)
                self.assertEqual(spy_unpack.call_count, 0)
            self.assertFalse(runner.STORE.agy_host_is_stale(sid, host_own))
            self.assertFalse(runner.STORE.agy_host_is_stale(sid, host_wt))
            # Case B: restore=True from a different host (e.g. fallback container) unpacks and invalidates ONLY host_own, not host_wt.
            foreign_blob = runner.moving.pack_agy(
                cli_root, sid,
                {"session_id": sid, "cwd": cwd, "account": "antigravity", "host_pid": 9999, "host_started": 2000.0, "db_steps": 4},
            )
            with mock.patch.object(runner.moving, "unpack_agy", wraps=runner.moving.unpack_agy) as spy_unpack:
                runner.STORE.import_conversation(sid, foreign_blob, restore=True)
                self.assertEqual(spy_unpack.call_count, 1)
            self.assertTrue(runner.STORE.agy_host_is_stale(sid, host_own))
            self.assertFalse(runner.STORE.agy_host_is_stale(sid, host_wt))
            self.assertNotIn(host_wt.host_pid, (runner.STORE.agy.get(sid) or {}).get("stale_hosts") or ())

    def test_local_file_directory_chunks_and_archives(self):
        import zipfile
        base = os.path.join(self.tmp.name, "fv_test")
        sub = os.path.join(base, "sub")
        os.makedirs(sub, exist_ok=True)
        # Directory listing returns folders first, then files sorted by name.
        big_path = os.path.join(base, "big.log")
        lines = ["line-%05d %s\n" % (i, "x" * 60) for i in range(1, 301)]
        with open(big_path, "w", encoding="utf-8") as f:
            f.writelines(lines)
        listing = runner.local_file(base)
        self.assertTrue(listing["is_dir"])
        self.assertEqual([e["name"] for e in listing["entries"]], ["sub", "big.log"])
        self.assertTrue(listing["entries"][0]["is_dir"])

        # Chunked reading + tail reading preserves whole lines and 1-based line_start.
        first = runner.local_file(big_path, offset=0, limit=4096)
        self.assertTrue(first["has_more"])
        self.assertFalse(first["has_prev"])
        self.assertEqual(first["line_start"], 1)
        nxt = runner.local_file(big_path, offset=first["next_offset"], limit=4096)
        self.assertTrue(nxt["has_prev"])
        self.assertGreater(nxt["line_start"], 1)
        tail = runner.local_file(big_path, limit=4096, tail=True)
        self.assertTrue(tail["has_prev"])
        self.assertFalse(tail["has_more"])
        self.assertIn("line-00300", tail["text"])

        # Zip archive listing and single-member extraction.
        zpath = os.path.join(base, "bundle.zip")
        with zipfile.ZipFile(zpath, "w") as zf:
            zf.writestr("notes/readme.md", "# Inside Zip\nHello")
            zf.writestr("data.csv", "a,b\n1,2\n")
        arch = runner.archive_info(zpath)
        self.assertTrue(arch["archive"])
        self.assertEqual([e["path"] for e in arch["entries"]], ["data.csv", "notes/readme.md"])
        member = runner.archive_info(zpath, member="notes/readme.md")
        self.assertEqual(member["text"], "# Inside Zip\nHello")
        self.assertFalse(member["binary"])
        with self.assertRaises(ValueError):
            runner.archive_info(zpath, member="../escape.txt")

    def test_activity_48h_and_perf(self):
        now = runner.time.time()
        # Two nearby working bursts (merged within 90s) + one older turn inside 48h + one outside 48h.
        items = [
            {"id": "s1", "kind": "user", "ts": now - 60 * 3600, "text": "too old"},
            {"id": "s2", "kind": "agent", "ts": now - 60 * 3600 + 20, "text": "old reply"},
            {"id": "s10", "kind": "user", "ts": now - 7200, "text": "inspect telemetry"},
            {"id": "s11", "kind": "thought", "ts": now - 7195, "text": "checking fields"},
            {"id": "s12", "kind": "tool", "ts": now - 7190, "tool": {"name": "read_file", "act": ["Reading", "Read"], "detail": "runner.py", "secs": 4.2}},
            {"id": "s13", "kind": "agent", "ts": now - 7170, "text": "done checking"},
            {"id": "s20", "kind": "inbox", "ts": now - 120, "sender": "lead", "channel": "agent-details", "seq": 5, "title": "ship inspector"},
            {"id": "s21", "kind": "tool", "ts": now - 110, "tool": {"name": "edit_file", "act": ["Editing", "Edited"], "detail": "InfoView.swift", "secs": 2.5}},
            {"id": "s22", "kind": "agent", "ts": now - 95, "text": "updated"},
            {"id": "s30", "kind": "user", "ts": now - 50, "text": "follow up"},
            {"id": "s31", "kind": "agent", "ts": now - 30, "text": "merged into recent block"},
        ]
        act = runner.activity_48h(
            items,
            now_ts=now,
            compactions=[now - 60 * 3600, now - 3600, now - 3590, now - 300],
        )
        self.assertEqual(len(act["intervals"]), 2)
        self.assertGreater(act["workingSeconds"], 60.0)
        # Outside-48h timestamp dropped and duplicates within 60s collapsed.
        self.assertEqual(len(act["compactions"]), 2)
        self.assertAlmostEqual(act["compactions"][0], round(now - 3600, 1), places=1)
        self.assertAlmostEqual(act["compactions"][1], round(now - 300, 1), places=1)

        perf = runner.perf_summary([
            {"input": 2000, "cached": 98000, "output": 1000, "ttft": 2.0, "streaming": 10.0},
            {"input": 4000, "cached": 96000, "output": 1500, "ttft": 4.0, "streaming": 10.0},
        ])
        self.assertEqual(perf["sampleCalls"], 2)
        self.assertEqual(perf["decode"], 125)
        self.assertEqual(perf["prefill"], 1000)
        self.assertEqual(perf["avgInput"], 100000)
        self.assertEqual(perf["ttftAvg"], 3.0)

        s = runner.Session("ins-test-1", "cli")
        s.db_items = items
        s.steps = {5: ((runner.STEP_TYPE_CHECKPOINT, 3, 0), [{"id": "s5", "kind": "thought", "ts": now - 1800}])}
        s.step_times = {5: now - 1800}
        fake_calls = [
            {"stepIndices": [11], "chatModel": {"modelDisplayName": "Gemini 4 Neon", "timeToFirstToken": "2.0s", "streamingDuration": "5.0s",
                                                "usage": {"inputTokens": "2000", "cacheReadTokens": "48000", "outputTokens": "500", "thinkingOutputTokens": "200"}}},
            {"stepIndices": [21], "chatModel": {"modelDisplayName": "Gemini 4 Neon", "timeToFirstToken": "3.0s", "streamingDuration": "4.0s",
                                                "usage": {"inputTokens": "3000", "cacheReadTokens": "52000", "outputTokens": "600", "thinkingOutputTokens": "100"}}},
        ]
        with mock.patch.object(s, "read_db", return_value=None), \
             mock.patch.object(runner, "_agy_generator_metadata", return_value=fake_calls), \
             mock.patch.object(runner, "_agy_trajectory_steps", return_value=[]):
            info = runner.session_info(s)
        self.assertIn("activity48h", info)
        self.assertEqual(len(info["activity48h"]["compactions"]), 1)
        self.assertEqual(info["perf"]["sampleCalls"], 2)

    def test_agy_sqlite_gen_metadata_and_steps_power_session_info_and_turn_stats(self):
        # Regression: agy 1.6.0 requires CSRF tokens on its loopback Connect RPC, so session_info,
        # _agy_context_usage, and turn_stats must decode gen_metadata and steps directly from SQLite.
        def vi(n):
            out = bytearray()
            while True:
                b = n & 0x7F
                n >>= 7
                if n:
                    out.append(b | 0x80)
                else:
                    out.append(b)
                    return bytes(out)

        def f_int(no, val):
            return vi((no << 3) | 0) + vi(val)

        def f_bytes(no, raw):
            return vi((no << 3) | 2) + vi(len(raw)) + raw

        def f_str(no, text):
            return f_bytes(no, text.encode("utf-8"))

        def pb_dur(secs, nanos=0):
            return f_int(1, secs) + (f_int(2, nanos) if nanos else b"")

        def pb_ts(secs, nanos=0):
            return f_int(1, secs) + (f_int(2, nanos) if nanos else b"")

        usage_pb = f_int(2, 4000) + f_int(3, 600) + f_int(5, 36000) + f_int(9, 200) + f_int(10, 400)
        child_user = f_str(1, "0: USER_INPUT") + f_int(3, 1000)
        child_reply = f_str(1, "1: PLANNER_RESPONSE") + f_int(3, 9000)
        grp_sys = f_str(1, "System Prompt") + f_int(2, 1) + f_int(4, 30000)
        grp_chat = f_str(1, "Chat Messages") + f_int(2, 7) + f_int(4, 10000) + f_bytes(5, child_user) + f_bytes(5, child_reply)
        cw_pb = f_int(1, 40000) + f_bytes(3, f_bytes(1, grp_sys) + f_bytes(1, grp_chat) + f_int(2, 40000)) + f_int(4, 512000)
        cm_pb = (
            f_bytes(9, f_bytes(10, cw_pb))
            + f_bytes(11, pb_dur(2, 500_000_000))
            + f_bytes(12, pb_dur(4, 0))
            + f_bytes(17, f_bytes(2, usage_pb))
            + f_str(19, "gemini-4-neon")
            + f_str(21, "Gemini 4 Neon (High)")
        )
        gen_row = f_bytes(1, cm_pb) + f_bytes(2, vi(1))

        t0 = 1797500000
        md_user = f_bytes(1, pb_ts(t0)) + f_str(12, "run-1")
        md_reply = (f_bytes(1, pb_ts(t0 + 1)) + f_int(3, 2) + f_bytes(6, pb_ts(t0 + 3, 500_000_000))
                    + f_bytes(7, pb_ts(t0 + 7, 500_000_000)) + f_bytes(8, pb_ts(t0 + 7, 500_000_000))
                    + f_str(12, "run-1"))
        payload_reply = f_bytes(20, f_bytes(11, pb_dur(4, 0)))

        conv_dir = os.path.join(self.tmp.name, "agy-data", "conversations")
        os.makedirs(conv_dir, exist_ok=True)
        sid = "11111111-2222-3333-4444-555555555555"
        db_path = os.path.join(conv_dir, sid + ".db")
        with sqlite3.connect(db_path) as con:
            con.execute("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)")
            con.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)")
            con.execute("INSERT INTO gen_metadata VALUES (0, ?)", (gen_row,))
            con.execute("INSERT INTO steps VALUES (0, 14, 3, ?, NULL)", (md_user,))
            con.execute("INSERT INTO steps VALUES (1, 15, 3, ?, ?)", (md_reply, payload_reply))

        s = runner.Session(sid, "cli")
        with mock.patch.dict(runner.DIRS, {"cli": os.path.join(self.tmp.name, "agy-data")}), \
             mock.patch.object(s, "read_db", return_value=None):
            self.assertEqual(runner._agy_context_usage(s), (40000, 512000))
            info = runner.session_info(s)
            self.assertEqual(info["calls"], 1)
            self.assertEqual(info["model_name"], "Gemini 4 Neon (High)")
            self.assertEqual(info["tokens"], {"input": 4000, "cached": 36000, "output": 400, "thinking": 200})
            self.assertIsNotNone(info["cost"])
            self.assertFalse(info["cost"]["estimated"])
            self.assertGreater(info["cost"]["total"], 0)
            self.assertEqual((info["context"]["used"], info["context"]["max"]), (40000, 512000))
            self.assertEqual(info["time"]["runs"], 1)
            self.assertAlmostEqual(info["perf"]["ttftP50"], 2.5, places=2)
            ts = runner.turn_stats(s, 0)
            self.assertEqual(ts["step"], 0)
            self.assertEqual(len(ts["calls"]), 1)
            self.assertAlmostEqual(ts["phases"]["preparing"], 1.0, places=2)
            self.assertAlmostEqual(ts["phases"]["firstToken"], 2.5, places=2)

    def test_board_worker_account_switch_does_not_oscillate_or_restart_coordinator_host(self):
        # Regression for @wiki-editor-fix account-switch loop: a board worker on antigravity-2
        # under an antigravity coordinator (and vice versa) must resolve its own account rather
        # than walking up to its coordinator, so switch_agy_account settles cleanly with zero loop.
        coord_id = "aaaaaaaa-1111-1111-1111-111111111111"
        worker_id = "bbbbbbbb-2222-2222-2222-222222222222"
        native_id = "cccccccc-3333-3333-3333-333333333333"
        accts_file = os.path.join(self.tmp.name, "agy-accounts.json")
        with open(accts_file, "w") as f:
            json.dump([
                {"id": "antigravity", "name": "Agy 1"},
                {"id": "antigravity-2", "name": "Agy 2", "home": os.path.join(self.tmp.name, "shim2")},
            ], f)
        cwd = os.path.realpath(self.tmp.name)
        coord = runner.Session(coord_id, "cli")
        coord.cwd = cwd
        worker = runner.Session(worker_id, "cli")
        worker.cwd = cwd
        native = runner.Session(native_id, "cli")
        native.cwd = cwd
        native.meta["parent"] = coord_id

        acp1 = self._CronAcp("antigravity", cwd, started=runner.now() - 600)
        acp2 = self._CronAcp("antigravity-2", cwd, started=runner.now() - 600)
        acp2.host_pid = 5252
        agy_file = os.path.join(self.tmp.name, "agy.json")
        with mock.patch.object(runner.agyaccount, "ACCOUNTS_FILE", accts_file), \
             mock.patch.object(runner, "AGY_SESSIONS", agy_file), \
             mock.patch.dict(runner.ACP.by_folder, {("antigravity", cwd): acp1, ("antigravity-2", cwd): acp2}, clear=False):
            runner.STORE.sessions[coord_id] = coord
            runner.STORE.sessions[worker_id] = worker
            runner.STORE.sessions[native_id] = native
            runner.STORE.board[coord_id] = "agentix-lead"
            runner.STORE.board[worker_id] = "wiki-editor-fix"
            self.addCleanup(lambda: [
                runner.STORE.sessions.pop(k, None) for k in (coord_id, worker_id, native_id)
            ])
            self.addCleanup(lambda: [
                runner.STORE.board.pop(k, None) for k in (coord_id, worker_id)
            ])
            self.addCleanup(lambda: [
                runner.STORE.agy.pop(k, None) for k in (coord_id, worker_id, native_id)
            ])

            # Worker switches to antigravity-2 while coordinator stays on antigravity.
            self.assertTrue(runner.STORE.switch_agy_account(worker, "antigravity-2"))
            self.assertEqual(runner.STORE.agy_account_of(worker_id), "antigravity-2")
            self.assertEqual(runner.STORE.agy_account_of(coord_id), "antigravity")
            # Second call with same target is a clean no-op (no re-switch, no host restart).
            self.assertFalse(runner.STORE.switch_agy_account(worker, "antigravity-2"))
            self.assertEqual(acp1.restarts, 0)
            self.assertEqual(acp2.restarts, 0)

            # Reverse direction: coordinator moves to antigravity-2, worker moves back to antigravity.
            self.assertTrue(runner.STORE.switch_agy_account(coord, "antigravity-2"))
            self.assertEqual(runner.STORE.agy_account_of(coord_id), "antigravity-2")
            # Legacy non-board native subagent still follows coordinator's account.
            self.assertEqual(runner.STORE.agy_account_of(native_id), "antigravity-2")
            # Board worker switches cleanly to default antigravity and does NOT fall back to coordinator.
            self.assertTrue(runner.STORE.switch_agy_account(worker, "antigravity"))
            self.assertEqual(runner.STORE.agy_account_of(worker_id), "antigravity")
            self.assertFalse(runner.STORE.switch_agy_account(worker, "antigravity"))

            # Lazy set_model on unloaded cli worker switches account without loading/spawning a host.
            worker.loaded_in = None
            with mock.patch.object(runner.STORE, "ensure_loaded") as mock_load:
                runner.STORE.set_model(worker, "gemini-4-neon-low", engine="antigravity-2", lazy=True)
            mock_load.assert_not_called()
            self.assertEqual(runner.STORE.agy_account_of(worker_id), "antigravity-2")
            self.assertEqual(worker.pending_model, "gemini-4-neon-low")

    def test_agy_idle_auto_compact_triggers_once_silently_and_backs_off_on_loop(self):
        sid = "dddddddd-4444-4444-4444-444444444444"
        cwd = os.path.realpath(self.tmp.name)
        s = runner.Session(sid, "cli")
        s.cwd = cwd
        s.loaded_in = ("antigravity", cwd)
        s.user_steps = 2
        s.planner_done = 5
        s.steps = {
            1: ((14, 3, 1), [{"id": "s1", "kind": "user", "text": "hello", "ts": 100}]),
            5: ((15, 3, 1), [{"id": "s5a", "kind": "agent", "text": "reply", "ts": 105}]),
        }
        rpc_calls = []
        next_db_plan = []

        class FakeRpc:
            def call(self, method, params, timeout=None):
                rpc_calls.append((method, params))
                return {"stopReason": "end_turn"}

        def fake_load_db():
            return next_db_plan.pop(0) if next_db_plan else None

        def fake_apply_db(plan):
            if plan:
                s.steps.update(plan)
                s.user_steps += sum(1 for (meta, _) in plan.values() if meta and meta[0] == 14)

        runner.STORE.sessions[sid] = s
        runner.STORE.board[sid] = "watcher"
        self.addCleanup(lambda: runner.STORE.sessions.pop(sid, None))
        self.addCleanup(lambda: runner.STORE.board.pop(sid, None))
        self.addCleanup(lambda: runner.STORE.notify_state["sessions"].pop(sid, None))

        # Fixed 500k threshold & small-window runtime cap.
        self.assertEqual(runner.DEFAULT_COMPACT_AT, 500000)
        self.assertEqual(runner._cap_compact_threshold(500000, 512000), 500000)
        self.assertEqual(runner._cap_compact_threshold(500000, 200000), 160000)
        self.assertEqual(runner._cap_compact_threshold(500000, 1000000), 500000)

        with mock.patch.object(runner, "AUTO_COMPACT_SETTLE", 0), \
             mock.patch.object(runner, "AUTO_COMPACT_COOLDOWN", 1800.0), \
             mock.patch.object(runner, "AUTO_COMPACT_FAIL_COOLDOWN", 3600.0), \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()), \
             mock.patch.object(runner.STORE, "_save_board_sessions"), \
             mock.patch.object(runner.STORE, "_save_notify_state"), \
             mock.patch.object(s, "load_db", side_effect=fake_load_db), \
             mock.patch.object(s, "apply_db", side_effect=fake_apply_db):
            # 0. Fixed 500k threshold does not trigger at 450k.
            with mock.patch.object(runner, "_agy_context_usage", return_value=(450000, 512000)):
                self.assertFalse(runner.STORE._run_auto_compact(s, 500000))
            self.assertEqual(rpc_calls, [])

            # 1. Bug 1 regression: s.compacting MUST stay False while checking context usage so
            #    concurrent board sends are not rejected with Busy, and if a turn starts mid-check
            #    auto-compact aborts without locking or calling /compact.
            compacting_during_usage_check = []
            def usage_below_check(sess):
                compacting_during_usage_check.append(sess.compacting)
                return (450000, 512000)
            with mock.patch.object(runner, "_agy_context_usage", side_effect=usage_below_check):
                self.assertFalse(runner.STORE._run_auto_compact(s, 500000))
            self.assertEqual(compacting_during_usage_check, [False])
            self.assertFalse(s.compacting)
            self.assertEqual(rpc_calls, [])

            def usage_while_turn_starts(sess):
                compacting_during_usage_check.append(sess.compacting)
                sess.turn = True  # simulate board message arriving during usage RPC
                return (505000, 512000)
            with mock.patch.object(runner, "_agy_context_usage", side_effect=usage_while_turn_starts):
                self.assertFalse(runner.STORE._run_auto_compact(s, 500000))
            s.turn = False
            self.assertEqual(compacting_during_usage_check, [False, False])
            self.assertFalse(s.compacting)
            self.assertEqual(rpc_calls, [])

            # 2. Working session: never interrupts.
            s.turn = True
            with mock.patch.object(runner, "_agy_context_usage", return_value=(505000, 512000)):
                self.assertFalse(runner.STORE._run_auto_compact(s, 500000))
            s.turn = False
            self.assertEqual(rpc_calls, [])

            # 3. Bug 2 regression: agy /compact writes user step (14) + CHECKPOINT step (23, status 3),
            #    while GetCascadeTrajectoryGeneratorMetadata still reports pre-compact before == after.
            #    Runner must treat CHECKPOINT as effective (normal 1800s cooldown, NOT 3600s backoff).
            next_db_plan.append({
                6: ((14, 3, 2954), [{"id": "s6", "kind": "user", "text": "/compact", "ts": 110}]),
                7: ((23, 3, 112713), []),
            })
            before_mono = runner.time.monotonic()
            with mock.patch.object(runner, "_agy_context_usage", return_value=(505000, 512000)):
                self.assertTrue(runner.STORE._run_auto_compact(s, 500000))
            self.assertEqual(len(rpc_calls), 1)
            self.assertEqual(rpc_calls[0][0], "session/prompt")
            self.assertEqual(rpc_calls[0][1]["prompt"], [{"type": "text", "text": "/compact"}])
            self.assertFalse(s.compacting)
            cooldown_span = s._compact_cooldown_until - before_mono
            self.assertGreaterEqual(cooldown_span, 1700.0)
            self.assertLess(cooldown_span, 2000.0)
            # Compact steps are silent: latest notifiable step remains step 5.
            self.assertIn(6, s.compact_steps)
            self.assertIn(7, s.compact_steps)
            notifiable = runner.STORE._latest_notifiable_step(s)
            self.assertIsNotNone(notifiable)
            self.assertEqual(notifiable[0], 5)

            # 4. Immediate re-invocation blocked by cooldown & progress guard (anti-loop).
            with mock.patch.object(runner, "_agy_context_usage", return_value=(505000, 512000)):
                self.assertFalse(runner.STORE._run_auto_compact(s, 500000))
            self.assertEqual(len(rpc_calls), 1)

            # 5. Even after cooldown expires, without new turn progress it does NOT re-trigger.
            s._compact_cooldown_until = 0.0
            with mock.patch.object(runner, "_agy_context_usage", return_value=(505000, 512000)):
                self.assertFalse(runner.STORE._run_auto_compact(s, 500000))
            self.assertEqual(len(rpc_calls), 1)

            # 6. Small-window model (200k) caps fixed 500k threshold to int(200k * 0.8) = 160k,
            #    and newly CLEARED steps (status 5) also count as effective compaction.
            s.user_steps += 1
            s.planner_done = 9
            next_db_plan.append({
                1: ((14, 5, 1), [{"id": "s1", "kind": "user", "text": "hello", "ts": 100}]),
                8: ((14, 3, 2954), [{"id": "s8", "kind": "user", "text": "/compact", "ts": 120}]),
            })
            before_mono = runner.time.monotonic()
            with mock.patch.object(runner, "_agy_context_usage", return_value=(165000, 200000)):
                self.assertTrue(runner.STORE._run_auto_compact(s, 500000))
            self.assertEqual(len(rpc_calls), 2)
            cooldown_span = s._compact_cooldown_until - before_mono
            self.assertGreaterEqual(cooldown_span, 1700.0)
            self.assertLess(cooldown_span, 2000.0)

            # 7. When /compact writes neither CHECKPOINT nor CLEARED steps AND usage does not shrink,
            #    extended 3600s fail cooldown applies.
            s._compact_cooldown_until = 0.0
            s.user_steps += 1
            s.planner_done = 11
            next_db_plan.append({
                9: ((14, 3, 2954), [{"id": "s9", "kind": "user", "text": "/compact", "ts": 130}]),
            })
            before_mono = runner.time.monotonic()
            with mock.patch.object(runner, "_agy_context_usage", side_effect=[(520000, 1000000), (520000, 1000000)]):
                self.assertTrue(runner.STORE._run_auto_compact(s, 500000))
            self.assertEqual(len(rpc_calls), 3)
            self.assertGreaterEqual(s._compact_cooldown_until - before_mono, 3500.0)

            # 8. While compacting, board_state excludes session from working and board send raises Busy.
            s.compacting = True
            s.turn = True
            self.assertNotIn(sid, runner.STORE.board_state()["working"])
            with self.assertRaises(runner.Busy):
                runner.STORE.send(s, "board post", by="board")
            s.compacting = False
            s.turn = False


class AgyOfflineModelRecoveryTest(_SwarmdHTTPTestBase):
    def test_acp_connect_marks_started_offline_after_retries_and_clears_on_models(self):
        sock_a, sock_b = runner.socket.socketpair()
        self.addCleanup(sock_a.close)
        self.addCleanup(sock_b.close)
        sock_b.sendall(json.dumps({"agyhost": {"pid": 4242, "host": 4241}}).encode("utf-8") + b"\n")

        acp = runner.Acp(lambda *_: None, lambda *_: {}, cwd=runner.HOME)
        acp.offline_starts = runner.AGY_OFFLINE_RETRIES
        with mock.patch.object(runner, "acp_connect", return_value=sock_a), \
             mock.patch.object(runner, "agy_started_offline", return_value=True), \
             mock.patch.object(runner.time, "sleep"), \
             mock.patch.object(acp, "call", return_value={}):
            reader = acp._connect()
            sock_b.close()
            reader.join(2)
        self.assertTrue(acp.ready.is_set())
        self.assertTrue(acp.started_offline)
        self.assertEqual(acp.offline_starts, 0)

        # Once agy delivers availableModels, started_offline clears automatically.
        s = runner.Session("offline-clear-1", "cli")
        s.loaded_host = acp
        runner.STORE._models(s, {"models": {
            "availableModels": [{"modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)"}],
            "currentModelId": "gemini-4-neon-high",
        }})
        self.assertFalse(acp.started_offline)
        self.assertEqual(s.model, "gemini-4-neon-high")

    def test_new_session_offline_refuses_model_less_session_restarts_unshared_host_and_returns_503(self):
        class StubAcp:
            def __init__(self):
                self.started_offline = True
                self.host_pid = 9100
                self.generation = 4
                self.cwd = runner.HOME
                self.account = "antigravity"
                self.stopped = False
                self.lock = threading.Lock()
                self.touched_sessions = set()
                self.stale_sessions = set()
                self._knows_touched = True
                self.active_prompts = {}
                self.restarts = 0
                self.closed = []

            def restart(self):
                self.restarts += 1

            def call(self, method, params, timeout=None):
                if method == "session/close":
                    self.closed.append(params["sessionId"])
                return {}

        stub = StubAcp()
        calls = []

        def fake_acp_call(method, params, timeout=None, account=None):
            calls.append((method, params))
            if method == "session/new":
                return {"sessionId": "offline-new-1", "models": {"availableModels": []}}
            if method == "session/set_model":
                raise runner.AcpError("Unknown model ID: %s" % params["modelId"])
            return {}

        runner.ACP.call = fake_acp_call
        runner.STORE.default_model = "gemini-4-neon-high"
        with mock.patch.object(runner.ACP, "get", return_value=stub), \
             mock.patch.object(runner.STORE, "send") as mock_send:
            status, _, raw = self.request("POST", "/v1/sessions", body={
                "text": "do work",
                "cwd": runner.HOME,
                "model": "gemini-4-neon-high",
                "agent": "compact-threshold-fix",
            })
        self.assertEqual(status, 503)
        self.assertIn("offline", json.loads(raw)["error"].lower())
        mock_send.assert_not_called()
        self.assertEqual([m for m, _ in calls], ["session/new", "session/set_model"])
        self.assertEqual(stub.restarts, 1)
        self.assertNotIn("offline-new-1", runner.STORE.sessions)
        self.assertNotIn("offline-new-1", runner.STORE.board)
        self.assertNotIn("offline-new-1", runner.STORE.agy)

    def test_new_session_offline_on_shared_host_closes_session_without_restarting_host(self):
        class StubAcp:
            def __init__(self):
                self.started_offline = True
                self.host_pid = 9101
                self.generation = 4
                self.cwd = runner.HOME
                self.account = "antigravity"
                self.stopped = False
                self.lock = threading.Lock()
                self.touched_sessions = set()
                self.stale_sessions = set()
                self._knows_touched = True
                self.active_prompts = {}
                self.restarts = 0
                self.closed = []

            def restart(self):
                self.restarts += 1

            def call(self, method, params, timeout=None):
                if method == "session/close":
                    self.closed.append(params["sessionId"])
                return {}

        stub = StubAcp()
        sibling = runner.Session("sibling-alive", "cli")
        sibling.cwd = runner.HOME
        sibling.loaded = True
        sibling.loaded_host = stub
        sibling.loaded_gen = stub.generation
        runner.STORE.sessions["sibling-alive"] = sibling

        def fake_acp_call(method, params, timeout=None, account=None):
            if method == "session/new":
                return {"sessionId": "offline-shared-2", "models": {"availableModels": []}}
            if method == "session/set_model":
                raise runner.AcpError("Unknown model ID: gemini-4-neon-high")
            return {}

        runner.ACP.call = fake_acp_call
        with mock.patch.object(runner.ACP, "get", return_value=stub), \
             mock.patch.object(runner.STORE, "send") as mock_send:
            with self.assertRaises(runner.Busy):
                runner.STORE.new_session("hi", runner.HOME, model="gemini-4-neon-high")
        mock_send.assert_not_called()
        self.assertEqual(stub.restarts, 0)
        self.assertEqual(stub.closed, ["offline-shared-2"])
        self.assertNotIn("offline-shared-2", runner.STORE.sessions)
        self.assertIn("sibling-alive", runner.STORE.sessions)

    def test_new_session_offline_without_explicit_or_default_model_still_refuses(self):
        class StubAcp:
            started_offline = True
            host_pid = 9102
            generation = 4
            cwd = runner.HOME
            account = "antigravity"
            stopped = False
            active_prompts = {}

            def __init__(self):
                self.lock = threading.Lock()
                self.touched_sessions = set()
                self.stale_sessions = set()
                self._knows_touched = True
                self.restarts = 0

            def restart(self):
                self.restarts += 1

        stub = StubAcp()
        runner.ACP.call = lambda m, p, timeout=None, account=None: (
            {"sessionId": "offline-nomodel-3", "models": {"availableModels": []}} if m == "session/new" else {}
        )
        runner.STORE.default_model = None
        with mock.patch.object(runner.ACP, "get", return_value=stub), \
             mock.patch.object(runner.STORE, "send") as mock_send:
            with self.assertRaises(runner.Busy):
                runner.STORE.new_session("hi", runner.HOME, model=None)
        mock_send.assert_not_called()
        self.assertEqual(stub.restarts, 1)
        self.assertNotIn("offline-nomodel-3", runner.STORE.sessions)

    def test_pre_prompt_set_model_fails_fast_while_offline_and_self_heals_next_turn(self):
        class StubAcp:
            started_offline = True
            host_pid = 9200
            generation = 4
            cwd = runner.HOME
            account = "antigravity"
            stopped = False
            started = 0.0

            def alive(self):
                return True

            def active_prompt_since(self, sid):
                return None

        stub = StubAcp()
        sid = "heal-model-1"
        s = self._create_cli_session(sid, [])
        s.cwd = runner.HOME
        s.loaded_in = runner.AcpPool.key(stub.cwd, stub.account)
        s.loaded_host = stub
        s.loaded_gen = stub.generation
        s.model = None
        s.pending_model = "gemini-4-neon-high"
        runner.STORE.default_model = "gemini-4-neon-high"

        calls = []
        state = {"online": False}

        def fake_acp_call(method, params, timeout=None, account=None):
            calls.append((method, dict(params)))
            if method == "session/set_model":
                if not state["online"]:
                    raise runner.AcpError("Unknown model ID: %s" % params["modelId"])
                return {}
            if method == "session/prompt":
                return {"stopReason": "end_turn"}
            return {}

        class FakeRpc:
            def call(self, method, params, timeout=None):
                return fake_acp_call(method, params, timeout=timeout)

        runner.ACP.call = fake_acp_call
        pool_key = runner.AcpPool.key(stub.cwd, stub.account)
        with mock.patch.dict(runner.ACP.by_folder, {pool_key: stub}), \
             mock.patch.object(runner.STORE, "rpc", return_value=FakeRpc()):
            # Turn 1 (still offline): set_model fails, session/prompt is NOT sent, pending_model is preserved.
            runner.STORE.send(s, "turn one")
            deadline = time.time() + 3
            while s.turn and time.time() < deadline:
                time.sleep(0.01)
            self.assertEqual([m for m, _ in calls], ["session/set_model"])
            self.assertIsNone(s.model)
            self.assertEqual(s.pending_model, "gemini-4-neon-high")
            self.assertTrue(stub.started_offline)

            # Turn 2 (network recovered): pre-prompt set_model succeeds, clears pending_model & started_offline,
            # and proceeds straight into session/prompt.
            state["online"] = True
            calls.clear()
            runner.STORE.send(s, "turn two")
            deadline = time.time() + 3
            while s.turn and time.time() < deadline:
                time.sleep(0.01)
            self.assertEqual([m for m, _ in calls], ["session/set_model", "session/prompt"])
            self.assertEqual(calls[0][1]["modelId"], "gemini-4-neon-high")
            self.assertEqual(s.model, "gemini-4-neon-high")
            self.assertIsNone(s.pending_model)
            self.assertFalse(stub.started_offline)

    def test_ensure_loaded_preserves_pending_model_when_set_model_fails(self):
        class StubAcp:
            started_offline = True
            host_pid = 9201
            generation = 4
            cwd = runner.HOME
            account = "antigravity"
            stopped = False
            lock = threading.Lock()
            touched_sessions = set()
            stale_sessions = set()
            _knows_touched = True
            adopted = {}

            def take_adopted(self, sid):
                return None

            def call(self, method, params, timeout=None):
                if method == "session/load":
                    return {"models": {"availableModels": []}}
                if method == "session/set_model":
                    raise runner.AcpError("Unknown model ID: %s" % params["modelId"])
                return {}

        stub = StubAcp()
        sid = "load-pending-1"
        s = self._create_cli_session(sid, [])
        s.cwd = runner.HOME
        s.loaded = False
        s.model = None
        s.pending_model = "gemini-4-neon-high"

        with mock.patch.object(runner.STORE, "acp_of", return_value=stub), \
             mock.patch.object(runner.STORE, "rpc", return_value=stub):
            runner.STORE.ensure_loaded(s)
        self.assertTrue(s.loaded)
        self.assertIsNone(s.model)
        self.assertEqual(s.pending_model, "gemini-4-neon-high")


class LiveTailDuplicateRegressionTest(unittest.TestCase):
    """Regression tests for app-bugs#368: Claude Code JSONL-before-chunk duplicate live tail."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_claude = runner.CLAUDE_PROJECTS
        self.old_dirs = runner.DIRS
        runner.CLAUDE_PROJECTS = self.tmp.name
        runner.DIRS = {"cli": self.tmp.name, "app": self.tmp.name}
        self.cwd = os.path.realpath(self.tmp.name)
        os.makedirs(runner.claude_project_dir(self.cwd), exist_ok=True)

    def tearDown(self):
        runner.CLAUDE_PROJECTS = self.old_claude
        runner.DIRS = self.old_dirs
        self.tmp.cleanup()

    @staticmethod
    def _jline(**kw):
        return json.dumps(kw, ensure_ascii=False) + "\n"

    def _append_jsonl(self, path, *lines):
        with open(path, "a", encoding="utf-8") as f:
            f.write("".join(lines))
        st = os.stat(path)
        os.utime(path, (st.st_atime, st.st_mtime + 1))

    def _make_claude(self, sid):
        path = os.path.join(runner.claude_project_dir(self.cwd), sid + ".jsonl")
        open(path, "w", encoding="utf-8").close()
        s = runner.ClaudeSession(sid, self.cwd)
        return s, path

    def test_claude_jsonl_before_chunk_no_duplicate_after_end_turn(self):
        # Case A: Claude Code writes thinking + text to JSONL BEFORE agent_message_chunk arrives
        # (chunk's wake read_db() advances planner_done to the exact step being streamed).
        s, path = self._make_claude("claude-dup-a")
        self._append_jsonl(
            path,
            self._jline(type="user", timestamp="2026-12-12T07:01:00.000Z", isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "summarize"}]}),
        )
        self.assertTrue(s.read_db())
        s.turn = True

        reply = "Here is the complete final answer with enough detail to mirror the real incident."
        self._append_jsonl(
            path,
            self._jline(type="assistant", timestamp="2026-12-12T07:01:59.062Z", isSidechain=False,
                        message={"role": "assistant", "content": [{"type": "thinking", "thinking": "Checking everything."}]}),
            self._jline(type="assistant", timestamp="2026-12-12T07:01:59.162Z", isSidechain=False,
                        message={"role": "assistant", "content": [{"type": "text", "text": reply}]}),
        )
        # Chunks arrive after JSONL already committed s3a.
        s.chunk("agent", reply[:35])
        s.chunk("agent", reply[35:])
        # Even during the turn, committed s3a and live item must not coexist.
        mid_agents = [it for it in s.items() if it["kind"] == "agent"]
        self.assertEqual(len(mid_agents), 1)
        self.assertFalse(mid_agents[0].get("live"))

        # Turn ends: live tail must be cleared immediately, not linger for 8 seconds.
        s.turn = False
        end_items = s.items()
        self.assertEqual([it for it in end_items if it.get("live")], [])
        self.assertEqual([it["text"] for it in end_items if it["kind"] == "agent"], [reply])
        self.assertEqual(s.tail, [])

        # Case B: poller already ran read_db() before chunk arrived (short exact reply "好的").
        self._append_jsonl(
            path,
            self._jline(type="user", timestamp="2026-12-12T07:02:00.000Z", isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "ok?"}]}),
            self._jline(type="assistant", timestamp="2026-12-12T07:02:01.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [{"type": "text", "text": "好的"}]}),
        )
        self.assertTrue(s.read_db())
        s.turn = True
        s.tail_open = False
        s.chunk("agent", "好的")
        s.turn = False
        self.assertEqual([it for it in s.items() if it.get("live")], [])
        self.assertEqual(s.tail, [])

        # Case C: chunk 1 arrives before JSONL -> JSONL commits -> items() clears tail ->
        # trailing-half chunk 2 arrives -> must NOT resurrect an 8s ghost live item.
        self._append_jsonl(
            path,
            self._jline(type="user", timestamp="2026-12-12T07:03:00.000Z", isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "next"}]}),
        )
        self.assertTrue(s.read_db())
        s.turn = True
        s.tail_open = False
        first_half = "First part of the streamed reply, "
        second_half = "and this is the trailing half delivered after JSONL flushed."
        s.chunk("agent", first_half)
        self.assertEqual(len([it for it in s.items() if it.get("live")]), 1)

        self._append_jsonl(
            path,
            self._jline(type="assistant", timestamp="2026-12-12T07:03:01.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [{"type": "text", "text": first_half + second_half}]}),
        )
        self.assertTrue(s.read_db())
        self.assertEqual([it for it in s.items() if it.get("live")], [])
        # Trailing-half chunk arrives after tail was emptied.
        s.chunk("agent", second_half)
        self.assertEqual([it for it in s.items() if it.get("live")], [])
        s.turn = False
        self.assertEqual([it for it in s.items() if it.get("live")], [])
        self.assertEqual(s.tail, [])

    def test_antigravity_delayed_db_flush_keeps_live_during_grace_window(self):
        # Antigravity end_turn arrives before SQLite commits the final planner step as DONE:
        # the 8s grace window must still preserve the live item so the UI does not flash blank.
        path = os.path.join(self.tmp.name, "conversations", "agy-grace-1.db")
        _write_db(path, [(0, 14, 3, _make_user_step("hello"))])
        s = runner.Session("agy-grace-1", "cli")
        self.assertTrue(s.read_db())

        s.turn = True
        s.chunk("agent", "Final answer from agy")
        # Step 1 is written as RUNNING (not DONE yet -> in open_planner).
        _write_db(path, [(1, 15, 1, _make_planner_step(answer="Final answer from agy"))])
        st = os.stat(path)
        os.utime(path, (st.st_atime, st.st_mtime + 2))
        self.assertTrue(s.read_db())
        self.assertIn("s1", s.open_planner)

        # end_turn fires before SQLite marks step 1 DONE.
        s.turn = False
        items_grace = s.items()
        live = [it for it in items_grace if it.get("live")]
        self.assertEqual(len(live), 1)
        self.assertEqual(live[0]["text"], "Final answer from agy")

        # Once SQLite commits step 1 as DONE, live disappears immediately and s1a takes over.
        _write_db(path, [(1, 15, 3, _make_planner_step(answer="Final answer from agy"))])
        st = os.stat(path)
        os.utime(path, (st.st_atime, st.st_mtime + 4))
        self.assertTrue(s.read_db())
        items_done = s.items()
        self.assertEqual([it for it in items_done if it.get("live")], [])
        self.assertEqual([it["text"] for it in items_done if it["kind"] == "agent"], ["Final answer from agy"])

    def test_multistep_turn_and_thinking_before_agent_never_drop_live_stream(self):
        # 1) Multi-step turn: wave 1 agent -> tool -> wave 2 thinking (DONE) -> wave 2 agent streaming
        #    (even if wave 2 text matches wave 1 text, it must NOT be hidden or dropped).
        s, path = self._make_claude("claude-multistep-1")
        self._append_jsonl(
            path,
            self._jline(type="user", timestamp="2026-12-12T07:05:00.000Z", isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "run check"}]}),
            self._jline(type="assistant", timestamp="2026-12-12T07:05:01.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [
                            {"type": "text", "text": "Done."},
                            {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": "echo ok"}},
                        ]}),
            self._jline(type="user", timestamp="2026-12-12T07:05:02.000Z", isSidechain=False,
                        message={"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu1", "content": "ok"}]}),
            self._jline(type="assistant", timestamp="2026-12-12T07:05:03.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [{"type": "thinking", "thinking": "Looks good."}]}),
        )
        self.assertTrue(s.read_db())
        s.turn = True
        s.tail_open = False
        # Wave 2 agent starts streaming before its JSONL line lands; text matches wave 1 ("Done.").
        s.chunk("agent", "Done.")
        live = [it for it in s.items() if it.get("live")]
        self.assertEqual([(it["kind"], it["text"]) for it in live], [("agent", "Done.")])

        # Once wave 2 agent lands in JSONL, live is replaced cleanly.
        self._append_jsonl(
            path,
            self._jline(type="assistant", timestamp="2026-12-12T07:05:04.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [{"type": "text", "text": "Done."}]}),
        )
        self.assertTrue(s.read_db())
        s.turn = False
        self.assertEqual([it for it in s.items() if it.get("live")], [])
        self.assertEqual([it["text"] for it in s.items() if it["kind"] == "agent"], ["Done.", "Done."])

        # 2) New turn repeating the exact previous turn's reply before new user step hits disk:
        #    _wave_step_base from prompt start must prevent Turn 1's reply from hiding Turn 2's live stream.
        s._wave_step_base = max(s.steps, default=-1)
        s.turn = True
        s.tail_open = False
        s.chunk("agent", "Done.")
        live_t2 = [it for it in s.items() if it.get("live")]
        self.assertEqual([(it["kind"], it["text"]) for it in live_t2], [("agent", "Done.")])

    def test_same_wave_second_block_preserves_prefix_when_diverging(self):
        # If a wave already has a committed text block ("I checked the file.") and a second
        # distinct text block streams token-by-token ("the" -> " file" -> " has a bug."),
        # hiding the matching prefix during the turn must NOT erase it from self.tail.
        s, path = self._make_claude("claude-two-blocks-1")
        self._append_jsonl(
            path,
            self._jline(type="user", timestamp="2026-12-12T07:06:00.000Z", isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "check"}]}),
            self._jline(type="assistant", timestamp="2026-12-12T07:06:01.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [{"type": "text", "text": "I checked the file."}]}),
        )
        self.assertTrue(s.read_db())
        s.turn = True
        s.tail_open = False
        s.chunk("agent", "the")
        # Temporarily hidden while it still looks like a substring of block 1, but kept in s.tail.
        self.assertEqual([it for it in s.items() if it.get("live")], [])
        s.chunk("agent", " file")
        s.chunk("agent", " has a bug.")
        live = [it for it in s.items() if it.get("live")]
        self.assertEqual([it["text"] for it in live], ["the file has a bug."])

    def test_claude_prompt_end_to_end_jsonl_before_notify_clears_tail(self):
        # End-to-end Store._prompt + Store.on_notify path: JSONL flushes before ACP chunk arrives.
        s, path = self._make_claude("claude-e2e-dup-1")
        s.loaded = True
        s.loaded_in = ("claude", self.cwd)
        reply = "End-to-end Claude reply that hits JSONL slightly before ACP delivers agent_message_chunk."

        store = runner.Store()
        store.sessions[s.id] = s

        class StubClaudeAcp:
            def __init__(self):
                self.lock = threading.Lock()
                self.ready = threading.Event()
                self.ready.set()
                self.adopted = {}
                self.host_pid = 9999
                self.generation = 1
                self.stopped = False
                self.cwd = s.cwd
                self.account = "claude"

            def alive(self):
                return True

            def call(self, method, params, timeout=None):
                if method == "session/prompt":
                    self._append_and_stream()
                    return {"stopReason": "end_turn"}
                return {}

            def _append_and_stream(self_inner):
                self._append_jsonl(
                    path,
                    self._jline(type="user", timestamp="2026-12-12T07:07:00.000Z", isSidechain=False,
                                message={"role": "user", "content": [{"type": "text", "text": "go"}]}),
                    self._jline(type="assistant", timestamp="2026-12-12T07:07:01.000Z", isSidechain=False,
                                message={"role": "assistant", "content": [{"type": "thinking", "thinking": "Plan."}]}),
                    self._jline(type="assistant", timestamp="2026-12-12T07:07:01.100Z", isSidechain=False,
                                message={"role": "assistant", "content": [{"type": "text", "text": reply}]}),
                )
                store.on_notify("session/update", {
                    "sessionId": s.id,
                    "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": reply}},
                })

        stub = StubClaudeAcp()
        s.loaded_host = stub
        s.loaded_gen = stub.generation
        with mock.patch.object(store, "ensure_loaded", lambda sess: None), \
             mock.patch.object(store, "acp_of", return_value=stub), \
             mock.patch.object(store, "rpc", return_value=stub), \
             mock.patch.object(runner, "STORE", store):
            store.send(s, "go")
            deadline = time.time() + 5.0
            while (s.turn or not s.db_items) and time.time() < deadline:
                time.sleep(0.01)

        self.assertFalse(s.turn)
        self.assertFalse(s.tail_open)
        items = s.items()
        self.assertEqual([it for it in items if it.get("live")], [])
        self.assertEqual([it["text"] for it in items if it["kind"] == "agent"], [reply])
        self.assertEqual(s.tail, [])

    def test_late_tail_chunk_followed_by_tool_call_never_resurrects(self):
        # Regression test for app-bugs#384 / #385:
        # Subcase A: s2a commits -> late trailing chunk arrives -> s3 tool_call commits & pushes
        # _wave_floor() past s2a -> live tail must NOT resurrect and must be purged on tool_call.
        full_reply = "我会先按 agentix:worker 技能核对任务边界，再从指定旧版基线查清两个入口和用量数据，只做离线交互稿。"
        tail_piece = "数据，只做离线交互稿。"
        s, path = self._make_claude("codex-tool-dup-a")
        store = runner.Store()
        store.sessions[s.id] = s

        self._append_jsonl(
            path,
            self._jline(type="user", timestamp="2026-12-12T10:38:20.000Z", isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "start"}]}),
            self._jline(type="assistant", timestamp="2026-12-12T10:38:21.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [{"type": "text", "text": full_reply}]}),
        )
        self.assertTrue(s.read_db())
        s.turn = True
        s.tail_open = False
        # Late trailing chunk arrives after s2a (idx=2) already committed (base=2).
        s.chunk("agent", tail_piece)
        self.assertEqual([it for it in s.items() if it.get("live")], [])

        # Immediately followed by tool calls (s3..s4) pushing non_planner > 2 while s.turn stays True.
        self._append_jsonl(
            path,
            self._jline(type="assistant", timestamp="2026-12-12T10:38:22.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [
                            {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": "ls"}},
                            {"type": "tool_use", "id": "tu2", "name": "Bash", "input": {"command": "pwd"}},
                        ]}),
        )
        self.assertTrue(s.read_db())
        # Even before ACP tool_call notification arrives, the trailing chunk must stay suppressed.
        self.assertEqual([it for it in s.items() if it.get("live")], [])

        # Once ACP tool_call closes the wave, the covered tail must be purged from s.tail.
        with mock.patch.object(runner, "STORE", store):
            store.on_notify("session/update", {
                "sessionId": s.id,
                "update": {"sessionUpdate": "tool_call", "toolCallId": "tu1", "title": "Bash"},
            })
        self.assertFalse(s.tail_open)
        self.assertEqual([it for it in s.items() if it.get("live")], [])
        self.assertEqual(s.tail, [])

        # Subcase B: s2a AND s3 tool_use BOTH hit disk before the late trailing chunk arrives,
        # followed immediately by ACP tool_call closing the wave.
        s2, path2 = self._make_claude("codex-tool-dup-b")
        store.sessions[s2.id] = s2
        self._append_jsonl(
            path2,
            self._jline(type="user", timestamp="2026-12-12T10:39:00.000Z", isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "start"}]}),
            self._jline(type="assistant", timestamp="2026-12-12T10:39:01.000Z", isSidechain=False,
                        message={"role": "assistant", "content": [
                            {"type": "text", "text": full_reply},
                            {"type": "tool_use", "id": "tu3", "name": "Bash", "input": {"command": "ls"}},
                        ]}),
        )
        self.assertTrue(s2.read_db())
        s2.turn = True
        s2.tail_open = False
        s2.chunk("agent", tail_piece)
        with mock.patch.object(runner, "STORE", store):
            store.on_notify("session/update", {
                "sessionId": s2.id,
                "update": {"sessionUpdate": "tool_call", "toolCallId": "tu3", "title": "Bash"},
            })
        self.assertFalse(s2.tail_open)
        self.assertEqual([it for it in s2.items() if it.get("live")], [])
        self.assertEqual(s2.tail, [])

    def test_antigravity_turn2_delayed_flush_same_reply_keeps_grace_window(self):
        # Turn 2 repeating Turn 1's exact reply ("Hi") when Antigravity end_turn fires before
        # SQLite commits Turn 2's planner step: Turn 1's s1a must NOT cancel the 8s grace window.
        path = os.path.join(self.tmp.name, "conversations", "agy-grace-t2.db")
        _write_db(path, [
            (0, 14, 3, _make_user_step("first")),
            (1, 15, 3, _make_planner_step(answer="Hi")),
            (2, 14, 3, _make_user_step("second")),
        ])
        s = runner.Session("agy-grace-t2", "cli")
        self.assertTrue(s.read_db())
        s.turn = True
        s.chunk("agent", "Hi")
        # Turn 2 ends (both turn and tail_open drop to False) before SQLite commits step 3.
        s.turn = False
        s.tail_open = False
        live = [it for it in s.items() if it.get("live")]
        self.assertEqual([it["text"] for it in live], ["Hi"])

    def test_cost48h_and_retired_lineage_merge(self):
        from datetime import datetime, timezone
        now_ts = time.time()
        def iso(offset_sec):
            return datetime.fromtimestamp(now_ts + offset_sec, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")

        store = runner.Store.__new__(runner.Store)
        store.lock = threading.RLock()
        store.sessions = {}
        store.org = {"sessions": {}}
        store.claude_default = "opus"
        store.codex_default = None
        store.default_model = None
        store.models = []

        s_old, path_old = self._make_claude("cost48h-old")
        s_new, path_new = self._make_claude("cost48h-new")
        store.sessions[s_old.id] = s_old
        store.sessions[s_new.id] = s_new

        # Old session: one stale call 60h ago (outside 48h window) + one call 6h ago + compaction 6h ago.
        self._append_jsonl(
            path_old,
            self._jline(type="user", timestamp=iso(-60 * 3600), isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "stale"}]}),
            self._jline(type="assistant", timestamp=iso(-60 * 3600 + 5), isSidechain=False,
                        message={"id": "m-stale", "role": "assistant", "model": "claude-opus-5-5",
                                 "content": [{"type": "text", "text": "stale reply"}],
                                 "usage": {"input_tokens": 500000, "cache_creation_input_tokens": 0,
                                           "cache_read_input_tokens": 0, "output_tokens": 10000}}),
            self._jline(type="system", subtype="compact_boundary", timestamp=iso(-6 * 3600 - 10), isSidechain=False),
            self._jline(type="user", timestamp=iso(-6 * 3600), isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "recent old"}]}),
            self._jline(type="assistant", timestamp=iso(-6 * 3600 + 15), isSidechain=False,
                        message={"id": "m-old-6h", "role": "assistant", "model": "claude-opus-5-5",
                                 "content": [{"type": "text", "text": "done 6h ago"}],
                                 "usage": {"input_tokens": 1000, "cache_creation_input_tokens": 20000,
                                           "cache_read_input_tokens": 180000, "output_tokens": 500,
                                           "cache_creation": {"ephemeral_5m_input_tokens": 20000, "ephemeral_1h_input_tokens": 0}}}),
        )
        # New recycled session: one call 1h ago.
        self._append_jsonl(
            path_new,
            self._jline(type="user", timestamp=iso(-3600), isSidechain=False,
                        message={"role": "user", "content": [{"type": "text", "text": "fresh"}]}),
            self._jline(type="assistant", timestamp=iso(-3600 + 20), isSidechain=False,
                        message={"id": "m-new-1h", "role": "assistant", "model": "claude-opus-5-5",
                                 "content": [{"type": "text", "text": "fresh reply"}],
                                 "usage": {"input_tokens": 2000, "cache_creation_input_tokens": 40000,
                                           "cache_read_input_tokens": 60000, "output_tokens": 1000,
                                           "cache_creation": {"ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 40000}}}),
        )

        with mock.patch.object(runner, "STORE", store):
            solo = runner.session_info(s_new)
            merged = runner.session_info(s_new, also_ids=[s_old.id, "nonexistent-sid"])

        # Current session `cost` stays scoped to s_new only.
        self.assertEqual(merged["cost"]["total"], solo["cost"]["total"])
        # `cost48h` merges 6h call from s_old + 1h call from s_new while excluding the 60h stale call.
        self.assertEqual(solo["cost48h"]["calls"], 1)
        self.assertEqual(merged["cost48h"]["calls"], 2)
        self.assertGreater(merged["cost48h"]["total"], solo["cost48h"]["total"])
        self.assertEqual(len(merged["cost48h"]["buckets"]), 24)
        self.assertAlmostEqual(sum(merged["cost48h"]["buckets"]), merged["cost48h"]["total"], places=4)
        # Cache hit across the two 48h calls: cached = 240k, input = 1k+20k + 2k+40k = 63k -> 240 / 303.
        self.assertAlmostEqual(merged["cost48h"]["cacheHit"], 240000 / 303000, places=3)
        self.assertTrue(any(g["key"] == "cache_write" for g in merged["cost48h"]["groups"]))
        # Activity 48h merges intervals, compaction marker, wakes, and contextSeries from s_old.
        self.assertEqual(len(solo["activity48h"]["intervals"]), 1)
        self.assertEqual(len(merged["activity48h"]["intervals"]), 2)
        self.assertGreater(merged["activity48h"]["workingSeconds"], solo["activity48h"]["workingSeconds"])
        self.assertEqual(len(merged["activity48h"]["compactions"]), 1)
        self.assertEqual(len(solo["activity48h"]["contextSeries"]), 1)
        self.assertEqual(len(merged["activity48h"]["contextSeries"]), 2)
        self.assertEqual(merged["activity48h"]["contextSeries"][0][1], 201000)
        self.assertEqual(merged["activity48h"]["contextSeries"][1][1], 102000)
        self.assertEqual(len(merged["activity48h"]["wakes"]), 2)
        # `timeline72h` aligns 72 hourly buckets to whole clock hours and includes the 60h call in 72h
        # while keeping 24h scoped to the 6h + 1h calls.
        t72 = merged["timeline72h"]
        self.assertEqual(t72["bucketSeconds"], 3600)
        self.assertEqual(t72["start"] % 3600, 0)
        self.assertEqual(len(t72["hourlySpend"]), 72)
        self.assertEqual(len(t72["hourlyCalls"]), 72)
        self.assertEqual(sum(t72["hourlyCalls"]), 3)
        self.assertAlmostEqual(sum(t72["hourlySpend"]), t72["spend72h"], places=4)
        self.assertGreater(t72["spend72h"], t72["spend24h"])
        self.assertAlmostEqual(t72["spend24h"], merged["cost48h"]["total"], places=4)
        self.assertAlmostEqual(t72["cacheHit24h"], 240000 / 303000, places=3)
        self.assertEqual(len(t72["compactions"]), 1)
        self.assertEqual(len(t72["contextSeries"]), 3)
        # Fine-grained 15-minute (288 buckets across 72h) and 5-minute (72 buckets across 6h) spend arrays + callDots.
        self.assertEqual(t72["fineBucketSeconds"], 900)
        self.assertEqual(t72["fineStart"] % 900, 0)
        self.assertEqual(len(t72["spend15m"]), 288)
        self.assertEqual(len(t72["calls15m"]), 288)
        self.assertEqual(sum(t72["calls15m"]), 3)
        self.assertAlmostEqual(sum(t72["spend15m"]), t72["spend72h"], places=4)
        self.assertEqual(t72["spend5mStart"] % 300, 0)
        self.assertEqual(len(t72["spend5m"]), 72)
        self.assertEqual(len(t72["calls5m"]), 72)
        self.assertGreaterEqual(sum(t72["calls5m"]), 1)
        self.assertIsInstance(t72["callDots"], list)
        self.assertGreaterEqual(len(t72["callDots"]), 2)
        self.assertTrue(any(d["cat"] == "user" for d in t72["callDots"]))
        # Direct categorization check across all 7 timeline dot types.
        dot_now = runner.time.time()
        sample_items = [
            {"kind": "user", "ts": dot_now - 600},
            {"kind": "inbox", "ts": dot_now - 540, "sender": "lead"},
            {"kind": "agent", "ts": dot_now - 480},
            {"kind": "thought", "ts": dot_now - 420},
            {"kind": "tool", "ts": dot_now - 360, "tool": {"name": "run_command", "icon": "terminal"}},
            {"kind": "tool", "ts": dot_now - 300, "tool": {"name": "read_file", "icon": "description"}},
            {"kind": "tool", "ts": dot_now - 240, "tool": {"name": "agentix_post"}},
            {"kind": "tool", "ts": dot_now - 180, "tool": {"name": "run_command", "status": "failed"}},
        ]
        dots = runner._build_call_dots(sample_items, dot_now - 3600, dot_now)
        self.assertEqual([d["cat"] for d in dots], ["user", "wake", "message", "thought", "shell", "file", "board", "error"])

    def test_activity_48h_wakes_and_context_series(self):
        now = runner.time.time()
        items = [
            {"id": "s0", "kind": "user", "ts": now - 60 * 3600, "text": "outside 48h"},
            {"id": "s1", "kind": "inbox", "ts": now - 10 * 3600, "sender": "lead", "text": "peer note"},
            {"id": "s2", "kind": "inbox", "ts": now - 8 * 3600, "sender": "self-agent", "source": "wake", "text": "timer"},
            {"id": "s3", "kind": "wake", "ts": now - 6 * 3600, "source": "task", "text": ""},
            {"id": "s4", "kind": "inbox", "ts": now - 4 * 3600, "sender": "lead", "cite": "the person said hi", "text": "fwd"},
            {"id": "s5", "kind": "inbox", "ts": now - 120, "sender": "lead", "text": "peer burst"},
            {"id": "s6", "kind": "user", "ts": now - 80, "text": "user overrides peer within 90s"},
        ]
        act = runner.activity_48h(items, now_ts=now, agent_id="self-agent")
        self.assertEqual([w["kind"] for w in act["wakes"]], ["peer", "timer", "system", "user", "user"])

        # Downsampling preserves sharp compaction cliff (500K -> 70K).
        start_ts = now - 48 * 3600
        calls = []
        for i in range(180):
            ts = start_ts + 3600 + i * 600
            ctx = 100_000 + i * 4000 if i < 100 else 70_000 + (i - 100) * 2000
            calls.append({"at": ts, "input": 1000, "cached": ctx - 1000})
        series = runner._context_series_48h(calls, start_ts, now, max_points=60)
        self.assertLessEqual(len(series), 70)
        # Pre-cliff peak (496K) and post-cliff trough (70K) both preserved.
        vals = [pt[1] for pt in series]
        self.assertIn(496000, vals)
        self.assertIn(70000, vals)


    def test_agy_checkpoint_emits_compacted_event_and_hides_slash_compact(self):
        def varint(v):
            out = bytearray()
            while True:
                b = v & 0x7F
                v >>= 7
                if v:
                    out.append(b | 0x80)
                else:
                    out.append(b)
                    return bytes(out)

        def fld_bytes(num, data):
            return varint((num << 3) | 2) + varint(len(data)) + data

        def fld_int(num, val):
            return varint((num << 3) | 0) + varint(val)

        ts_meta = fld_bytes(5, fld_bytes(1, fld_int(1, 1766060000)))
        compact_user = ts_meta + fld_bytes(19, fld_bytes(2, b"/compact"))
        self.assertEqual(runner.step_items(1, 14, 3, compact_user), [])

        normal_user = ts_meta + fld_bytes(19, fld_bytes(2, b"hello"))
        u_items = runner.step_items(2, 14, 3, normal_user)
        self.assertEqual(len(u_items), 1)
        self.assertEqual(u_items[0]["kind"], "user")

        cp_items = runner.step_items(3, runner.STEP_TYPE_CHECKPOINT, runner.STEP_STATUS_DONE, ts_meta)
        self.assertEqual(len(cp_items), 1)
        self.assertEqual(cp_items[0]["kind"], "event")
        self.assertEqual(cp_items[0]["event"], "compacted")
        self.assertEqual(cp_items[0]["text"], "Context compacted")
        self.assertTrue(runner.is_visible_page_item(cp_items[0]))
        self.assertEqual(runner.step_items(4, runner.STEP_TYPE_CHECKPOINT, 1, ts_meta), [])
        # Standalone /compact turn remains silent for notifications.
        steps = {
            1: ((14, 3, 10), []),
            2: ((runner.STEP_TYPE_CHECKPOINT, 3, 10), cp_items),
        }
        self.assertEqual(runner.silent_turn_steps(steps), {1, 2})

        # P0 regression (backend-review#54): mid-turn auto-compaction inside a real user turn
        # MUST NOT silence the turn or suppress notifications/unread for the final reply.
        auto_cp = [{"id": "s3c", "kind": "event", "event": "compacted", "ts": 1766060030, "ord": 12,
                    "text": "上下文已压缩", "meta": {"trigger": "auto"}}]
        mid_turn_steps = {
            1: ((14, 3, 10), [{"id": "s1", "kind": "user", "text": "查一下日志", "ts": 1766060000, "ord": 4}]),
            2: ((15, 3, 10), [{"id": "s2a", "kind": "agent", "text": "草稿", "ts": 1766060010, "ord": 8}]),
            3: ((runner.STEP_TYPE_CHECKPOINT, 3, 10), auto_cp),
            4: ((15, 3, 10), [{"id": "s4a", "kind": "agent", "text": "查完了，一切正常。", "ts": 1766060040, "ord": 16}]),
        }
        self.assertEqual(runner.silent_turn_steps(mid_turn_steps), set())

        # Explicit messaging turn with mid-turn auto-compaction stays audible AND folds both pre/post scratchpads (P1).
        um_item = {
            "id": "s6", "kind": "tool", "ts": 1766060060, "ord": 24,
            "tool": {"name": "user_message", "status": "done", "msg": {"bubbles": ["最终答复"], "notify": True}},
        }
        explicit_steps = {
            1: ((14, 3, 10), [{"id": "s1", "kind": "user", "text": "查一下日志", "ts": 1766060000, "ord": 4}]),
            2: ((15, 3, 10), [{"id": "s2a", "kind": "agent", "text": "压缩前私有草稿", "ts": 1766060010, "ord": 8}]),
            3: ((132, 3, 10), [{"id": "s3", "kind": "tool", "ts": 1766060020, "ord": 12, "tool": {"name": "read_file", "status": "done"}}]),
            4: ((runner.STEP_TYPE_CHECKPOINT, 3, 10), auto_cp),
            5: ((15, 3, 10), [{"id": "s5a", "kind": "agent", "text": "压缩后私有草稿", "ts": 1766060050, "ord": 20}]),
            6: ((132, 3, 10), [um_item]),
        }
        self.assertEqual(runner.silent_turn_steps(explicit_steps), set())
        s = runner.Session("mid-compact-1", "cli")
        s.steps = explicit_steps
        s.step_times = {idx: items[0]["ts"] for idx, (_, items) in explicit_steps.items()}
        latest = runner.STORE._latest_notifiable_step(s)
        self.assertIsNotNone(latest)
        self.assertEqual(latest[0], 6)
        flat_items = [it for idx in sorted(explicit_steps) for it in explicit_steps[idx][1]]
        folded = runner.commentary_ids(flat_items)
        self.assertEqual(folded, {"s2a", "s5a"})









