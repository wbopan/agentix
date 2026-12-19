#!/usr/bin/env python3
"""Codex (ChatGPT subscription) engine helpers for Agentix runner.

Centralizes Codex account resolution, environment hygiene (scrubbing OPENAI_API_KEY so Codex
never misfires against third-party API relays), curated GPT-6 model/effort mapping, read-only
gateway access_token sync, ACP session config/MCP/systemPrompt builders, /wham/usage quota
fetching, and rollout JSONL location/stats parsing.
"""

import calendar
import datetime
import glob
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import threading
import time
import urllib.error
import urllib.request

import accounts
import shared
import wiki

HOME = accounts.real_home()
STATE = os.path.join(HOME, ".local", "share", "agentix")
CODEX_SHARED = os.path.join(HOME, ".codex")
CODEX_SESSIONS = os.path.join(STATE, "codex.json")
CODEX_MODELS_CACHE = os.path.join(STATE, "codex-models.json")
CODEX_USAGE_CACHE = os.path.join(STATE, "codex-usage.json")
CODEX_SOCKET = os.path.join(shared.socket_root(STATE), "codex-acp.sock")
CODEX_DEFAULT_GATEWAY_URL = getattr(shared.personal, "CODEX_GATEWAY_URL", "")

# Curated Codex models & full per-model reasoning efforts (2026-12-12: default GPT-6.3 Astra High).
CODEX_DEFAULT_MODEL = "gpt-6.3-astra@high"
CODEX_EFFORTS = ("low", "medium", "high", "xhigh", "max", "ultra", "persistent")
CODEX_EFFORT_LABELS = {
    "low": "Low",
    "medium": "Medium",
    "high": "High",
    "xhigh": "XHigh",
    "max": "Max",
    "ultra": "Ultra",
    "persistent": "Persistent",
}
CODEX_MODEL_EFFORTS = {
    "gpt-6.3-astra": ("low", "medium", "high", "xhigh", "max", "ultra", "persistent"),
    "gpt-6.2-sol": ("low", "medium", "high", "xhigh", "max", "ultra"),
    "gpt-6.1-terra": ("low", "medium", "high", "xhigh", "max", "ultra"),
    "gpt-6-luna": ("low", "medium", "high", "xhigh", "max"),
}
CODEX_CURATED_MODELS = (
    ("gpt-6.3-astra", "GPT-6.3 Astra", 272_000),
    ("gpt-6.2-sol", "GPT-6.2 Sol", 500_000),
    ("gpt-6.1-terra", "GPT-6.1 Terra", 500_000),
    ("gpt-6-luna", "GPT-6 Luna", 272_000),
)
CODEX_WINDOWS = {
    "gpt-6.3-astra": 272_000,
    "gpt-6.2-sol": 500_000,
    "gpt-6.2-astra": 272_000,
    "gpt-6.1-sol": 500_000,
    "gpt-6.1-terra": 500_000,
    "gpt-6-astra": 272_000,
    "gpt-6-sol": 272_000,
    "gpt-6-luna": 272_000,
    "gpt-5.6-sol": 272_000,
    "gpt-5.6-terra": 272_000,
    "gpt-5.6-luna": 272_000,
    "gpt-5.5": 272_000,
}

# Reference metered API prices ($/1M tokens: input, cache_write_5m, cache_write_1h, cache_read, output)
# used only for equivalent-API-value display in Agentix Inspector (ChatGPT is a flat subscription).
CODEX_PRICES = {
    "gpt-6-3-astra": (2.5, 2.5, 2.5, 0.25, 15.0),
    "gpt-6-2-sol": (2.0, 2.0, 2.0, 0.20, 10.0),
    "gpt-6-2-astra": (2.0, 2.0, 2.0, 0.20, 10.0),
    "gpt-6-1-sol": (1.5, 1.5, 1.5, 0.15, 7.5),
    "gpt-6-1-terra": (1.0, 1.0, 1.0, 0.10, 5.0),
    "gpt-6-luna": (0.15, 0.15, 0.15, 0.015, 0.60),
}
CODEX_PRICE_NAMES = {
    "gpt-6-3-astra": "GPT-6.3 Astra",
    "gpt-6-2-sol": "GPT-6.2 Sol",
    "gpt-6-2-astra": "GPT-6.2 Astra",
    "gpt-6-1-sol": "GPT-6.1 Sol",
    "gpt-6-1-terra": "GPT-6.1 Terra",
    "gpt-6-luna": "GPT-6 Luna",
}

CODEX_PLANS = {
    "plus": "ChatGPT Plus",
    "pro": "ChatGPT Pro",
    "prolite": "ChatGPT Pro Lite",
    "promax": "ChatGPT Pro Max",
    "team": "ChatGPT Team",
    "business": "ChatGPT Business",
    "enterprise": "ChatGPT Enterprise",
    "free": "ChatGPT Free",
}

_USAGE_LOCK = threading.Lock()
_USAGE_CACHE = {}  # account_id -> {at, backoff_until, row}
_USAGE_TTL = 300.0
_TOKEN_SYNC_LOCK = threading.Lock()
_TOKEN_SYNC_AT = {}  # slot_dir -> monotonic ts
_GATEWAY_REFRESH_AT = {}  # slot_dir -> monotonic ts of last forced gateway POST /refresh

_AUTH_ERROR_RE = re.compile(
    r"(?:unauthorized\s*\(\s*401\s*\)|http\s*401\b|\b401\s+unauthorized\b"
    r"|failed\s+to\s+refresh\s+token|token_expired|invalid_token"
    r"|authentication\s+required|invalid\s+authentication)",
    re.IGNORECASE,
)


