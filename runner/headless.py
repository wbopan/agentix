#!/usr/bin/env python3
"""Account-bound quota checking and isolated headless execution for Antigravity and Claude Code.

Enforces six invariants on every headless invocation:
  1. Explicit `--account` required (zero silent default; strict fail-closed lookup via accounts.py).
  2. Parent-session engine env scrubbing (ANTIGRAVITY_*, CLAUDE_*, CLAUDECODE, etc.).
  3. Zero App sidebar pollution (ephemeral temp HOME for Antigravity; --no-session-persistence for Claude).
  4. Zero memory-hook leak (MEMORY_SIDECAR=1 + no hooks.json in temp HOME / --setting-sources "" for Claude).
  5. Zero personal plugin / MCP bloat by default (opt-in --mcp-config / --with-skills).
  6. Stdin prompt delivery (immune to Linux 128 KiB E2BIG), mandatory timeout, and optional same-account
     quota guard (--min-weekly / --min-5h, failing closed with exit code 75).
"""

import calendar
import datetime
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

import accounts
import codex_engine

QUOTA_EXIT_CODE = 75  # EX_TEMPFAIL: quota guard refused execution or quota unavailable
DEFAULT_RUNNER_URL = os.environ.get("AGENTIX_RUNNER_URL", "http://127.0.0.1:41120").rstrip("/")
DEFAULT_TIMEOUT = 300

CLAUDE_PLANS = {
    "default_claude_max_20x": "Max 20x",
    "default_claude_max_5x": "Max 5x",
}


class HeadlessError(RuntimeError):
    """Operational error during headless execution."""


class QuotaGuardError(HeadlessError):
    """Raised when the target account's remaining quota is below threshold or unavailable."""


