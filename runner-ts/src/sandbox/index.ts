// A thin sandbox around engine processes: bubblewrap on Linux, Seatbelt (sandbox-exec) on macOS, or none.
//
// Each engine process runs in the sandbox of its thread: the folder it starts in, or the whole ~/worktrees/<agent>/
// when that folder is one of an agent's worktrees. Inside it:
//
// - the system and everything outside the home folder are read-only;
// - the home folder stays writable (engine logins, caches, toolchains, the shared drive and artifacts), except
//   ~/worktrees, where only the thread's own folder can be seen at all;
// - /tmp is the thread's own folder (~/.cache/agentix-sandbox/<key>/tmp, on disk, kept between runs). On macOS only
//   TMPDIR points there: Seatbelt cannot remount /tmp, so a tool that writes to a hard-coded /tmp lands in the host's
//   shared /private/tmp;
// - the sandbox's own switches stay read-only inside: the shims in ~/.local/share/agentix/sandbox and the choice in
//   ~/.config/agentix/sandbox;
// - the network is the host's: no proxy per sandbox, the host's own egress is used as is;
// - every process the engine starts ends with it, also the ones that left its process group (setsid, a double fork):
//   on Linux the sandbox has its own PID namespace, on macOS each run is tagged in its environment and the supervising
//   parent kills what carries the tag once the engine is gone.
//
// Engine logins are shared in place (the same files at the same paths, never a copy), so a token refresh is written
// back to the one slot exactly as without a sandbox.
//
// The choice is made on each machine with `agentix up --sandbox auto|bwrap|seatbelt|direct`, kept in
// ~/.config/agentix/sandbox; `direct` (no sandbox) is the default. The command line is `runner.mjs sandbox ...`
// (sandbox/cli.ts).

import { policies } from "../policies";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync, chmodSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync,
  statfsSync, statSync, writeFileSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { AcpError } from "../acp/rpc";
import { logger } from "../env/log";
import { realHome, STATE } from "../env/paths";
import { closeWorktreePath, realpathLoose, runGit, scanWorktrees } from "../home/worktrees";
import { runnerBundle, sandboxPrefix } from "./prefix";

export const CHOICES = ["direct", "auto", "bwrap", "seatbelt"] as const;
export const BACKENDS = ["direct", "bwrap", "seatbelt"] as const;
export type Choice = (typeof CHOICES)[number];
export type Backend = (typeof BACKENDS)[number];
export const RUN_TAG = "AGENTIX_SANDBOX_RUN";
/** Set for the engine host: the backend it starts agy in. */
export const BACKEND_ENV = "AGENTIX_SANDBOX";
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/** Folders an engine or a build makes again on its own. Removed only when git ignores them. */
export const REGENERABLE = new Set([
  "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".next", ".turbo", ".parcel-cache", ".gradle", "DerivedData",
]);
/** A thread untouched this long loses its regenerable folders (seconds). */
export const DEPS_IDLE = 12 * 3600;
/** A clean, pushed worktree untouched this long is removed. */
export const EXPIRE_IDLE = 14 * 86400;
/** Above this share of the disk used, clean and pushed worktrees go oldest first ... */
export const DISK_HIGH = 0.75;
/** ... but only ones untouched at least this long. */
export const DISK_MIN_IDLE = 86400;

const log = logger("sandbox");

export class SandboxError extends Error {}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const lexists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The user's real home folder, also when $HOME points into an Antigravity account folder under it. */
export const home = () => realpathLoose(realHome());

export const configPath = (h?: string) => join(h || home(), ".config", "agentix", "sandbox");

/** The choice `agentix up --sandbox` wrote for this machine, else direct. */
export function configured(h?: string): Choice {
  let choice: string;
  try { choice = readFileSync(configPath(h), "utf8").trim(); } catch { return "direct"; }
  return (CHOICES as readonly string[]).includes(choice) ? (choice as Choice) : "direct";
}

function which(name: string): string {
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    try { accessSync(p, constants.X_OK); if (isFile(p)) return p; } catch { /* next */ }
  }
  return "";
}
const bwrapPath = () => which("bwrap");

/** The argv that proves a backend starts a sandbox here, or null when it is not even installed. */
export function probeArgv(backend: string, platform: string = process.platform): string[] | null {
  if (backend === "bwrap" && platform === "linux" && bwrapPath()) {
    return [bwrapPath(), "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--die-with-parent", "--", "/bin/true"];
  }
  if (backend === "seatbelt" && platform === "darwin") {
    try { accessSync(SANDBOX_EXEC, constants.X_OK); } catch { return null; }
    return [SANDBOX_EXEC, "-p", "(version 1)(allow default)", "/usr/bin/true"];
  }
  return null;
}

