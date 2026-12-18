#!/usr/bin/env python3
"""Unified multi-engine, multi-account CLI (`agentix-acct`, alias `agentix-headless`).

Subcommands:
  list      List all registered accounts across engines (id, slot, email, auth root)
  usage     Show quota usage with explicit account id, slot, email and plan (defaults to --all)
  run       Run an isolated headless prompt (mandatory --account; aliased as `agentix-headless`)
  exec      Run raw engine CLI bound to an explicit account with scrubbed environment
  guard     Thin PATH guard for bare `agy` / `claude` (self-identifying usage + blocks bare -p/--print)
"""

import argparse
import datetime
import json
import os
import sys

import accounts
import agyaccount
import headless


def _fmt_pct(v):
    if v is None:
        return "-"
    return "%5.1f%%" % float(v)


def _fmt_reset(iso):
    if not iso:
        return "-"
    try:
        dt = datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00")).astimezone()
        return dt.strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return str(iso)


def _auth_summary(acc):
    auth = acc.get("auth") or {}
    kind = auth.get("kind") or ""
    target = auth.get("home") or auth.get("dir") or auth.get("token_file") or "(default)"
    return "%s:%s" % (kind, target) if kind else target


def cmd_list(args):
    items = accounts.load_accounts()
    if args.engine:
        eng = accounts.normalize_engine(args.engine)
        items = [a for a in items if a["engine"] == eng]
    if args.json:
        print(json.dumps({"accounts": items}, indent=2, ensure_ascii=False))
        return 0
    header = "%-20s %-15s %-12s %-26s %-7s %s" % ("ACCOUNT", "SLOT", "ENGINE", "EMAIL", "DEFAULT", "AUTH")
    print(header)
    for a in items:
        print("%-20s %-15s %-12s %-26s %-7s %s" % (
            a["id"],
            a["slot"],
            a["engine"],
            a.get("email") or "-",
            "yes" if a.get("default") else "no",
            _auth_summary(a),
        ))
    return 0


def cmd_usage(args):
    if args.account:
        acc = accounts.resolve(args.account, engine=args.engine, allow_default=False)
        rows = [headless.check_quota(acc, live=args.live)]
    else:
        rows = headless.check_all_quotas(engine=args.engine, live=args.live)

    checked_at = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    if args.json:
        print(json.dumps({"checked_at": checked_at, "accounts": rows}, indent=2, ensure_ascii=False))
        return 0 if all(not r.get("error") for r in rows) else 1

    print("%-20s %-15s %-26s %-17s %7s %7s %-17s %s" % (
        "ACCOUNT", "SLOT", "EMAIL", "PLAN", "WEEKLY", "5H", "WEEKLY RESET", "SOURCE"
    ))
    had_err = False
    for r in rows:
        if r.get("error"):
            had_err = True
        src = (r.get("source") or "-") + (" (stale)" if r.get("stale") else "")
        plan = r.get("plan") or "-"
        if r.get("error"):
            print("%-20s %-15s %-26s %-17s ERROR: %s" % (
                r["id"], r["slot"], r.get("email") or "-", plan, r["error"]
            ))
        else:
            print("%-20s %-15s %-26s %-17s %7s %7s %-17s %s" % (
                r["id"],
                r["slot"],
                r.get("email") or "-",
                plan[:17],
                _fmt_pct(r.get("weekly_remaining_pct")),
                _fmt_pct(r.get("five_hour_remaining_pct")),
                _fmt_reset(r.get("weekly_reset_at")),
                src,
            ))
    return 1 if had_err else 0


def cmd_run(args):
    if args.prompt_file:
        with open(args.prompt_file, encoding="utf-8") as f:
            prompt = f.read()
    elif args.prompt is not None:
        prompt = args.prompt
    elif args.rest:
        prompt = " ".join(args.rest)
    elif not sys.stdin.isatty():
        prompt = sys.stdin.read()
    else:
        sys.stderr.write("error: prompt is required (pass --prompt, --prompt-file, positional text, or stdin)\n")
        return 2

    try:
        res = headless.run_headless(
            args.account,
            prompt,
            engine=args.engine,
            model=args.model,
            effort=args.effort,
            cwd=args.cwd,
            timeout=args.timeout,
            output_format=args.output_format,
            min_weekly=args.min_weekly,
            min_5h=args.min_5h,
            quota_live=args.quota_live,
            mcp_config=args.mcp_config,
            with_skills=args.with_skills,
            include_dotfiles=args.include_dotfiles,
            include_dotenv=not args.no_dotenv,
            keep_home=args.keep_home,
            quiet_banner=args.quiet,
        )
    except headless.QuotaGuardError as e:
        sys.stderr.write("error: %s\n" % e)
        return headless.QUOTA_EXIT_CODE
    except (accounts.AccountError, headless.HeadlessError) as e:
        sys.stderr.write("error: %s\n" % e)
        return 2

    if args.output_format == "json":
        print(json.dumps(res["json"], ensure_ascii=False))
    elif args.output_format == "stream-json":
        sys.stdout.write(res["raw"])
        sys.stdout.flush()
    else:
        sys.stdout.write(res["text"])
        if res["text"] and not res["text"].endswith("\n"):
            sys.stdout.write("\n")
        sys.stdout.flush()
    if res["returncode"] != 0 and res.get("stderr"):
        sys.stderr.write(res["stderr"])
    return res["returncode"]


