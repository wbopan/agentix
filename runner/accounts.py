#!/usr/bin/env python3
"""Unified multi-engine, multi-account registry and environment hygiene for Agentix.

Single Source of Truth mapping each configured account across engines (`antigravity`, `claude-code`):

    {
      "id": "agy:alice",          # globally unique canonical id (<prefix>:<handle>)
      "engine": "antigravity",        # engine family: "antigravity" | "claude-code"
      "slot": "antigravity-2",        # board / UI / session slot id
      "label": "Antigravity 2",       # Usage page / CLI display label
      "ui_name": "Antigravity 2",     # Model picker display name
      "email": "alice@example.com",
      "default": false,               # whether this is the engine's primary slot
      "auth": {
        "kind": "agy-oauth-home",     # agy-oauth-home | claude-oauth-dir | claude-token-file | claude-keychain | anthropic-gateway
        "home": "~/.agy-accounts/alice",
        "op_item": "Agentix Antigravity OAuth 2"
      }
    }

Reads `~/.local/share/agentix/accounts.json` when present; otherwise merges legacy
`agy-accounts.json` and `claude-accounts.json` (or synthesizes single-account defaults on
machines without account config files, such as a personal Mac or a workstation).
"""

import json
import os
import pwd
import re

ENGINE_PREFIX = {
    "antigravity": "agy",
    "claude-code": "claude",
    "codex": "codex",
}

ENGINE_ALIASES = {
    "agy": "antigravity",
    "antigravity": "antigravity",
    "claude": "claude-code",
    "claude-code": "claude-code",
    "codex": "codex",
    "openai": "codex",
}

# Environment variables belonging to an engine session or account slot that must NEVER leak across
# processes (e.g. restarting runner from inside a Claude Code agent shell, or launching a headless
# subprocess from inside an Antigravity agent shell).
SCRUB_ENV_EXACT = frozenset({
    "CLAUDECODE",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CODEX_HOME",
    "CODEX_API_KEY",
    "CODEX_CONFIG",
    "CODEX_THREAD_ID",
    "MEMORY_SIDECAR",
    "AGENTIX_HEADLESS",
    "AGENTIX_SANDBOX",  # set by the runner itself for an engine host, never inherited (runner/sandbox.py)
    "AGENTIX_SANDBOX_RUN",
})
SCRUB_ENV_PREFIXES = (
    "ANTIGRAVITY_",
    "CLAUDE_CODE_",
)


class AccountError(RuntimeError):
    """Base error for account registry / resolution failures."""


class AccountNotFoundError(AccountError):
    """Requested account reference does not match any configured account."""


class AmbiguousAccountError(AccountError):
    """Requested account reference matches multiple accounts across engines."""


def real_home():
    """Resolve the OS user's real home directory when $HOME points inside an Antigravity account shim,
    while honoring explicit synthetic $HOME overrides (such as tests or isolated sandboxes)."""
    env_home = os.environ.get("HOME")
    pw_dir = None
    try:
        pw_dir = pwd.getpwuid(os.getuid()).pw_dir
    except (KeyError, AttributeError):
        pass
    if env_home:
        norm_env = os.path.normpath(env_home)
        if pw_dir:
            norm_pw = os.path.normpath(pw_dir)
            if norm_env == norm_pw or norm_env.startswith(norm_pw + os.sep + ".agy-accounts"):
                return norm_pw
        return norm_env
    return pw_dir or os.path.expanduser("~")


HOME = real_home()
STATE = os.path.join(HOME, ".local", "share", "agentix")
ACCOUNTS_FILE = os.path.join(STATE, "accounts.json")
LEGACY_AGY_FILE = os.path.join(STATE, "agy-accounts.json")
LEGACY_CLAUDE_FILE = os.path.join(STATE, "claude-accounts.json")
LEGACY_CODEX_FILE = os.path.join(STATE, "codex-accounts.json")


def expand_real(p, home=None):
    """Expand `~` against the real OS home (not a shim $HOME)."""
    if not p:
        return None
    h = home or real_home()
    if p == "~":
        return h
    if p.startswith("~/"):
        return os.path.join(h, p[2:])
    return os.path.expanduser(p)