const WORKS = new Map<string, boolean>();

/** The backend is installed and actually starts a sandbox here (inside an unprivileged container bwrap is installed
 * but cannot mount: `pivot_root: Operation not permitted`). Probed once per process. */
export function available(backend: string): boolean {
  if (backend === "direct") return true;
  let ok = WORKS.get(backend);
  if (ok === undefined) {
    const probe = probeArgv(backend);
    ok = false;
    if (probe) {
      const r = spawnSync(probe[0], probe.slice(1), { stdio: "ignore", timeout: 10_000 });
      ok = !r.error && r.status === 0;
    }
    WORKS.set(backend, ok);
  }
  return ok;
}

/** The backend to run engines with. `auto` takes the platform's own; a named one that is missing fails. */
export function resolveBackend(choice?: string | null, h?: string, avail: (b: string) => boolean = available): Backend {
  const c = choice || configured(h);
  if (!(CHOICES as readonly string[]).includes(c)) throw new SandboxError(`unknown sandbox '${c}' (choose ${CHOICES.join(", ")})`);
  if (c === "auto") {
    for (const backend of ["bwrap", "seatbelt"] as const) if (avail(backend)) return backend;
    return "direct";
  }
  if (!avail(c)) throw new SandboxError(`sandbox ${c} is not available on this machine`);
  return c as Backend;
}
export { resolveBackend as resolve };

/** What a process started in cwd may see and write of the threads: the agent's whole folder under ~/worktrees for
 * one of its worktrees, else cwd itself. */
export function threadRoot(cwd: string, h?: string): string {
  h = h || home();
  cwd = realpathLoose(cwd);
  const wt = join(h, "worktrees");
  const rel = relative(wt, cwd);
  if (rel === "" || rel.startsWith("..")) return cwd;
  return join(wt, rel.split(sep)[0]);
}

export const threadKey = (root: string) => createHash("sha256").update(root, "utf8").digest("hex").slice(0, 12);
export const scratchRoot = (h?: string) => join(h || home(), ".cache", "agentix-sandbox");

/** The thread's own /tmp, on disk. */
export function scratch(root: string, h?: string): string {
  const path = join(scratchRoot(h), threadKey(root), "tmp");
  mkdirSync(dirname(path), { recursive: true });
  try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  return path;
}

// All other threads disappear inside the sandbox, even in projects this
// thread doesn't use. Protect their registrations independently of its .git.
function projectAdminDirs(h: string): Set<string> {
  const projects = join(h, "projects");
  const shared = new Set<string>();
  const directory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
  if (!directory(projects)) return shared;
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const git = join(projects, entry.name, ".git");
    const admin = join(git, "worktrees");
    if (directory(git) && directory(admin)) shared.add(admin);
  }
  return shared;
}

/** The worktrees under root: [<repo>/.git/worktrees, <repo>/.git/worktrees/<name>]. Git keeps every worktree's admin
 * folder side by side in the base repository; a sandbox sees the other worktrees as missing, and `git worktree prune`
 * run in it would drop their entries. So that folder is read-only inside, except the thread's own entries (commits
 * still write objects and refs to the base repository).
 *
 * A `.git` file is written by whoever runs in the thread, so it is trusted only when both ends agree: the admin folder
 * is really <base>/.git/worktrees/<name> under ~/projects, and its `gitdir` points back at this very `.git` file.
 * Anything else (a forged pointer at another thread or another admin entry) is ignored. */
export function gitAdminDirs(root: string, h?: string): [string, string][] {
  return ownAdminDirs(root, projectAdminDirs(h || home()));
}

function ownAdminDirs(root: string, allowed: Set<string>): [string, string][] {
  const out: [string, string][] = [];
  const names = !isLink(root) && isDir(root) ? readdirSync(root).sort(byName) : [];
  for (const name of names) {
    const wtPath = join(root, name);
    const dot = join(wtPath, ".git");
    if (isLink(wtPath) || isLink(dot) || !isFile(dot)) continue;
    let line: string;
    try { line = readFileSync(dot, "utf8").trim(); } catch { continue; }
    if (!line.startsWith("gitdir:")) continue;
    const admin = resolve(wtPath, line.slice(7).trim());
    const shared = dirname(admin);
    if (!allowed.has(shared) || isLink(admin) || !isDir(admin)) continue;
    const gitdir = join(admin, "gitdir");
    if (isLink(gitdir) || !isFile(gitdir)) continue;
    let back: string;
    try { back = readFileSync(gitdir, "utf8").trim(); } catch { continue; }
    if (resolve(admin, back) !== dot) continue;
    out.push([shared, admin]);
  }
  return out;
}

