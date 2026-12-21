import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sandbox  # noqa: E402


def git(cwd, *args):
    subprocess.run(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", *args], check=True,
                   capture_output=True, text=True)


class HomeCase(unittest.TestCase):
    """A throwaway home with a base repository, its origin and the worktrees of a few agents."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.h = os.path.realpath(self.tmp.name)
        self.wt = os.path.join(self.h, "worktrees")
        self.base = os.path.join(self.h, "projects", "repo")
        origin = os.path.join(self.h, "origin.git")
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", origin], check=True)
        subprocess.run(["git", "init", "-q", "-b", "main", self.base], check=True)
        with open(os.path.join(self.base, ".gitignore"), "w") as f:
            f.write("node_modules/\n.venv/\n")
        git(self.base, "add", ".gitignore")
        git(self.base, "commit", "-qm", "init")
        git(self.base, "remote", "add", "origin", origin)
        git(self.base, "push", "-q", "origin", "main")
        git(self.base, "fetch", "-q", "origin")

    def tearDown(self):
        self.tmp.cleanup()

    def worktree(self, agent, push=True):
        path = os.path.join(self.wt, agent, "repo")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        git(self.base, "worktree", "add", "-q", path, "-b", agent)
        if push:
            git(path, "push", "-q", "-u", "origin", agent)
        return path


class ResolveTest(unittest.TestCase):
    def test_default_is_direct(self):
        with tempfile.TemporaryDirectory() as h:
            self.assertEqual(sandbox.configured(h), "direct")
            self.assertEqual(sandbox.resolve(h=h), "direct")

    def test_saved_choice_and_unknown(self):
        with tempfile.TemporaryDirectory() as h:
            os.makedirs(os.path.dirname(sandbox.config_path(h)))
            with open(sandbox.config_path(h), "w") as f:
                f.write("auto\n")
            self.assertEqual(sandbox.configured(h), "auto")
            with open(sandbox.config_path(h), "w") as f:
                f.write("docker\n")
            self.assertEqual(sandbox.configured(h), "direct")
        with self.assertRaises(sandbox.SandboxError):
            sandbox.resolve("srt")

    def test_auto_falls_back_and_named_missing_fails(self):
        with mock.patch.object(sandbox, "available", side_effect=lambda b: b == "direct"):
            self.assertEqual(sandbox.resolve("auto"), "direct")
            with self.assertRaises(sandbox.SandboxError):
                sandbox.resolve("bwrap")
        with mock.patch.object(sandbox, "available", side_effect=lambda b: b in ("direct", "seatbelt")):
            self.assertEqual(sandbox.resolve("auto"), "seatbelt")

    def test_available_runs_a_real_probe(self):
        sandbox._WORKS.pop("bwrap", None)
        with mock.patch.object(sandbox.sys, "platform", "linux"), \
                mock.patch.object(sandbox, "_bwrap", return_value="/usr/bin/bwrap"), \
                mock.patch.object(sandbox.subprocess, "run",
                                  return_value=subprocess.CompletedProcess([], 1, b"", b"pivot_root")) as run:
            self.assertFalse(sandbox.available("bwrap"))  # installed, but cannot mount (a container)
            run.assert_called_once()
        sandbox._WORKS.pop("bwrap", None)


class ArgvTest(HomeCase):
    def test_thread_root(self):
        a = self.worktree("agent-a")
        self.assertEqual(sandbox.thread_root(a, self.h), os.path.join(self.wt, "agent-a"))
        self.assertEqual(sandbox.thread_root(os.path.join(a, "sub"), self.h), os.path.join(self.wt, "agent-a"))
        self.assertEqual(sandbox.thread_root(self.h, self.h), self.h)
        self.assertEqual(sandbox.thread_root(self.wt, self.h), self.wt)

    def test_bwrap_hides_other_threads_and_keeps_git_admin(self):
        a = self.worktree("agent-a")
        self.worktree("agent-b")
        outside = tempfile.mkdtemp()
        self.addCleanup(os.rmdir, outside)
        argv = sandbox.bwrap_argv(["claude", "-p", "x"], a, "1.ab", h=self.h, env={"CODEX_HOME": outside})
        joined = " ".join(argv)
        root = os.path.join(self.wt, "agent-a")
        self.assertIn("--ro-bind / /", joined)
        self.assertIn("--bind %s %s" % (self.h, self.h), joined)
        self.assertIn("--bind %s %s" % (os.path.realpath(outside), os.path.realpath(outside)), joined)
        # ~/worktrees becomes empty, then only the thread's own folder comes back.
        i = argv.index(self.wt)
        self.assertEqual(argv[i - 1], "--tmpfs")
        self.assertEqual(argv[i + 1:i + 4], ["--bind", root, root])
        admin = os.path.join(self.base, ".git", "worktrees")
        self.assertIn("--ro-bind %s %s" % (admin, admin), joined)
        self.assertIn("--bind %s/repo %s/repo" % (admin, admin), joined)
        self.assertNotIn("agent-b", joined)
        tmp = sandbox.scratch(root, self.h)
        self.assertIn("--bind %s /tmp" % tmp, joined)
        for flag in ("--unshare-pid", "--die-with-parent"):
            self.assertIn(flag, argv)
        self.assertNotIn("--unshare-net", argv)  # the host's network, no proxy per sandbox
        self.assertIn("--setenv %s 1.ab" % sandbox.RUN_TAG, joined)
        self.assertEqual(argv[-4:], ["--", "claude", "-p", "x"])

    def test_bwrap_outside_worktrees_keeps_home_whole(self):
        argv = sandbox.bwrap_argv(["true"], self.h, "1.ab", h=self.h, env={})
        self.assertNotIn(self.wt, argv)

    def test_seatbelt_profile(self):
        a = self.worktree("agent-a")
        argv = sandbox.seatbelt_argv(["codex"], a, h=self.h, env={})
        self.assertEqual(argv[0], sandbox.SANDBOX_EXEC)
        params = dict(argv[i + 1].split("=", 1) for i, x in enumerate(argv) if x == "-D")
        self.assertEqual(params["ROOT"], os.path.join(self.wt, "agent-a"))
        self.assertEqual(params["WORKTREES"], self.wt)
        profile = argv[argv.index("-p") + 1]
        self.assertIn('(deny file-read* file-write* (subpath (param "WORKTREES"))', profile)
        self.assertLess(profile.index("deny file-read* file-write*"), profile.index('(allow file-read* file-write* (subpath (param "ROOT"))'))
        self.assertIn('(allow file-write* (subpath "%s/repo"))' % os.path.join(self.base, ".git", "worktrees"), profile)
        self.assertEqual(argv[-2:], ["TMPDIR=" + params["SCRATCH"], "codex"])

    def forge(self, agent, name, target):
        d = os.path.join(self.wt, agent, name)
        os.makedirs(d)
        with open(os.path.join(d, ".git"), "w") as f:
            f.write("gitdir: %s\n" % target)

    def test_forged_git_pointer_opens_nothing(self):
        a = self.worktree("agent-a")
        b = self.worktree("agent-b")
        shared = os.path.join(self.base, ".git", "worktrees")

        def points_at(n):
            with open(os.path.join(shared, n, "gitdir")) as f:
                return os.path.realpath(f.read().strip())

        other = next(os.path.join(shared, n) for n in os.listdir(shared) if points_at(n).startswith(b))
        mine = next(os.path.join(shared, n) for n in os.listdir(shared) if points_at(n).startswith(a))
        self.forge("agent-a", "pwn", "../../agent-b")  # at another thread
        self.forge("agent-a", "pwn2", other)  # at another thread's admin entry
        self.forge("agent-a", "pwn3", os.path.join(self.h, "worktrees"))
        argv = sandbox.bwrap_argv(["true"], a, "1.ab", h=self.h, env={})
        joined = " ".join(argv)
        self.assertNotIn("agent-b", joined)
        self.assertNotIn(other, joined)
        self.assertEqual(argv.count(self.wt), 1)  # only the --tmpfs, never bound back
        profile = sandbox.seatbelt_argv(["true"], a, h=self.h, env={})[-4]
        self.assertNotIn("agent-b", profile)
        self.assertNotIn(other, profile)
        self.assertEqual(sandbox.git_admin_dirs(os.path.join(self.wt, "agent-a"), self.h), [(shared, mine)])

    def test_other_project_protected_even_without_a_valid_local_registration(self):
        self.worktree("agent-b")
        shared = os.path.join(self.base, ".git", "worktrees")
        self.forge("agent-a", "other", os.path.join(shared, "missing"))
        cwd = os.path.join(self.wt, "agent-a", "other")
        os.symlink(self.base, os.path.join(self.h, "projects", "link-project"))
        os.makedirs(os.path.join(self.h, "projects", "link-git"))
        os.symlink(os.path.join(self.base, ".git"), os.path.join(self.h, "projects", "link-git", ".git"))
        os.makedirs(os.path.join(self.h, "projects", "link-admin", ".git"))
        os.symlink(shared, os.path.join(self.h, "projects", "link-admin", ".git", "worktrees"))
        argv = sandbox.bwrap_argv(["true"], cwd, "1.ab", h=self.h, env={})
        self.assertIn("--ro-bind %s %s" % (shared, shared), " ".join(argv))
        self.assertNotIn("projects/link-", " ".join(argv))
        profile = sandbox.seatbelt_argv(["true"], cwd, h=self.h, env={})[-4]
        self.assertIn('(deny file-write* (subpath "%s"))' % shared, profile)
        self.assertNotIn("projects/link-", profile)

    def test_two_worktrees_of_one_repo_both_writable(self):
        a = self.worktree("agent-a")
        a2 = os.path.join(self.wt, "agent-a", "repo2")
        git(self.base, "worktree", "add", "-q", a2, "-b", "agent-a2")
        shared = os.path.join(self.base, ".git", "worktrees")
        argv = sandbox.bwrap_argv(["true"], a, "1.ab", h=self.h, env={})
        ro = [i for i, x in enumerate(argv) if x == "--ro-bind" and argv[i + 1] == shared]
        self.assertEqual(len(ro), 1)
        owns = [i for i, x in enumerate(argv) if x == "--bind" and argv[i + 1].startswith(shared + os.sep)]
        self.assertEqual(len(owns), 2)
        self.assertTrue(all(i > ro[0] for i in owns))
        profile = sandbox.seatbelt_argv(["true"], a2, h=self.h, env={})[-4]
        deny = profile.index('(deny file-write* (subpath "%s"))' % shared)
        allows = [profile.index('(allow file-write* (subpath "%s"))' % o) for o in
                  sorted(os.path.join(shared, n) for n in os.listdir(shared))]
        self.assertEqual(profile.count('(deny file-write* (subpath "%s"))' % shared), 1)
        self.assertTrue(all(x > deny for x in allows))

    def test_seatbelt_outside_worktrees_leaves_them_alone(self):
        self.worktree("agent-a")
        for cwd in (self.h, os.path.join(self.h, "workspace")):
            os.makedirs(cwd, exist_ok=True)
            argv = sandbox.seatbelt_argv(["codex"], cwd, h=self.h, env={})
            params = dict(argv[i + 1].split("=", 1) for i, x in enumerate(argv) if x == "-D")
            profile = argv[argv.index("-p") + 1]
            self.assertNotIn("WORKTREES", profile)
            self.assertNotIn("ROOT", params)
            self.assertIn('(deny file-read* file-write* (subpath (param "SCRATCH_ROOT")))', profile)

    def test_switches_read_only_inside(self):
        a = self.worktree("agent-a")
        shims = os.path.join(self.h, ".local", "share", "agentix", "sandbox", "bin")
        os.makedirs(shims)
        os.makedirs(os.path.dirname(sandbox.config_path(self.h)))
        with open(sandbox.config_path(self.h), "w") as f:
            f.write("bwrap\n")
        argv = sandbox.bwrap_argv(["true"], a, "1.ab", h=self.h, env={})
        joined = " ".join(argv)
        self.assertIn("--ro-bind %s %s" % (os.path.dirname(shims), os.path.dirname(shims)), joined)
        self.assertIn("--ro-bind %s %s" % (sandbox.config_path(self.h), sandbox.config_path(self.h)), joined)
        self.assertGreater(joined.index("--ro-bind %s" % os.path.dirname(shims)), joined.index("--bind %s %s" % (self.h, self.h)))
        profile = sandbox.seatbelt_argv(["true"], a, h=self.h, env={})[-4]
        self.assertIn('(deny file-write* (subpath "%s"))' % os.path.dirname(shims), profile)
        self.assertIn('(deny file-write* (literal "%s"))' % sandbox.config_path(self.h), profile)

    def test_shim(self):
        with tempfile.TemporaryDirectory() as state:
            path = sandbox.shim("claude", "/opt/claude bin/claude", "bwrap", state)
            with open(path) as f:
                text = f.read()
            self.assertTrue(os.access(path, os.X_OK))
            self.assertIn("exec --backend bwrap -- '/opt/claude bin/claude' \"$@\"", text)
            before = os.stat(path).st_mtime_ns
            time.sleep(0.01)
            self.assertEqual(sandbox.shim("claude", "/opt/claude bin/claude", "bwrap", state), path)
            self.assertEqual(os.stat(path).st_mtime_ns, before)
        self.assertEqual(sandbox.prefix("direct"), [])
        self.assertEqual(sandbox.prefix("seatbelt")[-3:], ["--backend", "seatbelt", "--"])


class ReapTest(unittest.TestCase):
    def test_sweep_kills_only_runs_whose_supervisor_died(self):
        tagged = {101: "999999999.aa", 102: "%d.bb" % os.getpid(), 103: "not-a-run"}
        killed = []
        with mock.patch.object(sandbox, "_tagged", return_value=tagged), \
                mock.patch.object(sandbox, "_supervising", side_effect=lambda pid: pid == os.getpid()), \
                mock.patch.object(sandbox, "_kill", side_effect=lambda pids: killed.extend(pids)):
            sandbox.sweep()
        self.assertEqual(killed, [101])

    def test_reap_finds_a_real_tagged_child(self):
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"],
                             env=dict(os.environ, **{sandbox.RUN_TAG: "%d.cafe" % os.getpid()}),
                             start_new_session=True)
        try:
            for _ in range(50):
                if p.pid in sandbox._tagged():
                    break
                time.sleep(0.05)
            self.assertEqual(sandbox.reap("%d.cafe" % os.getpid()), 1)
            self.assertEqual(p.wait(5), -signal.SIGKILL)
        finally:
            if p.poll() is None:
                p.kill()


class ReclaimTest(HomeCase):
    def test_tiers(self):
        pushed = self.worktree("agent-pushed")
        dirty = self.worktree("agent-dirty")
        with open(os.path.join(dirty, "draft.txt"), "w") as f:
            f.write("unsaved work")
        ahead = self.worktree("agent-ahead")
        os.makedirs(os.path.join(ahead, "node_modules", "pkg"))
        with open(os.path.join(ahead, "node_modules", "pkg", "index.js"), "w") as f:
            f.write("x" * 5000)
        os.makedirs(os.path.join(ahead, "venv"))  # not ignored by git: never removed
        with open(os.path.join(ahead, "venv", "kept.txt"), "w") as f:
            f.write("tracked-looking")
        with open(os.path.join(ahead, "src.py"), "w") as f:
            f.write("print(1)\n")
        git(ahead, "add", "src.py", "venv/kept.txt")
        git(ahead, "commit", "-qm", "local only")
        busy = self.worktree("agent-busy")
        os.makedirs(os.path.join(busy, "node_modules"))
        later = time.time() + 30 * 86400
        report = sandbox.reclaim(h=self.h, busy=[busy], now=later, used=0.1)
        self.assertEqual(report["errors"], [])
        self.assertEqual([r["path"] for r in report["removed"]], [os.path.realpath(pushed)])
        self.assertFalse(os.path.exists(pushed))
        self.assertEqual({k["path"] for k in report["kept_dirty"]}, {os.path.realpath(dirty), os.path.realpath(ahead)})
        self.assertTrue(os.path.exists(os.path.join(dirty, "draft.txt")))
        self.assertFalse(os.path.exists(os.path.join(ahead, "node_modules")))
        self.assertTrue(os.path.exists(os.path.join(ahead, "venv", "kept.txt")))
        self.assertTrue(os.path.exists(os.path.join(ahead, "src.py")))
        self.assertTrue(os.path.exists(os.path.join(busy, "node_modules")))

    def test_symlinks_are_never_followed(self):
        outside = os.path.join(self.h, "external-app")
        subprocess.run(["git", "init", "-q", outside], check=True)
        with open(os.path.join(outside, ".gitignore"), "w") as f:
            f.write("node_modules/\n")
        os.makedirs(os.path.join(outside, "node_modules", "x"))
        os.makedirs(os.path.join(self.wt, "agent-b"))
        os.symlink(outside, os.path.join(self.wt, "agent-b", "linked-ext"))
        os.symlink(outside, os.path.join(self.wt, "agent-link"))
        later = time.time() + 30 * 86400
        report = sandbox.reclaim(h=self.h, now=later, used=0.1)
        self.assertTrue(os.path.isdir(os.path.join(outside, "node_modules")))
        self.assertEqual(report["deps"], [])
        self.assertEqual(sandbox.worktrees.scan_worktrees(home=sandbox.Path(self.h)), [])

    def test_invalid_checkout_keeps_even_ignored_dependencies(self):
        nested = os.path.join(self.wt, "agent-a", "broken", "child")
        git(self.h, "init", "-q", nested)
        with open(os.path.join(nested, ".gitignore"), "w") as f:
            f.write("node_modules/\n")
        deps = os.path.join(nested, "node_modules")
        os.mkdir(deps)
        report = sandbox.reclaim(h=self.h, now=time.time() + 30 * 86400, used=0.1)
        self.assertEqual(report["deps"], [])
        self.assertTrue(os.path.isdir(deps))

    def test_scratch_kept_while_its_tmp_is_written(self):
        sr = sandbox.scratch_root(self.h)
        old = time.time() - 3 * 86400
        for key in ("active", "stale"):
            os.makedirs(os.path.join(sr, key, "tmp"))
            with open(os.path.join(sr, key, "tmp", "f.txt"), "w") as f:
                f.write("x")
        for root, dirs, files in os.walk(os.path.join(sr, "stale")):
            for n in [root] + [os.path.join(root, x) for x in dirs + files]:
                os.utime(n, (old, old))
        os.utime(os.path.join(sr, "active"), (old, old))  # the folder above: never touched by writes in tmp
        report = sandbox.reclaim(h=self.h, used=0.1)
        self.assertTrue(os.path.exists(os.path.join(sr, "active", "tmp", "f.txt")))
        self.assertFalse(os.path.exists(os.path.join(sr, "stale")))
        self.assertEqual([d["path"] for d in report["deps"]], [os.path.join(sr, "stale")])

    def test_busy_is_asked_again_before_removing(self):
        pushed = self.worktree("agent-pushed")
        os.makedirs(os.path.join(pushed, "node_modules"))
        calls = []

        def busy_fn():  # idle when the scan starts, woken up while reclaim runs
            calls.append(1)
            return [] if len(calls) == 1 else [pushed]

        later = time.time() + 30 * 86400
        report = sandbox.reclaim(h=self.h, busy_fn=busy_fn, now=later, used=0.1)
        self.assertGreater(len(calls), 1)
        self.assertTrue(os.path.isdir(os.path.join(pushed, "node_modules")))
        self.assertTrue(os.path.isdir(pushed))
        self.assertEqual(report["removed"], [])

    def test_a_process_in_the_worktree_keeps_it(self):
        pushed = self.worktree("agent-pushed")
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], cwd=pushed)
        try:
            report = sandbox.reclaim(h=self.h, now=time.time() + 30 * 86400, used=0.1)
        finally:
            p.kill()
            p.wait()
        self.assertTrue(os.path.isdir(pushed))
        self.assertEqual(report["removed"], [])

    def test_disk_pressure_and_dry_run(self):
        pushed = self.worktree("agent-pushed")
        two_days = time.time() + 2 * 86400
        report = sandbox.reclaim(h=self.h, now=two_days, used=0.1, dry_run=True)
        self.assertEqual(report["removed"], [])
        report = sandbox.reclaim(h=self.h, now=two_days, used=0.95, dry_run=True)
        self.assertEqual([(r["path"], r["why"]) for r in report["removed"]], [(os.path.realpath(pushed), "disk")])
        self.assertTrue(os.path.exists(pushed))  # dry run


@unittest.skipUnless(sandbox.available("bwrap") or sandbox.available("seatbelt"), "no usable sandbox here")
class RealSandboxTest(HomeCase):
    """Runs the platform's sandbox for real: the boundary between two agents' threads and the end of escapees."""

    def run_in(self, cwd, script):
        backend = "bwrap" if sandbox.available("bwrap") else "seatbelt"
        env = dict(os.environ, HOME=self.h)
        return subprocess.run([sys.executable, "-I", sandbox.__file__, "exec", "--backend", backend, "--",
                               "/bin/sh", "-c", script], cwd=cwd, env=env, capture_output=True, text=True,
                              timeout=60)

    def test_boundary(self):
        a = self.worktree("agent-a")
        b = self.worktree("agent-b")
        with open(os.path.join(b, "secret.txt"), "w") as f:
            f.write("secret-b")
        for name, target in (("pwn", "../../agent-b"), ("pwn2", self.wt)):  # forged pointers open nothing
            os.makedirs(os.path.join(self.wt, "agent-a", name))
            with open(os.path.join(self.wt, "agent-a", name, ".git"), "w") as f:
                f.write("gitdir: %s\n" % target)
        r = self.run_in(a, "echo own > own.txt && git add own.txt && git -c user.email=t@t -c user.name=t "
                           "commit -qm own && echo committed; cat %s/secret.txt || echo no-read; "
                           "echo x > %s/pwn.txt || echo no-write; touch /usr/sandbox-pwn || echo no-system; "
                           "git worktree prune; echo done" % (b, b))
        self.assertIn("committed", r.stdout, r.stderr)
        self.assertIn("no-read", r.stdout)
        self.assertIn("no-write", r.stdout)
        self.assertIn("no-system", r.stdout)
        self.assertNotIn("secret-b", r.stdout)
        self.assertFalse(os.path.exists(os.path.join(b, "pwn.txt")))
        listed = subprocess.run(["git", "-C", self.base, "worktree", "list"], capture_output=True, text=True).stdout
        self.assertIn(b, listed)  # prune inside could not drop the other thread's entry

    def test_prune_in_another_project_cannot_drop_a_hidden_worktree(self):
        b = self.worktree("agent-b")
        cwd = os.path.join(self.wt, "agent-a", "other")
        os.makedirs(cwd)
        result = self.run_in(cwd, 'git -C "$HOME/projects/repo" worktree prune --expire now; echo finished')
        self.assertIn("finished", result.stdout, result.stderr)
        git(b, "rev-parse", "--git-dir")

    def test_outside_worktrees_sees_them(self):
        b = self.worktree("agent-b")
        with open(os.path.join(b, "secret.txt"), "w") as f:
            f.write("secret-b")
        ws = os.path.join(self.h, "workspace")
        os.makedirs(ws)
        for cwd in (self.h, ws):
            r = self.run_in(cwd, "cat %s/secret.txt" % b)
            self.assertEqual(r.stdout, "secret-b", r.stderr)

    def test_escapees_end_with_the_run(self):
        a = self.worktree("agent-a")
        mark = "sbx-%d-%d" % (os.getpid(), time.time_ns())
        script = ("%s -c 'import os,time; os.setsid(); time.sleep(300)' %s & "
                  "(%s -c 'import os,time; os.setsid(); time.sleep(300)' %s &); sleep 1; echo started"
                  % (sys.executable, mark, sys.executable, mark))
        r = self.run_in(a, script)
        self.assertIn("started", r.stdout, r.stderr)
        time.sleep(1)
        left = subprocess.run(["ps", "-axww", "-o", "pid=,command="], capture_output=True, text=True).stdout
        self.assertEqual([line for line in left.splitlines() if mark in line], [])


class RunnerEnvTest(unittest.TestCase):
    def test_sandboxed_env(self):
        import runner
        env = {"CLAUDE_CODE_EXECUTABLE": "/bin/claude", "CODEX_PATH": "/bin/codex"}
        with mock.patch.object(runner, "SANDBOX", "direct"):
            self.assertEqual(runner.sandboxed_env("claude", dict(env)), env)
        with tempfile.TemporaryDirectory() as state, mock.patch.object(runner, "SANDBOX", "bwrap"), \
                mock.patch.object(runner, "STATE", state):
            c = runner.sandboxed_env("claude", dict(env))
            self.assertTrue(c["CLAUDE_CODE_EXECUTABLE"].startswith(os.path.join(state, "sandbox", "bin")))
            self.assertEqual(c["CODEX_PATH"], "/bin/codex")
            x = runner.sandboxed_env("codex", dict(env))
            with open(x["CODEX_PATH"]) as f:
                self.assertIn("/bin/codex", f.read())
            self.assertEqual(runner.sandboxed_env("agy", {})[sandbox.BACKEND_ENV], "bwrap")
            self.assertEqual(c[sandbox.BACKEND_ENV], "bwrap")
            with self.assertRaises(runner.AcpError):  # no binary: never run the adapter's own copy unsandboxed
                runner.sandboxed_env("codex", {"CODEX_PATH": ""})
        with mock.patch.object(runner, "SANDBOX", "direct"):
            self.assertNotIn(sandbox.BACKEND_ENV, runner.sandboxed_env("agy", {sandbox.BACKEND_ENV: "bwrap"}))
        import accounts
        self.assertNotIn(sandbox.BACKEND_ENV, accounts.scrub_engine_env({sandbox.BACKEND_ENV: "bwrap", sandbox.RUN_TAG: "1.a"}))
        self.assertNotIn(sandbox.RUN_TAG, accounts.scrub_engine_env({sandbox.RUN_TAG: "1.a"}))

    def test_host_on_another_sandbox_mode_is_restarted(self):
        import threading
        import runner
        a = object.__new__(runner.Acp)
        a.ready = threading.Event()
        a.ready.set()
        a.kind, a.account, a.account_home = "agy", None, ""
        a.host_sandbox = "direct"
        with mock.patch.object(runner, "SANDBOX", "bwrap"):
            self.assertTrue(a.wrong_account())
        with mock.patch.object(runner, "SANDBOX", "direct"):
            self.assertFalse(a.wrong_account())
        del a.host_sandbox  # a host object that never got a hello counts as direct
        with mock.patch.object(runner, "SANDBOX", "direct"):
            self.assertFalse(a.wrong_account())

    def test_agyhost_reports_its_mode(self):
        import agyhost
        from test_agyhost import FAKE_AGY, Client
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(agyhost.ENV, {sandbox.BACKEND_ENV: "bwrap"}):
            script = os.path.join(tmp, "agy.py")
            with open(script, "w") as f:
                f.write(FAKE_AGY)
            path = os.path.join(tmp, "h.sock")
            host = agyhost.Host(tmp, path, cmd=[sys.executable, script])  # not agy itself: never wrapped here
            import threading
            t = threading.Thread(target=host.run, daemon=True)
            t.start()
            try:
                c = Client(path)
                self.assertEqual(c.hello["sandbox"], "bwrap")
                c.f.close()
                c.sock.close()
                self.assertEqual(os.path.basename(host.proc.args[1]), "agy.py")
            finally:
                if host.proc:
                    host.proc.terminate()
                t.join(5)


if __name__ == "__main__":
    unittest.main()