def cmd_exec(args):
    cmd_args = list(args.cmd_args or [])
    if cmd_args and cmd_args[0] == "--":
        cmd_args = cmd_args[1:]
    acc = accounts.resolve(args.account, engine=args.engine, allow_default=False)
    rh = accounts.real_home()
    env = accounts.scrub_engine_env(os.environ)
    env["AGENTIX_ALLOW_RAW_EXEC"] = "1"
    if acc["engine"] == "antigravity":
        binary = os.path.join(rh, ".local", "bin", "agy")
        shim = (acc.get("auth") or {}).get("home")
        if shim:
            agyaccount.ensure(accounts.to_legacy_agy(acc), real=rh)
            env["HOME"] = shim
        else:
            env["HOME"] = rh
        os.execve(binary, [binary] + cmd_args, env)
    elif acc["engine"] == "codex":
        headless._sync_codex_gateway_if_needed(acc)
        binary = headless._codex_bin(real_home=rh)
        for k in ("OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_CONFIG", "CODEX_THREAD_ID"):
            env.pop(k, None)
        sdir = (acc.get("auth") or {}).get("dir")
        if sdir:
            env["CODEX_HOME"] = sdir
        os.execve(binary, [binary] + cmd_args, env)
    else:
        binary = os.path.join(rh, ".local", "bin", "claude")
        auth = acc.get("auth") or {}
        if auth.get("dir"):
            env["CLAUDE_SECURESTORAGE_CONFIG_DIR"] = auth["dir"]
        if auth.get("token_file"):
            with open(auth["token_file"], encoding="utf-8") as f:
                env["CLAUDE_CODE_OAUTH_TOKEN"] = f.read().strip()
        os.execve(binary, [binary] + cmd_args, env)


def _extract_guard_account(argv):
    """Extract optional `--account <val>` or `--account=<val>` from argv, returning (account, rest)."""
    rest = []
    acct = None
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok == "--account" and i + 1 < len(argv):
            acct = argv[i + 1]
            i += 2
        elif tok.startswith("--account="):
            acct = tok.split("=", 1)[1]
            i += 1
        else:
            rest.append(tok)
            i += 1
    return acct, rest


def _has_print_flag(argv):
    for tok in argv:
        if tok == "--":
            break
        if tok in ("-p", "--print", "--prompt"):
            return True
    return False


def cmd_guard(engine_name, raw_args):
    """Thin PATH guard for bare `agy` / `claude`.

    - Transparently passes through normal binary commands (`acp`, `update`, `plugin`, `--version`, etc.).
    - Intercepts `agy usage` so it ALWAYS self-identifies all Antigravity accounts (or `--account <id>`).
    - Blocks bare `-p` / `--print` unless `AGENTIX_ALLOW_RAW_EXEC=1`, steering callers to `agentix-headless`.
    """
    rh = accounts.real_home()
    eng = accounts.normalize_engine(engine_name)
    if eng == "codex":
        real_bin = headless._codex_bin(real_home=rh)
    else:
        real_bin = os.path.join(rh, ".local", "bin", "agy" if eng == "antigravity" else "claude")
    allow_raw = os.environ.get("AGENTIX_ALLOW_RAW_EXEC") == "1"

    acct, rest = _extract_guard_account(raw_args)

    # 1. Intercept `agy usage` -> self-identifying unified usage
    if eng == "antigravity" and rest and rest[0] == "usage" and not any(f in rest for f in ("-h", "--help")):
        if not allow_raw:
            usage_args = ["--engine", "antigravity"]
            if acct:
                usage_args += ["--account", acct]
            if "--json" in rest or ("--output-format" in rest and "json" in rest):
                usage_args.append("--json")
            if "--live" in rest:
                usage_args.append("--live")
            return main(["usage"] + usage_args)

    # 2. Block bare headless (`agy -p`, `claude -p`, `codex exec`) unless explicitly opted out
    is_bare_headless = (
        (eng == "codex" and bool(rest) and rest[0] in ("exec", "e") and not any(f in rest for f in ("-h", "--help")))
        or (eng != "codex" and _has_print_flag(rest))
    )
    if not allow_raw and is_bare_headless:
        choices = accounts.format_account_choices(accounts.accounts_for(eng))
        cmd_label = "codex exec" if eng == "codex" else ("%s -p/--print" % ("agy" if eng == "antigravity" else "claude"))
        sys.stderr.write(
            "error: running bare `%s` directly is disabled (risks cross-account mixups, sidebar noise, or memory leaks).\n"
            "Use the unified headless entrypoint instead: agentix-headless --account <id> ...\n"
            "Available %s accounts: %s\n"
            "(To explicitly bypass, set AGENTIX_ALLOW_RAW_EXEC=1 or use agentix-acct exec --account <id> -- ...)\n"
            % (cmd_label, eng, choices)
        )
        return 2

    # 3. If caller passed `--account <id>` to non-print subcommand, delegate to `exec`
    if acct:
        return main(["exec", "--engine", eng, "--account", acct, "--"] + rest)

    # 4. Transparent pass-through to the real binary
    os.execv(real_bin, [real_bin] + rest)


