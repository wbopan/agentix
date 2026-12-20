"""Start localhost fixtures for one serial simulator run and stop them on exit."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener


# All readiness probes target loopback, even on hosts with a system proxy.
loopback = build_opener(ProxyHandler({}))


def get(port, path):
    with loopback.open(f"http://127.0.0.1:{port}{path}", timeout=2) as response:
        return json.load(response)


def run(command):
    root = Path(__file__).resolve().parent
    processes = []
    with tempfile.TemporaryDirectory(prefix="sim-services-") as tmp:
        try:
            # The two sidebar tests archive their own chats. Hold needs a working
            # conversation even after the composer tests have sent their messages.
            for port in range(41180, 41186):
                args = ["mock_swarmd.py", "--port", str(port)]
                path = "/v1/sessions"
                if port == 41181:
                    args = ["folded_chat.py"]
                    path += "/019d0000-0000-7000-8000-000000000086?limit=80"
                elif port == 41185:
                    args.append("--no-voice-key")
                proc = subprocess.Popen([sys.executable, *args], cwd=root,
                                        env=dict(os.environ, TMPDIR=tmp, PYTHONDONTWRITEBYTECODE="1"))
                processes.append(proc)
                for _ in range(60):
                    time.sleep(0.2)
                    if proc.poll() is not None:
                        raise RuntimeError(f"Service {port} exited with {proc.returncode}")
                    try:
                        result = get(port, path)
                    except URLError:
                        continue
                    if port == 41181:
                        steps = result["session"]["progress"]["groups"][0]["steps"]
                        if [step["status"] for step in steps] != ["completed", "working"]:
                            raise RuntimeError("Missing transcript checklist")
                    elif not result["sessions"][0]["is_home"]:
                        raise RuntimeError("Missing Everything session")
                    break
                else:
                    raise TimeoutError(f"Service {port} failed to start")
            if command:
                subprocess.run(command, check=True)
            if any(proc.poll() is not None for proc in processes):
                raise RuntimeError("A simulator service exited unexpectedly")
        finally:
            for proc in processes:
                proc.terminate()
            for proc in processes:
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


if __name__ == "__main__":
    run(sys.argv[1:])
