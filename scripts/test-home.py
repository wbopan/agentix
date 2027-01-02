"""Start the public launcher with a clean home, no cloud instance and no engine credentials."""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import urllib.request


def check(home):
    # Keep installed engines out of adapter discovery. The launcher prints a sign-in
    # URL on success, so never forward its stdout to the test log.
    tools = home / "bin"
    tools.mkdir()
    for name in ("python3", "node", "npm", "git", "ps", "sh", "perl"):
        (tools / name).symlink_to(shutil.which(name))
    with socket.socket() as hub, socket.socket() as runner:
        hub.bind(("127.0.0.1", 0))
        runner.bind(("127.0.0.1", 0))
        port = str(hub.getsockname()[1])
        env = {"HOME": str(home), "PATH": str(tools), "RUNNER_PORT": str(runner.getsockname()[1])}

    def launch(*args, **extra_env):
        return subprocess.run(["./agentix", *args], cwd=Path(__file__).resolve().parents[1], env={**env, **extra_env},
                              check=True, timeout=100, capture_output=True, text=True).stdout

    def check_owner():
        pid = int((home / ".agentix/hub.pid").read_text())
        assert pid == int((home / ".local/share/agentix/runner.lock").read_text())
        assert not (home / ".agentix/runner.pid").exists()
        status = launch("status")
        assert "Hub" in status and "(running)" in status and "Runner " not in status
        assert (home / ".agentix/hub/token").read_text().strip() not in status
        return pid

    def get(path):
        token = (home / ".agentix/hub/token").read_text().strip()
        request = urllib.request.Request("http://127.0.0.1:" + port + "/v1/sessions" + path,
                                        headers={"Authorization": "Bearer " + token})
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.load(response)

    try:
        launch("up", "--port", port)
        sessions = get("")
        assert sessions.get("home_agent") == "everything", "no Everything agent after ./agentix up"
        row, = sessions["sessions"]
        assert row["is_home"] and row["id"] == "home-everything"
        detail = get("/" + row["id"])["session"]
        assert detail["can_send"] and detail["items"] == []
        print("Fresh install opens an empty Everything thread")
        first = check_owner()
        for options in ({"AGENTIX_STATE": "r2"}, {"RUNNER_NO_AGY": "1"}):
            try:
                launch("up", "--port", port, **options)
            except subprocess.CalledProcessError as error:
                assert "writable local state" in error.stderr
            else:
                raise AssertionError("Incompatible runtime accepted")
            assert check_owner() == first and get("")["boot"] == sessions["boot"]
        launch("up", "--port", port)
        assert (home / ".config/agentix/person").stat().st_mode & 0o777 == 0o600
        assert check_owner() != first
        assert get("")["boot"] == sessions["boot"]
        assert get("/" + row["id"])["session"]["can_send"]
        print("Hub owns the engine lock and preserves the board across restarts")
    finally:
        launch("down")
    assert not (home / ".agentix/hub.pid").exists()
    assert "(stopped)" in launch("status")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        check(Path(folder))
    with tempfile.TemporaryDirectory(suffix=" \u6d4b\u8bd5") as folder:
        check(Path(folder))
