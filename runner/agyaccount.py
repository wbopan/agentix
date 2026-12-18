#!/usr/bin/env python3
"""The Antigravity (agy) accounts configured on this machine, and the HOME shim each extra one runs in.

agy reads its Google login from $HOME/.gemini/antigravity-cli/antigravity-oauth-token and offers no way to
move it: ANTIGRAVITY_APP_DATA_DIR, ANTIGRAVITY_GEMINI_DIR, ANTIGRAVITY_CREDENTIAL_SCOPE and
XDG_CONFIG_HOME are all in the binary but the CLI reads none of them for that path (tested on agy 1.5.24,
2026-12-04; XDG_CONFIG_HOME does move ~/.config/antigravity, which is not where the login lives). $HOME is
the only lever, so a second account gets its own home directory whose every entry is a symlink back to the
real home except the handful of paths that must be its own:

- the login itself, so the two accounts never overwrite each other;
- the per-account scratch (log, cache with its project ids, crashes, daemon, updater, presence) so two
  running agy processes do not fight over one file.

Everything that makes an agent what it is stays shared through the symlinks: the conversation databases and
brain under ~/.gemini/antigravity-cli, the plugins, skills, rules and MCP config under ~/.gemini/config,
~/.gemini/AGENTS.md and ~/AGENTS.md, and every other dotfile and directory of the real home (~/.env, the
1Password config, ~/workspace, ~/artifacts, ~/projects). A shell command an agent runs sees the shim as its
home, and each path resolves through the symlink to the real one.

Config: ~/.local/share/agentix/agy-accounts.json, a list of {id, name, usage_name, email, home}, the same
shape as claude-accounts.json. Without the file there is one account, the plain login on the real home.

As a command:

    agyaccount.py list                     every account as JSON
    agyaccount.py home <id>                the HOME an account runs in
    agyaccount.py ensure [<id>]            build or refresh the shim(s)
    agyaccount.py exec <id> [args ...]     run agy on that account (what ~/.local/bin/agy2 does)
"""

import contextlib
import json
import os
import sys

import accounts as _accounts

HOME = _accounts.real_home()
STATE = os.path.join(HOME, ".local", "share", "agentix")
_DEFAULT_ACCOUNTS_FILE = os.path.join(STATE, "agy-accounts.json")
ACCOUNTS_FILE = _DEFAULT_ACCOUNTS_FILE
SHIMS = os.path.join(HOME, ".agy-accounts")
AGY_BIN = os.path.join(HOME, ".local", "bin", "agy")
DEFAULT = {"id": "antigravity", "account_id": "agy:default", "engine": "antigravity",
           "name": "Antigravity", "usage_name": "Antigravity", "email": "", "home": None}

# What an extra account keeps to itself, relative to its home. Everything else is a symlink to the real
# home. The directories are created empty, so it is plain they are the account's own; the files are left
# for agy to write (the login is put there by the runtime's bootstrap, from 1Password).
PRIVATE_DIRS = (
    ".gemini/antigravity-cli/log",
    ".gemini/antigravity-cli/cache",            # holds the account's own project ids
    ".gemini/antigravity-cli/crashes",
    ".gemini/antigravity-cli/daemon",
    ".gemini/antigravity-cli/updater",
    ".gemini/antigravity-cli/presence",
    ".gemini/antigravity-cli/persistent_terminals",
    ".config/antigravity",                      # credential-user-scope, written at sign-in
    ".config/op",                               # 1Password CLI refuses a symlinked ~/.config/op
)
PRIVATE_FILES = (
    ".gemini/antigravity-cli/antigravity-oauth-token",   # the Google login: the whole point of the shim
    ".gemini/antigravity-cli/jetski_state.pbtxt",
    ".gemini/antigravity-cli/jetbox_summaries_proto.pb",
    ".gemini/antigravity-cli/last_check.timestamp",
    ".gemini/antigravity-cli/cli.log",
)
PRIVATE = PRIVATE_DIRS + PRIVATE_FILES
# SQLite puts the -wal and -shm of a database next to the file it opened: with the database itself a symlink
# to the shared one, linking these too would break the moment SQLite recreates one in the shim.
SKIP = (".gemini/antigravity-cli/conversation_summaries.db-wal",
        ".gemini/antigravity-cli/conversation_summaries.db-shm",
        ".agy-accounts")