/** Every shared admin folder once, then every own entry: the own entries must come last, or a second worktree of the
 * same repository would close the first one's entry again. */
function adminRules(root: string, h: string): [string[], string[]] {
  const shared = projectAdminDirs(h);
  const pairs = ownAdminDirs(root, shared);
  return [[...shared].sort(byName), [...new Set(pairs.map(([, o]) => o))].sort(byName)];
}

/** The sandbox's own switches, read-only inside: the shims and the saved choice. */
export function protectedPaths(h: string): string[] {
  return [join(h, ".local", "share", "agentix", "sandbox"), configPath(h)].filter(lexists);
}

/** Engine login folders the runner may point outside the home folder; they stay writable so a token refresh lands. */
export const LOGIN_DIRS = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"] as const;

export function loginDirs(h: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const name of LOGIN_DIRS) {
    const path = env[name] ? realpathLoose(env[name]!) : "";
    if (path && isDir(path) && path !== h && !path.startsWith(h + sep) && !out.includes(path)) out.push(path);
  }
  return out;
}

export function bwrapArgv(argv: string[], cwd: string, runId: string, h?: string, env?: NodeJS.ProcessEnv): string[] {
  h = h || home();
  const root = threadRoot(cwd, h);
  const tmp = scratch(root, h);
  const wt = join(h, "worktrees");
  // /tmp first: a home (or a test's) under /tmp is bound again on top of it.
  const args = [bwrapPath() || "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    "--tmpfs", "/dev/shm", "--bind", tmp, "/tmp", "--bind", h, h];
  for (const d of loginDirs(h, env)) args.push("--bind", d, d);
  if (root.startsWith(wt + sep)) {
    args.push("--tmpfs", wt, "--bind", root, root); // every other thread's folder disappears
    const [shared, own] = adminRules(root, h);
    for (const d of shared) args.push("--ro-bind", d, d);
    for (const d of own) args.push("--bind", d, d);
  }
  for (const p of protectedPaths(h)) args.push("--ro-bind", p, p);
  args.push("--tmpfs", scratchRoot(h), "--bind", tmp, tmp,
    "--unshare-pid", "--die-with-parent", "--chdir", realpathLoose(cwd),
    "--setenv", RUN_TAG, runId, "--setenv", "TMPDIR", "/tmp", "--");
  return [...args, ...argv];
}

export const SEATBELT_PROFILE = `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "HOME")) (subpath "/private/tmp") (subpath "/private/var/folders")
       (subpath "/dev"))
(deny file-read* file-write* (subpath (param "SCRATCH_ROOT")))
(allow file-read* file-write* (subpath (param "SCRATCH")))
(allow file-read* (literal (param "SCRATCH_ROOT")))
`;
/** Only for a process inside one of an agent's worktrees, as with bwrap: every other thread's folder disappears. */
export const SEATBELT_WORKTREE = `(deny file-read* file-write* (subpath (param "WORKTREES")))
(allow file-read* file-write* (subpath (param "ROOT")))
(allow file-read* (literal (param "WORKTREES")))
`;

const sbpl = (path: string) => path.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** Seatbelt keeps the last rule that matches, so what is opened again comes after what it opens inside. Network,
 * processes and the keychain stay as without a sandbox. */
export function seatbeltArgv(argv: string[], cwd: string, h?: string, env?: NodeJS.ProcessEnv): string[] {
  h = h || home();
  const root = threadRoot(cwd, h);
  const tmp = scratch(root, h);
  const wt = join(h, "worktrees");
  const params: [string, string][] = [["HOME", h], ["SCRATCH_ROOT", scratchRoot(h)], ["SCRATCH", tmp]];
  let profile = SEATBELT_PROFILE;
  if (root.startsWith(wt + sep)) {
    params.push(["WORKTREES", wt], ["ROOT", root]);
    profile += SEATBELT_WORKTREE;
    const [shared, own] = adminRules(root, h);
    profile += shared.map((d) => `(deny file-write* (subpath "${sbpl(d)}"))\n`).join("");
    profile += own.map((d) => `(allow file-write* (subpath "${sbpl(d)}"))\n`).join("");
  }
  for (const d of loginDirs(h, env)) profile += `(allow file-write* (subpath "${sbpl(d)}"))\n`;
  for (const p of protectedPaths(h)) profile += `(deny file-write* (${isDir(p) ? "subpath" : "literal"} "${sbpl(p)}"))\n`;
  const args = [SANDBOX_EXEC];
  for (const [k, v] of params) args.push("-D", `${k}=${v}`);
  return [...args, "-p", profile, "/usr/bin/env", "TMPDIR=" + tmp, ...argv];
}

export function wrap(argv: string[], backend: string, cwd: string, runId: string, h?: string, env?: NodeJS.ProcessEnv): string[] {
  if (backend === "bwrap") return bwrapArgv(argv, cwd, runId, h, env);
  if (backend === "seatbelt") return seatbeltArgv(argv, cwd, h, env);
  return [...argv];
}

// Finding the processes of a run ----------------------------------------------------------------------------------

const hasProc = () => isDir("/proc/self");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((done) => {
    execFile(cmd, args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024, encoding: "utf8" },
      (_err, stdout) => done(stdout || ""));
  });
}

