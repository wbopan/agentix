"""Shared stdlib helpers for Agentix runtime scripts."""
from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
import urllib.parse


def atomic_text(path: Path | str, text: str) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf8", dir=target.parent, delete=False) as out:
        out.write(text)
    os.replace(out.name, target)


def hub_address() -> str:
    """The hub this machine works with, as an http(s) URL."""
    url = os.environ.get("AGENTIX_SWARMD_HTTP") or os.environ.get("AGENTIX_SWARMD") or ""
    if not url:
        try:
            url = (Path.home() / ".config/agentix/hub").read_text(encoding="utf-8").strip()
        except OSError:
            pass
    url = url or "http://127.0.0.1:41100"
    return url.replace("wss://", "https://", 1).replace("ws://", "http://", 1).rstrip("/")


def board_mcp_url(configs=()) -> str:
    """The board's MCP address: AGENTIX_MCP_URL, else the first config naming `agentix`, else local hub /mcp/<key>."""
    url = os.environ.get("AGENTIX_MCP_URL", "").strip()
    if url:
        return url
    for path in configs:
        try:
            cfg = (json.loads(Path(path).read_text(encoding="utf-8")).get("mcpServers") or {}).get("agentix")
        except (OSError, ValueError, AttributeError):
            continue
        if isinstance(cfg, dict) and cfg.get("url"):
            return str(cfg["url"])
    try:
        key = (Path.home() / ".config/agentix/runner.key").read_text(encoding="utf-8").strip()
    except OSError:
        return ""
    return f"{hub_address()}/mcp/{urllib.parse.quote(key, safe='')}" if key else ""