def _add_run_arguments(p):
    p.add_argument("--account", "-a", required=True, help="Explicit account id/slot/email (required; no default)")
    p.add_argument("--engine", "-e", help="Disambiguate engine family (antigravity|claude-code)")
    p.add_argument("--model", "-m", help="Model id to pass to the engine")
    p.add_argument("--effort", help="Reasoning effort (low|medium|high|xhigh|max)")
    p.add_argument("--cwd", help="Working directory (default: current directory)")
    p.add_argument("--timeout", type=int, default=headless.DEFAULT_TIMEOUT, help="Hard timeout in seconds (default 300)")
    p.add_argument("--output-format", choices=("text", "json", "stream-json"), default="text")
    p.add_argument("--min-weekly", type=float, help="Fail closed (exit 75) if account weekly quota < pct")
    p.add_argument("--min-5h", type=float, help="Fail closed (exit 75) if account 5h quota < pct")
    p.add_argument("--quota-live", action="store_true", help="Bypass runner cache and query live quota for guard")
    p.add_argument("--mcp-config", help="Optional MCP config JSON file/string (default: 0 MCP)")
    p.add_argument("--with-skills", action="store_true", help="Allow slash commands / skills (disabled by default)")
    p.add_argument("--include-dotfiles", action="store_true", help="Symlink ~/.gitconfig and ~/.config/gh into agy temp HOME")
    p.add_argument("--no-dotenv", action="store_true", help="Do not load ~/.env into child process")
    p.add_argument("--keep-home", action="store_true", help="Keep Antigravity temp HOME after exit for debugging")
    p.add_argument("--quiet", "-q", action="store_true", help="Suppress stderr account identity banner")
    p.add_argument("--prompt", "-p", help="Prompt string")
    p.add_argument("--prompt-file", "-f", help="Read prompt from file")
    p.add_argument("rest", nargs="*", help="Prompt text (or read from stdin)")


def main(argv=None):
    args_in = list(sys.argv[1:] if argv is None else argv)

    # Support symlink / wrapper alias `agentix-headless` -> `run`
    prog = os.path.basename(sys.argv[0]) if argv is None else "agentix-acct"
    if prog == "agentix-headless":
        args_in = ["run"] + args_in

    # Fast-path `guard` before argparse so arbitrary flags like `-p`, `--version` pass through untouched
    if args_in and args_in[0] == "guard" and len(args_in) >= 2:
        return cmd_guard(args_in[1], args_in[2:])

    parser = argparse.ArgumentParser(prog="agentix-acct", description="Unified multi-engine, multi-account CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_list = sub.add_parser("list", help="List configured accounts across engines")
    p_list.add_argument("--engine", "-e", help="Filter by engine (antigravity|claude-code)")
    p_list.add_argument("--json", action="store_true", help="Output JSON")
    p_list.set_defaults(func=cmd_list)

    p_usage = sub.add_parser("usage", help="Show quota usage with explicit account identity")
    p_usage.add_argument("--account", "-a", help="Show one specific account (default: all accounts)")
    p_usage.add_argument("--all", action="store_true", help="Show all accounts (default)")
    p_usage.add_argument("--engine", "-e", help="Filter by engine (antigravity|claude-code)")
    p_usage.add_argument("--live", action="store_true", help="Query live endpoints instead of runner cache")
    p_usage.add_argument("--json", action="store_true", help="Output JSON")
    p_usage.set_defaults(func=cmd_usage)

    p_run = sub.add_parser("run", help="Run an isolated headless prompt on an explicit account")
    _add_run_arguments(p_run)
    p_run.set_defaults(func=cmd_run)

    p_exec = sub.add_parser("exec", help="Exec raw engine CLI bound to an explicit account")
    p_exec.add_argument("--account", "-a", required=True, help="Explicit account id/slot/email")
    p_exec.add_argument("--engine", "-e", help="Disambiguate engine family")
    p_exec.add_argument("cmd_args", nargs=argparse.REMAINDER, help="Arguments passed to the engine binary")
    p_exec.set_defaults(func=cmd_exec)

    ns = parser.parse_args(args_in)
    try:
        return ns.func(ns)
    except accounts.AccountError as e:
        sys.stderr.write("error: %s\n" % e)
        return 2


if __name__ == "__main__":
    sys.exit(main())
