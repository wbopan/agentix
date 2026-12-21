"""Internal git worktree lifecycle helpers under ~/worktrees/<agent>/<repo>.

Used by runner.py (auto-create/reuse/heal worktrees for repo-bound workers),
wt_cleanup.py (periodic safe cleanup), and rebuild.py (pre-rebuild dirty/unpushed scan).
Not exposed as an agent-facing CLI.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
import datetime
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

VALID_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SKIP_MTIME_DIRS = frozenset({
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".next",
    "target",
    ".build",
    "DerivedData",
})
IN_PROGRESS_SENTINELS = (
    "rebase-merge",
    "rebase-apply",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
)


class WorktreeError(RuntimeError):
    """Expected operational error during worktree management."""


class WorktreeRegistrationError(WorktreeError):
    """The directory exists but cannot be reused as the requested worktree."""


@dataclass
class WorktreeInfo:
    agent: str
    repo: str
    path: str
    base_repo: str | None
    branch: str | None
    dirty: bool
    has_unpushed: bool
    unpushed_status: str
    ahead: int
    unpushed_commits: int
    last_modified: float
    last_modified_iso: str
    valid: bool = True
    error: str | None = None


@dataclass
class CloseResult:
    path: str
    repo: str
    agent: str
    branch: str | None
    deleted_branch: str | None
    removed_agent_dir: bool


def _home_dir(home: Path | None = None) -> Path:
    return (home if home is not None else Path(os.path.expanduser("~"))).resolve()


def projects_root(home: Path | None = None) -> Path:
    return _home_dir(home) / "projects"


def worktrees_root(home: Path | None = None) -> Path:
    return _home_dir(home) / "worktrees"


def validate_segment(value: str, label: str) -> str:
    value = value.strip()
    if not value or value in (".", "..") or ".." in value or "/" in value or "\\" in value:
        raise WorktreeError(f"invalid {label}: {value!r}")
    if not VALID_NAME_RE.match(value):
        raise WorktreeError(f"invalid {label} (use letters, digits, '.', '_', '-'): {value!r}")
    return value


def parse_worktree_path(cwd: str | Path | None, home: Path | None = None) -> tuple[str, str] | None:
    """Return (agent, repo) if cwd is ~/worktrees/<agent>/<repo>, else None."""
    if not cwd:
        return None
    raw = str(cwd).strip()
    if not raw:
        return None
    h = _home_dir(home)
    if raw == "~":
        p = h
    elif raw.startswith("~/"):
        p = (h / raw[2:]).resolve()
    else:
        p = Path(os.path.expanduser(raw)).resolve()
    wt_root = worktrees_root(h).resolve()
    try:
        rel = p.relative_to(wt_root)
    except ValueError:
        return None
    if len(rel.parts) != 2:
        return None
    agent, repo = rel.parts
    if not (VALID_NAME_RE.match(agent) and VALID_NAME_RE.match(repo)):
        return None
    return agent, repo


def resolve_base_repo(repo: str, home: Path | None = None) -> Path:
    """Resolve ~/projects/<repo>."""
    p_root = projects_root(home)
    primary = p_root / repo
    if primary.is_dir() and (primary / ".git").exists():
        return primary

    available: list[str] = []
    if p_root.is_dir():
        available = sorted(d.name for d in p_root.iterdir() if d.is_dir() and (d / ".git").exists())
    hint = f" (available: {', '.join(available)})" if available else ""
    raise WorktreeError(f"base repo not found: {primary}{hint}")


def run_git(
    repo_dir: Path,
    *args: str,
    check: bool = True,
    no_optional_locks: bool = False,
    timeout: int = 300,
) -> subprocess.CompletedProcess[str]:
    cmd = ["git"]
    if no_optional_locks:
        cmd.append("--no-optional-locks")
    cmd.extend(["-C", str(repo_dir), *args])
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise WorktreeError(f"git {' '.join(args)} timed out in {repo_dir}") from exc
    if check and res.returncode != 0:
        detail = (res.stderr or res.stdout).strip()
        raise WorktreeError(f"git {' '.join(args)} failed: {detail}")
    return res


def _ref_exists(repo_dir: Path, ref: str) -> bool:
    return run_git(repo_dir, "show-ref", "--verify", "--quiet", ref, check=False, no_optional_locks=True).returncode == 0


def _is_ancestor(repo_dir: Path, ancestor: str, descendant: str) -> bool:
    return (
        run_git(
            repo_dir,
            "merge-base",
            "--is-ancestor",
            ancestor,
            descendant,
            check=False,
            no_optional_locks=True,
        ).returncode
        == 0
    )


def _checked_out_branches(base_repo: Path) -> set[str]:
    """Return short branch names currently checked out in any worktree of base_repo."""
    res = run_git(base_repo, "worktree", "list", "--porcelain", check=False, no_optional_locks=True)
    if res.returncode != 0:
        return set()
    out: set[str] = set()
    for line in res.stdout.splitlines():
        if line.startswith("branch refs/heads/"):
            out.add(line[len("branch refs/heads/"):].strip())
    return out


def _git_common_dir(repo_dir: Path) -> Path | None:
    res = run_git(repo_dir, "rev-parse", "--git-common-dir", check=False, no_optional_locks=True)
    if res.returncode != 0:
        return None
    raw = res.stdout.strip()
    if not raw:
        return None
    p = Path(raw)
    if not p.is_absolute():
        p = repo_dir / p
    return p.resolve()


def _git_dir(repo_dir: Path) -> Path | None:
    res = run_git(repo_dir, "rev-parse", "--git-dir", check=False, no_optional_locks=True)
    if res.returncode != 0:
        return None
    raw = res.stdout.strip()
    if not raw:
        return None
    p = Path(raw)
    if not p.is_absolute():
        p = repo_dir / p
    return p.resolve()


def _registration(path: Path) -> tuple[Path, bool] | None:
    """Git may reuse a pruned worktree ID. Distinguish a missing backlink from a mismatch."""
    dot = path / ".git"
    try:
        if dot.is_symlink() or not dot.is_file():
            return None
        line = dot.read_text(encoding="utf-8").strip()
        if not line.startswith("gitdir:"):
            return None
        admin = (path / line[7:].strip()).resolve(strict=True)
        if admin.parent.name != "worktrees":
            return None
        back = admin / "gitdir"
        if back.is_symlink() or not back.is_file():
            return None
        target = back.read_text(encoding="utf-8").strip()
        if not target:
            return None
        return admin, (admin / target).resolve() == dot.resolve(strict=True)
    except (OSError, ValueError, RuntimeError):
        return None


def has_mismatched_registration(path: str | Path) -> bool:
    entry = _registration(Path(path))
    return entry is not None and not entry[1]


def _registered_here(path: Path, common: Path | None) -> bool:
    entry = _registration(path)
    return common is not None and entry is not None and entry[1] and entry[0].parent == common / "worktrees"


def default_branch(base_repo: Path) -> str:
    res = run_git(
        base_repo,
        "symbolic-ref",
        "--quiet",
        "--short",
        "refs/remotes/origin/HEAD",
        check=False,
        no_optional_locks=True,
    )
    if res.returncode == 0 and res.stdout.strip():
        ref = res.stdout.strip()
        return ref[len("origin/"):] if ref.startswith("origin/") else ref

    run_git(base_repo, "remote", "set-head", "origin", "--auto", check=False, timeout=60)
    res = run_git(
        base_repo,
        "symbolic-ref",
        "--quiet",
        "--short",
        "refs/remotes/origin/HEAD",
        check=False,
        no_optional_locks=True,
    )
    if res.returncode == 0 and res.stdout.strip():
        ref = res.stdout.strip()
        return ref[len("origin/"):] if ref.startswith("origin/") else ref

    for candidate in ("main", "master"):
        if _ref_exists(base_repo, f"refs/remotes/origin/{candidate}"):
            return candidate

    raise WorktreeError(f"cannot determine default branch for {base_repo} (no origin/HEAD, origin/main, or origin/master)")


def _format_iso(ts: float) -> str:
    return datetime.datetime.fromtimestamp(ts).astimezone().strftime("%Y-%m-%d %H:%M")


def _compute_last_modified(wt_path: Path, git_dir: Path | None) -> float:
    latest = 0.0
    try:
        latest = max(latest, wt_path.stat().st_mtime)
    except OSError:
        pass

    stack = [wt_path]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    name = entry.name
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if st.st_mtime > latest:
                        latest = st.st_mtime
                    if entry.is_dir(follow_symlinks=False) and name not in SKIP_MTIME_DIRS:
                        stack.append(Path(entry.path))
        except OSError:
            continue

    if git_dir is not None:
        for rel in ("HEAD", "logs/HEAD"):
            try:
                mt = (git_dir / rel).stat().st_mtime
                if mt > latest:
                    latest = mt
            except OSError:
                pass

    return latest


def _count_rev_list(repo_dir: Path, *rev_args: str) -> int | None:
    res = run_git(repo_dir, "rev-list", "--count", *rev_args, check=False, no_optional_locks=True)
    value = res.stdout.strip()
    return int(value) if res.returncode == 0 and value.isdecimal() else None


def _base_repo_from_common_dir(common_dir: Path | None) -> Path | None:
    if common_dir is None:
        return None
    if common_dir.name == ".git":
        return common_dir.parent
    return common_dir


def _unique_fallback_branch(base_repo: Path, agent: str, today: str | None) -> str:
    date_str = today or datetime.date.today().strftime("%Y%m%d")
    base = f"{agent}-{date_str}"
    checked_out = _checked_out_branches(base_repo)
    candidate = base
    n = 2
    while candidate in checked_out or _ref_exists(base_repo, f"refs/heads/{candidate}"):
        candidate = f"{base}-{n}"
        n += 1
    return candidate


def ensure_worktree(
    agent: str,
    repo: str,
    *,
    home: Path | None = None,
    fetch: bool = True,
    today: str | None = None,
) -> tuple[Path, bool]:
    """Ensure ~/worktrees/<agent>/<repo> exists as a valid git worktree of ~/projects/<repo>.

    Reuses an existing valid worktree immediately (no network fetch). When missing, fetches
    origin (best-effort if origin/<default> is already present) and checks out branch `<agent>`
    (tracking unmerged origin/<agent>, reusing unmerged local <agent>, resetting merged <agent>
    to latest origin/<default>, or falling back to `<agent>-<YYYYMMDD>` if `<agent>` is checked
    out in another worktree).

    Returns (worktree_path, reused).
    """
    agent_name = validate_segment(agent, "agent")
    repo_name = validate_segment(repo, "repo")
    base_repo = resolve_base_repo(repo_name, home)

    wt_path = worktrees_root(home) / agent_name / repo_name
    base_common = _git_common_dir(base_repo)

    if wt_path.exists():
        inside = run_git(wt_path, "rev-parse", "--is-inside-work-tree", check=False, no_optional_locks=True)
        wt_common = _git_common_dir(wt_path)
        if (inside.returncode == 0 and inside.stdout.strip() == "true" and wt_common == base_common
                and _registered_here(wt_path, wt_common)):
            return wt_path.resolve(), True
        # An empty placeholder directory (e.g. left by a legacy restore) can be replaced cleanly.
        if wt_path.is_dir() and not any(wt_path.iterdir()):
            wt_path.rmdir()
        else:
            raise WorktreeRegistrationError(f"path already exists and is not a valid worktree of {repo_name}: {wt_path}")

    if fetch:
        fetch_res = run_git(base_repo, "fetch", "--prune", "origin", check=False, timeout=120)
        if fetch_res.returncode != 0:
            # Allow offline/transient GitHub hiccups when default origin ref is already cached locally.
            try:
                default_branch(base_repo)
            except WorktreeError:
                detail = (fetch_res.stderr or fetch_res.stdout).strip()
                raise WorktreeError(f"git fetch --prune origin failed: {detail}")

    run_git(base_repo, "worktree", "prune", check=False)
    wt_path.parent.mkdir(parents=True, exist_ok=True)

    def_branch = default_branch(base_repo)
    def_remote = f"refs/remotes/origin/{def_branch}"

    branch = agent_name
    if run_git(base_repo, "check-ref-format", "--branch", branch, check=False, no_optional_locks=True).returncode != 0:
        branch = f"agent/{agent_name}"
    if branch == def_branch:
        branch = f"agent/{agent_name}"

    local_ref = f"refs/heads/{branch}"
    remote_ref = f"refs/remotes/origin/{branch}"
    checked_out = _checked_out_branches(base_repo)

    if branch in checked_out:
        fresh = _unique_fallback_branch(base_repo, agent_name, today)
        run_git(base_repo, "worktree", "add", "--no-track", "-b", fresh, str(wt_path), f"origin/{def_branch}")
    elif _ref_exists(base_repo, local_ref):
        if _is_ancestor(base_repo, local_ref, def_remote):
            # Already merged (or unchanged from an earlier session): reset onto latest origin/<default>.
            run_git(base_repo, "worktree", "add", "--no-track", "-B", branch, str(wt_path), f"origin/{def_branch}")
        else:
            run_git(base_repo, "worktree", "add", str(wt_path), branch)
    elif _ref_exists(base_repo, remote_ref):
        if _is_ancestor(base_repo, remote_ref, def_remote):
            run_git(base_repo, "worktree", "add", "--no-track", "-b", branch, str(wt_path), f"origin/{def_branch}")
        else:
            # Unmerged remote branch (e.g. open PR surviving an empty-disk rebuild): track it.
            run_git(base_repo, "worktree", "add", "--track", "-b", branch, str(wt_path), f"origin/{branch}")
    else:
        run_git(base_repo, "worktree", "add", "--no-track", "-b", branch, str(wt_path), f"origin/{def_branch}")

    if (wt_path / ".gitmodules").is_file():
        run_git(wt_path, "submodule", "update", "--init", "--recursive", check=False, timeout=300)

    return wt_path.resolve(), False


def inspect_worktree(wt_path: Path, agent: str) -> WorktreeInfo:
    wt_path = wt_path.resolve()
    git_dir = _git_dir(wt_path)
    common_dir = _git_common_dir(wt_path)
    base_repo = _base_repo_from_common_dir(common_dir)
    repo_name = base_repo.name if base_repo is not None else wt_path.name
    last_mod = _compute_last_modified(wt_path, git_dir)

    inside = run_git(wt_path, "rev-parse", "--is-inside-work-tree", check=False, no_optional_locks=True)
    if (inside.returncode != 0 or inside.stdout.strip() != "true" or git_dir is None or base_repo is None
            or (git_dir != common_dir and not _registered_here(wt_path, common_dir))):
        return WorktreeInfo(
            agent=agent,
            repo=repo_name,
            path=str(wt_path),
            base_repo=str(base_repo) if base_repo else None,
            branch=None,
            dirty=True,
            has_unpushed=True,
            unpushed_status="invalid",
            ahead=0,
            unpushed_commits=0,
            last_modified=last_mod,
            last_modified_iso=_format_iso(last_mod),
            valid=False,
            error="not a valid git worktree",
        )

    branch_res = run_git(wt_path, "symbolic-ref", "--quiet", "--short", "HEAD", check=False, no_optional_locks=True)
    branch = branch_res.stdout.strip() if branch_res.returncode == 0 and branch_res.stdout.strip() else None

    status_res = run_git(wt_path, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none", check=False, no_optional_locks=True)
    dirty = bool(status_res.stdout.strip()) or status_res.returncode != 0
    if not dirty:
        for sentinel in IN_PROGRESS_SENTINELS:
            if (git_dir / sentinel).exists():
                dirty = True
                break

    # A local tracking branch can be up to date while HEAD has never reached origin.
    # Keep the stricter same-name tracking check even if another remote ref contains HEAD.
    count = _count_rev_list(wt_path, "HEAD", "--not", "--remotes=origin")
    upstream = run_git(wt_path, "rev-parse", "--symbolic-full-name", "@{upstream}",
                       check=False, no_optional_locks=True).stdout.strip() if branch else ""
    if upstream == f"refs/remotes/origin/{branch}" and count == 0:
        count = _count_rev_list(wt_path, "@{upstream}..HEAD")
    has_unpushed = count != 0
    unpushed_commits = count or 0
    ahead = unpushed_commits if upstream else 0
    if count is None:
        unpushed_status = "unverified HEAD"
    elif not upstream:
        label = "detached" if branch is None else "no-upstream"
        unpushed_status = f"{label} (+{count})" if count else label
    else:
        unpushed_status = f"ahead:{count}" if count else "synced"

    return WorktreeInfo(
        agent=agent,
        repo=repo_name,
        path=str(wt_path),
        base_repo=str(base_repo),
        branch=branch,
        dirty=dirty,
        has_unpushed=has_unpushed,
        unpushed_status=unpushed_status,
        ahead=ahead,
        unpushed_commits=unpushed_commits,
        last_modified=last_mod,
        last_modified_iso=_format_iso(last_mod),
        valid=True,
        error=None,
    )


def scan_worktrees(*, agent: str | None = None, home: Path | None = None) -> list[WorktreeInfo]:
    wt_root = worktrees_root(home)
    if not wt_root.is_dir():
        return []

    agent_filter = validate_segment(agent, "agent") if agent is not None else None
    results: list[WorktreeInfo] = []

    for agent_dir in sorted(wt_root.iterdir(), key=lambda p: p.name):
        # A symlink is never a worktree: following one would inspect (and let cleanup act on) a folder elsewhere.
        if agent_dir.is_symlink() or not agent_dir.is_dir() or agent_dir.name.startswith("."):
            continue
        if agent_filter is not None and agent_dir.name != agent_filter:
            continue
        for entry in sorted(agent_dir.iterdir(), key=lambda p: p.name):
            if entry.is_symlink() or not entry.is_dir() or entry.name.startswith("."):
                continue
            results.append(inspect_worktree(entry, agent_dir.name))

    return results


def _cleanup_empty_agent_dir(agent_dir: Path, wt_root: Path) -> bool:
    try:
        resolved_agent = agent_dir.resolve()
        resolved_root = wt_root.resolve()
        if resolved_agent.parent != resolved_root:
            return False
        if resolved_agent.is_dir() and not any(resolved_agent.iterdir()):
            resolved_agent.rmdir()
            return True
    except OSError:
        pass
    return False


def close_worktree_path(
    wt_path: Path,
    *,
    force: bool = False,
    home: Path | None = None,
    fetch_before_check: bool = True,
) -> CloseResult:
    wt_root = worktrees_root(home).resolve()
    resolved = wt_path.resolve()
    try:
        rel = resolved.relative_to(wt_root)
    except ValueError as exc:
        raise WorktreeError(f"refusing to close path outside {wt_root}: {resolved}") from exc

    if len(rel.parts) != 2:
        raise WorktreeError(f"expected worktree at {wt_root}/<agent>/<dir>, got {resolved}")

    agent_name = rel.parts[0]
    if not resolved.exists():
        raise WorktreeError(f"worktree does not exist: {resolved}")

    common_dir = _git_common_dir(resolved)
    # Even force must not remove a different checkout or prune its metadata.
    if (resolved / ".git").exists() and not _registered_here(resolved, common_dir):
        raise WorktreeError(f"refusing to close {resolved}: invalid worktree registration")
    base_repo = _base_repo_from_common_dir(common_dir)
    if fetch_before_check and base_repo is not None and (base_repo / ".git").exists():
        run_git(base_repo, "fetch", "--prune", "origin", check=not force, timeout=60)

    info = inspect_worktree(resolved, agent_name)
    if not force:
        reasons: list[str] = []
        if not info.valid:
            reasons.append(info.error or "invalid git worktree")
        else:
            if info.dirty:
                reasons.append("uncommitted changes (dirty)")
            if info.has_unpushed:
                reasons.append(f"unpushed commits ({info.unpushed_status})")
        if reasons:
            raise WorktreeError(
                f"refusing to close {resolved}: {', '.join(reasons)} (commit/push changes or pass force=True)"
            )

    if base_repo is not None and (base_repo / ".git").exists():
        rm_args = ["-c", "status.showUntrackedFiles=all", "worktree", "remove"]
        if force:
            rm_args.append("--force")
        rm_args.append(str(resolved))
        rm_res = run_git(base_repo, *rm_args, check=False)
        if rm_res.returncode != 0:
            if force and resolved.exists():
                shutil.rmtree(resolved)
            else:
                detail = (rm_res.stderr or rm_res.stdout).strip()
                raise WorktreeError(f"git worktree remove failed: {detail}")
        run_git(base_repo, "worktree", "prune", check=False)
    else:
        if not force:
            raise WorktreeError(f"base repo missing for {resolved}; pass force=True to remove directory")
        shutil.rmtree(resolved)

    deleted_branch: str | None = None
    if info.branch and base_repo is not None and (base_repo / ".git").exists():
        try:
            def_branch = default_branch(base_repo)
        except WorktreeError:
            def_branch = None
        if def_branch and info.branch != def_branch and _ref_exists(base_repo, f"refs/heads/{info.branch}"):
            if _is_ancestor(base_repo, f"refs/heads/{info.branch}", f"refs/remotes/origin/{def_branch}"):
                del_res = run_git(base_repo, "branch", "-d", info.branch, check=False)
                if del_res.returncode == 0:
                    deleted_branch = info.branch

    removed_agent_dir = _cleanup_empty_agent_dir(resolved.parent, wt_root)

    return CloseResult(
        path=str(resolved),
        repo=info.repo,
        agent=agent_name,
        branch=info.branch,
        deleted_branch=deleted_branch,
        removed_agent_dir=removed_agent_dir,
    )


if __name__ == "__main__":
    # Only the rebuild inventory sees the shared checkout. Never pass it to worktree cleanup.
    inventory = scan_worktrees()
    wiki = Path.home() / "personal-wiki"
    if (wiki / ".git").exists():
        inventory.append(inspect_worktree(wiki, "memory-maintainer"))
    print(json.dumps([asdict(it) for it in inventory], indent=2))