def is_codex_auth_error(text):
    """True when a Codex RPC/turn error indicates an expired or revoked ChatGPT JWT (HTTP 401)."""
    return bool(text and _AUTH_ERROR_RE.search(str(text)))


def codex_accounts(home=None):
    items = accounts.accounts_for("codex", home=home or HOME)
    return [accounts.to_legacy_codex(a) for a in items]


def codex_account_find(engine_id=None, home=None):
    if isinstance(engine_id, dict):
        return engine_id
    accts = codex_accounts(home=home)
    if not accts:
        return None
    if not engine_id or engine_id == "codex":
        return accts[0]
    low = str(engine_id).strip().lower()
    for acc in accts:
        if acc["id"] == engine_id or (acc.get("account_id") and acc["account_id"].lower() == low):
            return acc
    return None


def codex_account_by_id(engine_id=None, home=None):
    hit = codex_account_find(engine_id, home=home)
    if hit is not None:
        return hit
    accts = codex_accounts(home=home)
    return accts[0] if accts else None


def codex_socket(account_id=None, state_dir=None):
    st = shared.socket_root(state_dir) if state_dir else shared.socket_root(STATE)
    acc = codex_account_by_id(account_id)
    aid = acc["id"] if acc else (account_id or "codex")
    return os.path.join(st, "codex-acp.sock") if aid == "codex" else os.path.join(st, "codex-acp-%s.sock" % aid)


def codex_acp_bin(state_dir=None):
    st = state_dir or STATE
    for cand in (
        os.path.join(st, "codex-acp", "node_modules", ".bin", "codex-acp"),
        shutil.which("codex-acp") or "",
    ):
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return os.path.join(st, "codex-acp", "node_modules", ".bin", "codex-acp")


def codex_acp_cmd(state_dir=None):
    return [codex_acp_bin(state_dir=state_dir)]


def codex_cli_bin(state_dir=None):
    """Locate the latest installed @openai/codex CLI binary so codex-acp runs 0.177+ instead of its older bundled copy."""
    st = state_dir or STATE
    for cand in (
        os.path.join(st, "codex-acp", "node_modules", ".bin", "codex"),
        os.path.join(HOME, ".local", "bin", "codex"),
        shutil.which("codex") or "",
    ):
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            # Avoid picking the PATH guard shim; resolve real binary when possible.
            real = os.path.realpath(cand)
            if "/shims/" not in real:
                return real
    return ""


def codex_model_id(model, effort=None):
    return "%s@%s" % (model, effort) if effort else model


def codex_split_model(mid):
    model, _, effort = str(mid or "").partition("@")
    return model.strip(), (effort.strip() or None)


def codex_model_window(model):
    base = codex_split_model(model)[0].lower()
    return CODEX_WINDOWS.get(base, 272_000)


def codex_efforts_for(slug):
    base = codex_split_model(slug)[0].lower()
    return CODEX_MODEL_EFFORTS.get(base, ("low", "medium", "high", "xhigh"))


