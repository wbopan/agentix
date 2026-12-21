// Git worktree lifecycle under ~/worktrees/<agent>/<repo>: create, reuse or heal the worktree of a repo-bound agent,
// inspect it (dirty, unpushed), and remove it only when that loses nothing. Every function takes the home folder, so
// tests run against a temporary one. Records keep the Python runner's snake_case field names: they are printed as JSON
// for the rebuild inventory and read by the private deployment's scripts.

import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { HOME } from "../env/paths";

export const VALID_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const SKIP_MTIME_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next",
  "target", ".build", "DerivedData",
]);
export const IN_PROGRESS_SENTINELS = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];

/** Expected operational error during worktree management. */
export class WorktreeError extends Error {}
export class WorktreeRegistrationError extends WorktreeError {}

export interface WorktreeInfo {
  agent: string;
  repo: string;
  path: string;
  base_repo: string | null;
  branch: string | null;
  dirty: boolean;
  has_unpushed: boolean;
  unpushed_status: string;
  ahead: number;
  unpushed_commits: number;
  last_modified: number;
  last_modified_iso: string;
  valid: boolean;
  error: string | null;
}

export interface CloseResult {
  path: string;
  repo: string;
  agent: string;
  branch: string | null;
  deleted_branch: string | null;
  removed_agent_dir: boolean;
}

/** A path with every symlink of its existing part resolved; a missing tail is kept as written (Python's
 * `os.path.realpath` and non-strict `Path.resolve`). */
export function realpathLoose(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(realpathLoose(parent), basename(abs));
  }
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

const homeDir = (home?: string) => realpathLoose(home ?? HOME);
export const projectsRoot = (home?: string) => join(homeDir(home), "projects");
export const worktreesRoot = (home?: string) => join(homeDir(home), "worktrees");

/** Python's repr of a plain string, for messages that match the Python runner's. */
const repr = (s: string) => (s.includes("'") && !s.includes('"') ? `"${s}"` : `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`);

export function validateSegment(value: string, label: string): string {
  value = value.trim();
  if (!value || value === "." || value === ".." || value.includes("..") || value.includes("/") || value.includes("\\")) {
    throw new WorktreeError(`invalid ${label}: ${repr(value)}`);
  }
  if (!VALID_NAME_RE.test(value)) throw new WorktreeError(`invalid ${label} (use letters, digits, '.', '_', '-'): ${repr(value)}`);
  return value;
}

/** [agent, repo] if cwd is ~/worktrees/<agent>/<repo>, else null. */
export function parseWorktreePath(cwd: string | null | undefined, home?: string): [string, string] | null {
  if (!cwd) return null;
  const raw = String(cwd).trim();
  if (!raw) return null;
  const h = homeDir(home);
  let p: string;
  if (raw === "~") p = h;
  else if (raw.startsWith("~/")) p = realpathLoose(join(h, raw.slice(2)));
  else p = realpathLoose(raw);
  const rel = relative(realpathLoose(worktreesRoot(h)), p);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return null;
  const parts = rel.split(sep);
  if (parts.length !== 2) return null;
  const [agent, repo] = parts;
  if (!(VALID_NAME_RE.test(agent) && VALID_NAME_RE.test(repo))) return null;
  return [agent, repo];
}

/** ~/projects/<repo>, which must be a git repository. */
export function resolveBaseRepo(repo: string, home?: string): string {
  const root = projectsRoot(home);
  const primary = join(root, repo);
  if (isDir(primary) && existsSync(join(primary, ".git"))) return primary;
  let available: string[] = [];
  if (isDir(root)) available = readdirSync(root).filter((n) => isDir(join(root, n)) && existsSync(join(root, n, ".git"))).sort();
  const hint = available.length ? ` (available: ${available.join(", ")})` : "";
  throw new WorktreeError(`base repo not found: ${primary}${hint}`);
}

export interface GitResult { code: number; stdout: string; stderr: string }
export interface GitOptions { check?: boolean; noOptionalLocks?: boolean; /** seconds */ timeout?: number }