function procPids(): number[] {
  try { return readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(Number); } catch { return []; }
}

/** The run tags in the environment (never the arguments) of each process, from two listings of the same processes:
 * `ps -o pid=,command=` and the same with the environment appended (`ps -E` on macOS, `ps e` on Linux). What the second
 * adds after the first's command line is the environment, so an argument that merely contains the tag is never taken
 * for it. */
export function tagsFromPs(plain: string, withEnv: string): Map<number, string> {
  const commands = new Map<number, string>();
  const parse = (text: string, each: (pid: number, rest: string) => void) => {
    for (const line of text.split("\n")) {
      const m = /^\s*(\d+) (.*)$/.exec(line);
      if (m) each(Number(m[1]), m[2]);
    }
  };
  parse(plain, (pid, cmd) => commands.set(pid, cmd));
  const found = new Map<number, string>();
  // Require token boundary and strictly safe run-id characters so env values with spaces cannot spoof tags.
  const re = new RegExp(`(?:^| )${RUN_TAG}=([A-Za-z0-9._-]+)(?: |$)`);
  parse(withEnv, (pid, full) => {
    const cmd = commands.get(pid);
    if (cmd === undefined || !full.startsWith(cmd)) return; // gone or replaced between the two listings
    const envTail = full.slice(cmd.length);
    if (envTail && !envTail.startsWith(" ")) return;
    const m = re.exec(envTail);
    if (m) found.set(pid, m[1]);
  });
  return found;
}

const MAC_SYSCTL_TAGS_PY = `
import ctypes, json, os, sys
libc = ctypes.CDLL("/usr/lib/libc.dylib")
CTL_KERN, KERN_PROCARGS2 = 1, 49
tag = (sys.argv[1] + "=").encode()
out = {}
for pid in map(int, sys.argv[2:]):
    mib = (ctypes.c_int * 3)(CTL_KERN, KERN_PROCARGS2, pid)
    sz = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(sz), None, 0) != 0 or sz.value < 4:
        continue
    buf = ctypes.create_string_buffer(sz.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(sz), None, 0) != 0:
        continue
    raw = buf.raw[:sz.value]
    argc = int.from_bytes(raw[:4], sys.byteorder)
    i = 4
    while i < len(raw) and raw[i] != 0: i += 1
    while i < len(raw) and raw[i] == 0: i += 1
    for _ in range(argc):
        while i < len(raw) and raw[i] != 0: i += 1
        i += 1
    for item in raw[i:].split(b"\\x00"):
        if not item:
            continue
        if item.startswith(tag):
            out[str(pid)] = item[len(tag):].decode("utf-8", "replace")
            break
print(json.dumps(out))
`;

