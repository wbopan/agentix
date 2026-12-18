import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

import services


class SupervisorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.config = os.path.join(self.tmp.name, "environment.json")
        self.marker = os.path.join(self.tmp.name, "runs")
        self.mounts = os.path.join(self.tmp.name, "mounts")
        spec = {"name": "beat", "command": "sh -c 'echo x >> %s; sleep 30'" % self.marker}
        with open(self.config, "w") as f:
            json.dump({"services": [spec]}, f)
        # Nothing may reach the real HOME or its running `beat` service: the child shells inherit this environment.
        self.patches = [mock.patch.dict(os.environ, HOME=self.tmp.name),
                        mock.patch.object(services, "HOME", self.tmp.name),
                        mock.patch.object(services, "PATH", "/usr/local/bin:/usr/bin:/bin"),
                        mock.patch.object(services, "CONFIG", self.config),
                        mock.patch.object(services, "DIR", os.path.join(self.tmp.name, "services")),
                        mock.patch.object(services, "PROC_MOUNTS", self.mounts),
                        mock.patch.object(services, "DRIVE_UNMOUNT_TIMEOUT", 5),
                        mock.patch.object(services.state, "save_folder", lambda path: False)]
        for p in self.patches:
            p.start()
        self.sup = services.Supervisor()

    def test_link_calls_never_wait_for_a_slow_save(self):
        # The link calls these on its event loop; an R2 save in tick() must not hold them (2026-12-15).
        import threading
        started, release = threading.Event(), threading.Event()

        def slow(path):
            started.set()
            release.wait(10)
            return False

        with open(self.config, "w") as f:
            json.dump({"services": [{"name": "beat", "command": "sleep 30", "state": "~/st"}]}, f)
        self.sup.connected()
        self.sup.up_since -= services.START_AFTER + 1
        with mock.patch.object(services.state, "save_folder", slow):
            t = threading.Thread(target=self.sup.tick)
            t.start()
            self.assertTrue(started.wait(5))
            began = time.monotonic()
            self.sup.disconnected()
            self.sup.connected()
            self.assertLess(time.monotonic() - began, 0.5)
            self.assertTrue(self.sup.lock.acquire(timeout=0.5))
            self.sup.lock.release()
            release.set()
            t.join(5)

    def tearDown(self):
        self.sup.halt()
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def runs(self, expect=1):
        count = 0
        for _ in range(50):
            if os.path.exists(self.marker):
                with open(self.marker) as f:
                    count = len(f.read().split())
                if count >= expect:
                    return count
            time.sleep(0.05)
        return count

    def test_reads_wrapped_bootstrap_environment_json(self):
        spec = {"name": "wrapped", "command": "sh -c 'sleep 30'"}
        with open(self.config, "w") as f:
            json.dump({"name": "environment", "version": 4, "body": {"machine": "cloud", "services": [spec]}}, f)
        self.assertEqual(services.configured(), {"wrapped": spec})

    def test_starts_only_once_the_link_has_been_up_a_while(self):
        self.sup.tick()
        self.sup.connected()
        self.sup.tick()
        self.assertFalse(self.sup.procs)
        self.sup.up_since -= services.START_AFTER
        self.sup.tick()
        self.assertTrue(self.sup._alive("beat"))
        self.assertEqual(self.runs(), 1)
        self.sup.tick()  # running: not started again
        self.assertEqual(self.runs(), 1)

    def test_a_restarted_runner_takes_over_instead_of_starting_another(self):
        self.sup.connected()
        self.sup.up_since -= services.START_AFTER
        self.sup.tick()
        pid = self.sup.procs["beat"]["pid"]
        other = services.Supervisor()
        self.assertEqual(other.procs["beat"]["pid"], pid)
        other.connected()
        other.up_since -= services.START_AFTER
        other.tick()
        self.assertEqual(self.runs(), 1)

    def test_an_exited_process_comes_back_and_the_link_down_stops_it(self):
        self.sup.connected()
        self.sup.up_since -= services.START_AFTER
        self.sup.tick()
        self.assertEqual(self.runs(1), 1)
        os.killpg(self.sup.procs["beat"]["pid"], 9)
        time.sleep(0.2)
        self.sup.tick()  # noticed: waits before starting again
        self.assertFalse(self.sup._alive("beat"))
        self.sup.procs["beat"]["next"] = time.monotonic() - 1
        self.sup.tick()
        self.assertTrue(self.sup._alive("beat"))
        self.assertEqual(self.runs(2), 2)
        pid = self.sup.procs["beat"]["pid"]
        self.sup.disconnected()
        self.sup.down_since -= services.STOP_AFTER
        self.sup.tick()
        self.assertFalse(self.sup.active)
        self.assertIsNone(services._started_at(pid))

    def test_halt_silently_skips_drive_unmount_when_not_mounted(self):
        with mock.patch.object(services.subprocess, "run") as run_mock:
            self.sup.halt()
        run_mock.assert_not_called()

    def test_halt_unmounts_mounted_drive_with_fusermount3(self):
        mount_dir = os.path.join(self.tmp.name, "drive")
        with open(self.mounts, "w") as f:
            f.write(f"gdrive: {mount_dir} fuse.rclone rw,nosuid,nodev 0 0\n")

        seen = []

        def fake_run(cmd, **kwargs):
            seen.append(cmd)
            if cmd and os.path.basename(cmd[0]).startswith("fusermount"):
                with open(self.mounts, "w") as f:
                    f.write("")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        def fake_which(name):
            return {"sync": "/bin/sync", "fusermount3": "/usr/bin/fusermount3"}.get(name)

        with mock.patch.object(services.shutil, "which", side_effect=fake_which), mock.patch.object(
            services.subprocess, "run", side_effect=fake_run
        ):
            self.sup.halt()

        self.assertIn(["sync"], seen)
        self.assertIn(["/usr/bin/fusermount3", "-u", mount_dir], seen)
        self.assertFalse(services._is_drive_mounted(mount_dir))

    def test_halt_signals_rclone_pid_to_flush_vfs_before_unmount(self):
        mount_dir = os.path.join(self.tmp.name, "drive")
        flushed_marker = os.path.join(self.tmp.name, "vfs-flushed")
        with open(self.mounts, "w") as f:
            f.write(f"gdrive: {mount_dir} fuse.rclone rw 0 0\n")

        # Dummy child simulating rclone mount: traps SIGTERM, flushes VFS cache, clears mount, and exits 0.
        script = (
            "import signal, sys, time\n"
            "def on_term(sig, frame):\n"
            f"    open({flushed_marker!r}, 'w').write('ok')\n"
            f"    open({self.mounts!r}, 'w').write('')\n"
            "    sys.exit(0)\n"
            "signal.signal(signal.SIGTERM, on_term)\n"
            "while True: time.sleep(0.1)\n"
        )
        proc = subprocess.Popen([sys.executable, "-c", script], start_new_session=True)
        self.addCleanup(lambda: (proc.kill(), proc.wait()) if proc.poll() is None else None)
        time.sleep(0.15)
        started = services._started_at(proc.pid)
        self.assertIsNotNone(started)
        pid_path = services._drive_pid_path()
        with open(pid_path, "w") as f:
            json.dump({"pid": proc.pid, "started": started, "mount": mount_dir, "remote": "gdrive"}, f)

        seen_unmount = []
        orig_run = services.subprocess.run

        def track_run(cmd, **kwargs):
            if cmd and os.path.basename(cmd[0]).startswith(("fusermount", "umount")):
                seen_unmount.append(cmd)
            return orig_run(cmd, **kwargs)

        with mock.patch.object(services.subprocess, "run", side_effect=track_run):
            self.sup.halt()

        self.assertEqual(proc.wait(timeout=3), 0)
        self.assertTrue(os.path.exists(flushed_marker))
        self.assertFalse(services._is_drive_mounted(mount_dir))
        self.assertFalse(os.path.exists(pid_path))
        # rclone itself unmounted cleanly after flushing VFS, so no forced fusermount3 needed.
        self.assertEqual(seen_unmount, [])

    def test_halt_unmounts_custom_drive_mount_from_config(self):
        custom_mount = os.path.join(self.tmp.name, "my-gdrive")
        with open(self.config, "w") as f:
            json.dump({"body": {"drive": {"enabled": True, "mount": "~/my-gdrive"}, "services": []}}, f)
        with open(self.mounts, "w") as f:
            f.write(f"gdrive: {custom_mount} fuse.rclone rw 0 0\n")

        seen = []

        def fake_run(cmd, **kwargs):
            seen.append(cmd)
            if cmd and os.path.basename(cmd[0]).startswith("fusermount"):
                with open(self.mounts, "w") as f:
                    f.write("")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        def fake_which(name):
            return {"sync": "/bin/sync", "fusermount": "/usr/bin/fusermount"}.get(name)

        with mock.patch.object(services.shutil, "which", side_effect=fake_which), mock.patch.object(
            services.subprocess, "run", side_effect=fake_run
        ):
            self.sup.halt()

        self.assertIn(["/usr/bin/fusermount", "-u", custom_mount], seen)

    def test_halt_clears_up_since_and_shutdown_prevents_restart(self):
        self.sup.connected()
        self.sup.up_since -= services.START_AFTER
        self.sup.tick()
        self.assertEqual(self.runs(1), 1)
        # Regular halt clears up_since so a subsequent tick during shutdown cannot immediately re-enable services.
        self.sup.halt()
        self.assertFalse(self.sup.active)
        self.assertIsNone(self.sup.up_since)
        self.sup.tick()
        self.assertFalse(self.sup.active)
        self.assertEqual(self.runs(1), 1)

        # Reconnect can start again after a non-shutdown halt, but shutdown=True permanently blocks restarts.
        self.sup.connected()
        self.sup.up_since -= services.START_AFTER
        self.sup.tick()
        self.assertEqual(self.runs(2), 2)
        self.sup.halt(shutdown=True)
        self.sup.connected()
        self.assertIsNone(self.sup.up_since)
        self.sup.up_since = time.monotonic() - services.START_AFTER - 10
        self.sup.tick()
        self.assertFalse(self.sup.active)
        self.assertEqual(self.runs(2), 2)


if __name__ == "__main__":
    unittest.main()
