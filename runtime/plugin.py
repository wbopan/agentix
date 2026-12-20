#!/usr/bin/env python3
"""Build a portable board plugin or install the optional Antigravity hooks."""
import argparse
import json
from pathlib import Path
import shutil
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "runner"))
from wiki import atomic_text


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


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    choice = p.add_mutually_exclusive_group(required=True)
    choice.add_argument("--build", type=Path, metavar="NEW_DIR")
    choice.add_argument("--install-hooks", action="store_true")
    args = p.parse_args()
    if args.build:
        build(args.build)
    else:
        install()