/** {pid: run id} of every process whose environment (not its arguments) carries a run tag. */
export async function tagged(): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  const me = process.pid;
  if (hasProc()) {
    const prefix = RUN_TAG + "=";
    for (const pid of procPids()) {
      if (pid === me) continue;
      let env: string;
      try { env = readFileSync(`/proc/${pid}/environ`, "latin1"); } catch { continue; }
      for (const item of env.split("\0")) {
        if (item.startsWith(prefix)) { found.set(pid, Buffer.from(item.slice(prefix.length), "latin1").toString("utf8")); break; }
      }
    }
    return found;
  }
  if (process.platform === "darwin") {
    const uid = String(process.getuid!());
    const pidText = await run("ps", ["-u", uid, "-o", "pid="], 30_000);
    const pids = pidText.split(/\s+/).filter((s) => /^\d+$/.test(s) && Number(s) !== me);
    if (pids.length) {
      const raw = await run("python3", ["-c", MAC_SYSCTL_TAGS_PY, RUN_TAG, ...pids], 30_000);
      if (raw.trim().startsWith("{")) {
        try {
          const parsed = JSON.parse(raw) as Record<string, string>;
          for (const [k, v] of Object.entries(parsed)) found.set(Number(k), String(v));
          return found;
        } catch { /* fall back to ps */ }
      }
    }
  }
  // macOS: ps reads what sysctl KERN_PROCARGS2 holds (exec path, argv, envp).
  const plain = await run("ps", ["-axww", "-o", "pid=,command="], 10_000);
  const withEnv = await run("ps", ["-axwwE", "-o", "pid=,command="], 10_000);
  for (const [pid, tag] of tagsFromPs(plain, withEnv)) if (pid !== me) found.set(pid, tag);
  return found;
}

function killAll(pids: Iterable<number>): number {
  let killed = 0;
  for (const pid of pids) {
    if (pid === process.pid) continue;
    try { process.kill(pid, "SIGKILL"); killed++; } catch { /* gone */ }
  }
  return killed;
}

/** The command line of a sandbox supervisor: `runner.mjs sandbox exec`, or the Python runner's `sandbox.py exec`
 * (a machine may switch runners while runs are live). */
export const isSupervisorCommand = (command: string) =>
  /runner\.mjs sandbox exec /.test(command) || (command.includes("sandbox.py") && command.includes(" exec "));

/** The pid still belongs to a sandbox supervisor (and was not reused by something else). */
export async function supervising(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return false; }
  return isSupervisorCommand(await run("ps", ["-ww", "-o", "command=", "-p", String(pid)], 10_000));
}

/** Kill what is left of a run. A few rounds, so a child forked while the first round ran is caught too (best effort: a
 * process that cleared its environment is not found). */
export async function reap(runId: string, rounds = 5): Promise<number> {
  let killed = 0;
  for (let i = 0; i < rounds; i++) {
    const n = killAll([...(await tagged())].filter(([, tag]) => tag === runId).map(([pid]) => pid));
    killed += n;
    if (!n && i) break;
    await sleep(50);
  }
  return killed;
}

/** Kill tagged processes whose supervisor is gone (it was killed with SIGKILL and could not reap its run). A run's tag
 * starts with its supervisor's pid. The runner calls this now and then with Seatbelt; on Linux a bwrap run's tag
 * carries bwrap's pid (no supervisor stays), so it must not be called there. `match` narrows it to some runs. */
export async function sweep(match: (tag: string) => boolean = () => true): Promise<number> {
  const alive = new Map<string, boolean>();
  const victims: number[] = [];
  for (const [pid, tag] of await tagged()) {
    if (!match(tag)) continue;
    const sup = tag.split(".", 1)[0];
    if (!/^\d+$/.test(sup)) continue;
    if (!alive.has(sup)) alive.set(sup, await supervising(Number(sup)));
    if (!alive.get(sup)) victims.push(pid);
  }
  return killAll(victims);
}

// Running a command in the sandbox ------------------------------------------------------------------------------

/** The engine's entry: run argv in the sandbox of cwd and return its exit code (128 + the signal that ended it).
 * Node cannot replace itself (no execve), so it stays as the parent for every backend: stdio is passed through,
 * SIGTERM, SIGINT and SIGHUP are passed on, and bwrap's --die-with-parent ends the run if this process is killed.
 * With Seatbelt, which has no process boundary, whatever of the run is left once the engine has exited is killed,
 * also what left its process group. */