export function runGit(repoDir: string, args: string[], o: GitOptions = {}): Promise<GitResult> {
  const { check = true, noOptionalLocks = false, timeout = 300 } = o;
  const cmd = [...(noOptionalLocks ? ["--no-optional-locks"] : []), "-C", repoDir, ...args];
  return new Promise((done, fail) => {
    execFile("git", cmd, { timeout: timeout * 1000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        const e = err as (Error & { killed?: boolean; code?: number | string | null; signal?: string | null }) | null;
        if (e && e.killed) return fail(new WorktreeError(`git ${args.join(" ")} timed out in ${repoDir}`));
        if (e && typeof e.code === "string") return fail(new WorktreeError(`git ${args.join(" ")} failed: ${e.message}`));
        // Killed by a signal: a negative code, as Python's returncode.
        const res = { code: !e ? 0 : typeof e.code === "number" ? e.code : -1, stdout, stderr };
        if (check && res.code !== 0) {
          return fail(new WorktreeError(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout).trim()}`));
        }
        done(res);
      });
  });
}

const quiet = { check: false, noOptionalLocks: true };

async function refExists(repoDir: string, ref: string): Promise<boolean> {
  return (await runGit(repoDir, ["show-ref", "--verify", "--quiet", ref], quiet)).code === 0;
}

async function isAncestor(repoDir: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await runGit(repoDir, ["merge-base", "--is-ancestor", ancestor, descendant], quiet)).code === 0;
}

/** Short branch names checked out in any worktree of baseRepo. */
async function checkedOutBranches(baseRepo: string): Promise<Set<string>> {
  const res = await runGit(baseRepo, ["worktree", "list", "--porcelain"], quiet);
  const out = new Set<string>();
  if (res.code !== 0) return out;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith("branch refs/heads/")) out.add(line.slice("branch refs/heads/".length).trim());
  }
  return out;
}

async function revParsePath(repoDir: string, flag: string): Promise<string | null> {
  const res = await runGit(repoDir, ["rev-parse", flag], quiet);
  if (res.code !== 0) return null;
  const raw = res.stdout.trim();
  if (!raw) return null;
  return realpathLoose(isAbsolute(raw) ? raw : join(repoDir, raw));
}
const gitCommonDir = (repoDir: string) => revParsePath(repoDir, "--git-common-dir");
const gitDir = (repoDir: string) => revParsePath(repoDir, "--git-dir");

// Git can reuse a pruned worktree ID. rev-parse then succeeds against the
// sibling's index. A missing registration is distinct from a known mismatch.
function registration(path: string): { admin: string; matches: boolean } | null {
  const dot = join(path, ".git");
  try {
    if (!lstatSync(dot).isFile()) return null;
    const line = readFileSync(dot, "utf8").trim();
    if (!line.startsWith("gitdir:")) return null;
    const admin = realpathSync.native(resolve(path, line.slice(7).trim()));
    if (basename(dirname(admin)) !== "worktrees") return null;
    const back = join(admin, "gitdir");
    if (!lstatSync(back).isFile()) return null;
    const target = readFileSync(back, "utf8").trim();
    if (!target) return null;
    return { admin, matches: realpathLoose(resolve(admin, target)) === realpathSync.native(dot) };
  } catch { return null; }
}

export function hasMismatchedRegistration(path: string): boolean {
  return registration(path)?.matches === false;
}

function registeredHere(path: string, common: string | null): boolean {
  const entry = registration(path);
  return !!common && !!entry?.matches && dirname(entry.admin) === join(common, "worktrees");
}

async function originHead(baseRepo: string): Promise<string | null> {
  const res = await runGit(baseRepo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], quiet);
  const ref = res.stdout.trim();
  if (res.code !== 0 || !ref) return null;
  return ref.startsWith("origin/") ? ref.slice("origin/".length) : ref;
}

export async function defaultBranch(baseRepo: string): Promise<string> {
  const first = await originHead(baseRepo);
  if (first) return first;
  await runGit(baseRepo, ["remote", "set-head", "origin", "--auto"], { check: false, timeout: 60 });
  const second = await originHead(baseRepo);
  if (second) return second;
  for (const candidate of ["main", "master"]) {
    if (await refExists(baseRepo, `refs/remotes/origin/${candidate}`)) return candidate;
  }
  throw new WorktreeError(`cannot determine default branch for ${baseRepo} (no origin/HEAD, origin/main, or origin/master)`);
}

const two = (n: number) => String(n).padStart(2, "0");
/** Local time as `YYYY-MM-DD HH:MM`. */
export function formatIso(ts: number): string {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The newest mtime in the worktree (not descending into dependency and build folders) and of its HEAD. */
async function computeLastModified(wtPath: string, gitDirPath: string | null): Promise<number> {
  let latest = 0;
  try { latest = Math.max(latest, (await stat(wtPath)).mtimeMs / 1000); } catch { /* gone */ }
  const stack = [wtPath];
  while (stack.length) {
    const current = stack.pop()!;
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = join(current, entry.name);
      let st;
      try { st = await lstat(full); } catch { continue; }
      if (st.mtimeMs / 1000 > latest) latest = st.mtimeMs / 1000;
      if (st.isDirectory() && !SKIP_MTIME_DIRS.has(entry.name)) stack.push(full);
    }
  }
  if (gitDirPath !== null) {
    for (const rel of ["HEAD", "logs/HEAD"]) {
      try { latest = Math.max(latest, (await stat(join(gitDirPath, rel))).mtimeMs / 1000); } catch { /* none */ }
    }
  }
  return latest;
}

async function countRevList(repoDir: string, ...revArgs: string[]): Promise<number | null> {
  const res = await runGit(repoDir, ["rev-list", "--count", ...revArgs], quiet);
  const value = res.stdout.trim();
  return res.code === 0 && /^\d+$/.test(value) ? Number(value) : null;
}

function baseRepoFromCommonDir(commonDir: string | null): string | null {
  if (commonDir === null) return null;
  return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

function todayStamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}`;
}

async function uniqueFallbackBranch(baseRepo: string, agent: string, today?: string | null): Promise<string> {
  const base = `${agent}-${today || todayStamp()}`;
  const checkedOut = await checkedOutBranches(baseRepo);
  let candidate = base;
  for (let n = 2; checkedOut.has(candidate) || await refExists(baseRepo, `refs/heads/${candidate}`); n++) candidate = `${base}-${n}`;
  return candidate;
}

export interface EnsureOptions { home?: string; fetch?: boolean; /** YYYYMMDD for the fallback branch name */ today?: string | null }

/** Ensure ~/worktrees/<agent>/<repo> exists as a valid git worktree of ~/projects/<repo>.
 *
 * Reuses an existing valid worktree immediately (no network fetch). When missing, fetches origin (best effort if
 * origin/<default> is already present) and checks out branch `<agent>` (tracking unmerged origin/<agent>, reusing
 * unmerged local <agent>, resetting merged <agent> to latest origin/<default>, or falling back to `<agent>-<YYYYMMDD>`
 * if `<agent>` is checked out in another worktree). */
export function isWorktreeCwd(cwd: string | null | undefined, home?: string): boolean {
  return parseWorktreePath(cwd, home) !== null;
}

export async function ensureSessionWorktree(
  cwd: string | null | undefined,
  opts: { agent?: string | null; repo?: string | null; home?: string } = {},
): Promise<string> {
  const parsed = parseWorktreePath(cwd, opts.home);
  const agent = opts.agent || parsed?.[0];
  const repo = opts.repo || parsed?.[1];
  if (!agent || !repo) return cwd || "";
  const res = await ensureWorktree(agent, repo, { home: opts.home });
  return res.path;
}

export async function ensureWorktree(agent: string, repo: string, o: EnsureOptions = {}): Promise<{ path: string; reused: boolean }> {
  const { home, fetch = true, today } = o;
  const agentName = validateSegment(agent, "agent");
  const repoName = validateSegment(repo, "repo");
  const baseRepo = resolveBaseRepo(repoName, home);
  const wtPath = join(worktreesRoot(home), agentName, repoName);
  const baseCommon = await gitCommonDir(baseRepo);

  if (existsSync(wtPath)) {
    const inside = await runGit(wtPath, ["rev-parse", "--is-inside-work-tree"], quiet);
    const wtCommon = await gitCommonDir(wtPath);
    if (inside.code === 0 && inside.stdout.trim() === "true" && wtCommon === baseCommon &&
        registeredHere(wtPath, wtCommon)) {
      return { path: realpathLoose(wtPath), reused: true };
    }
    // An empty placeholder folder (left by a legacy restore) can be replaced cleanly.
    if (isDir(wtPath) && readdirSync(wtPath).length === 0) rmdirSync(wtPath);
    else throw new WorktreeRegistrationError(`path already exists and is not a valid worktree of ${repoName}: ${wtPath}`);
  }

  if (fetch) {
    const res = await runGit(baseRepo, ["fetch", "--prune", "origin"], { check: false, timeout: 120 });
    if (res.code !== 0) {
      // Offline or a transient hiccup is fine while origin's default branch is already known here.
      try { await defaultBranch(baseRepo); } catch (e) {
        if (!(e instanceof WorktreeError)) throw e;
        throw new WorktreeError(`git fetch --prune origin failed: ${(res.stderr || res.stdout).trim()}`);
      }
    }
  }

  await runGit(baseRepo, ["worktree", "prune"], { check: false });
  mkdirSync(dirname(wtPath), { recursive: true });

  const defBranch = await defaultBranch(baseRepo);
  const defRemote = `refs/remotes/origin/${defBranch}`;
  let branch = agentName;
  if ((await runGit(baseRepo, ["check-ref-format", "--branch", branch], quiet)).code !== 0) branch = `agent/${agentName}`;
  if (branch === defBranch) branch = `agent/${agentName}`;

  const localRef = `refs/heads/${branch}`;
  const remoteRef = `refs/remotes/origin/${branch}`;
  const checkedOut = await checkedOutBranches(baseRepo);
  const add = (...args: string[]) => runGit(baseRepo, ["worktree", "add", ...args]);

  if (checkedOut.has(branch)) {
    const fresh = await uniqueFallbackBranch(baseRepo, agentName, today);
    await add("--no-track", "-b", fresh, wtPath, `origin/${defBranch}`);
  } else if (await refExists(baseRepo, localRef)) {
    if (await isAncestor(baseRepo, localRef, defRemote)) {
      // Already merged (or unchanged since an earlier session): reset onto the latest origin/<default>.
      await add("--no-track", "-B", branch, wtPath, `origin/${defBranch}`);
    } else {
      await add(wtPath, branch);
    }
  } else if (await refExists(baseRepo, remoteRef)) {
    if (await isAncestor(baseRepo, remoteRef, defRemote)) {
      await add("--no-track", "-b", branch, wtPath, `origin/${defBranch}`);
    } else {
      // An unmerged remote branch (an open PR surviving an empty-disk rebuild): track it.
      await add("--track", "-b", branch, wtPath, `origin/${branch}`);
    }
  } else {
    await add("--no-track", "-b", branch, wtPath, `origin/${defBranch}`);
  }

  try {
    if (statSync(join(wtPath, ".gitmodules")).isFile()) {
      await runGit(wtPath, ["submodule", "update", "--init", "--recursive"], { check: false, timeout: 300 });
    }
  } catch { /* no submodules */ }
  return { path: realpathLoose(wtPath), reused: false };
}

export async function inspectWorktree(path: string, agent: string): Promise<WorktreeInfo> {
  const wtPath = realpathLoose(path);
  const gd = await gitDir(wtPath);
  const commonDir = await gitCommonDir(wtPath);
  const baseRepo = baseRepoFromCommonDir(commonDir);
  const repoName = baseRepo !== null ? basename(baseRepo) : basename(wtPath);
  const lastMod = await computeLastModified(wtPath, gd);

  const inside = await runGit(wtPath, ["rev-parse", "--is-inside-work-tree"], quiet);
  if (inside.code !== 0 || inside.stdout.trim() !== "true" || gd === null || baseRepo === null ||
      (gd !== commonDir && !registeredHere(wtPath, commonDir))) {
    return {
      agent, repo: repoName, path: wtPath, base_repo: baseRepo, branch: null, dirty: true, has_unpushed: true,
      unpushed_status: "invalid", ahead: 0, unpushed_commits: 0, last_modified: lastMod,
      last_modified_iso: formatIso(lastMod), valid: false, error: "not a valid git worktree",
    };
  }

  const branchRes = await runGit(wtPath, ["symbolic-ref", "--quiet", "--short", "HEAD"], quiet);
  const branch = branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;

  const status = await runGit(wtPath, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], quiet);
  let dirty = Boolean(status.stdout.trim()) || status.code !== 0;
  if (!dirty && IN_PROGRESS_SENTINELS.some((s) => existsSync(join(gd, s)))) dirty = true;

  // A local tracking branch does not prove HEAD has reached origin. Preserve the
  // stricter check for branches tracking their own name on origin.
  let count = await countRevList(wtPath, "HEAD", "--not", "--remotes=origin");
  const upstream = branch
    ? (await runGit(wtPath, ["rev-parse", "--symbolic-full-name", "@{upstream}"], quiet)).stdout.trim()
    : "";
  if (upstream === `refs/remotes/origin/${branch}` && count === 0) {
    count = await countRevList(wtPath, "@{upstream}..HEAD");
  }
  const hasUnpushed = count !== 0;
  const unpushedCommits = count ?? 0;
  const ahead = upstream ? unpushedCommits : 0;
  let unpushedStatus: string;
  if (count === null) {
    unpushedStatus = "unverified HEAD";
  } else if (!upstream) {
    const label = branch === null ? "detached" : "no-upstream";
    unpushedStatus = count ? `${label} (+${count})` : label;
  } else {
    unpushedStatus = count ? `ahead:${count}` : "synced";
  }

  return {
    agent, repo: repoName, path: wtPath, base_repo: baseRepo, branch, dirty, has_unpushed: hasUnpushed,
    unpushed_status: unpushedStatus, ahead, unpushed_commits: unpushedCommits, last_modified: lastMod,
    last_modified_iso: formatIso(lastMod), valid: true, error: null,
  };
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function scanWorktrees(o: { agent?: string | null; home?: string } = {}): Promise<WorktreeInfo[]> {
  const wtRoot = worktreesRoot(o.home);
  if (!isDir(wtRoot)) return [];
  const agentFilter = o.agent !== undefined && o.agent !== null ? validateSegment(o.agent, "agent") : null;
  const results: WorktreeInfo[] = [];
  for (const agentName of readdirSync(wtRoot).sort(byName)) {
    const agentDir = join(wtRoot, agentName);
    // A symlink is never a worktree: following one would inspect (and let cleanup act on) a folder elsewhere.
    if (isLink(agentDir) || !isDir(agentDir) || agentName.startsWith(".")) continue;
    if (agentFilter !== null && agentName !== agentFilter) continue;
    for (const name of readdirSync(agentDir).sort(byName)) {
      const entry = join(agentDir, name);
      if (isLink(entry) || !isDir(entry) || name.startsWith(".")) continue;
      results.push(await inspectWorktree(entry, agentName));
    }
  }
  return results;
}

/** What a rebuild must not lose: every worktree, and the shared Wiki checkout (never passed to cleanup). */
export async function inventory(home?: string): Promise<WorktreeInfo[]> {
  const out = await scanWorktrees({ home });
  const wiki = join(homeDir(home), "personal-wiki");
  if (existsSync(join(wiki, ".git"))) out.push(await inspectWorktree(wiki, "memory-maintainer"));
  return out;
}

function cleanupEmptyAgentDir(agentDir: string, wtRoot: string): boolean {
  try {
    const resolvedAgent = realpathLoose(agentDir);
    if (dirname(resolvedAgent) !== realpathLoose(wtRoot)) return false;
    if (isDir(resolvedAgent) && readdirSync(resolvedAgent).length === 0) {
      rmdirSync(resolvedAgent);
      return true;
    }
  } catch { /* raced */ }
  return false;
}

export interface CloseOptions { force?: boolean; home?: string; fetchBeforeCheck?: boolean }

/** Remove a worktree under ~/worktrees/<agent>/<dir>. Without `force` it refuses one that is invalid, dirty or has
 * unpushed commits. Deletes its branch once merged into origin's default branch, and the agent's folder once empty. */
export async function closeWorktreePath(path: string, o: CloseOptions = {}): Promise<CloseResult> {
  const { force = false, home, fetchBeforeCheck = true } = o;
  const wtRoot = realpathLoose(worktreesRoot(home));
  const resolved = realpathLoose(path);
  const rel = relative(wtRoot, resolved);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
    throw new WorktreeError(`refusing to close path outside ${wtRoot}: ${resolved}`);
  }
  const parts = rel ? rel.split(sep) : [];
  if (parts.length !== 2) throw new WorktreeError(`expected worktree at ${wtRoot}/<agent>/<dir>, got ${resolved}`);
  const agentName = parts[0];
  if (!existsSync(resolved)) throw new WorktreeError(`worktree does not exist: ${resolved}`);

  const commonDir = await gitCommonDir(resolved);
  // Even force must not remove a different checkout or prune its metadata.
  if (existsSync(join(resolved, ".git")) && !registeredHere(resolved, commonDir)) {
    throw new WorktreeError(`refusing to close ${resolved}: invalid worktree registration`);
  }
  const baseRepo = baseRepoFromCommonDir(commonDir);
  const baseOk = () => baseRepo !== null && existsSync(join(baseRepo, ".git"));
  if (fetchBeforeCheck && baseOk()) await runGit(baseRepo!, ["fetch", "--prune", "origin"], { check: !force, timeout: 60 });

  const info = await inspectWorktree(resolved, agentName);
  if (!force) {
    const reasons: string[] = [];
    if (!info.valid) reasons.push(info.error || "invalid git worktree");
    else {
      if (info.dirty) reasons.push("uncommitted changes (dirty)");
      if (info.has_unpushed) reasons.push(`unpushed commits (${info.unpushed_status})`);
    }
    if (reasons.length) {
      throw new WorktreeError(`refusing to close ${resolved}: ${reasons.join(", ")} (commit/push changes or pass force=True)`);
    }
  }

  if (baseOk()) {
    const rm = await runGit(baseRepo!, ["-c", "status.showUntrackedFiles=all", "worktree", "remove",
      ...(force ? ["--force"] : []), resolved], { check: false });
    if (rm.code !== 0) {
      if (force && existsSync(resolved)) rmSync(resolved, { recursive: true });
      else throw new WorktreeError(`git worktree remove failed: ${(rm.stderr || rm.stdout).trim()}`);
    }
    await runGit(baseRepo!, ["worktree", "prune"], { check: false });
  } else {
    if (!force) throw new WorktreeError(`base repo missing for ${resolved}; pass force=True to remove directory`);
    rmSync(resolved, { recursive: true });
  }

  let deletedBranch: string | null = null;
  if (info.branch && baseOk()) {
    let defBranch: string | null = null;
    try { defBranch = await defaultBranch(baseRepo!); } catch (e) { if (!(e instanceof WorktreeError)) throw e; }
    if (defBranch && info.branch !== defBranch && await refExists(baseRepo!, `refs/heads/${info.branch}`)) {
      if (await isAncestor(baseRepo!, `refs/heads/${info.branch}`, `refs/remotes/origin/${defBranch}`)) {
        const del = await runGit(baseRepo!, ["branch", "-d", info.branch], { check: false });
        if (del.code === 0) deletedBranch = info.branch;
      }
    }
  }

  return {
    path: resolved, repo: info.repo, agent: agentName, branch: info.branch, deleted_branch: deletedBranch,
    removed_agent_dir: cleanupEmptyAgentDir(dirname(resolved), wtRoot),
  };
}