def normalize_engine(engine):
    """Normalize engine family names (`agy` -> `antigravity`, `claude` -> `claude-code`)."""
    if not engine:
        return None
    low = str(engine).strip().lower()
    if low in ENGINE_ALIASES:
        return ENGINE_ALIASES[low]
    if low.startswith("antigravity-"):
        return "antigravity"
    if low.startswith("claude-code-") or low.startswith("claude-"):
        return "claude-code"
    if low.startswith("codex-"):
        return "codex"
    return low


def engine_family_of(slot_or_engine):
    """Return canonical engine family for a slot or engine name."""
    return normalize_engine(slot_or_engine) or ""


def scrub_engine_env(env=None):
    """Return a copy of `env` stripped of all parent session/account engine variables."""
    src = os.environ if env is None else env
    out = {}
    for k, v in src.items():
        if k in SCRUB_ENV_EXACT:
            continue
        if any(k.startswith(p) for p in SCRUB_ENV_PREFIXES):
            continue
        out[k] = v
    return out


def _slug(text):
    return re.sub(r"[^a-z0-9._-]+", "-", str(text or "").strip().lower()).strip("-")


def _derive_handle(entry, auth, slot):
    email = str(entry.get("email") or "").strip().lower()
    if "@" in email:
        local = _slug(email.split("@", 1)[0])
        if local:
            return local
    for key in ("home", "dir"):
        val = (auth or {}).get(key) or entry.get(key)
        if val:
            base = _slug(os.path.basename(str(val).rstrip("/")))
            if base:
                return base
    return _slug(slot) or "default"


def _canonical_id(engine, raw_id, entry, auth, slot, used_ids):
    if raw_id and ":" in raw_id:
        base = raw_id.strip()
    elif raw_id and engine in ENGINE_PREFIX and not raw_id.startswith(ENGINE_PREFIX[engine] + ":"):
        base = "%s:%s" % (ENGINE_PREFIX[engine], _slug(raw_id) or _derive_handle(entry, auth, slot))
    else:
        prefix = ENGINE_PREFIX.get(engine, engine)
        base = "%s:%s" % (prefix, _derive_handle(entry, auth, slot))
    cand = base
    n = 2
    while cand in used_ids:
        cand = "%s-%d" % (base, n)
        n += 1
    used_ids.add(cand)
    return cand


