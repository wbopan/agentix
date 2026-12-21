import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import runner
from test_runner import (
    _SwarmdHTTPTestBase,
    _make_jpeg_bytes,
    _make_planner_step,
    _make_png,
    _make_tool_step,
    _make_user_step,
    _write_db,
)


def _free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _hdr(headers, name, default=None):
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            return v
    return default


class SwarmdBrainAndArtifactsTest(_SwarmdHTTPTestBase):
    def test_controlled_brain_static_security_etag_and_no_gzip(self):
        sid = "conv-brain-sec"
        self._create_cli_session(sid, [(0, 14, 3, _make_user_step(text="hello"))])
        brain = os.path.join(self.cli_dir, "brain", sid)
        os.makedirs(os.path.join(brain, ".system_generated", "swarm"), exist_ok=True)
        os.makedirs(os.path.join(brain, ".user_uploaded"), exist_ok=True)
        os.makedirs(os.path.join(brain, "sub"), exist_ok=True)

        md_path = os.path.join(brain, "report.md")
        with open(md_path, "w", encoding="utf-8") as f:
            f.write("# Report\nHello world\n")
        png_path = os.path.join(brain, "sub", "chart.png")
        with open(png_path, "wb") as f:
            f.write(_make_png((10, 120, 220)))
        with open(os.path.join(brain, "secret.py"), "w", encoding="utf-8") as f:
            f.write("print('nope')\n")
        with open(os.path.join(brain, ".system_generated", "swarm", "members.json"), "w") as f:
            json.dump({"title": "x", "members": {}}, f)
        with open(os.path.join(brain, ".user_uploaded", "up.png"), "wb") as f:
            f.write(_make_png())

        outside = os.path.join(self.root, "outside.md")
        with open(outside, "w", encoding="utf-8") as f:
            f.write("secret outside")
        symlink_escape = os.path.join(brain, "escape.md")
        os.symlink(outside, symlink_escape)

        big_path = os.path.join(brain, "huge.md")
        with open(big_path, "wb") as f:
            f.write(b"a" * (runner.BRAIN_MAX_BYTES + 1))

        # 1) Valid markdown read with Accept-Encoding: gzip -> 200, ETag, Cache-Control, NO Content-Encoding
        code, headers, body = self.request(
            "GET", f"/v1/sessions/{sid}/brain/report.md",
            headers={"Accept-Encoding": "gzip, deflate, br"},
        )
        self.assertEqual(code, 200)
        self.assertEqual(body.decode("utf-8"), "# Report\nHello world\n")
        self.assertIn("text/markdown", _hdr(headers, "Content-Type", ""))
        self.assertEqual(_hdr(headers, "Cache-Control"), "private, max-age=3600")
        self.assertIsNone(_hdr(headers, "Content-Encoding"))
        etag = _hdr(headers, "ETag")
        self.assertTrue(etag)

        # 2) ETag 304 Not Modified
        code304, headers304, body304 = self.request(
            "GET", f"/v1/sessions/{sid}/brain/report.md",
            headers={"If-None-Match": etag},
        )
        self.assertEqual(code304, 304)
        self.assertEqual(body304, b"")
        self.assertEqual(_hdr(headers304, "ETag"), etag)

        # 3) Valid nested PNG + thumb=1
        code_img, h_img, b_img = self.request("GET", f"/v1/sessions/{sid}/brain/sub/chart.png?thumb=1")
        self.assertEqual(code_img, 200)
        self.assertEqual(_hdr(h_img, "Content-Type"), "image/png")
        self.assertTrue(b_img.startswith(b"\x89PNG\r\n\x1a\n"))

        # 4) Path traversal, symlink escape, .system_generated, .user_uploaded, bad ext -> 403
        for bad_path in (
            f"/v1/sessions/{sid}/brain/../outside.md",
            f"/v1/sessions/{sid}/brain/%2e%2e/outside.md",
            f"/v1/sessions/{sid}/brain/sub%2F..%2F..%2Foutside.md",
            f"/v1/sessions/{sid}/brain/escape.md",
            f"/v1/sessions/{sid}/brain/.system_generated/swarm/members.json",
            f"/v1/sessions/{sid}/brain/.user_uploaded/up.png",
            f"/v1/sessions/{sid}/brain/secret.py",
        ):
            bad_code, _, _ = self.request("GET", bad_path)
            self.assertEqual(bad_code, 403, f"expected 403 for {bad_path}, got {bad_code}")

        # 5) Over 8 MB -> 413; missing -> 404
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/brain/huge.md")[0], 413)
        self.assertEqual(self.request("GET", f"/v1/sessions/{sid}/brain/missing.md")[0], 404)

    def test_transcript_heuristic_artifacts_workspace_exclusions_and_cap(self):
        sid = "conv-heur-art"
        work = os.path.join(self.tmp.name, "repo")
        os.makedirs(os.path.join(work, "docs"), exist_ok=True)
        os.makedirs(os.path.join(work, ".git"), exist_ok=True)
        os.makedirs(os.path.join(work, "node_modules", "pkg"), exist_ok=True)
        os.makedirs(os.path.join(work, "scratch"), exist_ok=True)

        spec_md = os.path.join(work, "docs", "spec.md")
        with open(spec_md, "w", encoding="utf-8") as f:
            f.write("# Spec\n")
        deleted_md = os.path.join(work, "docs", "deleted.md")
        git_md = os.path.join(work, ".git", "COMMIT.md")
        with open(git_md, "w", encoding="utf-8") as f:
            f.write("git internal")
        nm_md = os.path.join(work, "node_modules", "pkg", "README.md")
        with open(nm_md, "w", encoding="utf-8") as f:
            f.write("dep")
        scratch_md = os.path.join(work, "scratch", "tmp.md")
        with open(scratch_md, "w", encoding="utf-8") as f:
            f.write("scratch")

        # Create 55 real markdown files in docs/ to verify 50-item cap
        extra_paths = []
        for i in range(55):
            p = os.path.join(work, "docs", f"doc-{i:02d}.md")
            with open(p, "w", encoding="utf-8") as f:
                f.write(f"# Doc {i}\n")
            extra_paths.append(p)

        steps = [
            (0, 14, 3, _make_user_step(text="Write docs")),
            (1, 132, 3, _make_tool_step(name="write_file", args={"Path": spec_md}, summary="spec.md", output="ok")),
            (2, 132, 3, _make_tool_step(name="edit_file", args={"Path": deleted_md}, summary="deleted.md", output="ok")),
            (3, 132, 3, _make_tool_step(name="write_file", args={"Path": git_md}, summary="COMMIT.md", output="ok")),
            (4, 132, 3, _make_tool_step(name="write_file", args={"Path": nm_md}, summary="README.md", output="ok")),
            (5, 132, 3, _make_tool_step(name="write_file", args={"Path": scratch_md}, summary="tmp.md", output="ok")),
        ]
        # Verify workspace file + exclusions before testing cap
        s = self._create_cli_session(sid, steps)
        s.cwd = work
        code, _, raw = self.request("GET", f"/v1/sessions/{sid}/artifacts")
        self.assertEqual(code, 200)
        arts = json.loads(raw)["artifacts"]
        self.assertEqual([a["relPath"] for a in arts], ["docs/spec.md"])
        self.assertEqual(arts[0]["path"], os.path.realpath(spec_md))
        self.assertTrue(arts[0]["url"].startswith("/v1/fs/"))

        # Now link all 55 docs -> capped strictly at 50
        links = " ".join(f"[doc-{i}](file://{p})" for i, p in enumerate(extra_paths))
        steps.append((6, 15, 3, _make_planner_step(answer=links)))
        s2 = self._create_cli_session(sid, steps)
        s2.cwd = work
        s2.read_db()
        code, _, raw = self.request("GET", f"/v1/sessions/{sid}/artifacts")
        self.assertEqual(code, 200)
        self.assertEqual(len(json.loads(raw)["artifacts"]), 50)

    def test_artifacts_folder_by_board_id_merges_with_brain(self):
        sid = "conv-own-art"
        brain = os.path.join(self.cli_dir, "brain", sid)
        os.makedirs(brain, exist_ok=True)
        plan_path = os.path.join(brain, "plan.md")
        with open(plan_path, "w", encoding="utf-8") as f:
            f.write("# brain plan")
        with open(os.path.join(brain, "both.md"), "w", encoding="utf-8") as f:
            f.write("brain copy")
        self._create_cli_session(sid, [
            (0, 14, 3, _make_user_step(text="hello")),
            (1, 15, 3, _make_planner_step(answer=f"See [plan.md](file://{plan_path})")),
        ])
        runner.STORE.board_names["file-home"] = sid
        own = os.path.join(self.artifacts_dir, "file-home")
        os.makedirs(os.path.join(own, "shots"), exist_ok=True)
        os.makedirs(os.path.join(own, ".cache"), exist_ok=True)
        with open(os.path.join(own, "both.md"), "w", encoding="utf-8") as f:
            f.write("own copy")
        with open(os.path.join(own, "shots", "a.png"), "wb") as f:
            f.write(_make_png())
        with open(os.path.join(own, ".cache", "b.png"), "wb") as f:
            f.write(_make_png())
        with open(os.path.join(own, "notes.py"), "w", encoding="utf-8") as f:
            f.write("x = 1")

        code, _, body = self.request("GET", f"/v1/sessions/{sid}/artifacts")
        self.assertEqual(code, 200)
        rels = sorted(a["relPath"] for a in json.loads(body)["artifacts"])
        self.assertEqual(rels, ["both.md", "plan.md", "shots/a.png"])
        code, _, body = self.request("GET", f"/v1/sessions/{sid}/brain/both.md")
        self.assertEqual((code, body), (200, b"own copy"))
        code, _, _ = self.request("GET", f"/v1/sessions/{sid}/brain/shots/a.png")
        self.assertEqual(code, 200)
        code, _, _ = self.request("GET", f"/v1/sessions/{sid}/brain/.cache/b.png")
        self.assertEqual(code, 403)

        # A conversation with no board id and no brain folder: its folder is named for the conversation.
        other = "conv-no-name"
        os.makedirs(os.path.join(self.artifacts_dir, other))
        with open(os.path.join(self.artifacts_dir, other, "r.html"), "w", encoding="utf-8") as f:
            f.write("<p>hi</p>")
        code, _, body = self.request("GET", f"/v1/sessions/{other}/artifacts")
        self.assertEqual([a["relPath"] for a in json.loads(body)["artifacts"]], ["r.html"])

    def test_artifacts_dir_priority_16mb_limit_sync_trigger_and_legacy_durable_path_fallback(self):
        self.assertEqual(runner.BRAIN_MAX_BYTES, 16 * 1024 * 1024)
        sid = "conv-art-dir-1"
        self._create_cli_session(sid, [(0, 14, 3, _make_user_step(text="hello"))])
        runner.STORE.board_names["ws-art"] = sid

        # 1) artifacts_dir_for always resolves to ~/artifacts/<key>
        art_dir = os.path.join(self.artifacts_dir, "ws-art")
        self.assertEqual(runner.STORE.artifacts_dir_for(sid), art_dir)
        os.makedirs(art_dir, exist_ok=True)
        with open(os.path.join(art_dir, "new.md"), "w", encoding="utf-8") as f:
            f.write("# Artifact\n")
        with open(os.path.join(art_dir, "data.csv"), "w", encoding="utf-8") as f:
            f.write("a,b\n1,2\n")
        with open(os.path.join(art_dir, "notes.txt"), "w", encoding="utf-8") as f:
            f.write("plain text\n")
        self.assertEqual(runner.STORE.artifacts_dir_for(sid), art_dir)
        code, _, body = self.request("GET", f"/v1/sessions/{sid}/artifacts")
        self.assertEqual(code, 200)
        self.assertEqual(sorted(a["relPath"] for a in json.loads(body)["artifacts"]), ["data.csv", "new.md", "notes.txt"])
        code_txt, _, raw_txt = self.request("GET", f"/v1/sessions/{sid}/artifacts/notes.txt")
        self.assertEqual(code_txt, 200)
        self.assertEqual(json.loads(raw_txt)["content"], "plain text\n")

        # 2) emit_artifacts(quiet=False) triggers r2state.sync_artifacts with the board key
        synced = []
        orig_sync = runner.r2state.sync_artifacts
        runner.r2state.sync_artifacts = lambda scope=None: synced.append(scope)
        try:
            runner.STORE.emit_artifacts(quiet=False)
            self.assertEqual(synced, ["ws-art"])
        finally:
            runner.r2state.sync_artifacts = orig_sync

        # 3) Missing artifacts dir still resolves to ~/artifacts/<key>
        sid2 = "conv-art-dir-2"
        self._create_cli_session(sid2, [(0, 14, 3, _make_user_step(text="hi"))])
        runner.STORE.board_names["sym-agent"] = sid2
        self.assertEqual(runner.STORE.artifacts_dir_for(sid2), os.path.join(self.artifacts_dir, "sym-agent"))

        # 4) Legacy ~/durable/... path maps transparently to ~/artifacts/... when missing on disk
        self.assertEqual(
            runner._legacy_durable_to_artifacts("/home/ada/durable/demo/index.html"),
            "/home/ada/artifacts/demo/index.html",
        )
        self.assertEqual(
            runner._legacy_durable_to_artifacts("/Users/ada/durable/demo/index.html"),
            "/Users/ada/artifacts/demo/index.html",
        )
        self.assertEqual(
            runner._legacy_durable_to_artifacts("/home/ada/durable"),
            "/home/ada/artifacts",
        )
        self.assertIsNone(runner._legacy_durable_to_artifacts("/home/ada/workspace/durable/a.md"))

    def test_artifact_scan_slim_tool_keys_detail_feedback_and_mtime_reset(self):
        sid = "conv-art-1"
        brain = os.path.join(self.cli_dir, "brain", sid)
        os.makedirs(os.path.join(brain, "scratch"), exist_ok=True)
        plan_path = os.path.join(brain, "implementation_plan.md")
        widget_path = os.path.join(brain, "widget.html")
        shot_path = os.path.join(brain, "preview.png")

        with open(plan_path, "w", encoding="utf-8") as f:
            f.write("# Plan\nStep 1\n")
        with open(plan_path + ".metadata.json", "w", encoding="utf-8") as f:
            json.dump({
                "summary": "Implementation roadmap",
                "updatedAt": "2026-11-24T10:00:00Z",
                "userFacing": True,
            }, f)
        with open(widget_path, "w", encoding="utf-8") as f:
            f.write("<div>Chart</div>")
        with open(shot_path, "wb") as f:
            f.write(_make_png((20, 200, 100)))
        with open(os.path.join(brain, "scratch", "tmp.md"), "w", encoding="utf-8") as f:
            f.write("ignore scratch")
        with open(os.path.join(brain, "ignored.py"), "w", encoding="utf-8") as f:
            f.write("x = 1")

        steps = [
            (0, 14, 3, _make_user_step(text="Write plan")),
            (1, 132, 3, _make_tool_step(
                name="write_file",
                args={
                    "Path": plan_path,
                    "ArtifactMetadata": {
                        "UserFacing": True,
                        "RequestFeedback": True,
                        "Summary": "Implementation roadmap",
                    },
                },
                verb="Wrote",
                icon="edit",
                summary="implementation_plan.md",
                output="Created file.",
            )),
            (2, 132, 3, _make_tool_step(
                name="write_file",
                args={
                    "Path": widget_path,
                    "ArtifactMetadata": json.dumps({
                        "UserFacing": True,
                        "RequestFeedback": False,
                        "Summary": "Interactive widget",
                    }),
                },
                verb="Wrote",
                icon="edit",
                summary="widget.html",
                output="Created file.",
            )),
            (3, 15, 3, _make_planner_step(answer=f"Rendered preview at [preview.png](file://{shot_path})")),
        ]
        s = self._create_cli_session(sid, steps)
        runner.STORE.scan()

        # 1) Slim session detail carries tool.artifact (via SLIM_TOOL_KEYS) AND session.artifacts
        code, _, raw = self.request("GET", f"/v1/sessions/{sid}?slim=1")
        self.assertEqual(code, 200)
        doc = json.loads(raw)
        tool_items = [it for it in doc["session"]["items"] if it["kind"] == "tool"]
        self.assertEqual(len(tool_items), 2)
        self.assertEqual(tool_items[0]["tool"]["artifact"]["relPath"], "implementation_plan.md")
        self.assertTrue(tool_items[0]["tool"]["artifact"]["requestFeedback"])
        self.assertEqual(tool_items[0]["tool"]["artifact"]["kind"], "markdown")
        self.assertEqual(tool_items[1]["tool"]["artifact"]["relPath"], "widget.html")
        self.assertEqual(tool_items[1]["tool"]["artifact"]["kind"], "html")
        self.assertFalse(tool_items[1]["tool"]["artifact"]["requestFeedback"])

        # 2) GET /v1/sessions/<id>/artifacts
        code, _, raw_arts = self.request("GET", f"/v1/sessions/{sid}/artifacts")
        self.assertEqual(code, 200)
        arts = {a["relPath"]: a for a in json.loads(raw_arts)["artifacts"]}
        self.assertEqual(set(arts.keys()), {"implementation_plan.md", "widget.html", "preview.png"})
        self.assertTrue(arts["implementation_plan.md"]["requestFeedback"])
        self.assertFalse(arts["implementation_plan.md"]["approved"])
        self.assertEqual(arts["implementation_plan.md"]["summary"], "Implementation roadmap")
        self.assertEqual(arts["implementation_plan.md"]["url"], f"/v1/sessions/{sid}/brain/implementation_plan.md")
        self.assertEqual(arts["preview.png"]["kind"], "image")

        # 3) GET /v1/sessions/<id>/artifacts/<rel>
        code, _, raw_det = self.request("GET", f"/v1/sessions/{sid}/artifacts/implementation_plan.md")
        self.assertEqual(code, 200)
        det = json.loads(raw_det)
        self.assertEqual(det["content"], "# Plan\nStep 1\n")
        self.assertEqual(det["artifact"]["relPath"], "implementation_plan.md")

        code_img, _, raw_img_det = self.request("GET", f"/v1/sessions/{sid}/artifacts/preview.png")
        self.assertEqual(code_img, 200)
        self.assertIsNone(json.loads(raw_img_det)["content"])

        # 4) POST feedback: comment requires non-empty text
        self.assertEqual(
            self.request("POST", f"/v1/sessions/{sid}/artifacts/implementation_plan.md/feedback",
                         body={"action": "comment", "text": "   "})[0],
            400,
        )

        # 5) POST feedback: comment sends message and does NOT approve
        sent_prompts = []
        orig_send = runner.STORE.send
        def fake_send(sess, text, attachments=None, invert=False, shown=None):
            sent_prompts.append((sess.id, text))
            return {"id": "live-fake", "kind": "user", "text": text}
        runner.STORE.send = fake_send
        try:
            code_c, _, raw_c = self.request(
                "POST", f"/v1/sessions/{sid}/artifacts/implementation_plan.md/feedback",
                body={"action": "comment", "text": "Please add rollback section"},
            )
            self.assertEqual(code_c, 200)
            res_c = json.loads(raw_c)
            self.assertEqual(res_c["mode"], "message")
            self.assertFalse(res_c["artifact"]["approved"])
            self.assertIn("Please add rollback section", sent_prompts[-1][1])

            # 6) POST feedback: proceed via message sets approved=True & emits SSE v2 artifacts event
            seq0 = runner.EVENTS.seq
            code_p, _, raw_p = self.request(
                "POST", f"/v1/sessions/{sid}/artifacts/implementation_plan.md/feedback",
                body={"action": "proceed"},
            )
            self.assertEqual(code_p, 200)
            res_p = json.loads(raw_p)
            self.assertEqual(res_p["mode"], "message")
            self.assertTrue(res_p["artifact"]["approved"])
            self.assertIsNotNone(res_p["artifact"]["approvedAt"])
            self.assertEqual(sent_prompts[-1][1], "Proceed")
            evs = runner.EVENTS.since(seq0, 0.05)
            self.assertTrue(any(e["type"] == "artifacts" and e["session"] == sid for e in evs))

            # 7) File mtime update automatically clears approved
            st_old = os.stat(plan_path)
            with open(plan_path, "w", encoding="utf-8") as f:
                f.write("# Plan v2\nUpdated\n")
            os.utime(plan_path, (st_old.st_mtime + 10.0, st_old.st_mtime + 10.0))
            code_after, _, raw_after = self.request("GET", f"/v1/sessions/{sid}/artifacts")
            self.assertEqual(code_after, 200)
            plan_after = next(a for a in json.loads(raw_after)["artifacts"] if a["relPath"] == "implementation_plan.md")
            self.assertFalse(plan_after["approved"])
            self.assertIsNone(plan_after["approvedAt"])

            # 8) Pending ACP request path: resolves ACP request directly instead of calling STORE.send
            acp_answer = {}
            def wait_q():
                acp_answer["res"] = runner.STORE.ask(sid, {
                    "title": "Approve plan?",
                    "options": [{"id": "allow_once", "name": "Proceed"}, {"id": "deny", "name": "Cancel"}],
                })
            t = threading.Thread(target=wait_q, daemon=True)
            t.start()
            deadline = time.time() + 2.0
            while s.question is None and time.time() < deadline:
                time.sleep(0.01)
            self.assertIsNotNone(s.question)
            before_count = len(sent_prompts)
            code_acp, _, raw_acp = self.request(
                "POST", f"/v1/sessions/{sid}/artifacts/implementation_plan.md/feedback",
                body={"action": "proceed"},
            )
            t.join(timeout=2.0)
            self.assertEqual(code_acp, 200)
            res_acp = json.loads(raw_acp)
            self.assertEqual(res_acp["mode"], "acp")
            self.assertTrue(res_acp["artifact"]["approved"])
            self.assertEqual(acp_answer.get("res"), {"option": "allow_once"})
            self.assertEqual(len(sent_prompts), before_count)
        finally:
            runner.STORE.send = orig_send