def codex_cached_model_efforts(codex_home=None):
    """Read upstream per-model `supported_reasoning_levels` from Codex's `models_cache.json`."""
    roots = []
    if codex_home:
        roots.append(codex_home)
    else:
        for acc in codex_accounts():
            d = acc.get("dir")
            if d and d not in roots:
                roots.append(d)
        if CODEX_SHARED not in roots:
            roots.append(CODEX_SHARED)
    for root in roots:
        cache_path = os.path.join(root, "models_cache.json")
        if not os.path.isfile(cache_path):
            continue
        try:
            with open(cache_path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            continue
        out = {}
        for m in (data.get("models") or []):
            if not isinstance(m, dict):
                continue
            slug = str(m.get("slug") or "").strip().lower()
            levels = [
                str(lv.get("effort") or "").strip().lower()
                for lv in (m.get("supported_reasoning_levels") or [])
                if isinstance(lv, dict) and lv.get("effort")
            ]
            if slug and levels:
                out[slug] = tuple(dict.fromkeys(levels))
        if out:
            return out
    return {}


def _ordered_efforts(slug, upstream_efforts=None):
    """Order upstream-advertised efforts using static display order; fall back to static map only offline."""
    if upstream_efforts:
        allowed = [str(e).strip().lower() for e in upstream_efforts if e]
        allowed_set = set(allowed)
        ordered = [e for e in CODEX_EFFORTS if e in allowed_set]
        for e in allowed:
            if e not in ordered:
                ordered.append(e)
        if ordered:
            return tuple(ordered)
    return codex_efforts_for(slug)


def codex_curated_model_list(available_slugs=None, per_model_efforts=None):
    """Build the curated model × effort list in Agentix picker format (`GPT-6.3 Astra (High)`)."""
    avail = {str(s).strip().lower() for s in (available_slugs or ()) if s} if available_slugs else None
    eff_map = {str(k).strip().lower(): v for k, v in (per_model_efforts or {}).items()}
    out = []
    for slug, display, _ in CODEX_CURATED_MODELS:
        if avail is not None and slug not in avail:
            continue
        for eff in _ordered_efforts(slug, eff_map.get(slug)):
            out.append({"id": codex_model_id(slug, eff), "name": "%s (%s)" % (display, CODEX_EFFORT_LABELS.get(eff, eff.capitalize()))})
    if not out:
        for slug, display, _ in CODEX_CURATED_MODELS:
            for eff in _ordered_efforts(slug, eff_map.get(slug)):
                out.append({"id": codex_model_id(slug, eff), "name": "%s (%s)" % (display, CODEX_EFFORT_LABELS.get(eff, eff.capitalize()))})
    return out


def codex_models(config_options=None, codex_home=None):
    """Map codex-acp `configOptions` onto Agentix's curated model list and current `model@effort`.
    Filters each model's efforts by upstream capabilities (`configOptions` for the active model
    and `models_cache.json` for other models) so we never expose CLI-rejected combinations."""
    opts = {o.get("id"): o for o in (config_options or []) if isinstance(o, dict)}
    model_opt = opts.get("model") or {}
    eff_opt = opts.get("reasoning_effort") or {}
    avail = [m.get("value") for m in (model_opt.get("options") or []) if m.get("value")]
    cur_model = model_opt.get("currentValue")
    cur_eff = eff_opt.get("currentValue")
    per_model = codex_cached_model_efforts(codex_home=codex_home)
    live_effs = [str(e.get("value")).strip().lower() for e in (eff_opt.get("options") or []) if e.get("value")]
    if cur_model and live_effs:
        per_model[str(cur_model).strip().lower()] = tuple(dict.fromkeys(live_effs))
    listed = codex_curated_model_list(avail or None, per_model_efforts=per_model or None)
    if cur_eff not in CODEX_EFFORTS:
        cur_eff = "high"
    current = codex_model_id(cur_model, cur_eff) if cur_model else CODEX_DEFAULT_MODEL
    return listed, current


def codex_model_after(current, config_options):
    opts = {o.get("id"): o for o in (config_options or []) if isinstance(o, dict)}
    value = (opts.get("model") or {}).get("currentValue")
    if not value:
        return current
    eff = (opts.get("reasoning_effort") or {}).get("currentValue")
    if eff not in CODEX_EFFORTS:
        eff = codex_split_model(current)[1] or "high"
    return codex_model_id(value, eff)


def codex_config_options(model=None):
    """Initial ACP configOptions for session/new and session/resume."""
    opts = [{"configId": "mode", "value": "agent-full-access"}]
    name, effort = codex_split_model(model or CODEX_DEFAULT_MODEL)
    if name:
        opts.append({"configId": "model", "value": name})
        if effort in CODEX_EFFORTS:
            opts.append({"configId": "reasoning_effort", "value": effort})
    return opts


def codex_auto_compact_limit(compact_at, model=None, default_compact_at=500_000):
    """Safely cap per-agent compact_at to 80% of the active Codex model's context window."""
    try:
        target = int(compact_at) if compact_at else default_compact_at
    except (TypeError, ValueError):
        target = default_compact_at
    if target <= 0:
        target = default_compact_at
    window = codex_model_window(model or CODEX_DEFAULT_MODEL)
    cap = int(window * 0.8)
    return max(64_000, min(target, cap))


_FRONTMATTER_RE = re.compile(r"\A---\r?\n.*?\r?\n---(?:\r?\n|\Z)", re.DOTALL)


def _strip_frontmatter(text):
    """Remove YAML frontmatter (e.g. Antigravity's `trigger: always_on`) before injecting into Codex."""
    return _FRONTMATTER_RE.sub("", str(text or ""), count=1).strip()


def codex_system_prompt(home=None, resident=None):
    """Read ~/PRINCIPLES.md, ~/.codex/CODEX.md, and ~/.codex/rules/**/*.md into an ACP
    `systemPrompt` append payload (deduplicated by realpath, frontmatter stripped).
    When `resident` is supplied, uses that pinned resident Wiki dict instead of re-reading live Wiki files."""
    h = home or HOME
    blocks = []
    seen = set()

    def _append_file(fpath):
        if not os.path.isfile(fpath):
            return
        real = os.path.realpath(fpath)
        if real in seen:
            return
        seen.add(real)
        try:
            with open(fpath, encoding="utf-8") as f:
                text = _strip_frontmatter(f.read())
            if text:
                blocks.append({"type": "text", "text": text})
        except OSError:
            pass

    _append_file(os.path.join(h, "PRINCIPLES.md"))
    _append_file(os.path.join(h, ".codex", "CODEX.md"))
    # Managed Wiki links also live in the rule tree. Reserve their real paths
    # so aliases cannot deliver the same background twice or leak live edits on resume.
    root = Path(h) / "personal-wiki"
    has_wiki = (root / ".git").is_dir()
    if resident is None:
        resident = wiki.resident_files(Path(h), "codex") if has_wiki else {}
    if has_wiki:
        seen.update(os.path.realpath(root / name) for name in wiki.RESIDENT)
    seen.update(os.path.realpath(root / name) for name in resident)
    rules_dir = os.path.join(h, ".codex", "rules")
    if os.path.isdir(rules_dir):
        for dirpath, dirnames, filenames in os.walk(rules_dir):
            dirnames[:] = sorted((d for d in dirnames if not d.startswith(".")), key=str.lower)
            for fname in sorted(filenames, key=str.lower):
                if fname.startswith(".") or not fname.lower().endswith(".md"):
                    continue
                _append_file(os.path.join(dirpath, fname))
    for name, text in resident.items():
        if not text:
            continue
        blocks.append({"type": "text", "text": wiki.background(name, _strip_frontmatter(text))})
    if not blocks:
        return None
    return {"mode": "append", "content": blocks}


def codex_mcp_servers(session_id=None, nonce=None, plugins_dir=None, repo_agentix_mcp=None):
    """Per-session HTTP MCP server override for `agentix` carrying zero-race identity headers."""
    pdir = plugins_dir or os.path.join(HOME, ".gemini", "config", "plugins")
    candidates = [os.path.join(pdir, shared.MARKETPLACE + "-agentix", "mcp_config.json")]
    if repo_agentix_mcp:
        candidates.append(repo_agentix_mcp)
    candidates.append(os.path.join(HOME, "projects", "infra", "plugins", "agentix", "mcp.json"))
    url = shared.board_mcp_url(candidates)
    if not url:
        return []
    headers = []
    if session_id:
        headers.append({"name": "X-Agentix-Session", "value": str(session_id)})
    elif nonce:
        headers.append({"name": "X-Agentix-Nonce", "value": str(nonce)})
    return [{"type": "http", "name": "agentix", "url": url, "headers": headers}]


def _auth_token_expiry(auth_path):
    try:
        with open(auth_path, encoding="utf-8") as f:
            raw = json.load(f)
        tok = str((raw.get("tokens") or {}).get("access_token") or "")
        parts = tok.split(".")
        if len(parts) < 2:
            return 0
        import base64
        seg = parts[1] + "=" * ((4 - len(parts[1]) % 4) % 4)
        claims = json.loads(base64.urlsafe_b64decode(seg.encode("ascii")).decode("utf-8"))
        return float(claims.get("exp") or 0)
    except Exception:
        return 0


def sync_gateway_token(acc, state_dir=None, force=False):
    """Ensure a `codex-gateway-token` account has a fresh local auth.json (refresh_token="")."""
    if not isinstance(acc, dict) or acc.get("auth_kind") != "codex-gateway-token":
        return False
    slot_dir = acc.get("dir")
    if not slot_dir:
        return False
    auth_path = os.path.join(slot_dir, "auth.json")
    now_m = time.monotonic()
    with _TOKEN_SYNC_LOCK:
        # macOS counts time.monotonic() from process start, so "never" must not read as time 0.
        last = _TOKEN_SYNC_AT.get(slot_dir)
        if not force and last is not None and os.path.isfile(auth_path):
            exp = _auth_token_expiry(auth_path)
            if exp - time.time() > 48 * 3600 and now_m - last < 6 * 3600:
                return True
        st = state_dir or STATE
        llm_path = os.path.join(st, "llm.json")
        try:
            with open(llm_path, encoding="utf-8") as f:
                api_key = str(json.load(f).get("api_key") or "").strip()
        except (OSError, ValueError):
            return False
        if not api_key:
            return False
        url = acc.get("gateway_url") or CODEX_DEFAULT_GATEWAY_URL
        if not url:
            return False
        req = urllib.request.Request(
            url,
            headers={"Authorization": "Bearer " + api_key, "User-Agent": "agentix-runner"},
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                data = json.loads(r.read().decode("utf-8"))
        except Exception:
            return os.path.isfile(auth_path)
        access = str(data.get("access_token") or "").strip()
        if not access:
            return os.path.isfile(auth_path)
        os.makedirs(slot_dir, mode=0o700, exist_ok=True)
        payload = {
            "auth_mode": "chatgpt",
            "OPENAI_API_KEY": None,
            "tokens": {
                "id_token": data.get("id_token") or "",
                "access_token": access,
                "refresh_token": "",
                "account_id": data.get("account_id") or "",
            },
            "last_refresh": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        tmp = auth_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
            f.write("\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, auth_path)
        _TOKEN_SYNC_AT[slot_dir] = now_m
        return True


def _read_local_access_token(auth_path):
    try:
        with open(auth_path, encoding="utf-8") as f:
            return str(((json.load(f).get("tokens") or {}).get("access_token")) or "").strip()
    except (OSError, ValueError):
        return ""


def recover_gateway_auth_on_401(acc, state_dir=None, refresh_cooldown=120.0):
    """Recover a `codex-gateway-token` slot after an HTTP 401 (e.g. Plus->Pro upgrade revoking the
    old JWT before its 10-day exp). First force-pulls GET /chatgpt-auth/token; if the gateway
    itself still holds the revoked JWT, invokes POST /chatgpt-auth/refresh (serialized by the
    gateway's ChatgptAuthLock Durable Object) under a local cooldown and re-syncs auth.json.
    Returns True if local auth.json now contains a different access_token."""
    if not isinstance(acc, dict) or acc.get("auth_kind") != "codex-gateway-token":
        return False
    slot_dir = acc.get("dir")
    if not slot_dir:
        return False
    auth_path = os.path.join(slot_dir, "auth.json")
    before_tok = _read_local_access_token(auth_path)
    # 1. Force-pull latest token from gateway first (maybe cron or another node already refreshed it).
    sync_gateway_token(acc, state_dir=state_dir, force=True)
    after_tok = _read_local_access_token(auth_path)
    if after_tok and after_tok != before_tok:
        return True
    # 2. Gateway still handed back the same revoked token -> trigger a single rate-limited POST /refresh.
    now_m = time.monotonic()
    with _TOKEN_SYNC_LOCK:
        last_ref = _GATEWAY_REFRESH_AT.get(slot_dir)
        if last_ref is not None and now_m - last_ref < refresh_cooldown:
            return False
        _GATEWAY_REFRESH_AT[slot_dir] = now_m
    st = state_dir or STATE
    llm_path = os.path.join(st, "llm.json")
    try:
        with open(llm_path, encoding="utf-8") as f:
            api_key = str(json.load(f).get("api_key") or "").strip()
    except (OSError, ValueError):
        return False
    if not api_key:
        return False
    token_url = acc.get("gateway_url") or CODEX_DEFAULT_GATEWAY_URL
    if not token_url:
        return False
    refresh_url = (token_url[:-len("/token")] + "/refresh") if token_url.endswith("/token") else (token_url.rstrip("/") + "/refresh")
    req = urllib.request.Request(
        refresh_url,
        data=b"",
        headers={"Authorization": "Bearer " + api_key, "User-Agent": "agentix-runner"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as r:
            if r.status != 200:
                return False
    except Exception:
        return False
    sync_gateway_token(acc, state_dir=state_dir, force=True)
    final_tok = _read_local_access_token(auth_path)
    return bool(final_tok and final_tok != before_tok)


def _runtime_tz(home=None):
    """Read TZ from ~/.config/agentix/runtime.env when present, else default to Asia/Taipei."""
    h = home or HOME
    try:
        with open(os.path.join(h, ".config", "agentix", "runtime.env"), encoding="utf-8") as f:
            for line in f:
                k, sep, v = line.strip().partition("=")
                if sep and k.strip() == "TZ":
                    val = v.strip().strip("'\"")
                    if val:
                        return val
    except OSError:
        pass
    return "Asia/Taipei"


def codex_env(account_id=None, base_env=None, dotenv=None, compact_at=None, model=None):
    """Build scrubbed environment for a Codex ACP host: never passes OPENAI_API_KEY/OPENAI_BASE_URL."""
    acc = account_id if isinstance(account_id, dict) else codex_account_by_id(account_id)
    if acc is not None:
        sync_gateway_token(acc)
    env = accounts.scrub_engine_env(base_env if base_env is not None else os.environ)
    if dotenv:
        env.update(dotenv)
    for k in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_CONFIG", "CODEX_THREAD_ID",
              "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"):
        env.pop(k, None)
    if not env.get("TZ"):
        env["TZ"] = _runtime_tz()
    if acc and acc.get("dir"):
        env["CODEX_HOME"] = acc["dir"]
    else:
        env["CODEX_HOME"] = CODEX_SHARED
    env["INITIAL_AGENT_MODE"] = "agent-full-access"
    # Allow per-session `mcpServers` (carrying X-Agentix-Nonce / X-Agentix-Session) to override the
    # global `[mcp_servers.agentix]` entry in config.toml; otherwise codex-acp silently skips it and
    # swarmd mints a random 5-letter stray agent on every Codex worker post (codex-engine#48).
    env["DISABLE_MCP_CONFIG_FILTERING"] = "true"
    env["NO_BROWSER"] = "1"
    cli = codex_cli_bin()
    if cli:
        env["CODEX_PATH"] = cli
    cfg = {
        "forced_login_method": "chatgpt",
        "cli_auth_credentials_store": "file",
        # Its own checklist tool is the conversation's progress (off by default in Codex).
        "tools.update_plan.enabled": True,
    }
    # Never cap the whole shared Codex host to 217.6K (which would halve 500K models like
    # gpt-6.2-sol / gpt-6.1-terra); let Codex use each model's native window unless an explicit
    # per-process compact_at override is supplied.
    if compact_at:
        cfg["model_auto_compact_token_limit"] = codex_auto_compact_limit(compact_at, model=model)
    env["CODEX_CONFIG"] = json.dumps(cfg)
    return env


def parse_codex_usage(data):
    """Normalize /wham/usage for both the runner and live account checks."""
    plan_raw = str(data.get("plan_type") or "").strip().lower()
    plan = CODEX_PLANS.get(plan_raw) or (plan_raw.title() if plan_raw else None)
    rl = data.get("rate_limit") if isinstance(data.get("rate_limit"), dict) else {}
    limits = []
    for slot in ("primary_window", "secondary_window"):
        window = rl.get(slot)
        if not isinstance(window, dict) or window.get("used_percent") is None:
            continue
        # A weekly limit can be the only window. Neither slot nor time until reset
        # identifies the period. The picker and quota guards rely on these names.
        seconds = window.get("limit_window_seconds")
        if seconds == 7 * 86400:
            lid, title = "weekly_all", "Week"
        elif seconds == 5 * 3600:
            lid, title = "five_hour", "5 Hours"
        else:
            lid = slot
            title = "Primary limit" if slot == "primary_window" else "Secondary limit"
            if isinstance(seconds, int) and seconds > 0:
                for size, unit in ((86400, "Day"), (3600, "Hour"), (60, "Minute"), (1, "Second")):
                    if seconds % size == 0:
                        n = seconds // size
                        title = f"{n} {unit}" + ("s" if n != 1 else "")
                        break
        limits.append({
            "id": lid,
            "title": title,
            "remaining": max(0.0, 1.0 - float(window["used_percent"]) / 100.0),
            "reset": window.get("reset_at"),
            "key": lid == "weekly_all",
        })
    if limits and not any(limit["key"] for limit in limits):
        limits[0]["key"] = True
    return plan, limits


def codex_account_usage(acc, timeout=15):
    """Fetch ChatGPT /wham/usage for one Codex account with 5-minute cache and 429 backoff."""
    aid = acc.get("account_id") or acc.get("id") or "codex"
    now_t = time.time()
    with _USAGE_LOCK:
        cached = _USAGE_CACHE.get(aid)
        if cached:
            if cached.get("backoff_until", 0) > now_t:
                return dict(cached["row"], stale=True)
            if now_t - cached.get("at", 0) < _USAGE_TTL and not cached["row"].get("error"):
                return dict(cached["row"])

    sync_gateway_token(acc)
    sdir = acc.get("dir") or CODEX_SHARED
    auth_path = os.path.join(sdir, "auth.json")
    name = acc.get("usage_name") or acc.get("name") or acc.get("id") or "Codex"
    email = acc.get("email") or ""
    slot = acc.get("id") or "codex"
    base_row = {
        "name": name,
        "kind": "codex",
        "email": email,
        "account_id": aid,
        "slot": slot,
        "plan": None,
        "limits": [],
        "note": email,
    }
    try:
        with open(auth_path, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return dict(base_row, error="Codex is not signed in")

    tokens = raw.get("tokens") if isinstance(raw.get("tokens"), dict) else {}
    access = str(tokens.get("access_token") or "").strip()
    chatgpt_acct = str(tokens.get("account_id") or "").strip()
    if not access:
        return dict(base_row, error="Codex is not signed in")

    headers = {
        "Authorization": "Bearer " + access,
        "User-Agent": "codex_cli_rs/0.177.4 (Linux; x86_64) agentix-runner",
    }
    if chatgpt_acct:
        headers["chatgpt-account-id"] = chatgpt_acct
    req = urllib.request.Request("https://chatgpt.com/backend-api/wham/usage", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code == 401 and acc.get("auth_kind") == "codex-gateway-token":
            if sync_gateway_token(acc, force=True):
                try:
                    with open(auth_path, encoding="utf-8") as f:
                        tokens = (json.load(f).get("tokens") or {})
                    headers["Authorization"] = "Bearer " + str(tokens.get("access_token") or "")
                    with urllib.request.urlopen(
                        urllib.request.Request("https://chatgpt.com/backend-api/wham/usage", headers=headers),
                        timeout=timeout,
                    ) as r2:
                        data = json.loads(r2.read().decode("utf-8"))
                except Exception as e2:
                    return dict(base_row, error="Codex usage HTTP %d: %s" % (e.code, e2))
            else:
                return dict(base_row, error="Codex usage HTTP 401")
        else:
            row = dict(base_row, error="Codex usage HTTP %d" % e.code)
            with _USAGE_LOCK:
                prev = _USAGE_CACHE.get(aid)
                if e.code == 429 and prev and prev.get("row") and not prev["row"].get("error"):
                    prev["backoff_until"] = now_t + 600
                    return dict(prev["row"], stale=True)
                _USAGE_CACHE[aid] = {"at": now_t, "backoff_until": now_t + (600 if e.code == 429 else 60), "row": row}
            return row
    except Exception as e:
        return dict(base_row, error="Codex quota unavailable: %s" % e)

    plan, limits = parse_codex_usage(data)
    row = dict(base_row, plan=plan, limits=limits, updated=int(now_t))
    with _USAGE_LOCK:
        _USAGE_CACHE[aid] = {"at": now_t, "backoff_until": 0, "row": row}
    return row


def find_codex_rollout(sid, codex_home=None):
    """Locate the on-disk rollout `.jsonl` (or `.jsonl.zst`) for Codex thread `sid`."""
    roots = []
    if codex_home:
        roots.append(codex_home)
    if CODEX_SHARED not in roots:
        roots.append(CODEX_SHARED)

    # 1. Fast SQLite index lookup in state_5.sqlite (read-only).
    for root in roots:
        db = os.path.join(root, "state_5.sqlite")
        if not os.path.isfile(db):
            continue
        try:
            con = sqlite3.connect("file:%s?mode=ro" % db, uri=True, timeout=1.0)
            try:
                row = con.execute("SELECT rollout_path FROM threads WHERE id = ? LIMIT 1", (sid,)).fetchone()
            finally:
                con.close()
            if row and row[0]:
                rp = str(row[0])
                if os.path.isfile(rp):
                    return rp
                if os.path.isfile(rp + ".zst"):
                    return rp + ".zst"
        except sqlite3.Error:
            pass

    # 2. Glob fallback under sessions/ and archived_sessions/.
    for root in roots:
        for sub in ("sessions", "archived_sessions"):
            base = os.path.join(root, sub)
            if not os.path.isdir(base):
                continue
            for pat in (
                os.path.join(base, "**", "*%s*.jsonl" % sid),
                os.path.join(base, "**", "*%s*.jsonl.zst" % sid),
            ):
                hits = glob.glob(pat, recursive=True)
                if hits:
                    return sorted(hits)[-1]
    return None


def find_codex_subagents(parent_sid, codex_home=None):
    """Discover child subagent threads spawned by `parent_sid` from `state_5.sqlite`.
    Queries native Codex 0.177+ `thread_spawn_edges` first, then `threads.attached_thread_parent_id`,
    then whitespace-agnostic `json_extract(threads.source, ...)` as fallback."""
    if not parent_sid:
        return []
    psid = str(parent_sid)
    roots = []
    if codex_home:
        roots.append(codex_home)
    if CODEX_SHARED not in roots:
        roots.append(CODEX_SHARED)
    out = []
    seen = set()

    def _add_rows(rows):
        for tid, apath, nick, role, rpath, created_at, updated_at, edge_status in rows:
            if not tid or str(tid) in seen:
                continue
            tid_s = str(tid)
            seen.add(tid_s)
            item = {
                "id": tid_s,
                "agent_path": str(apath or ""),
                "name": (str(apath or "").rsplit("/", 1)[-1] or str(nick or "") or str(role or "") or "Subagent"),
                "rollout_path": str(rpath or ""),
                "created_at": float(created_at or 0),
                "updated_at": float(updated_at or 0),
            }
            if edge_status:
                item["status"] = str(edge_status)
            out.append(item)

    for root in roots:
        db = os.path.join(root, "state_5.sqlite")
        if not os.path.isfile(db):
            continue
        try:
            con = sqlite3.connect("file:%s?mode=ro" % db, uri=True, timeout=1.0)
            try:
                # 1. Native Codex 0.177+ edge table (authoritative parent -> child mapping).
                try:
                    _add_rows(con.execute(
                        "SELECT e.child_thread_id, t.agent_path, t.agent_nickname, t.agent_role, "
                        "t.rollout_path, t.created_at, t.updated_at, e.status "
                        "FROM thread_spawn_edges e LEFT JOIN threads t ON t.id = e.child_thread_id "
                        "WHERE e.parent_thread_id = ? ORDER BY COALESCE(t.created_at, 0) ASC",
                        (psid,),
                    ).fetchall())
                except sqlite3.OperationalError:
                    pass
                # 2. Attached-thread parent column on `threads`.
                try:
                    _add_rows(con.execute(
                        "SELECT id, agent_path, agent_nickname, agent_role, rollout_path, created_at, updated_at, '' "
                        "FROM threads WHERE attached_thread_parent_id = ? ORDER BY created_at ASC",
                        (psid,),
                    ).fetchall())
                except sqlite3.OperationalError:
                    pass
                # 3. Whitespace-agnostic JSON fallback on `threads.source`.
                try:
                    _add_rows(con.execute(
                        "SELECT id, agent_path, agent_nickname, agent_role, rollout_path, created_at, updated_at, '' "
                        "FROM threads WHERE json_valid(source) "
                        "AND json_extract(source, '$.subagent.thread_spawn.parent_thread_id') = ? "
                        "ORDER BY created_at ASC",
                        (psid,),
                    ).fetchall())
                except sqlite3.OperationalError:
                    pass
            finally:
                con.close()
        except sqlite3.Error:
            pass
    return out


def find_codex_subagent_parent(sid, codex_home=None):
    """Look up parent metadata for a Codex subagent thread `sid` from `state_5.sqlite` or its rollout header.
    Returns `{"parent_id", "name", "rollout_path", "agent_path"}` or None if `sid` is not a subagent."""
    if not sid:
        return None
    roots = []
    if codex_home:
        roots.append(codex_home)
    if CODEX_SHARED not in roots:
        roots.append(CODEX_SHARED)
    for acc in codex_accounts():
        d = acc.get("dir")
        if d and d not in roots:
            roots.append(d)
    for root in roots:
        db = os.path.join(root, "state_5.sqlite")
        if not os.path.isfile(db):
            continue
        try:
            con = sqlite3.connect("file:%s?mode=ro" % db, uri=True, timeout=1.0)
            try:
                # 1. Native `thread_spawn_edges` table.
                edge_row = None
                try:
                    edge_row = con.execute(
                        "SELECT e.parent_thread_id, t.agent_path, t.agent_nickname, t.agent_role, t.rollout_path "
                        "FROM thread_spawn_edges e LEFT JOIN threads t ON t.id = e.child_thread_id "
                        "WHERE e.child_thread_id = ? LIMIT 1",
                        (sid,),
                    ).fetchone()
                except sqlite3.OperationalError:
                    edge_row = None
                if edge_row and edge_row[0]:
                    parent_id, apath, nick, role, rpath = edge_row
                    return {
                        "parent_id": str(parent_id),
                        "agent_path": str(apath or ""),
                        "name": (str(apath or "").rsplit("/", 1)[-1] or str(nick or "") or str(role or "") or "Subagent"),
                        "rollout_path": str(rpath or ""),
                    }
                # 2. `threads.attached_thread_parent_id` or `threads.source` JSON.
                row = con.execute(
                    "SELECT attached_thread_parent_id, source, agent_path, agent_nickname, agent_role, rollout_path "
                    "FROM threads WHERE id = ? LIMIT 1",
                    (sid,),
                ).fetchone()
            finally:
                con.close()
            if row:
                attached_parent, src_raw, apath, nick, role, rpath = row
                parent_id = str(attached_parent) if attached_parent else None
                if not parent_id:
                    try:
                        src_obj = json.loads(src_raw) if isinstance(src_raw, str) else None
                        if isinstance(src_obj, dict):
                            ts = (src_obj.get("subagent") or {}).get("thread_spawn") or {}
                            parent_id = ts.get("parent_thread_id") or None
                    except ValueError:
                        pass
                if parent_id:
                    return {
                        "parent_id": str(parent_id),
                        "agent_path": str(apath or ""),
                        "name": (str(apath or "").rsplit("/", 1)[-1] or str(nick or "") or str(role or "") or "Subagent"),
                        "rollout_path": str(rpath or ""),
                    }
        except sqlite3.Error:
            pass
    # Fallback: read line 0 session_meta from rollout file directly (works even without SQLite index).
    rp = find_codex_rollout(sid, codex_home=codex_home)
    if rp:
        try:
            first_line = read_rollout_bytes(rp).split(b"\n", 1)[0]
            obj = json.loads(first_line)
            pl = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
            parent_id = pl.get("parent_thread_id") or pl.get("forked_from_id")
            src_obj = pl.get("source") if isinstance(pl.get("source"), dict) else {}
            ts = (src_obj.get("subagent") or {}).get("thread_spawn") or {}
            if not parent_id:
                parent_id = ts.get("parent_thread_id")
            if parent_id and str(parent_id) != str(sid):
                apath = str(ts.get("agent_path") or "")
                nick = str(ts.get("agent_nickname") or "")
                return {
                    "parent_id": str(parent_id),
                    "agent_path": apath,
                    "name": (apath.rsplit("/", 1)[-1] or nick or "Subagent"),
                    "rollout_path": rp,
                }
        except Exception:
            pass
    return None


def read_rollout_bytes(path):
    """Read raw JSONL bytes from a plain `.jsonl` or `.jsonl.zst` Codex rollout file."""
    if not path or not os.path.isfile(path):
        return b""
    if path.endswith(".zst"):
        try:
            import compression.zstd as zstd  # Python 3.14+
            with open(path, "rb") as f:
                return zstd.decompress(f.read())
        except Exception:
            pass
        if shutil.which("zstd"):
            r = subprocess.run(["zstd", "-dc", path], capture_output=True, timeout=15)
            if r.returncode == 0:
                return r.stdout
        return b""
    with open(path, "rb") as f:
        return f.read()


def _iso_ts(text):
    try:
        return calendar.timegm(time.strptime(str(text)[:19], "%Y-%m-%dT%H:%M:%S"))
    except (TypeError, ValueError):
        return 0.0


def codex_info(path, model=None, with_calls=False):
    """Compute Agentix `/v1/sessions/<id>/info` metrics from a Codex rollout JSONL file.
    Matches iOS `SessionInfo` and `InspectorResponse.Call` contracts (`tokens.cached`,
    `context.groups`, `time.{total,runs,groups}`, `call_records[].{at,cached,...}`)."""
    raw = read_rollout_bytes(path)
    if not raw:
        return None if not with_calls else (None, [])
    cur_model = codex_split_model(model or CODEX_DEFAULT_MODEL)[0]
    window = codex_model_window(cur_model)
    total_in = total_cached = total_out = total_reasoning = 0
    last_used = 0
    calls = 0
    runs = 0
    turn_start = 0.0
    active_secs = 0.0
    prev_ts = 0.0
    call_records = []
    prev_tot = None

    for line in raw.splitlines():
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        ts = _iso_ts(obj.get("timestamp"))
        typ = obj.get("type")
        payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
        if typ == "turn_context":
            if payload.get("model"):
                cur_model = str(payload["model"])
                window = codex_model_window(cur_model)
        elif typ == "event_msg":
            ev = payload.get("type")
            if ev == "task_started":
                runs += 1
                if ts:
                    turn_start = ts
            elif ev in ("task_complete", "turn_aborted"):
                if ts and turn_start and 0 <= ts - turn_start < 1800:
                    active_secs += ts - turn_start
                turn_start = 0.0
            elif ev == "token_count":
                info = payload.get("info") if isinstance(payload.get("info"), dict) else {}
                if info.get("model_context_window"):
                    window = int(info["model_context_window"])
                last_u = info.get("last_token_usage") if isinstance(info.get("last_token_usage"), dict) else None
                tot_u = info.get("total_token_usage") if isinstance(info.get("total_token_usage"), dict) else None
                if tot_u and tot_u == prev_tot:
                    continue
                prev_tot = tot_u
                if last_u:
                    inp = int(last_u.get("input_tokens") or 0)
                    cached = int(last_u.get("cached_input_tokens") or 0)
                    outp = int(last_u.get("output_tokens") or 0)
                    reas = int(last_u.get("reasoning_output_tokens") or 0)
                    new_in = max(0, inp - cached)
                    total_in += new_in
                    total_cached += cached
                    total_out += outp
                    total_reasoning += reas
                    last_used = inp + outp
                    calls += 1
                    if with_calls:
                        call_records.append({
                            "at": ts or None,
                            "model": cur_model,
                            "input": new_in,
                            "cached": cached,
                            "cache_read": cached,
                            "cache_write": 0,
                            "output": outp,
                            "thinking": reas,
                            "ts": ts,
                        })
                elif tot_u:
                    inp = int(tot_u.get("input_tokens") or 0)
                    cached = int(tot_u.get("cached_input_tokens") or 0)
                    outp = int(tot_u.get("output_tokens") or 0)
                    reas = int(tot_u.get("reasoning_output_tokens") or 0)
                    total_in = max(0, inp - cached)
                    total_cached = cached
                    total_out = outp
                    total_reasoning = reas
                    last_used = inp
        if ts:
            prev_ts = max(prev_ts, ts)

    if turn_start and prev_ts and 0 <= prev_ts - turn_start < 1800:
        active_secs += prev_ts - turn_start
    if runs == 0 and calls > 0:
        runs = 1

    info_out = {
        "calls": calls,
        "model_name": cur_model,
        "tokens": {
            "input": total_in,
            "cached": total_cached,
            "cache_write": 0,
            "cache_read": total_cached,
            "output": total_out,
            "thinking": total_reasoning,
        },
        "context": {
            "used": last_used,
            "max": window,
            "groups": [],
        },
        "time": {
            "total": round(active_secs, 1),
            "runs": runs,
            "groups": ([{"key": "working", "name": "Working", "seconds": round(active_secs, 1)}] if active_secs >= 0.05 else []),
        },
    }
    return (info_out, call_records) if with_calls else info_out
