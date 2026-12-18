import base64
import os
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import shared  # noqa: E402


class FakeSwarmd:
    def __init__(self):
        self.files = {}

    def call(self, body=None):
        if body is None:
            return {"files": {path: f["hash"] for path, f in self.files.items()}}
        if "get" in body:
            return {"files": {path: self.files[path] for path in body["get"]}}
        self.files.update(body["put"])
        for path in body["gone"]:
            del self.files[path]
        return {"ok": True}


class SharedTest(unittest.TestCase):
    def machine(self, name):
        home = os.path.join(self.dir.name, name)
        os.makedirs(home)
        return home

    def at(self, home):
        shared.HOME, shared.STATE = home, os.path.join(home, ".local", "share", "agentix")
        return shared.Shared()

    def put(self, home, path, text):
        full = os.path.join(home, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w") as f:
            f.write(text)
        # Linux stamps mtimes with a coarse clock: a same-size rewrite within one tick kept its old mtime, and
        # shared.py took the file for unchanged (flaky in the cloud container, 2026-12-13). Give every edit its own.
        self.clock += 1_000_000_000
        os.utime(full, ns=(self.clock, self.clock))

    def get(self, home, path):
        with open(os.path.join(home, path)) as f:
            return f.read()

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.clock = time.time_ns()
        self.addCleanup(self.dir.cleanup)
        self.swarmd = FakeSwarmd()
        self.addCleanup(setattr, shared, "call", shared.call)
        self.addCleanup(setattr, shared, "HOME", shared.HOME)
        self.addCleanup(setattr, shared, "STATE", shared.STATE)
        shared.call = self.swarmd.call
        env_patch = mock.patch.dict(os.environ, {}, clear=False)
        env_patch.start()
        os.environ.pop("AGENTIX_INSTANCE", None)
        self.addCleanup(env_patch.stop)

    def test_two_machines_end_up_with_one_copy(self):
        mac, gce = self.machine("mac"), self.machine("gce")
        self.put(mac, ".gemini/config/rules/style.md", "be brief")
        self.put(mac, ".gemini/config/skills.json", '{"path": "%s/.gemini/config/plugins/x/skills"}' % mac)
        self.put(mac, ".gemini/config/plugins/acme-infra/plugin.json", '{"name": "acme-infra"}')
        self.put(mac, ".claude/skills/synced/x/SKILL.md", "x")  # each machine's own, from the account
        self.put(gce, ".gemini/config/rules/style.md", "be long")
        self.put(gce, ".claude/CLAUDE.md", "only here")
        self.at(mac).sync()
        self.assertEqual(sorted(self.swarmd.files), [
            ".gemini/config/plugins/acme-infra/plugin.json",
            ".gemini/config/rules/style.md",
            ".gemini/config/skills.json",
        ])
        self.at(gce).sync()
        # swarmd's copy wins on a machine that never agreed with it; its home folder is this machine's.
        self.assertEqual(self.get(gce, ".gemini/config/rules/style.md"), "be brief")
        self.assertEqual(self.get(gce, ".gemini/config/skills.json"), '{"path": "%s/.gemini/config/plugins/x/skills"}' % gce)
        self.assertEqual(self.get(gce, ".gemini/config/plugins/acme-infra/plugin.json"), '{"name": "acme-infra"}')
        self.assertEqual(self.get(gce, ".local/share/agentix/shared-backup/.gemini/config/rules/style.md"), "be long")
        self.at(mac).sync()
        self.assertEqual(self.get(mac, ".claude/CLAUDE.md"), "only here")
        # A change and a removal on one machine reach the other.
        self.put(gce, ".gemini/config/rules/style.md", "be exact")
        os.remove(os.path.join(gce, ".claude/CLAUDE.md"))
        self.assertTrue(self.at(gce).changed())
        self.at(gce).sync()
        self.assertFalse(self.at(gce).changed())
        self.at(mac).sync()
        self.assertEqual(self.get(mac, ".gemini/config/rules/style.md"), "be exact")
        self.assertFalse(os.path.exists(os.path.join(mac, ".claude/CLAUDE.md")))
        # swarmd's store emptied: nothing is removed anywhere, the files go up again.
        self.swarmd.files = {}
        self.at(mac).sync()
        self.assertEqual(self.get(mac, ".gemini/config/rules/style.md"), "be exact")
        self.assertEqual(base64.b64decode(self.swarmd.files[".gemini/config/rules/style.md"]["body"]), b"be exact")

    def test_container_skips_environment_managed_plugins_without_touching_work_mac(self):
        mac, cloud = self.machine("mac"), self.machine("cloud")
        # Work Mac (no AGENTIX_INSTANCE) syncs both human rules and agy plugin files to swarmd.
        self.put(mac, ".gemini/config/rules/style.md", "concise")
        self.put(mac, ".gemini/config/skills/custom/SKILL.md", "custom skill")
        self.put(mac, ".gemini/config/plugins/acme-infra/plugin.json", '{"version": "mac"}')
        self.put(mac, ".gemini/config/skills.json", '{"entries": []}')
        self.put(mac, ".gemini/config/hooks.json", '{"acme-memory": {}}')
        self.put(mac, ".gemini/config/config.json", '{"plugins": {"acme-infra": {"enabled": true}}}')
        self.put(mac, ".gemini/bin/infra", "#!/bin/sh\n")
        self.at(mac).sync()
        # Simulate cloud having synced these before upgrading (legacy entries in shared.json).
        self.at(cloud).sync()
        self.assertIn(".gemini/config/plugins/acme-infra/plugin.json", self.at(cloud).state)

        # Now cloud runs inside a container (AGENTIX_INSTANCE set) where bootstrap.py manages plugins.
        with mock.patch.dict(os.environ, {"AGENTIX_INSTANCE": "default"}):
            self.put(cloud, ".gemini/config/plugins/acme-infra/plugin.json", '{"version": "cloud"}')
            self.put(cloud, ".gemini/config/config.json", '{"plugins": {"acme-infra": {"enabled": false}}}')
            self.put(cloud, ".claude/CLAUDE.md", "cloud rule")
            self.at(cloud).sync()

            # Container never overwrites or deletes work Mac's plugin files on swarmd.
            self.assertIn(".gemini/config/plugins/acme-infra/plugin.json", self.swarmd.files)
            self.assertEqual(
                base64.b64decode(self.swarmd.files[".gemini/config/plugins/acme-infra/plugin.json"]["body"]),
                b'{"version": "mac"}',
            )
            self.assertIn(".gemini/config/config.json", self.swarmd.files)
            self.assertIn(".gemini/config/skills.json", self.swarmd.files)
            self.assertIn(".gemini/config/hooks.json", self.swarmd.files)
            self.assertIn(".gemini/bin/infra", self.swarmd.files)

            # Container keeps its own local plugin files untouched and prunes legacy entries from shared.json.
            self.assertEqual(self.get(cloud, ".gemini/config/plugins/acme-infra/plugin.json"), '{"version": "cloud"}')
            self.assertEqual(self.get(cloud, ".gemini/config/config.json"), '{"plugins": {"acme-infra": {"enabled": false}}}')
            self.assertNotIn(".gemini/config/plugins/acme-infra/plugin.json", self.at(cloud).state)
            self.assertFalse(self.at(cloud).changed())

            # Human rules and custom skills still sync bidirectionally.
            self.assertEqual(self.get(cloud, ".gemini/config/rules/style.md"), "concise")
            self.assertEqual(self.get(cloud, ".gemini/config/skills/custom/SKILL.md"), "custom skill")
            self.assertIn(".claude/CLAUDE.md", self.swarmd.files)

    def test_empty_disk_rebuild_seed_never_overwrites_remote_agents_md(self):
        cloud1, cloud2 = self.machine("cloud1"), self.machine("cloud2")
        # 1. Brand-new swarmd: initial seed uploaded from cloud1, then the user edits all three via the App.
        self.put(cloud1, "AGENTS.md", "# default seed\n")
        self.at(cloud1).sync()
        self.assertEqual(base64.b64decode(self.swarmd.files["AGENTS.md"]["body"]), b"# default seed\n")

        self.put(cloud1, "AGENTS.md", "# Edited shared instructions\n")
        self.put(cloud1, ".gemini/AGENTS.md", "# Gemini specific\n")
        self.put(cloud1, ".claude/CLAUDE.md", "# Claude specific\n")
        self.at(cloud1).sync()

        # 2. Empty-disk rebuild on cloud2: bootstrap seeds default ~/AGENTS.md + ~/CLAUDE.md symlink BEFORE shared.sync().
        self.put(cloud2, "AGENTS.md", "# default seed\n")
        os.symlink("AGENTS.md", os.path.join(cloud2, "CLAUDE.md"))
        with mock.patch.dict(os.environ, {"AGENTIX_INSTANCE": "rebuilt"}):
            self.at(cloud2).sync()

        # Remote (the user's App-edited copy) MUST win over the fresh local seed; swarmd stays untouched.
        self.assertEqual(base64.b64decode(self.swarmd.files["AGENTS.md"]["body"]), b"# Edited shared instructions\n")
        self.assertEqual(self.get(cloud2, "AGENTS.md"), "# Edited shared instructions\n")
        self.assertEqual(self.get(cloud2, "CLAUDE.md"), "# Edited shared instructions\n")
        self.assertEqual(self.get(cloud2, ".gemini/AGENTS.md"), "# Gemini specific\n")
        self.assertEqual(self.get(cloud2, ".claude/CLAUDE.md"), "# Claude specific\n")
        self.assertEqual(self.get(cloud2, ".local/share/agentix/shared-backup/AGENTS.md"), "# default seed\n")
        self.assertNotIn("CLAUDE.md", self.swarmd.files)


if __name__ == "__main__":
    unittest.main()


class HubAddressTest(unittest.TestCase):
    """Which hub a machine works with: the environment, then ~/.config/agentix/hub, then the owner's, then local."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.patches = [mock.patch.object(shared, "HOME", self.dir.name),
                        mock.patch.object(shared, "personal", None),
                        mock.patch.dict(os.environ, {}, clear=False)]
        for p in self.patches:
            p.start()
        os.environ.pop("AGENTIX_SWARMD_HTTP", None)
        os.environ.pop("AGENTIX_SWARMD", None)

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.dir.cleanup()

    def test_order(self):
        self.assertEqual(shared.hub_address(), "http://127.0.0.1:41100")
        with mock.patch.object(shared, "personal", mock.Mock(HUB="wss://hub.example")):
            self.assertEqual(shared.hub_address(), "https://hub.example")
            os.makedirs(os.path.join(self.dir.name, ".config", "agentix"))
            with open(os.path.join(self.dir.name, ".config", "agentix", "hub"), "w") as f:
                f.write("http://10.0.0.2:41100/\n")
            self.assertEqual(shared.hub_address(), "http://10.0.0.2:41100")
            os.environ["AGENTIX_SWARMD"] = "ws://127.0.0.1:9"
            self.assertEqual(shared.hub_address(), "http://127.0.0.1:9")
            os.environ["AGENTIX_SWARMD_HTTP"] = "http://127.0.0.1:8"
            self.assertEqual(shared.hub_address(), "http://127.0.0.1:8")


class BoardMcpUrlTest(unittest.TestCase):
    """The board's MCP address given to engine sessions (Claude Code and Codex)."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.home = self.dir.name
        os.makedirs(os.path.join(self.home, ".config", "agentix"))
        self.patches = [mock.patch.object(shared, "HOME", self.home),
                        mock.patch.object(shared, "SWARMD", "http://127.0.0.1:41100"),
                        mock.patch.dict(os.environ, {}, clear=False)]
        for p in self.patches:
            p.start()
        os.environ.pop("AGENTIX_MCP_URL", None)

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.dir.cleanup()

    def config(self, url):
        path = os.path.join(self.home, "mcp.json")
        with open(path, "w") as f:
            f.write('{"mcpServers": {"agentix": {"type": "http", "url": "%s"}}}' % url)
        return path

    def test_plugin_config_wins_over_the_derived_address(self):
        with open(os.path.join(self.home, ".config", "agentix", "runner.key"), "w") as f:
            f.write("runner-key\n")
        self.assertEqual(shared.board_mcp_url([os.path.join(self.home, "missing.json"), self.config("https://hub.test/mcp/pk")]),
                         "https://hub.test/mcp/pk")

    def test_without_a_plugin_it_is_this_hubs_mcp_at_the_runner_key(self):
        with open(os.path.join(self.home, ".config", "agentix", "runner.key"), "w") as f:
            f.write("one/token\n")
        self.assertEqual(shared.board_mcp_url([os.path.join(self.home, "missing.json")]), "http://127.0.0.1:41100/mcp/one%2Ftoken")

    def test_env_overrides_everything_and_no_key_means_none(self):
        self.assertEqual(shared.board_mcp_url([]), "")
        os.environ["AGENTIX_MCP_URL"] = "http://x/mcp/y"
        self.assertEqual(shared.board_mcp_url([self.config("https://hub.test/mcp/pk")]), "http://x/mcp/y")


class SocketRootTest(unittest.TestCase):
    def test_short_state_stays_in_place(self):
        short = "/home/ada/.local/share/agentix"
        self.assertEqual(shared.socket_root(short), short)

    def test_deep_state_falls_back_to_short_tmp_dir(self):
        deep = "/tmp/agentix-mb4/antigravity_gemini-4-neon-low_core_s1/board/home/.local/share/agentix"
        root = shared.socket_root(deep)
        self.addCleanup(lambda: os.path.isdir(root) and os.rmdir(root))
        self.assertNotEqual(root, deep)
        self.assertLessEqual(len(os.path.join(root, "acp", "0123456789abcdef-0123456789.sock").encode("utf-8")), 100)
        self.assertTrue(os.path.isdir(root))
        self.assertEqual(shared.socket_root(deep), root)