export async function runSandboxed(argv: string[], backend: string, cwd: string = process.cwd(), h?: string): Promise<number> {
  const runId = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const wrapped = wrap(argv, backend, cwd, runId, h);
  const env = backend === "seatbelt" ? { ...process.env, [RUN_TAG]: runId } : process.env;
  const child = spawn(wrapped[0], wrapped.slice(1), { stdio: "inherit", env });
  const forward = (sig: NodeJS.Signals) => { try { child.kill(sig); } catch { /* gone */ } };
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
  for (const sig of signals) process.on(sig, forward);
  const code = await new Promise<number>((done) => {
    child.once("error", (e) => { process.stderr.write(`sandbox: cannot run ${wrapped[0]}: ${e.message}\n`); done(127); });
    child.once("exit", (c, sig) => done(c !== null ? c : 128 + ((sig && osConstants.signals[sig]) || 0)));
  });
  for (const sig of signals) process.off(sig, forward);
  if (backend === "seatbelt") await reap(runId);
  return code;
}

const sh = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

/** An executable that runs `real` in the sandbox, for a host that takes one path to run (Claude Code's
 * CLAUDE_CODE_EXECUTABLE, Codex's CODEX_PATH). Each run is sandboxed for the folder it is started in. */
export function shim(name: string, real: string, backend: string, stateDir: string = STATE): string {
  const path = join(stateDir, "sandbox", "bin", `${name}-${backend}`);
  const text = `#!/bin/sh\nexec ${sh(process.execPath)} ${sh(runnerBundle())} sandbox exec --backend ${backend} -- ${sh(real)} "$@"\n`;
  try { if (readFileSync(path, "utf8") === text) return path; } catch { /* write it */ }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, text, "utf8");
  chmodSync(tmp, 0o755);
  renameSync(tmp, path);
  return path;
}

/** The argv that runs what follows it in the sandbox of the folder it starts in (the engine host puts it in front of
 * the engine it starts), or [] without a sandbox. */
export const prefix = sandboxPrefix;

/** An engine host's environment with what puts each engine process in its thread's sandbox: Claude Code and Codex
 * through the one binary path their ACP adapter runs (a shim), agy through the engine host (it starts one agy per
 * folder). Changes env in place and returns it. */
export function sandboxedEnv(backend: string, kind: "agy" | "claude" | "codex", env: NodeJS.ProcessEnv, stateDir: string = STATE): NodeJS.ProcessEnv {
  if (backend === "direct") {
    delete env[BACKEND_ENV];
    return env;
  }
  env[BACKEND_ENV] = backend; // the host reports it back, so a host on another mode is restarted
  if (kind === "agy") return env;
  const variable = kind === "claude" ? "CLAUDE_CODE_EXECUTABLE" : "CODEX_PATH";
  if (!env[variable]) {
    // Without that path the adapter runs its own bundled binary, outside any sandbox: refuse rather than run
    // unsandboxed while the machine says it sandboxes.
    log(`no ${variable} for ${kind}, refusing to start it unsandboxed`);
    throw new AcpError(`Sandbox is enabled (${backend}), but executable for ${kind} (${variable}) was not found; refusing to launch unsandboxed`);
  }
  env[variable] = shim(kind, env[variable]!, backend, stateDir);
  return env;
}

// Reclaiming disk ---------------------------------------------------------------------------------------------

async function ignored(repoDir: string, path: string): Promise<boolean> {
  return new Promise((done) => {
    execFile("git", ["-C", repoDir, "check-ignore", "-q", path], { timeout: 30_000, killSignal: "SIGKILL" },
      (err) => done(!err));
  });
}

interface Entry { name: string; full: string; dir: boolean; link: boolean }
function entries(dir: string): Entry[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.map((name) => {
    const full = join(dir, name);
    const link = isLink(full);
    return { name, full, link, dir: isDir(full) };
  });
}

/** Regenerable folders of a thread that git ignores (never a tracked file). */
export async function regenerable(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string) => {
    for (const e of entries(dir)) {
      if (!e.dir || e.name === ".git") continue;
      if (REGENERABLE.has(e.name) && !e.link) {
        if (await ignored(dir, e.full)) found.push(e.full);
        continue;
      }
      if (!e.link) await walk(e.full);
    }
  };
  if (isDir(root)) await walk(root);
  return found;
}

/** Bytes on disk of a folder, not following symlinks. */
function sizeOf(path: string): number {
  let total = 0;
  const walk = (dir: string) => {
    for (const e of entries(dir)) {
      if (e.dir) { if (!e.link) walk(e.full); continue; }
      try { total += lstatSync(e.full).blocks * 512; } catch { /* gone */ }
    }
  };
  if (isDir(path)) walk(path);
  return total;
}

/** The latest mtime of a folder and everything in it (a thread writing in its /tmp leaves the folder above
 * untouched). */
