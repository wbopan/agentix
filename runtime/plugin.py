#!/usr/bin/env python3
"""Build a portable board plugin or install the optional engine hooks."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from common import atomic_text


def build(dest):
    # The plugin travels without a token. The client resolves the URL at load time.
    dest.mkdir(parents=True, exist_ok=False)
    atomic_text(dest / ".claude-plugin/plugin.json", json.dumps({
        "name": "agentix", "version": "1.0.0", "description": "Agentix board tools"}))
    atomic_text(dest / ".mcp.json", json.dumps({
        "mcpServers": {"agentix": {"type": "http", "url": "${AGENTIX_MCP_URL}"}}}))
    for name in ("agentix-hook", "_mcp_instructions_hook.py"):
        shutil.copyfile(HERE / name, dest / name)


def install():
    base = Path.home() / ".gemini"
    path = base / "config/hooks.json"
    hooks = json.loads(path.read_text()) if path.exists() else {}
    if not isinstance(hooks, dict) or path.is_symlink():
        raise SystemExit("Expected a regular hooks.json object")
    # Use home-relative commands so settings can sync between machines.
    entry = {
        "SessionStart": [{"type": "command", "command": 'python3 "$HOME/.gemini/bin/mcp-instructions-hook"'}],
        "PreToolUse": [{"matcher": "^(swarm|swarm_wait|read_board|post_message|schedule)$",
                        "hooks": [{"type": "command", "command": 'python3 "$HOME/.gemini/bin/agentix-hook" pre-tool'}]}],
    }
    if "agentix" in hooks and hooks["agentix"] != entry:
        raise SystemExit("Existing agentix hooks differ. Review hooks.json before installing.")
    if "mcp-instructions" in hooks:
        raise SystemExit("An MCP instructions hook is already registered")
    hooks["agentix"] = entry
    for src, name in [("agentix-hook", "agentix-hook"), ("_mcp_instructions_hook.py", "mcp-instructions-hook")]:
        target = base / "bin" / name
        if target.is_symlink() or (target.exists() and target.read_text() != (HERE / src).read_text()):
            raise SystemExit(f"Existing {name} differs. Review before installing.")
    atomic_text(base / "bin/agentix-hook", (HERE / "agentix-hook").read_text())
    atomic_text(base / "bin/mcp-instructions-hook", (HERE / "_mcp_instructions_hook.py").read_text())
    atomic_text(path, json.dumps(hooks, indent=2) + "\n")


def install_progress():
    home = Path.home()
    agy = home / ".gemini/config/hooks.json"
    claude = home / ".claude/settings.json"
    script = home / ".gemini/bin/agentix-progress"
    for path in (agy, claude, script):
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise SystemExit(f"Expected a regular file at {path}")
    config, settings = (json.loads(p.read_text()) if p.exists() else {} for p in (agy, claude))
    if not isinstance(config, dict) or not isinstance(settings, dict):
        raise SystemExit("Expected JSON objects for engine settings")
    # Most invocations have no pending token on this machine. Avoid starting Python.
    command = ('set -- "$HOME/.local/share/agentix/nudge/"*.json; '
               'if [ ! -f "$1" ]; then cat >/dev/null; echo "{}"; exit 0; fi; '
               'exec python3 -S "$HOME/.gemini/bin/agentix-progress" ')
    entry = {"PreInvocation": [{"type": "command", "command": command + "cli"}]}
    if config.setdefault("agentix-progress", entry) != entry:
        raise SystemExit("Existing agentix-progress hook differs")
    events = settings.setdefault("hooks", {})
    if not isinstance(events, dict):
        raise SystemExit("Expected a Claude hooks object")
    hooks = events.setdefault("PostToolUse", [])
    if not isinstance(hooks, list):
        raise SystemExit("Expected a Claude PostToolUse list")
    group = {"hooks": [{"type": "command", "command": command + "claude"}]}
    for existing in hooks:
        if existing != group and "agentix-progress" in json.dumps(existing):
            raise SystemExit("Existing Claude agentix-progress hook differs")
    if group not in hooks:
        hooks.append(group)
    source = (HERE / "progress_hook.py").read_text()
    # Upgrade only the exact previous bundled hook. Preserve local customizations.
    previous = "fee67f03224171af4462e66cf1f874ef58b21bb444d351e0bfcc36b5c9b8bdb8"
    if script.exists() and script.read_text() != source and hashlib.sha256(script.read_bytes()).hexdigest() != previous:
        raise SystemExit("Existing agentix-progress script differs")
    atomic_text(script, source)
    atomic_text(agy, json.dumps(config, indent=2) + "\n")
    atomic_text(claude, json.dumps(settings, indent=2) + "\n")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    choice = p.add_mutually_exclusive_group(required=True)
    choice.add_argument("--build", type=Path, metavar="NEW_DIR")
    choice.add_argument("--install-hooks", action="store_true")
    choice.add_argument("--install-progress-hooks", action="store_true")
    args = p.parse_args()
    if args.build:
        build(args.build)
    elif args.install_progress_hooks:
        install_progress()
    else:
        install()
