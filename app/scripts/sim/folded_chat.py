"""Run the Node runner on loopback with a temporary home for FoldedChatUITests."""

import json
import os
from pathlib import Path
import shutil
import tempfile
import time


def main():
    home = Path(tempfile.mkdtemp(prefix="folded-chat-"))
    state = home / ".local/share/agentix"
    sessions = home / ".codex/sessions"
    state.mkdir(parents=True)
    sessions.mkdir(parents=True)
    sid = "019d0000-0000-7000-8000-000000000085"
    waiting = "019d0000-0000-7000-8000-000000000086"
    active = "019d0000-0000-7000-8000-000000000087"
    (state / "codex.json").write_text(json.dumps({key: {"created": 1794441600} for key in (sid, waiting, active)}))
    (state / "board.json").write_text(json.dumps({"wakes": {waiting: time.time() + 1800}}))
    write_chat(sessions, sid, history=True)
    write_chat(sessions, waiting, history=False)
    write_chat(sessions, active, history=False, active=True)
    here = Path(__file__).resolve()
    runner = here.parents[3] / "runner-ts/dist/runner.mjs"
    if not runner.is_file():
        raise SystemExit(
            f"Missing Node runner bundle: {runner} (run npm run build -w runner-ts or app/scripts/stage_sim.sh)"
        )
    node = shutil.which("node")
    if not node:
        raise SystemExit("node is required to run folded_chat.py")
    env = {
        "PATH": os.environ["PATH"], "HOME": str(home),
        "RUNNER_NO_AGY": "1", "RUNNER_PORT": "41181",
    }
    os.execve(node, [node, str(runner)], env)


def write_chat(sessions, sid, history, active=False):
    with (sessions / f"rollout-{sid}.jsonl").open("x") as rollout:
        tick = 0

        def record(kind, **fields):
            nonlocal tick
            tick += 1
            print(json.dumps({"timestamp": f"2026-11-12T00:00:{tick:02d}Z", "type": kind,
                              "payload": fields}), file=rollout)

        def event(name, **fields):
            record("event_msg", type=name, **fields)

        def message(phase, text):
            record("response_item", type="message", role="assistant", phase=phase,
                   content=[{"type": "output_text", "text": text}])

        # A past failure exposes its text directly to accessibility. On the
        # newest turn it lives inside the labelled progress toggle instead.
        if history:
            event("task_started")
            event("user_message", message="Read the index")
            message("commentary", "Opening the index")
            event("task_complete", error={"message": "Index unavailable"})
            event("task_started")
            event("user_message", message="Check the files")
            message("commentary", "Checking files now")
            event("user_message", message="Include the archive")
            message("final_answer", "Archive included")
            event("task_complete")
        event("task_started")
        event("user_message", message="New posts for you on the board, worker.\n\n"
              "## files#1 Check\nFrom worker to worker, 2026-11-12 08:00\n\nCheck the queue")
        message("commentary", "Checking the queue")
        if not history and not active:
            record("response_item", type="function_call", name="update_plan", call_id="plan",
                   arguments=json.dumps({"plan": [
                       {"step": "Read files", "status": "completed"},
                       {"step": "Check queue", "status": "in_progress"},
                   ]}))
            record("response_item", type="function_call_output", call_id="plan", output="Plan updated")
        message("final_answer", "NO_REPLY")
        event("task_complete")
        if active:
            event("task_started")
            event("user_message", message="Check the files")
            message("commentary", "Checking files now")
            event("user_message", message="Include the archive")
            message("commentary", "Reading the archive")
            record("response_item", type="function_call", name="exec_command",
                   arguments=json.dumps({"cmd": "ls"}), call_id="call_1")


if __name__ == "__main__":
    main()
