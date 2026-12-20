import hashlib
import http.server
import json
import queue
import os
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.parse
from unittest import mock

import moving
import state


class FakeR2(http.server.BaseHTTPRequestHandler):
    """swarmd's /state/<machine>/... and /state/artifacts/... (src/state.ts), kept in memory."""
    objects = {}    # machine-scoped key -> (version, bytes, meta)
    artifacts = {}  # artifact relPath -> {"body": bytes, "sha256": str, "mtime": float, "contentType": str}
    trash = {}      # trash key -> dict
    puts = []       # list of artifact PUT keys for counting uploads
    artifacts_get_delay = 0.0

    def log_message(self, *args):
        pass

    def _parsed(self):
        path = urllib.parse.unquote(self.path)
        if path.startswith("/state/artifacts/"):
            return "artifacts", path[len("/state/artifacts/"):]
        return "machine", path.split("/", 3)[3]

    def do_GET(self):
        kind, key = self._parsed()
        if kind == "artifacts":
            if self.artifacts_get_delay > 0:
                time.sleep(self.artifacts_get_delay)
            if key == "" or key.endswith("/"):
                prefix = key
                items = [
                    {
                        "key": k,
                        "size": len(v["body"]),
                        "mtime": v["mtime"],
                        "sha256": v["sha256"],
                        "contentType": v["contentType"],
                        "uploaded": v["mtime"],
                    }
                    for k, v in sorted(self.artifacts.items())
                    if k.startswith(prefix)
                ]
                body = json.dumps({"items": items}).encode()
            elif key in self.artifacts:
                body = self.artifacts[key]["body"]
            else:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if key == "":
            items = [{"key": k, "version": v, "size": len(b), "meta": m} for k, (v, b, m) in sorted(self.objects.items())]
            body = json.dumps({"items": items}).encode()
        elif key in self.objects:
            body = self.objects[key][1]
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_PUT(self):
        kind, key = self._parsed()
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if key == getattr(self.server, "reject_put", None):
            self.send_error(503)
            return
        if kind == "artifacts":
            sha = self.headers.get("X-Artifact-Sha256") or hashlib.sha256(body).hexdigest()
            mtime = float(self.headers.get("X-Artifact-Mtime") or time.time())
            ctype = self.headers.get("Content-Type") or "application/octet-stream"
            self.artifacts[key] = {"body": body, "sha256": sha, "mtime": mtime, "contentType": ctype}
            self.puts.append(key)
            out = json.dumps({"ok": True, "key": key, "sha256": sha, "mtime": mtime, "size": len(body)}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return

        version = int(self.headers["X-State-Version"])
        kept = self.objects.get(key, (0,))[0]
        if kept >= version:
            out = json.dumps({"version": kept}).encode()
            self.send_response(409)
        else:
            self.objects[key] = (version, body, json.loads(self.headers["X-State-Meta"]))
            out = b"{}"
            self.send_response(200)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_DELETE(self):
        kind, key = self._parsed()
        if kind == "artifacts":
            old = self.artifacts.pop(key, None)
            if old is not None:
                self.trash[key] = old
            out = json.dumps({"ok": True, "trashed": old is not None}).encode()
        else:
            self.objects.pop(key, None)
            out = b'{"ok": true}'
        self.send_response(200)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


class Session:
    source = "claude"

    def __init__(self, sid, cwd):
        self.id, self.cwd, self.effective_cwd = sid, cwd, cwd


class Store:
    def __init__(self, cwd):
        self.sessions = {"s1": Session("s1", cwd)}
        self.imported = []
        self.turn = 0
        self.org = {"sections": [], "sessions": {}}

    def org_blob(self):
        return json.dumps(self.org, sort_keys=True).encode()

    def restore_org(self, org):
        self.org = org

    def get(self, sid):
        if sid not in self.sessions:
            raise KeyError(sid)
        return self.sessions[sid]

    def export_conversation(self, s):
        self.turn += 1
        return _archive({"session_id": s.id, "cwd": s.cwd, "turn": self.turn, "engine": "claude-code"})

    def import_conversation(self, sid, blob, restore=False):
        self.imported.append((sid, moving.read_meta(blob), restore))


def _archive(meta):
    import io
    import tarfile
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        moving._add_bytes(tar, "meta.json", json.dumps(meta).encode())
    return out.getvalue()


class StateTest(unittest.TestCase):
    def setUp(self):
        FakeR2.objects = {}
        FakeR2.artifacts = {}
        FakeR2.trash = {}
        FakeR2.puts = []
        FakeR2.artifacts_get_delay = 0.0
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeR2)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.tmp = tempfile.TemporaryDirectory()
        home = self.tmp.name
        os.makedirs(os.path.join(home, ".config", "agentix"))
        for name, value in (("machine", "cloud"), ("runner.key", "k")):
            with open(os.path.join(home, ".config", "agentix", name), "w") as f:
                f.write(value)
        self.repo = os.path.join(home, "repo")
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        with open(os.path.join(self.repo, "a.txt"), "w") as f:
            f.write("a")
        self.patches = [
            mock.patch.object(state, "ENABLED", True),
            mock.patch.object(state, "HOME", home),
            mock.patch.object(state, "BASE", "http://127.0.0.1:%d" % self.server.server_address[1]),
            mock.patch.object(state, "VERSIONS", os.path.join(home, "versions.json")),
            mock.patch.object(state, "_versions", {}),
            mock.patch.object(state, "_store", None),
            mock.patch.object(state, "_artifacts_restore_in_progress", False),
            mock.patch.object(state, "_artifacts_restore_thread", None),
            mock.patch.object(state, "_artifacts_queued", set()),
            mock.patch.object(state, "_worker_started", False),
            mock.patch.object(state, "_restored", threading.Event()),
            mock.patch.object(state, "_artifacts_restored", threading.Event()),
            mock.patch.object(state, "_deferred_saves", set()),
            mock.patch.object(state, "_pending_sids", set()),
            mock.patch.object(state, "_failed_writes", set()),
            mock.patch.object(state, "_org_blob", None),
            mock.patch.object(state, "_jobs", queue.Queue()),
            mock.patch.object(state, "_pending", 0),
        ]
        for p in self.patches:
            p.start()
        self.store = Store(self.repo)
        state._store = self.store
        state._restored.set()
        state._artifacts_restored.set()

    def tearDown(self):
        if state._artifacts_restore_thread is not None:
            state._artifacts_restore_thread.join(timeout=5)
        for p in reversed(self.patches):
            p.stop()
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def test_save_writes_conversation_without_worktree_snapshot(self):
        state._save("s1")
        state._save("s1")
        self.assertEqual(FakeR2.objects["conv/s1"][0], 2)
        self.assertFalse(any(k.startswith("ws/") for k in FakeR2.objects))
        self.assertEqual(moving.read_meta(FakeR2.objects["conv/s1"][1])["turn"], 2)

    def test_an_instance_that_fell_behind_takes_the_kept_version(self):
        FakeR2.objects["conv/s1"] = (7, _archive({"session_id": "s1"}), {})
        state._save("s1")
        self.assertEqual(FakeR2.objects["conv/s1"][0], 8)
        self.assertEqual(state._versions["conv/s1"]["version"], 8)

    def test_restore_takes_only_what_is_newer_and_skips_legacy_ws_keys(self):
        state._save("s1")
        FakeR2.objects["ws/home/ada/repo"] = (3, b"old-worktree-blob", {})
        self.assertEqual(state.restore(), 0)  # this instance wrote conv/s1, ignores ws/
        state._versions.clear()
        self.assertEqual(state.restore(), 1)
        self.assertEqual([(sid, restore) for sid, _, restore in self.store.imported], [("s1", True)])
        self.assertNotIn("ws/home/ada/repo", state._versions)
        self.assertEqual(state.restore(), 0)

    def test_flush_waits_for_queued_saves_and_syncs_artifacts(self):
        threading.Thread(target=state._work, daemon=True).start()
        os.makedirs(os.path.join(state.artifacts_dir(), "ws-art"), exist_ok=True)
        with open(os.path.join(state.artifacts_dir(), "ws-art", "notes.md"), "w", encoding="utf-8") as f:
            f.write("# Notes\n")
        state.save("s1")
        state.save("missing")
        self.assertTrue(state.flush(30))
        self.assertIn("conv/s1", FakeR2.objects)
        self.assertIn("ws-art/notes.md", FakeR2.artifacts)

    def test_failed_conversation_write_needs_a_successful_save_of_the_same_conversation(self):
        threading.Thread(target=state._work, daemon=True).start()
        self.server.reject_put = "conv/s1"
        state.save("s1")
        self.assertFalse(state.flush(10))
        self.assertNotIn("conv/s1", FakeR2.objects)
        self.server.reject_put = None
        state.save_org(self.store.org_blob())
        self.assertFalse(state.flush(10))
        self.assertIn("org", FakeR2.objects)
        state.save("s1")
        self.assertTrue(state.flush(10))
        self.assertIn("conv/s1", FakeR2.objects)

    def test_a_services_folder_goes_to_r2_when_it_changed_and_comes_back(self):
        folder = os.path.join(self.tmp.name, "coord")
        os.makedirs(os.path.join(folder, "state"))
        with open(os.path.join(folder, "state", "cursor.json"), "w") as f:
            f.write('{"line": 3}')
        self.assertTrue(state.save_folder(folder))
        self.assertFalse(state.save_folder(folder))  # unchanged
        key = state.files_key(folder)
        self.assertEqual(FakeR2.objects[key][0], 1)
        # Another instance with an empty disk takes it back.
        os.remove(os.path.join(folder, "state", "cursor.json"))
        state._versions.clear()
        self.assertEqual(state.restore(), 1)
        with open(os.path.join(folder, "state", "cursor.json")) as f:
            self.assertEqual(f.read(), '{"line": 3}')
        self.assertFalse(state.save_folder(folder))  # what it restored is what R2 has

    def test_a_folder_is_not_replaced_before_the_restore_or_by_an_empty_one(self):
        # 2026-12-06: a new instance wrote its still empty Claude login folders a minute after start, while the
        # restore ran, over the logins R2 kept, and then skipped them as its own newer write.
        folder = os.path.join(self.tmp.name, "login")
        os.makedirs(folder)
        with open(os.path.join(folder, ".credentials.json"), "w") as f:
            f.write('{"token": 1}')
        self.assertTrue(state.save_folder(folder))
        key = state.files_key(folder)
        os.remove(os.path.join(folder, ".credentials.json"))
        state._versions.clear()
        state._restored.clear()  # a new instance with an empty disk, its restore not done
        self.assertFalse(state.save_folder(folder))
        self.assertEqual(FakeR2.objects[key][0], 1)
        self.assertEqual(state.restore(), 1)
        with open(os.path.join(folder, ".credentials.json")) as f:
            self.assertEqual(f.read(), '{"token": 1}')
        os.remove(os.path.join(folder, ".credentials.json"))  # emptied later: R2 keeps the login
        self.assertFalse(state.save_folder(folder))
        self.assertEqual(FakeR2.objects[key][0], 1)

    def test_a_failed_listing_keeps_folders_from_r2(self):
        folder = os.path.join(self.tmp.name, "login")
        os.makedirs(folder)
        with open(os.path.join(folder, "a"), "w") as f:
            f.write("a")
        state._restored.clear()
        with mock.patch.object(state, "_request", side_effect=OSError("down")):
            self.assertEqual(state.catch_up(), 0)
        self.assertFalse(state.save_folder(folder))

    def test_catch_up_takes_what_the_replaced_instance_wrote_after_the_restore(self):
        state._save("s1")
        self.assertEqual(state.restore(), 0)
        FakeR2.objects["conv/s1"] = (FakeR2.objects["conv/s1"][0] + 1, FakeR2.objects["conv/s1"][1], {})
        self.assertEqual(state.catch_up(), 1)
        self.assertEqual(self.store.imported[-1][0], "s1")
        self.assertEqual(state.catch_up(), 0)

    def test_the_chat_list_organization_is_kept_apart_and_wins_over_what_conversations_bring(self):
        # app-bugs#172: a conversation archived after its last turn came back unarchived and pinned from its archive.
        threading.Thread(target=state._work, daemon=True).start()
        self.store.org = {"sections": ["Work"], "sessions": {"s1": {"archived": True}}}
        state.save_org(self.store.org_blob())
        self.assertTrue(state.flush(30))
        self.assertEqual(json.loads(FakeR2.objects["org"][1]), self.store.org)
        state.save_org(self.store.org_blob())  # unchanged: not written again
        self.assertTrue(state.flush(30))
        self.assertEqual(FakeR2.objects["org"][0], 1)
        # A new disk: the conversation's archive brings back its old organization, R2's replaces it.
        state._save("s1")
        self.store.org = {"sections": [], "sessions": {"s1": {"pinned": 1796000000}}}
        state._versions.clear()
        state._restored.clear()
        state.save_org(self.store.org_blob())  # before the restore is done: held back
        self.assertEqual(FakeR2.objects["org"][0], 1)
        self.assertEqual(state.restore(), 2)
        self.assertEqual(self.store.org, {"sections": ["Work"], "sessions": {"s1": {"archived": True}}})
        self.assertTrue(state.flush(30))
        self.assertEqual(FakeR2.objects["org"][0], 1)

    def test_an_instance_with_nothing_in_r2_puts_its_organization_up_after_the_restore(self):
        threading.Thread(target=state._work, daemon=True).start()
        self.store.org = {"sections": [], "sessions": {"s1": {"archived": True}}}
        state.restore()
        self.assertTrue(state.flush(30))
        self.assertEqual(json.loads(FakeR2.objects["org"][1]), self.store.org)

    def test_artifacts_incremental_sha256_sync_and_soft_delete(self):
        agent_dir = os.path.join(state.artifacts_dir(), "ws-art", "sub")
        shared_dir = os.path.join(state.artifacts_dir(), "shared")
        os.makedirs(agent_dir, exist_ok=True)
        os.makedirs(shared_dir, exist_ok=True)

        p1 = os.path.join(agent_dir, "方案.md")
        p2 = os.path.join(shared_dir, "ref.json")
        with open(p1, "w", encoding="utf-8") as f:
            f.write("# v1\n")
        with open(p2, "w", encoding="utf-8") as f:
            f.write('{"a":1}')

        # First sync uploads both files
        res1 = state.sync_artifacts_now()
        self.assertEqual(res1, {"uploaded": 2, "deleted": 0})
        self.assertEqual(FakeR2.artifacts["ws-art/sub/方案.md"]["contentType"], "text/markdown; charset=utf-8")
        self.assertEqual(FakeR2.artifacts["shared/ref.json"]["contentType"], "application/json; charset=utf-8")

        # Second sync with no changes uploads nothing
        FakeR2.puts.clear()
        self.assertEqual(state.sync_artifacts_now(), {"uploaded": 0, "deleted": 0})
        self.assertEqual(FakeR2.puts, [])

        # Touch mtime without changing content -> sha256 matches, still zero uploads!
        st1 = os.stat(p1)
        os.utime(p1, (st1.st_mtime + 10, st1.st_mtime + 10))
        self.assertEqual(state.sync_artifacts_now(), {"uploaded": 0, "deleted": 0})
        self.assertEqual(FakeR2.puts, [])

        # Modify content -> re-uploads only the modified file
        with open(p1, "w", encoding="utf-8") as f:
            f.write("# v2\n")
        self.assertEqual(state.sync_artifacts_now(), {"uploaded": 1, "deleted": 0})
        self.assertEqual(FakeR2.puts, ["ws-art/sub/方案.md"])
        self.assertEqual(FakeR2.artifacts["ws-art/sub/方案.md"]["body"], b"# v2\n")

        # Delete local file -> soft-deletes in R2
        os.remove(p1)
        self.assertEqual(state.sync_artifacts_now(), {"uploaded": 0, "deleted": 1})
        self.assertNotIn("ws-art/sub/方案.md", FakeR2.artifacts)
        self.assertIn("ws-art/sub/方案.md", FakeR2.trash)
        self.assertNotIn("artifacts/ws-art/sub/方案.md", state._versions)

    def test_artifacts_skips_files_over_50mb_limit(self):
        agent_dir = os.path.join(state.artifacts_dir(), "ws-art")
        os.makedirs(agent_dir, exist_ok=True)
        big = os.path.join(agent_dir, "big.bin")
        with open(big, "wb") as f:
            f.write(b"x" * 20)
        with mock.patch.object(state, "ARTIFACT_MAX_BYTES", 10):
            res = state.sync_artifacts_now()
        self.assertEqual(res, {"uploaded": 0, "deleted": 0})
        self.assertEqual(FakeR2.artifacts, {})

    def test_restore_pulls_artifacts_in_background_without_blocking_and_preserves_newer_local(self):
        old_mtime = 1733280000.5
        body_remote = b"# Restored from R2\n"
        FakeR2.artifacts["ws-art/plan.md"] = {
            "body": body_remote,
            "sha256": hashlib.sha256(body_remote).hexdigest(),
            "mtime": old_mtime,
            "contentType": "text/markdown; charset=utf-8",
        }
        body_newer = b"# Older R2 copy\n"
        FakeR2.artifacts["shared/keep.md"] = {
            "body": body_newer,
            "sha256": hashlib.sha256(body_newer).hexdigest(),
            "mtime": old_mtime,
            "contentType": "text/markdown; charset=utf-8",
        }
        # Pre-create a strictly newer local shared/keep.md that must NOT be clobbered
        os.makedirs(os.path.join(state.artifacts_dir(), "shared"), exist_ok=True)
        keep_path = os.path.join(state.artifacts_dir(), "shared", "keep.md")
        with open(keep_path, "wb") as f:
            f.write(b"# Newer local copy\n")
        os.utime(keep_path, (old_mtime + 100, old_mtime + 100))

        # Add artificial delay to artifacts GET to prove restore() does not block on downloads
        FakeR2.artifacts_get_delay = 0.25
        t0 = time.monotonic()
        state.restore()
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 0.2)
        self.assertIsNotNone(state._artifacts_restore_thread)
        state._artifacts_restore_thread.join(timeout=5)

        restored_path = os.path.join(state.artifacts_dir(), "ws-art", "plan.md")
        self.assertTrue(os.path.isfile(restored_path))
        with open(restored_path, "rb") as f:
            self.assertEqual(f.read(), body_remote)
        self.assertAlmostEqual(os.stat(restored_path).st_mtime, old_mtime, places=2)
        with open(keep_path, "rb") as f:
            self.assertEqual(f.read(), b"# Newer local copy\n")

    def test_abort_waits_stops_busy_export_immediately(self):
        state._stopping.clear()
        self.addCleanup(state._stopping.clear)

        def busy_export(_s):
            raise RuntimeError("conversation still at work")

        with mock.patch.object(self.store, "export_conversation", side_effect=busy_export):
            threading.Timer(0.15, state.abort_waits).start()
            t0 = time.monotonic()
            res = state._export(self.store.sessions["s1"])
            elapsed = time.monotonic() - t0
        self.assertIsNone(res)
        self.assertLess(elapsed, 1.0)

    def test_in_place_restart_marker_is_one_shot_and_preserves_pending_saves(self):
        marker = os.path.join(self.tmp.name, "in-place-restart.json")
        with mock.patch.object(state, "IN_PLACE_MARKER", marker):
            state.restore()
            state._artifacts_restore_thread.join(timeout=5)
            # Needs r2-versions.json on disk (cold/fresh disk must never skip restore).
            state._save_versions()
            with state._lock:
                state._pending_sids.add("s1")
            self.assertTrue(state.mark_in_place_restart())
            self.assertTrue(os.path.isfile(marker))

            ok, pending = state.consume_in_place_restart()
            self.assertTrue(ok)
            self.assertEqual(pending, ["s1"])
            self.assertFalse(os.path.exists(marker))
            # Second call is False (strictly one-shot).
            self.assertEqual(state.consume_in_place_restart(), (False, []))

            # Expired marker is unlinked and rejected (cold restore still runs).
            with open(marker, "w") as f:
                json.dump({"ts": time.time() - 300, "pid": 1, "pending_saves": ["s1"]}, f)
            self.assertEqual(state.consume_in_place_restart(), (False, []))
            self.assertFalse(os.path.exists(marker))

            # The version index may not exist yet even on a disk with local edits.
            os.remove(state.VERSIONS)
            with open(marker, "w") as f:
                json.dump({"ts": time.time(), "pid": 1, "pending_saves": ["s1", "absent"]}, f)
            self.assertEqual(state.consume_in_place_restart(), (False, ["s1"]))
            self.assertFalse(os.path.exists(marker))

            # The same marker on an empty disk cannot skip recovery or upload anything.
            self.store.sessions.clear()
            with open(marker, "w") as f:
                json.dump({"ts": time.time(), "pid": 1, "pending_saves": ["s1"]}, f)
            self.assertEqual(state.consume_in_place_restart(), (False, []))
            self.assertFalse(os.path.exists(marker))

    def test_unverified_restart_keeps_pending_saves_until_recovery(self):
        marker = os.path.join(self.tmp.name, "in-place-restart.json")
        with mock.patch.object(state, "IN_PLACE_MARKER", marker):
            state._save_versions()
            with open(marker, "w") as f:
                json.dump({"ts": time.time(), "pending_saves": ["s1"]}, f)
            ok, pending = state.consume_in_place_restart()
            self.assertFalse(ok)
            self.assertEqual(pending, ["s1"])
            state.defer_saves(pending)
            state._restored.clear()
            os.remove(state.VERSIONS)
            self.assertTrue(state.mark_in_place_restart())
            self.assertEqual(state.consume_in_place_restart(), (False, ["s1"]))
            self.assertFalse(state.flush(0))
            state.restore()
            self.assertFalse(state._deferred_saves)
            threading.Thread(target=state._work, daemon=True).start()
            self.assertTrue(state.flush(10))
            self.assertIn("conv/s1", FakeR2.objects)

    def test_skip_restore_in_place_sets_restored_and_queues_async_sync(self):
        state._restored.clear()
        saved = []
        synced = []
        org_saved = []
        with mock.patch.object(state, "save", side_effect=saved.append), \
             mock.patch.object(state, "sync_artifacts", side_effect=synced.append), \
             mock.patch.object(state, "save_org", side_effect=org_saved.append), \
             mock.patch.object(state, "_worker_started", True):
            state.skip_restore_in_place(["s1"])
        self.assertTrue(state._restored.is_set())
        self.assertEqual(saved, ["s1"])
        self.assertEqual(synced, [None])
        self.assertEqual(len(org_saved), 1)


if __name__ == "__main__":
    unittest.main()
