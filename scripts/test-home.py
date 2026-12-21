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

    def launch(*args):
        subprocess.run(["./agentix", *args], cwd=Path(__file__).resolve().parents[1], env=env,
                       check=True, timeout=100, stdout=subprocess.DEVNULL)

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
    finally:
        launch("down")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        check(Path(folder))