def _load_env_file(path):
    """Parse simple KEY=VALUE lines (like ~/.env or ~/.config/agentix/runtime.env)."""
    out = {}
    try:
        with open(path, encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                if k.startswith("export "):
                    k = k[7:].strip()
                if not k:
                    continue
                v = v.strip()
                if v:
                    try:
                        parts = shlex.split(v)
                        v = parts[0] if parts else ""
                    except ValueError:
                        v = v.strip("'\"")
                out[k] = v
    except OSError:
        pass
    return out


def _base_clean_env(real_home=None, include_dotenv=True):
    """Build a scrubbed base environment with runtime proxy/TZ and optional ~/.env."""
    rh = real_home or accounts.real_home()
    env = accounts.scrub_engine_env(os.environ)
    if include_dotenv:
        for k, v in _load_env_file(os.path.join(rh, ".env")).items():
            env.setdefault(k, v)
    runtime_env = _load_env_file(os.path.join(rh, ".config", "agentix", "runtime.env"))
    env.update(runtime_env)
    env["MEMORY_SIDECAR"] = "1"
    env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1"
    env["AGENTIX_HEADLESS"] = "1"
    return env


def _iso_from_epoch(ts):
    if ts is None:
        return None
    try:
        return datetime.datetime.fromtimestamp(float(ts), tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (TypeError, ValueError, OSError):
        return None


def _epoch_from_iso(text):
    if not text:
        return None
    try:
        return datetime.datetime.fromisoformat(str(text).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _extract_pct_summary(engine, limits):
    """Extract (weekly_pct, five_hour_pct, weekly_reset_iso, five_hour_reset_iso) from normalized limits."""
    weekly_pct = None
    weekly_reset = None
    five_pct = None
    five_reset = None

    for lim in limits or []:
        if lim.get("disabled"):
            continue
        lid = str(lim.get("id") or "").lower()
        title = str(lim.get("title") or "").lower()
        rem = lim.get("remaining")
        pct = round(float(rem) * 100.0, 2) if rem is not None else None
        reset_raw = lim.get("reset")
        reset_iso = _iso_from_epoch(reset_raw) if isinstance(reset_raw, (int, float)) else (reset_raw or None)

        if engine == "antigravity":
            is_gemini = "gemini" in lid or "gemini" in title or bool(lim.get("key"))
            if is_gemini and ("weekly" in lid or "week" in title):
                weekly_pct = pct
                weekly_reset = reset_iso
            elif is_gemini and ("5h" in lid or "5 hour" in title):
                five_pct = pct
                five_reset = reset_iso
        else:
            if lid == "weekly_all" or (title == "week" and lim.get("key")):
                weekly_pct = pct
                weekly_reset = reset_iso
            elif lid == "five_hour" or title == "5 hours":
                five_pct = pct
                five_reset = reset_iso

    return weekly_pct, five_pct, weekly_reset, five_reset


def _match_runner_usage_row(acc, rows):
    """Strictly match one account against runner `/v1/usage` rows. Never guesses across accounts."""
    want_id = acc["id"].lower()
    want_slot = acc["slot"].lower()
    want_kind = "antigravity" if acc["engine"] == "antigravity" else ("codex" if acc["engine"] == "codex" else "claude")
    want_email = (acc.get("email") or "").strip().lower()

    for row in rows:
        if (row.get("account_id") or "").strip().lower() == want_id:
            return row
    for row in rows:
        if (row.get("slot") or "").strip().lower() == want_slot:
            return row
    if want_email:
        for row in rows:
            rkind = (row.get("kind") or "").strip().lower()
            remail = (row.get("email") or "").strip().lower()
            if rkind == want_kind and remail == want_email:
                return row
    return None


def _fetch_runner_usage(runner_url=None, timeout=8):
    base = (runner_url or DEFAULT_RUNNER_URL).rstrip("/")
    req = urllib.request.Request(base + "/v1/usage", headers={"User-Agent": "agentix-acct"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.loads(r.read().decode("utf-8"))
    return data.get("accounts") if isinstance(data, dict) else None


def _build_temp_agy_home(acc, tmp_dir, mcp_config=None, real_home=None, include_dotfiles=False):
    """Construct an isolated temp HOME containing ONLY the target Antigravity account's OAuth files."""
    rh = real_home or accounts.real_home()
    src_home = accounts.account_home_for_agy(acc, home=rh)
    os.chmod(tmp_dir, 0o700)

    cli_dir = os.path.join(tmp_dir, ".gemini", "antigravity-cli")
    cfg_dir = os.path.join(tmp_dir, ".gemini", "config")
    antigravity_cfg = os.path.join(tmp_dir, ".config", "antigravity")
    for d in (
        cli_dir,
        cfg_dir,
        antigravity_cfg,
        os.path.join(cli_dir, "conversations"),
        os.path.join(cli_dir, "brain"),
        os.path.join(cli_dir, "cache"),
        os.path.join(cli_dir, "log"),
    ):
        os.makedirs(d, mode=0o700, exist_ok=True)

    src_token = os.path.join(src_home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
    if not os.path.isfile(src_token) or os.path.getsize(src_token) == 0:
        raise HeadlessError(
            "Antigravity account %s (%s) is missing login credentials: %s" % (acc["id"], acc.get("email") or acc["slot"], src_token)
        )
    dst_token = os.path.join(cli_dir, "antigravity-oauth-token")
    shutil.copy2(src_token, dst_token)
    os.chmod(dst_token, 0o600)

    src_scope = os.path.join(src_home, ".config", "antigravity", "credential-user-scope")
    if os.path.isfile(src_scope):
        dst_scope = os.path.join(antigravity_cfg, "credential-user-scope")
        shutil.copy2(src_scope, dst_scope)
        os.chmod(dst_scope, 0o600)

    src_builtin = os.path.join(rh, ".gemini", "antigravity-cli", "builtin")
    if os.path.isdir(src_builtin):
        os.symlink(src_builtin, os.path.join(cli_dir, "builtin"))

    if mcp_config:
        dst_mcp = os.path.join(cfg_dir, "mcp_config.json")
        if os.path.isfile(mcp_config):
            shutil.copy2(mcp_config, dst_mcp)
        else:
            with open(dst_mcp, "w", encoding="utf-8") as f:
                f.write(str(mcp_config))

    if include_dotfiles:
        for rel in (".gitconfig", ".config/gh"):
            src = os.path.join(rh, rel)
            if os.path.exists(src):
                dst = os.path.join(tmp_dir, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                if not os.path.lexists(dst):
                    os.symlink(src, dst)

    return tmp_dir


def _live_agy_quota(acc, real_home=None, agy_bin=None, timeout=30):
    rh = real_home or accounts.real_home()
    binary = agy_bin or os.path.join(rh, ".local", "bin", "agy")
    with tempfile.TemporaryDirectory(prefix="agentix-quota-") as tmp:
        _build_temp_agy_home(acc, tmp, real_home=rh)
        env = _base_clean_env(real_home=rh, include_dotenv=False)
        env["HOME"] = tmp
        r = subprocess.run([binary, "usage", "--json"], env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise HeadlessError("agy usage failed (%d): %s" % (r.returncode, (r.stderr or r.stdout).strip()[-240:]))
    payload = json.loads(r.stdout)
    groups = ((payload.get("command") or {}).get("data") or {}).get("groups") or []
    limits = []
    for g in groups:
        gname = g.get("name") or ""
        gemini = "gemini" in gname.lower()
        short = "Gemini" if gemini else gname.replace(" models", "").replace(" Models", "")
        for b in g.get("buckets") or []:
            win = b.get("window") or ""
            wlabel = "Week" if win == "weekly" else ("5 Hours" if win == "5h" else win)
            disabled = bool(b.get("disabled"))
            limits.append({
                "id": b.get("id") or "",
                "title": "%s, %s" % (short, wlabel),
                "remaining": None if disabled else b.get("remaining_fraction", 0),
                "reset": _epoch_from_iso(b.get("reset_time")),
                "key": gemini and win == "weekly",
                "disabled": disabled,
            })
    weekly_pct, five_pct, weekly_reset, five_reset = _extract_pct_summary("antigravity", limits)
    return {
        "id": acc["id"],
        "engine": acc["engine"],
        "slot": acc["slot"],
        "label": acc["label"],
        "email": acc.get("email") or "",
        "plan": None,
        "source": "live",
        "stale": False,
        "weekly_remaining_pct": weekly_pct,
        "five_hour_remaining_pct": five_pct,
        "weekly_reset_at": weekly_reset,
        "five_hour_reset_at": five_reset,
        "limits": limits,
        "error": None,
    }


def _read_claude_creds(acc, real_home=None):
    rh = real_home or accounts.real_home()
    auth = acc.get("auth") or {}
    if auth.get("token_file"):
        with open(auth["token_file"], encoding="utf-8") as f:
            tok = f.read().strip()
        return {"accessToken": tok} if tok else {}
    sdir = auth.get("dir")
    cred_path = os.path.join(sdir, ".credentials.json") if sdir else os.path.join(rh, ".claude", ".credentials.json")
    try:
        with open(cred_path, encoding="utf-8") as f:
            return (json.loads(f.read()).get("claudeAiOauth") or {})
    except (OSError, ValueError):
        return {}


def _live_claude_quota(acc, real_home=None, timeout=15):
    creds = _read_claude_creds(acc, real_home=real_home)
    access = creds.get("accessToken") or ""
    plan = CLAUDE_PLANS.get(creds.get("rateLimitTier") or "") or (creds.get("subscriptionType") or "").title() or None
    if not access:
        raise HeadlessError("Claude Code account %s (%s) is not logged in" % (acc["id"], acc.get("email") or acc["slot"]))
    req = urllib.request.Request(
        "https://api.anthropic.com/api/oauth/usage",
        headers={
            "Authorization": "Bearer " + access,
            "anthropic-beta": "oauth-2025-04-20",
            "User-Agent": "claude-code/agentix-acct",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.loads(r.read().decode("utf-8"))
    limits = []
    for l in data.get("limits") or []:
        kind = l.get("kind") or ""
        used = l.get("percent_precise", l.get("percent"))
        if used is None:
            continue
        model = ((l.get("scope") or {}).get("model") or {}).get("display_name")
        window = "5 Hours" if l.get("group") in ("five_hour", "session") or kind.startswith("five_hour") or kind == "session" else "Week"
        title = "%s, %s" % (model, window) if model else window
        key = kind == "weekly_all" or (kind == "weekly_scoped" and (model or "").lower() == "fable")
        limits.append({
            "id": kind + (":" + model if model else ""),
            "title": title,
            "remaining": max(0.0, 1.0 - float(used) / 100.0),
            "reset": _epoch_from_iso(l.get("resets_at")),
            "key": key,
        })
    if not any(l["title"] == "5 Hours" for l in limits):
        five = data.get("five_hour")
        if five and five.get("utilization") is not None:
            limits.append({
                "id": "five_hour",
                "title": "5 Hours",
                "remaining": max(0.0, 1.0 - float(five["utilization"]) / 100.0),
                "reset": _epoch_from_iso(five.get("resets_at")),
                "key": False,
            })
        elif "five_hour" in data:
            limits.append({"id": "five_hour", "title": "5 Hours", "remaining": 1.0, "reset": None, "key": False})
    weekly_pct, five_pct, weekly_reset, five_reset = _extract_pct_summary("claude-code", limits)
    return {
        "id": acc["id"],
        "engine": acc["engine"],
        "slot": acc["slot"],
        "label": acc["label"],
        "email": acc.get("email") or "",
        "plan": plan,
        "source": "live",
        "stale": False,
        "weekly_remaining_pct": weekly_pct,
        "five_hour_remaining_pct": five_pct,
        "weekly_reset_at": weekly_reset,
        "five_hour_reset_at": five_reset,
        "limits": limits,
        "error": None,
    }


def _sync_codex_gateway_if_needed(acc, force=False):
    auth = acc.get("auth") or {}
    if auth.get("kind") != "codex-gateway-token":
        return False
    try:
        return bool(codex_engine.sync_gateway_token(accounts.to_legacy_codex(acc), force=force))
    except Exception:
        return False


def _read_codex_auth(acc, real_home=None):
    rh = real_home or accounts.real_home()
    sdir = (acc.get("auth") or {}).get("dir")
    auth_path = os.path.join(sdir, "auth.json") if sdir else os.path.join(rh, ".codex", "auth.json")
    try:
        with open(auth_path, encoding="utf-8") as f:
            return json.loads(f.read())
    except (OSError, ValueError):
        return {}


def _live_codex_quota(acc, real_home=None, timeout=15):
    _sync_codex_gateway_if_needed(acc)
    raw = _read_codex_auth(acc, real_home=real_home)
    tokens = raw.get("tokens") if isinstance(raw.get("tokens"), dict) else {}
    access = str(tokens.get("access_token") or "").strip()
    account_id = str(tokens.get("account_id") or "").strip()
    if not access:
        raise HeadlessError("Codex account %s (%s) is not logged in" % (acc["id"], acc.get("email") or acc["slot"]))
    headers = {
        "Authorization": "Bearer " + access,
        "User-Agent": "codex_cli_rs/0.177.4 (Linux; x86_64) agentix-acct",
    }
    if account_id:
        headers["chatgpt-account-id"] = account_id
    req = urllib.request.Request("https://chatgpt.com/backend-api/wham/usage", headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.loads(r.read().decode("utf-8"))
    plan, limits = codex_engine.parse_codex_usage(data)
    weekly_pct, five_pct, weekly_reset, five_reset = _extract_pct_summary("codex", limits)
    return {
        "id": acc["id"],
        "engine": acc["engine"],
        "slot": acc["slot"],
        "label": acc["label"],
        "email": acc.get("email") or "",
        "plan": plan,
        "source": "live",
        "stale": False,
        "weekly_remaining_pct": weekly_pct,
        "five_hour_remaining_pct": five_pct,
        "weekly_reset_at": weekly_reset,
        "five_hour_reset_at": five_reset,
        "limits": limits,
        "error": None,
    }


def _codex_bin(real_home=None, codex_bin=None):
    if codex_bin:
        return codex_bin
    rh = real_home or accounts.real_home()
    for cand in (
        os.path.join(rh, ".local", "share", "agentix", "codex-acp", "node_modules", ".bin", "codex"),
        os.path.join(rh, ".local", "bin", "codex"),
        shutil.which("codex") or "",
    ):
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            real = os.path.realpath(cand)
            if "/shims/" not in real:
                return real
    return os.path.join(rh, ".local", "bin", "codex")


def _build_temp_codex_home(acc, tmp_dir, mcp_config=None, with_skills=False, real_home=None):
    """Build an isolated ephemeral CODEX_HOME outside /tmp containing ONLY the target account's auth.json
    and a minimal ChatGPT-only config.toml (no user MCPs unless explicitly passed via --mcp-config)."""
    rh = real_home or accounts.real_home()
    os.chmod(tmp_dir, 0o700)
    _sync_codex_gateway_if_needed(acc)
    sdir = (acc.get("auth") or {}).get("dir")
    src_auth = os.path.join(sdir, "auth.json") if sdir else os.path.join(rh, ".codex", "auth.json")
    if not os.path.isfile(src_auth) or os.path.getsize(src_auth) == 0:
        raise HeadlessError("Codex account %s (%s) is missing login credentials: %s" % (acc["id"], acc.get("email") or acc["slot"], src_auth))
    dst_auth = os.path.join(tmp_dir, "auth.json")
    shutil.copy2(src_auth, dst_auth)
    os.chmod(dst_auth, 0o600)
    lines = ['forced_login_method = "chatgpt"', 'cli_auth_credentials_store = "file"', "", "[features]", "memories = false", ""]
    if mcp_config:
        try:
            raw_mcp = json.loads(open(mcp_config, encoding="utf-8").read()) if os.path.isfile(mcp_config) else json.loads(str(mcp_config))
        except (OSError, ValueError) as e:
            raise HeadlessError("Failed to parse Codex headless --mcp-config: %s" % e) from e
        servers = raw_mcp.get("mcpServers") if isinstance(raw_mcp, dict) else {}
        for name, cfg in (servers or {}).items():
            if not isinstance(cfg, dict):
                continue
            if cfg.get("url"):
                lines.append('[mcp_servers.%s]' % json.dumps(str(name)))
                lines.append('url = %s' % json.dumps(str(cfg["url"])))
                lines.append("enabled = true")
                lines.append("")
            elif cfg.get("command"):
                lines.append('[mcp_servers.%s]' % json.dumps(str(name)))
                lines.append('command = %s' % json.dumps(str(cfg["command"])))
                if isinstance(cfg.get("args"), list):
                    lines.append('args = [%s]' % ", ".join(json.dumps(str(a)) for a in cfg["args"]))
                lines.append("enabled = true")
                lines.append("")
    cfg_path = os.path.join(tmp_dir, "config.toml")
    with open(cfg_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    os.chmod(cfg_path, 0o600)
    if with_skills:
        for cand in (
            os.path.join(rh, ".local", "share", "agentix", "codex-shared", "skills"),
            os.path.join(rh, ".codex", "skills"),
        ):
            if os.path.isdir(cand):
                os.symlink(cand, os.path.join(tmp_dir, "skills"))
                break
    return tmp_dir


def _parse_codex_jsonl_result(stdout):
    last_text = ""
    events = []
    usage = None
    for line in (stdout or "").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not isinstance(ev, dict):
            continue
        events.append(ev)
        if ev.get("type") == "item.completed":
            item = ev.get("item") or {}
            if item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                last_text = item["text"]
        elif ev.get("type") == "turn.completed" and isinstance(ev.get("usage"), dict):
            usage = ev["usage"]
    return {"text": last_text, "usage": usage, "events": events}


def check_quota(acc, *, live=False, runner_url=None, real_home=None, agy_bin=None, runner_rows=None):
    """Query quota for one resolved Account, always returning explicit identity metadata."""
    if not live:
        try:
            rows = runner_rows if runner_rows is not None else _fetch_runner_usage(runner_url=runner_url)
            if isinstance(rows, list):
                hit = _match_runner_usage_row(acc, rows)
                if hit is not None:
                    limits = hit.get("limits") or []
                    weekly_pct, five_pct, weekly_reset, five_reset = _extract_pct_summary(acc["engine"], limits)
                    return {
                        "id": acc["id"],
                        "engine": acc["engine"],
                        "slot": acc["slot"],
                        "label": acc["label"],
                        "email": acc.get("email") or hit.get("email") or "",
                        "plan": hit.get("plan"),
                        "source": "runner",
                        "stale": bool(hit.get("stale")),
                        "weekly_remaining_pct": weekly_pct,
                        "five_hour_remaining_pct": five_pct,
                        "weekly_reset_at": weekly_reset,
                        "five_hour_reset_at": five_reset,
                        "limits": limits,
                        "error": hit.get("error"),
                    }
        except Exception:
            pass

    try:
        if acc["engine"] == "antigravity":
            return _live_agy_quota(acc, real_home=real_home, agy_bin=agy_bin)
        if acc["engine"] == "codex":
            return _live_codex_quota(acc, real_home=real_home)
        return _live_claude_quota(acc, real_home=real_home)
    except Exception as e:
        return {
            "id": acc["id"],
            "engine": acc["engine"],
            "slot": acc["slot"],
            "label": acc["label"],
            "email": acc.get("email") or "",
            "plan": None,
            "source": "live",
            "stale": False,
            "weekly_remaining_pct": None,
            "five_hour_remaining_pct": None,
            "weekly_reset_at": None,
            "five_hour_reset_at": None,
            "limits": [],
            "error": str(e),
        }


def check_all_quotas(accounts_list=None, *, engine=None, live=False, runner_url=None, real_home=None, agy_bin=None):
    """Query quotas for all configured accounts (or one engine family), reusing one runner fetch."""
    items = list(accounts_list) if accounts_list is not None else accounts.load_accounts(home=real_home)
    if engine:
        eng = accounts.normalize_engine(engine)
        items = [a for a in items if a["engine"] == eng]
    rows = None
    if not live:
        try:
            rows = _fetch_runner_usage(runner_url=runner_url)
        except Exception:
            rows = None
    return [
        check_quota(a, live=live, runner_url=runner_url, real_home=real_home, agy_bin=agy_bin, runner_rows=rows)
        for a in items
    ]


def enforce_quota_guard(acc, *, min_weekly=None, min_5h=None, live=False, runner_url=None, real_home=None, agy_bin=None):
    """Fail-closed same-account quota guard. Raises QuotaGuardError if below threshold or unknown."""
    if min_weekly is None and min_5h is None:
        return None
    q = check_quota(acc, live=live, runner_url=runner_url, real_home=real_home, agy_bin=agy_bin)
    who = "%s (%s, %s)" % (acc["id"], acc["slot"], acc.get("email") or "no-email")
    if q.get("error"):
        raise QuotaGuardError("Quota guard (fail-closed): failed to query quota for %s: %s" % (who, q["error"]))
    if min_weekly is not None:
        w = q.get("weekly_remaining_pct")
        if w is None:
            raise QuotaGuardError("Quota guard (fail-closed): account %s missing weekly quota field" % who)
        if w < float(min_weekly):
            raise QuotaGuardError(
                "Quota guard: account %s weekly remaining %.1f%% < threshold %.1f%% (resets %s)"
                % (who, w, float(min_weekly), q.get("weekly_reset_at") or "unknown")
            )
    if min_5h is not None:
        f = q.get("five_hour_remaining_pct")
        if f is None:
            raise QuotaGuardError("Quota guard (fail-closed): account %s missing 5-hour quota (or weekly limit reached)" % who)
        if f < float(min_5h):
            raise QuotaGuardError(
                "Quota guard: account %s 5-hour remaining %.1f%% < threshold %.1f%% (resets %s)"
                % (who, f, float(min_5h), q.get("five_hour_reset_at") or "unknown")
            )
    return q


def _account_identity_meta(acc):
    return {
        "id": acc["id"],
        "engine": acc["engine"],
        "slot": acc["slot"],
        "label": acc["label"],
        "email": acc.get("email") or "",
    }


def _parse_agy_stream_result(stdout):
    for line in reversed((stdout or "").splitlines()):
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict) and ev.get("event") == "result" and isinstance(ev.get("result"), dict):
            return ev["result"]
    return None


def run_headless(
    account,
    prompt,
    *,
    engine=None,
    model=None,
    effort=None,
    cwd=None,
    timeout=DEFAULT_TIMEOUT,
    output_format="text",
    min_weekly=None,
    min_5h=None,
    quota_live=False,
    mcp_config=None,
    with_skills=False,
    include_dotfiles=False,
    include_dotenv=True,
    keep_home=False,
    extra_args=None,
    accounts_list=None,
    runner_url=None,
    real_home=None,
    agy_bin=None,
    claude_bin=None,
    codex_bin=None,
    quiet_banner=False,
    banner_stream=None,
):
    """Run one isolated headless prompt on an explicitly specified account.

    Returns dict: {returncode, text, raw, json, stderr, account, quota, temp_home}.
    Raises AccountError / QuotaGuardError / HeadlessError on configuration or guard failure.
    """
    rh = real_home or accounts.real_home()
    acc = accounts.resolve(account, engine=engine, allow_default=False, accounts_list=accounts_list)
    quota = enforce_quota_guard(
        acc, min_weekly=min_weekly, min_5h=min_5h, live=quota_live,
        runner_url=runner_url, real_home=rh, agy_bin=agy_bin,
    )

    ident = _account_identity_meta(acc)
    if not quiet_banner:
        stream = banner_stream if banner_stream is not None else sys.stderr
        qnote = ""
        if quota is not None:
            qnote = " weekly=%.1f%%" % quota["weekly_remaining_pct"] if quota.get("weekly_remaining_pct") is not None else ""
        stream.write("[agentix-headless] account=%s slot=%s email=%s engine=%s model=%s%s\n" % (
            ident["id"], ident["slot"], ident["email"] or "-", ident["engine"], model or "default", qnote
        ))
        stream.flush()

    workdir = os.path.abspath(cwd) if cwd else os.getcwd()
    timeout_s = max(1, int(timeout or DEFAULT_TIMEOUT))
    env = _base_clean_env(real_home=rh, include_dotenv=include_dotenv)
    extra = list(extra_args or [])

    if acc["engine"] == "antigravity":
        binary = agy_bin or os.path.join(rh, ".local", "bin", "agy")
        tmp_dir = tempfile.mkdtemp(prefix="agentix-headless-")
        try:
            _build_temp_agy_home(acc, tmp_dir, mcp_config=mcp_config, real_home=rh, include_dotfiles=include_dotfiles)
            env["HOME"] = tmp_dir
            cmd = [
                binary,
                "--input-format", "stream-json",
                "--output-format", "stream-json",
                "--dangerously-skip-permissions",
                "--print-timeout", "%ds" % timeout_s,
            ]
            if not with_skills:
                cmd.append("--disable-slash-commands")
            if model:
                cmd += ["--model", str(model)]
            if effort:
                cmd += ["--effort", str(effort)]
            cmd += extra

            stdin_msg = json.dumps({"event": "user", "message": {"role": "user", "content": prompt}}, ensure_ascii=False) + "\n"
            try:
                r = subprocess.run(cmd, input=stdin_msg, cwd=workdir, env=env,
                                   capture_output=True, text=True, timeout=timeout_s + 30)
            except subprocess.TimeoutExpired as e:
                raise HeadlessError("Antigravity headless timed out after %ds (account=%s)" % (timeout_s, acc["id"])) from e

            parsed = _parse_agy_stream_result(r.stdout)
            text = (parsed.get("response") or "") if isinstance(parsed, dict) else r.stdout
            json_out = dict(parsed, account=ident) if isinstance(parsed, dict) else {"account": ident, "raw": r.stdout}
            rc = r.returncode
            if rc == 0 and isinstance(parsed, dict) and parsed.get("status") not in (None, "SUCCESS"):
                rc = 1
            return {
                "returncode": rc,
                "text": text,
                "raw": r.stdout,
                "json": json_out,
                "stderr": r.stderr,
                "account": ident,
                "quota": quota,
                "temp_home": tmp_dir if keep_home else None,
            }
        finally:
            if not keep_home:
                shutil.rmtree(tmp_dir, ignore_errors=True)

    if acc["engine"] == "codex":
        binary = _codex_bin(real_home=rh, codex_bin=codex_bin)
        # Codex refuses helper binary creation when CODEX_HOME is inside /tmp; keep ephemeral home under ~/.cache.
        cache_root = os.path.join(rh, ".cache", "agentix-headless")
        os.makedirs(cache_root, mode=0o700, exist_ok=True)
        tmp_dir = tempfile.mkdtemp(prefix="codex-", dir=cache_root)
        try:
            _build_temp_codex_home(acc, tmp_dir, mcp_config=mcp_config, with_skills=with_skills, real_home=rh)
            for k in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_CONFIG", "CODEX_THREAD_ID"):
                env.pop(k, None)
            env["CODEX_HOME"] = tmp_dir
            cmd = [
                binary,
                "exec",
                "--ephemeral",
                "--skip-git-repo-check",
                "--dangerously-bypass-approvals-and-sandbox",
                "--json",
            ]
            if model:
                m_name, _, m_eff = str(model).partition("@")
                if m_name:
                    cmd += ["-m", m_name]
                eff_val = effort or m_eff
                if eff_val:
                    cmd += ["-c", "model_reasoning_effort=%s" % json.dumps(str(eff_val))]
            elif effort:
                cmd += ["-c", "model_reasoning_effort=%s" % json.dumps(str(effort))]
            cmd += extra
            cmd.append("-")

            try:
                r = subprocess.run(cmd, input=prompt, cwd=workdir, env=env,
                                   capture_output=True, text=True, timeout=timeout_s)
            except subprocess.TimeoutExpired as e:
                raise HeadlessError("Codex headless timed out after %ds (account=%s)" % (timeout_s, acc["id"])) from e

            parsed = _parse_codex_jsonl_result(r.stdout)
            text = parsed["text"] or r.stdout
            json_out = {"result": parsed["text"], "usage": parsed["usage"], "account": ident}
            return {
                "returncode": r.returncode,
                "text": text,
                "raw": r.stdout,
                "json": json_out,
                "stderr": r.stderr,
                "account": ident,
                "quota": quota,
                "temp_home": tmp_dir if keep_home else None,
            }
        finally:
            if not keep_home:
                shutil.rmtree(tmp_dir, ignore_errors=True)

    # Claude Code headless execution
    binary = claude_bin or os.path.join(rh, ".local", "bin", "claude")
    auth = acc.get("auth") or {}
    if auth.get("dir"):
        env["CLAUDE_SECURESTORAGE_CONFIG_DIR"] = auth["dir"]
    if auth.get("token_file"):
        try:
            with open(auth["token_file"], encoding="utf-8") as f:
                tok = f.read().strip()
        except OSError as e:
            raise HeadlessError("Claude Code account %s failed to read token file: %s" % (acc["id"], e)) from e
        if not tok:
            raise HeadlessError("Claude Code account %s token file is empty" % acc["id"])
        env["CLAUDE_CODE_OAUTH_TOKEN"] = tok
    env["ENABLE_CLAUDEAI_MCP_SERVERS"] = "false"

    claude_fmt = "stream-json" if output_format == "stream-json" else "json"
    cmd = [
        binary,
        "-p",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--setting-sources", "",
        "--dangerously-skip-permissions",
        "--output-format", claude_fmt,
    ]
    if not with_skills:
        cmd.append("--disable-slash-commands")
    if mcp_config:
        cmd += ["--mcp-config", str(mcp_config)]
    if model:
        cmd += ["--model", str(model)]
    if effort:
        cmd += ["--effort", str(effort)]
    cmd += extra

    try:
        r = subprocess.run(cmd, input=prompt, cwd=workdir, env=env,
                           capture_output=True, text=True, timeout=timeout_s)
    except subprocess.TimeoutExpired as e:
        raise HeadlessError("Claude Code headless timed out after %ds (account=%s)" % (timeout_s, acc["id"])) from e

    parsed = None
    if claude_fmt == "json":
        try:
            parsed = json.loads(r.stdout)
        except ValueError:
            parsed = None
    text = (parsed.get("result") or "") if isinstance(parsed, dict) else r.stdout
    json_out = dict(parsed, account=ident) if isinstance(parsed, dict) else {"account": ident, "raw": r.stdout}
    return {
        "returncode": r.returncode,
        "text": text,
        "raw": r.stdout,
        "json": json_out,
        "stderr": r.stderr,
        "account": ident,
        "quota": quota,
        "temp_home": None,
    }