function newest(path: string): number {
  let latest = 0;
  const seen = (p: string) => { try { latest = Math.max(latest, lstatSync(p).mtimeMs / 1000); } catch { /* gone */ } };
  const walk = (dir: string) => {
    seen(dir);
    for (const e of entries(dir)) {
      if (e.dir && !e.link) walk(e.full);
      else seen(e.full);
    }
  };
  if (isDir(path)) walk(path);
  return latest;
}

/** The working folder of every process of this user right now (/proc on Linux, lsof on macOS). */
async function procCwds(): Promise<string[]> {
  const out: string[] = [];
  if (hasProc()) {
    for (const pid of procPids()) {
      try { out.push(readlinkSync(`/proc/${pid}/cwd`)); } catch { /* another user's, or gone */ }
    }
    return out;
  }
  const text = await run("lsof", ["-a", "-d", "cwd", "-u", String(process.getuid!()), "-Fn"], 60_000);
  return text.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
}

function diskUsed(path: string): number {
  const st = statfsSync(path);
  return 1 - st.bavail / (st.blocks || 1);
}

function diskTotal(path: string): number {
  const st = statfsSync(path);
  return st.blocks * st.bsize || 1;
}

export interface ReclaimOptions {
  h?: string;
  busy?: Iterable<string>;
  /** Asked again right before each removal: the runner's live conversations. */
  busyFn?: () => Iterable<string> | null | undefined | Promise<Iterable<string> | null | undefined>;
  /** seconds since the epoch */
  now?: number;
  dryRun?: boolean;
  depsIdle?: number;
  expireIdle?: number;
  diskHigh?: number;
  diskMinIdle?: number;
  /** Share of the disk in use; measured when not given. */
  used?: number;
}

export interface ReclaimReport {
  dry_run: boolean;
  deps: { path: string; bytes: number }[];
  removed: { path: string; bytes: number; why: string }[];
  kept_dirty: { path: string; status: string }[];
  errors: { path: string; error: string }[];
}

/** Two tiers. A thread idle for depsIdle loses its regenerable folders and its /tmp (its source stays). A worktree that
 * is clean and pushed goes after expireIdle, or oldest first while the disk is fuller than diskHigh. A dirty or
 * unpushed worktree is never removed: it is listed under `kept_dirty`.
 *
 * In use, and left alone: a folder in `busy`, in what `busyFn()` returns at that moment, or the working folder of any
 * running process. This is asked again right before each removal, since fetching before a worktree goes can take a
 * while. Only real folders under ~/worktrees are considered; a symlink there is never followed. */