def normalize_entry(raw, default_engine=None, home=None, used_ids=None, is_first_for_engine=False):
    """Normalize either a unified `accounts.json` entry or a legacy `agy-accounts`/`claude-accounts` entry."""
    if not isinstance(raw, dict):
        return None
    h = home or real_home()
    used = used_ids if used_ids is not None else set()

    # Determine engine + slot
    raw_engine = raw.get("engine") or default_engine
    slot = str(raw.get("slot") or "").strip()
    raw_id = str(raw.get("id") or "").strip()

    if not raw_engine:
        raw_engine = normalize_engine(slot or raw_id)
    engine = normalize_engine(raw_engine)
    if engine not in ("antigravity", "claude-code", "codex"):
        return None

    # In legacy files, `id` IS the slot (`antigravity`, `antigravity-2`, `claude-code`, `claude-code-2`).
    if not slot:
        if raw_id and ":" not in raw_id:
            slot = raw_id
        else:
            slot = engine
    explicit_id = raw_id if (":" in raw_id or raw.get("slot")) else ""

    # Normalize auth block
    raw_auth = raw.get("auth") if isinstance(raw.get("auth"), dict) else {}
    auth = {}
    if engine == "antigravity":
        ahome = raw_auth.get("home") or raw.get("home")
        auth["kind"] = raw_auth.get("kind") or "agy-oauth-home"
        if ahome:
            auth["home"] = expand_real(ahome, h)
        if raw_auth.get("op_item") or raw.get("item"):
            auth["op_item"] = str(raw_auth.get("op_item") or raw.get("item"))
    elif engine == "codex":
        sdir = raw_auth.get("dir") or raw.get("dir")
        gurl = raw_auth.get("gateway_url") or raw.get("gateway_url")
        kind = raw_auth.get("kind") or raw.get("auth_kind") or ("codex-gateway-token" if gurl else "codex-oauth-dir")
        auth["kind"] = kind
        if sdir:
            auth["dir"] = expand_real(sdir, h)
        if gurl:
            auth["gateway_url"] = str(gurl)
    else:
        token_file = raw_auth.get("token_file") or raw.get("token_file")
        sdir = raw_auth.get("dir") or raw.get("dir")
        gateway = raw_auth if raw_auth.get("kind") == GATEWAY_KIND else raw.get("gateway")
        if isinstance(gateway, dict) and gateway.get("base_url") and gateway.get("model"):
            # Claude Code on another provider's model through an Anthropic Messages endpoint (the LLM gateway):
            # no Claude login at all, see gateway_fields().
            auth = gateway_fields(gateway)
        elif token_file:
            auth["kind"] = raw_auth.get("kind") or "claude-token-file"
            auth["token_file"] = expand_real(token_file, h)
        elif sdir:
            auth["kind"] = raw_auth.get("kind") or "claude-oauth-dir"
            auth["dir"] = expand_real(sdir, h)
        else:
            auth["kind"] = raw_auth.get("kind") or "claude-keychain"
        if raw_auth.get("op_item") or raw.get("item"):
            auth["op_item"] = str(raw_auth.get("op_item") or raw.get("item"))

    aid = _canonical_id(engine, explicit_id, raw, auth, slot, used)
    ui_name = str(raw.get("ui_name") or raw.get("name") or raw.get("label") or slot)
    label = str(raw.get("label") or raw.get("usage_name") or raw.get("name") or slot)
    email = str(raw.get("email") or "").strip()
    is_default = bool(raw["default"]) if "default" in raw else bool(is_first_for_engine)

    return {
        "id": aid,
        "engine": engine,
        "slot": slot,
        "label": label,
        "ui_name": ui_name,
        "email": email,
        "default": is_default,
        "auth": auth,
    }


def _read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _default_single(engine):
    if engine == "antigravity":
        return {
            "id": "agy:default",
            "engine": "antigravity",
            "slot": "antigravity",
            "label": "Antigravity",
            "ui_name": "Antigravity",
            "email": "",
            "default": True,
            "auth": {"kind": "agy-oauth-home"},
        }
    if engine == "codex":
        return {
            "id": "codex:default",
            "engine": "codex",
            "slot": "codex",
            "label": "Codex",
            "ui_name": "Codex",
            "email": "",
            "default": True,
            "auth": {"kind": "codex-oauth-dir"},  # no dir: Codex's own ~/.codex
        }
    return {
        "id": "claude:default",
        "engine": "claude-code",
        "slot": "claude-code",
        "label": "Claude",
        "ui_name": "Claude Code",
        "email": "",
        "default": True,
        "auth": {"kind": "claude-keychain"},
    }


_LOAD_ACCOUNTS_CACHE = {}


def _file_sig(path):
    try:
        st = os.stat(path)
        return (st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)
    except OSError:
        return None


