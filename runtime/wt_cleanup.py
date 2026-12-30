#!/usr/bin/env python3
"""Daily safety cleanup for isolated worktrees under ~/worktrees/.

Policy:
  - Only removes worktrees that are clean (no uncommitted/untracked changes) AND have
    no unpushed commits.
  - Clean + pushed worktrees are cleaned once untouched for at least --days (default: 7).
  - Never automatically removes dirty or unpushed worktrees. Any dirty/unpushed worktree
    untouched for at least --warn-days (default: 14) is printed in a pending-attention
    list (plain text or --json) for reminders.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import worktrees as wt  # noqa: E402


def run_cleanup(
    *,
    days: float = 7.0,
    warn_days: float = 14.0,
    dry_run: bool = False,
    home: Path | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    current_time = now if now is not None else time.time()
    items = wt.scan_worktrees(home=home)

    cleaned: list[dict[str, Any]] = []
    pending_attention: list[dict[str, Any]] = []
    kept: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []

    for info in items:
        idle_days = max(0.0, (current_time - info.last_modified) / 86400.0)
        is_safe = info.valid and (not info.dirty) and (not info.has_unpushed)

        if is_safe and idle_days >= days:
            entry: dict[str, Any] = {
                "agent": info.agent,
                "repo": info.repo,
                "branch": info.branch,
                "path": info.path,
                "age_days": round(idle_days, 1),
                "last_modified_iso": info.last_modified_iso,
            }
            if dry_run:
                entry["action"] = "would_remove"
                cleaned.append(entry)
            else:
                try:
                    res = wt.close_worktree_path(
                        Path(info.path),
                        force=False,
                        home=home,
                        fetch_before_check=True,
                    )
                except wt.WorktreeError as exc:
                    errors.append({
                        "agent": info.agent,
                        "repo": info.repo,
                        "path": info.path,
                        "error": str(exc),
                    })
                    continue
                entry["action"] = "removed"
                entry["deleted_branch"] = res.deleted_branch
                entry["removed_agent_dir"] = res.removed_agent_dir
                cleaned.append(entry)
            continue

        if (not is_safe) and idle_days >= warn_days:
            reasons: list[str] = []
            if not info.valid:
                reasons.append(info.error or "invalid git worktree")
            else:
                if info.dirty:
                    reasons.append("dirty")
                if info.has_unpushed:
                    reasons.append(info.unpushed_status)
            pending_attention.append({
                "agent": info.agent,
                "repo": info.repo,
                "branch": info.branch,
                "path": info.path,
                "age_days": round(idle_days, 1),
                "last_modified_iso": info.last_modified_iso,
                "dirty": info.dirty,
                "has_unpushed": info.has_unpushed,
                "unpushed_status": info.unpushed_status,
                "reasons": reasons,
            })
            continue

        kept.append({
            "agent": info.agent,
            "repo": info.repo,
            "branch": info.branch,
            "path": info.path,
            "age_days": round(idle_days, 1),
            "clean": is_safe,
        })

    return {
        "dry_run": dry_run,
        "days": days,
        "warn_days": warn_days,
        "scanned": len(items),
        "cleaned": cleaned,
        "pending_attention": pending_attention,
        "kept": kept,
        "errors": errors,
    }


def format_report(report: dict[str, Any]) -> str:
    lines: list[str] = []
    prefix = "[dry-run] " if report["dry_run"] else ""

    cleaned = report["cleaned"]
    pending = report["pending_attention"]
    errors = report["errors"]

    if cleaned:
        verb = "Would clean" if report["dry_run"] else "Cleaned"
        lines.append(
            f"{prefix}{verb} {len(cleaned)} clean worktree(s) (>= {report['days']:g}d idle):"
        )
        for item in cleaned:
            branch = item["branch"] or "(detached)"
            extra = f", deleted branch {item['deleted_branch']}" if item.get("deleted_branch") else ""
            lines.append(
                f"  - {item['agent']}/{item['repo']} [{branch}] {item['age_days']}d idle ({item['path']}{extra})"
            )

    if pending:
        lines.append(
            f"Pending attention ({len(pending)} dirty/unpushed worktree(s) >= {report['warn_days']:g}d idle, not removed):"
        )
        for item in pending:
            branch = item["branch"] or "(detached)"
            reasons = ", ".join(item["reasons"])
            lines.append(
                f"  - {item['agent']}/{item['repo']} [{branch}] {item['age_days']}d idle, {reasons} ({item['path']})"
            )

    if errors:
        lines.append(f"Errors ({len(errors)}):")
        for err in errors:
            lines.append(f"  - {err['agent']}/{err['repo']} ({err['path']}): {err['error']}")

    if not lines:
        lines.append(
            f"{prefix}No worktrees to clean (scanned {report['scanned']}, kept {len(report['kept'])})."
        )

    return "\n".join(lines)


def cleanup_days() -> int:
    path = Path.home() / ".local/share/agentix/policies.json"
    try:
        policy = json.loads(path.read_text(encoding="utf-8"))
        days = policy.get("worktreeDays", 7) if isinstance(policy, dict) else None
    except FileNotFoundError:
        return 7
    if type(days) is not int or not 1 <= days <= 365:
        raise ValueError("Invalid worktreeDays policy")
    return days


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wt_cleanup.py",
        description="Safely clean idle clean+pushed worktrees and report stale dirty/unpushed ones.",
    )
    parser.add_argument(
        "--days",
        type=float,
        help="Remove clean and pushed worktrees untouched for at least N days (default: worktreeDays policy or 7)",
    )
    parser.add_argument(
        "--warn-days",
        type=float,
        default=14.0,
        help="List dirty or unpushed worktrees untouched for at least N days (default: 14)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Show what would be removed without changing anything",
    )
    parser.add_argument(
        "--json",
        dest="as_json",
        action="store_true",
        help="Output JSON report",
    )
    return parser


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    args = build_parser().parse_args(argv)
    if args.days is None:
        try:
            args.days = cleanup_days()
        except (OSError, ValueError, RecursionError):
            print("wt_cleanup.py: cannot read worktreeDays policy, using 7 days", file=sys.stderr)
            args.days = 7
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.days < 0 or args.warn_days < 0:
        print("wt_cleanup.py: --days and --warn-days must be non-negative", file=sys.stderr)
        return 2

    report = run_cleanup(
        days=args.days,
        warn_days=args.warn_days,
        dry_run=args.dry_run,
    )
    if args.as_json:
        print(json.dumps(report, indent=2))
    else:
        print(format_report(report))

    return 1 if report["errors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