export async function reclaim(o: ReclaimOptions = {}): Promise<ReclaimReport> {
  const h = o.h || home();
  const now = o.now || Date.now() / 1000;
  const dryRun = Boolean(o.dryRun);
  const depsIdle = o.depsIdle ?? policies.dependencyHours * 3600;
  const expireIdle = o.expireIdle ?? (policies.worktreeDays ? policies.worktreeDays * 86400 : EXPIRE_IDLE);
  const diskHigh = o.diskHigh ?? policies.diskHighPercent / 100;
  const diskMinIdle = o.diskMinIdle ?? DISK_MIN_IDLE;
  const wt = join(h, "worktrees");
  const report: ReclaimReport = { dry_run: dryRun, deps: [], removed: [], kept_dirty: [], errors: [] };

  const inUse = async () => {
    const dirs = [...(o.busy || []), ...((o.busyFn ? await o.busyFn() : null) || []), ...(await procCwds())];
    return dirs.filter(Boolean).map((d) => realpathLoose(d));
  };
  // A folder in use inside the worktree, or the agent's own folder above it; a process sitting in the home or
  // ~/workspace says nothing about any one worktree.
  const busyIn = (path: string, dirs: string[]) =>
    dirs.some((b) => b === path || b.startsWith(path + sep) || (b.startsWith(wt + sep) && path.startsWith(b + sep)));
  const isBusy = async (path: string) => busyIn(path, await inUse());

  const snapshot = await inUse();
  const infos: [Awaited<ReturnType<typeof scanWorktrees>>[number], string][] = [];
  const seen = new Set<string>();
  for (const info of await scanWorktrees({ home: h })) {
    const path = realpathLoose(info.path);
    if (isLink(info.path) || !path.startsWith(wt + sep) || seen.has(path)) continue;
    seen.add(path);
    infos.push([info, path]);
  }

  const removable: [number, string, number, string | null][] = [];
  for (const [info, path] of infos) {
    if (busyIn(path, snapshot)) continue;
    const idle = now - info.last_modified;
    if (info.valid && !info.dirty && !info.has_unpushed) removable.push([info.last_modified, path, idle, info.base_repo]);
    else if (idle >= expireIdle) report.kept_dirty.push({ path, status: info.dirty ? "dirty" : info.unpushed_status });
    if (info.valid && idle >= depsIdle) {
      for (const d of await regenerable(path)) {
        if (!realpathLoose(d).startsWith(path + sep)) continue;
        const size = sizeOf(d);
        if (!dryRun) {
          if (await isBusy(path)) break;
          try {
            rmSync(d, { recursive: true, force: true });
          } catch (e) {
            report.errors.push({ path: d, error: String((e as Error)?.message ?? e) });
            continue;
          }
        }
        report.deps.push({ path: d, bytes: size });
      }
    }
  }

  // The scratch /tmp of threads that are gone or idle.
  const sr = scratchRoot(h);
  const liveKeys = async () => {
    const dirs = await inUse();
    const keys = new Set(infos.filter(([i, p]) => busyIn(p, dirs) || now - i.last_modified < depsIdle).map(([i]) => threadKey(threadRoot(i.path, h))));
    for (const b of dirs) keys.add(threadKey(threadRoot(b, h)));
    return keys;
  };
  const live = await liveKeys();
  for (const key of isDir(sr) ? readdirSync(sr).sort(byName) : []) {
    const full = join(sr, key);
    if (live.has(key) || isLink(full) || now - newest(full) < depsIdle) continue;
    const size = sizeOf(full);
    if (!dryRun) {
      if ((await liveKeys()).has(key)) continue;
      try {
        rmSync(full, { recursive: true, force: true });
      } catch (e) {
        report.errors.push({ path: full, error: String((e as Error)?.message ?? e) });
        continue;
      }
    }
    report.deps.push({ path: full, bytes: size });
  }

  let fill = o.used ?? diskUsed(h);
  const total = diskTotal(h);
  removable.sort((a, b) => a[0] - b[0] || byName(a[1], b[1]));
  for (const [, path, idle, base] of removable) {
    const why = idle >= expireIdle ? "expired" : fill > diskHigh && idle >= diskMinIdle ? "disk" : "";
    if (!why) continue;
    const size = sizeOf(path);
    if (!dryRun) {
      if (base && isDir(join(base, ".git"))) await runGit(base, ["fetch", "--prune", "origin"], { check: false, timeout: 60 }); // fetch first: it can take a minute
      if (await isBusy(path)) continue;
      try { // closing checks again and refuses a worktree with changes or unpushed commits
        await closeWorktreePath(path, { force: false, home: h, fetchBeforeCheck: false });
      } catch (e) { // one worktree's failure must not stop the others
        report.errors.push({ path, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
    }
    report.removed.push({ path, bytes: size, why });
    fill -= size / total;
  }
  return report;
}

/** Hourly with a sandbox: free the disk of idle threads and end what is left of crashed runs. `busyFn` is asked again
 * before every removal (fetching a repository first can take a minute). Never throws. */
export async function housekeeping(backend: string, busyFn?: ReclaimOptions["busyFn"]): Promise<void> {
  try {
    const report = await reclaim({ busyFn });
    if (report.deps.length || report.removed.length || report.errors.length) {
      log(`reclaim: ${report.deps.length} dependency folders, ${report.removed.length} worktrees removed, ${report.errors.length} errors, ${report.kept_dirty.length} dirty kept`);
    }
    if (backend === "seatbelt") await sweep();
  } catch (e) {
    log(`housekeeping failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The configured choice, the backend it resolves to, and every backend usable here. */
export function status(h?: string): { configured: Choice; backend: string; available: Backend[] } {
  const choice = configured(h);
  let backend: string;
  try { backend = resolveBackend(choice, h); } catch (e) {
    if (!(e instanceof SandboxError)) throw e;
    backend = `unavailable: ${e.message}`;
  }
  return { configured: choice, backend, available: BACKENDS.filter((b) => available(b)) };
}

/** The backend the runner starts engines with: the configured one, or direct (logged) when it is not usable. */
export function sandboxBackend(h?: string): Backend {
  try { return resolveBackend(null, h); } catch (e) {
    if (!(e instanceof SandboxError)) throw e;
    log(`${e.message}; engines run without one`);
    return "direct";
  }
}