def load_accounts(accounts_file=None, legacy_agy_file=None, legacy_claude_file=None, legacy_codex_file=None,
                  home=None, include_defaults=True):
    """Load all configured accounts from `accounts.json`, falling back to legacy per-engine files.

    When `include_defaults` is True, ensures Antigravity and Claude Code each have at least a
    single-account fallback if unconfigured (matches single-account machines without config files), and Codex one
    when Codex is signed in with its own login (~/.codex/auth.json) and no Codex account is configured.
    """
    h = home or real_home()
    af = accounts_file if accounts_file is not None else ACCOUNTS_FILE
    laf = legacy_agy_file if legacy_agy_file is not None else LEGACY_AGY_FILE
    lcf = legacy_claude_file if legacy_claude_file is not None else LEGACY_CLAUDE_FILE
    if legacy_codex_file is not None:
        lxf = legacy_codex_file
    elif accounts_file is not None:
        lxf = os.path.join(os.path.dirname(af), "codex-accounts.json")
    else:
        lxf = LEGACY_CODEX_FILE

    af_sig = _file_sig(af)
    sig = (af_sig,) if af_sig is not None else (None, _file_sig(laf), _file_sig(lcf), _file_sig(lxf))
    sig += (os.path.exists(os.path.join(h, ".codex", "auth.json")),)  # whether Codex signed in on its own
    cache_key = (af, laf, lcf, lxf, h, bool(include_defaults))
    cached = _LOAD_ACCOUNTS_CACHE.get(cache_key)
    if cached is not None and cached[0] == sig:
        return [{**a, "auth": dict(a["auth"])} for a in cached[1]]

    used_ids = set()
    out = []

    raw = _read_json(af)
    if isinstance(raw, dict) and isinstance(raw.get("accounts"), list):
        raw = raw["accounts"]
    if isinstance(raw, list) and raw:
        seen_engines = set()
        for entry in raw:
            eng = normalize_engine((entry or {}).get("engine") or (entry or {}).get("slot") or (entry or {}).get("id"))
            first = eng not in seen_engines
            norm = normalize_entry(entry, home=h, used_ids=used_ids, is_first_for_engine=first)
            if norm:
                seen_engines.add(norm["engine"])
                out.append(norm)
    else:
        for eng, path in (("antigravity", laf), ("claude-code", lcf), ("codex", lxf)):
            lraw = _read_json(path)
            if isinstance(lraw, list):
                first = True
                for entry in lraw:
                    norm = normalize_entry(entry, default_engine=eng, home=h, used_ids=used_ids,
                                           is_first_for_engine=first)
                    if norm:
                        first = False
                        out.append(norm)

    if include_defaults:
        present = {a["engine"] for a in out}
        if "antigravity" not in present:
            out.append(_default_single("antigravity"))
        if "claude-code" not in present:
            out.append(_default_single("claude-code"))
        # Codex only once it is signed in (`codex login`), so a machine that merely has the binary offers no Codex.
        if "codex" not in present and os.path.exists(os.path.join(h, ".codex", "auth.json")):
            out.append(_default_single("codex"))

    # Guarantee exactly one default per engine if any account exists for that engine.
    for eng in ("antigravity", "claude-code", "codex"):
        eng_list = [a for a in out if a["engine"] == eng]
        if eng_list and not any(a["default"] for a in eng_list):
            eng_list[0]["default"] = True

    _LOAD_ACCOUNTS_CACHE[cache_key] = (sig, [{**a, "auth": dict(a["auth"])} for a in out])
    return out


def accounts_for(engine, **kwargs):
    """Return normalized accounts for one engine family, default first."""
    eng = normalize_engine(engine)
    items = [a for a in load_accounts(**kwargs) if a["engine"] == eng]
    items.sort(key=lambda a: not a["default"])
    return items


def to_legacy_agy(acc):
    """Project a unified account dict onto the legacy `agyaccount` shape."""
    return {
        "id": acc["slot"],
        "account_id": acc["id"],
        "engine": "antigravity",
        "name": acc["ui_name"],
        "usage_name": acc["label"],
        "email": acc["email"],
        "home": acc["auth"].get("home"),
        "default": acc["default"],
    }


GATEWAY_KIND = "anthropic-gateway"
GATEWAY_KEYS = ("base_url", "key_env", "model", "context")


def gateway_fields(raw):
    """The auth block of a Claude Code account that runs another provider's model through an Anthropic Messages
    endpoint: base_url, the ~/.env variable holding its key (key_env), the model id, and its context window."""
    out = {"kind": GATEWAY_KIND}
    for key in GATEWAY_KEYS:
        if raw.get(key) not in (None, ""):
            out[key] = int(raw[key]) if key == "context" else str(raw[key])
    return out


def to_legacy_claude(acc):
    """Project a unified account dict onto the legacy `runner.claude_accounts()` shape."""
    out = {
        "id": acc["slot"],
        "account_id": acc["id"],
        "engine": "claude-code",
        "name": acc["ui_name"],
        "usage_name": acc["label"],
        "email": acc["email"],
        "dir": acc["auth"].get("dir"),
        "default": acc["default"],
    }
    if acc["auth"].get("token_file"):
        out["token_file"] = acc["auth"]["token_file"]
    if acc["auth"].get("kind") == GATEWAY_KIND:
        out["gateway"] = {k: acc["auth"][k] for k in GATEWAY_KEYS if k in acc["auth"]}
    return out


