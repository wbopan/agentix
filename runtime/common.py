"""Shared stdlib helpers for Agentix runtime scripts (no dependency on legacy runner/*.py)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
import time
import urllib.parse
import urllib.request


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


def swarmd(path: str, body=None, method=None, timeout: int = 60, retries: int = 0):
    """One authenticated call to the hub's /sync/<path> endpoint for this machine."""
    config = Path.home() / ".config/agentix"
    key = (config / "runner.key").read_text(encoding="utf-8").strip()
    machine = (config / "machine").read_text(encoding="utf-8").strip()
    sep = "&" if "?" in path else "?"
    url = f"{hub_address()}/sync/{path}{sep}machine={urllib.parse.quote(machine)}"
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                url,
                data,
                method=method,
                headers={
                    "Authorization": "Bearer " + key,
                    "Content-Type": "application/json",
                    "User-Agent": "agentix-runner",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except Exception:
            if attempt == retries:
                raise
            time.sleep(3 * (attempt + 1))