class SwarmdSubprocessE2ETest(unittest.TestCase):
    def test_isolated_runner_http_and_sse_artifacts_e2e(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        fake_home = tmp.name
        cli_dir = os.path.join(fake_home, ".gemini", "antigravity-cli")
        os.makedirs(os.path.join(cli_dir, "conversations"), exist_ok=True)
        coord = "coord-e2e-1"
        _write_db(os.path.join(cli_dir, "conversations", f"{coord}.db"), [(0, 14, 3, _make_user_step(text="Run e2e"))])
        os.makedirs(os.path.join(cli_dir, "brain", coord), exist_ok=True)

        # An inspection process must leave the owner's queue intact even if its
        # own catalog does not include the queued conversation.
        pending = Path(fake_home, ".local", "share", "agentix", "pending.json")
        pending.parent.mkdir(parents=True)
        original = json.dumps({"other": [{"id": "live1", "kind": "user", "_queue": [{"type": "text", "text": "hi"}]}]})
        pending.write_text(original)

        port = _free_port()
        env = dict(os.environ, HOME=fake_home, RUNNER_PORT=str(port), RUNNER_NO_AGY="1")
        server_script = os.path.join(os.path.dirname(os.path.abspath(runner.__file__)), "runner.py")
        proc = subprocess.Popen(
            [sys.executable, server_script],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        def _cleanup_proc():
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            if proc.stdout:
                proc.stdout.close()
        self.addCleanup(_cleanup_proc)

        # Wait for /v1/health
        boot = None
        seq = 0
        deadline = time.time() + 10.0
        while time.time() < deadline:
            try:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                conn.request("GET", "/v1/health")
                resp = conn.getresponse()
                data = json.loads(resp.read())
                conn.close()
                if resp.status == 200 and data.get("boot"):
                    boot = data["boot"]
                    seq = data["seq"]
                    break
            except OSError:
                time.sleep(0.1)
        self.assertIsNotNone(boot, "isolated runner failed to start")

        # Legacy swarm/board endpoints are removed (404)
        for method, path in (("GET", f"/v1/swarms/{coord}"), ("POST", "/v1/board"), ("POST", "/v1/sections")):
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            c.request(method, path, body=b"{}" if method == "POST" else None, headers={"Content-Type": "application/json"})
            r = c.getresponse()
            r.read()
            c.close()
            self.assertEqual(r.status, 404, f"{method} {path} should be 404")

        # Open SSE stream in background thread
        received = []
        sse_ready = threading.Event()
        stop_sse = threading.Event()

        def read_sse():
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            c.request("GET", f"/v1/events?since={seq}&boot={boot}")
            r = c.getresponse()
            sse_ready.set()
            try:
                while not stop_sse.is_set():
                    line = r.fp.readline()
                    if not line:
                        break
                    s = line.decode("utf-8", "replace").strip()
                    if s.startswith("data: "):
                        received.append(json.loads(s[6:]))
            except OSError:
                pass
            finally:
                c.close()

        t = threading.Thread(target=read_sse, daemon=True)
        t.start()
        self.assertTrue(sse_ready.wait(3.0))

        # Write artifact in session's ~/artifacts/<id>/ and verify SSE artifacts event + HTTP fetch
        coord_art_dir = os.path.join(fake_home, "artifacts", coord)
        os.makedirs(coord_art_dir, exist_ok=True)
        coord_art = os.path.join(coord_art_dir, "summary.md")
        with open(coord_art, "w", encoding="utf-8") as f:
            f.write("# Summary\nAll good.\n")

        deadline = time.time() + 6.5
        while time.time() < deadline:
            if any(e.get("type") == "artifacts" for e in received):
                break
            time.sleep(0.15)
        stop_sse.set()

        self.assertTrue(any(e.get("type") == "artifacts" for e in received), f"missing artifacts in {received}")

        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("GET", f"/v1/sessions/{coord}/artifacts/summary.md")
        r = c.getresponse()
        det = json.loads(r.read())
        self.assertEqual(r.status, 200)
        self.assertEqual(det["content"], "# Summary\nAll good.\n")
        c.close()
        self.assertEqual(pending.read_text(), original)
        proc.terminate()
        proc.wait(timeout=5)
        self.assertEqual(pending.read_text(), original)


if __name__ == "__main__":
    unittest.main()