def format_account_choices(items):
    return ", ".join("%s (%s, %s)" % (a["id"], a["slot"], a["email"] or "no-email") for a in items)


def resolve(ref, engine=None, allow_default=False, accounts_list=None):
    """Resolve an account reference strictly (fail-closed, never silently falls back).

    Accepts:
      - canonical `id` (e.g. `agy:alice`, `claude:alice-work`)
      - board/UI `slot` (e.g. `antigravity-2`, `claude-code`)
      - exact `email` (case-insensitive)
      - handle after `:` (e.g. `alice`, `alice-work`)

    Raises AccountNotFoundError when no match exists and AmbiguousAccountError when
    multiple accounts match (e.g. `alice` without `--engine`).
    """
    all_accts = list(accounts_list) if accounts_list is not None else load_accounts()
    eng = normalize_engine(engine) if engine else None
    pool = [a for a in all_accts if a["engine"] == eng] if eng else all_accts

    if isinstance(ref, dict) and ref.get("id"):
        return ref

    text = str(ref or "").strip()
    if not text:
        if not allow_default:
            raise AccountNotFoundError(
                "Account not specified (silent default disabled). Available accounts: %s" % format_account_choices(pool)
            )
        if not eng:
            raise AmbiguousAccountError(
                "Engine and account not specified. Available accounts: %s" % format_account_choices(pool)
            )
        for a in pool:
            if a.get("default"):
                return a
        if pool:
            return pool[0]
        raise AccountNotFoundError("No accounts configured for engine %s" % eng)

    low = text.lower()

    # 1. Exact canonical id match (always unique)
    id_hits = [a for a in pool if a["id"].lower() == low]
    if len(id_hits) == 1:
        return id_hits[0]

    # 2. Exact slot match (always unique per slot)
    slot_hits = [a for a in pool if a["slot"].lower() == low]
    if len(slot_hits) == 1:
        return slot_hits[0]

    # 3. Exact email match
    email_hits = [a for a in pool if a["email"] and a["email"].lower() == low]
    if len(email_hits) == 1:
        return email_hits[0]
    if len(email_hits) > 1:
        raise AmbiguousAccountError(
            "Email %r matches multiple accounts: %s (pass a canonical ID or slot name)"
            % (text, format_account_choices(email_hits))
        )

    # 4. Handle match (suffix after `:` in canonical id)
    handle_hits = [a for a in pool if ":" in a["id"] and a["id"].split(":", 1)[1].lower() == low]
    if len(handle_hits) == 1:
        return handle_hits[0]
    if len(handle_hits) > 1:
        raise AmbiguousAccountError(
            "Handle %r matches multiple accounts: %s (pass a canonical ID like %s or --engine)"
            % (text, format_account_choices(handle_hits), handle_hits[0]["id"])
        )

    # 5. Label / UI name exact match
    label_hits = [a for a in pool if a["label"].lower() == low or a["ui_name"].lower() == low]
    if len(label_hits) == 1:
        return label_hits[0]
    if len(label_hits) > 1:
        raise AmbiguousAccountError(
            "Name %r matches multiple accounts: %s" % (text, format_account_choices(label_hits))
        )

    raise AccountNotFoundError(
        "Unknown account %r. Available accounts on this machine: %s" % (text, format_account_choices(pool))
    )


def to_legacy_codex(acc):
    """Project a unified Codex account dict onto the runner's Codex account shape."""
    auth = acc.get("auth") or {}
    out = {
        "id": acc["slot"],
        "account_id": acc["id"],
        "engine": "codex",
        "name": acc["ui_name"],
        "usage_name": acc["label"],
        "email": acc["email"],
        "dir": auth.get("dir"),
        "auth_kind": auth.get("kind") or "codex-oauth-dir",
        "default": acc["default"],
    }
    if auth.get("gateway_url"):
        out["gateway_url"] = auth["gateway_url"]
    return out


def account_home_for_agy(acc, home=None):
    """Return the effective HOME directory for an Antigravity account."""
    h = home or real_home()
    return (acc.get("auth") or {}).get("home") or acc.get("home") or h