def accounts():
    """Every configured account, the default login first. One account when the file is missing or unusable."""
    if ACCOUNTS_FILE == _DEFAULT_ACCOUNTS_FILE:
        items = _accounts.accounts_for("antigravity", home=HOME)
        return [_accounts.to_legacy_agy(a) for a in items] or [dict(DEFAULT)]
    try:
        with open(ACCOUNTS_FILE, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        raw = None
    out = []
    if isinstance(raw, list):
        used = set()
        for i, entry in enumerate(raw):
            norm = _accounts.normalize_entry(entry, default_engine="antigravity", home=HOME,
                                             used_ids=used, is_first_for_engine=(i == 0))
            if norm:
                out.append(_accounts.to_legacy_agy(norm))
    return out or [dict(DEFAULT)]


def find(account=None):
    """Look up a configured account by slot id or canonical account_id, returning None if unknown.
    None / `antigravity` / `agy` resolves to the default (first) account."""
    if isinstance(account, dict):
        return account
    found = accounts()
    if not account or account in ("antigravity", "agy"):
        return found[0]
    low = str(account).strip().lower()
    for acc in found:
        if acc["id"] == account or (acc.get("account_id") and acc["account_id"].lower() == low):
            return acc
    return None


def by_id(account=None):
    """The account an engine id names (`antigravity`, `antigravity-2`), the default one when unknown.
    Takes an account dict through unchanged, so callers can pass either."""
    hit = find(account)
    return hit if hit is not None else accounts()[0]


def home(account=None):
    return by_id(account).get("home") or HOME


def ids():
    return [a["id"] for a in accounts()]


def env(account=None, base=None):
    """The environment an agy process of this account runs in: scrubbed of any leaked parent engine/account
    vars, with its own HOME shim refreshed so directories added to the real home stay reachable."""
    acc = by_id(account)
    out = _accounts.scrub_engine_env(os.environ if base is None else base)
    shim = acc.get("home")
    if not shim:
        return out
    ensure(acc)
    out["HOME"] = shim
    return out


def ensure(account=None, real=HOME):
    """Build the account's shim, or add what the real home has gained since. Never touches the real home,
    and never replaces anything already in the shim (the login stays the account's own)."""
    acc = by_id(account)
    shim = acc.get("home")
    if not shim:
        return None
    private = set(PRIVATE)
    # Every ancestor of a private path has to be a real directory in the shim; its siblings are symlinks.
    real_dirs = {""}
    for rel in private:
        parts = rel.split("/")
        for i in range(1, len(parts)):
            real_dirs.add("/".join(parts[:i]))
    for rel in sorted(real_dirs):
        os.makedirs(os.path.join(shim, rel) if rel else shim, exist_ok=True)
        src = os.path.join(real, rel) if rel else real
        try:
            names = sorted(os.listdir(src))
        except OSError:
            continue
        for name in names:
            child = ("%s/%s" % (rel, name)) if rel else name
            if child in real_dirs or child in private or child in SKIP:
                continue
            link = os.path.join(shim, child)
            if os.path.lexists(link):
                continue
            try:
                os.symlink(os.path.join(src, name), link)
            except OSError:
                pass
    for rel in PRIVATE_DIRS:
        target = os.path.join(shim, rel)
        with contextlib.suppress(OSError):
            if os.path.islink(target):
                os.unlink(target)
        with contextlib.suppress(OSError):
            os.makedirs(target, exist_ok=True)
        if rel == ".config/op":
            with contextlib.suppress(OSError):
                os.chmod(target, 0o700)
    return shim


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "list"
    if cmd == "list":
        print(json.dumps(accounts(), indent=2, ensure_ascii=False))
    elif cmd == "ids":
        print("\n".join(ids()))
    elif cmd == "home":
        print(home(argv[2] if len(argv) > 2 else None))
    elif cmd == "ensure":
        for acc in ([by_id(argv[2])] if len(argv) > 2 else accounts()):
            built = ensure(acc)
            if built:
                print(built)
    elif cmd == "exec":
        if len(argv) < 3:
            sys.stderr.write("usage: agyaccount.py exec <account-id> [args ...]\n")
            return 2
        acc = find(argv[2])
        if acc is None:
            sys.stderr.write("error: unknown Antigravity account %r (available: %s)\n" % (argv[2], ", ".join(ids())))
            return 2
        os.execve(AGY_BIN, [AGY_BIN] + argv[3:], env(acc))
    else:
        sys.stderr.write(__doc__.split("As a command:", 1)[-1].strip() + "\n")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
