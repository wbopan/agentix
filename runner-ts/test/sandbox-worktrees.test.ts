import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  available,
  bwrapArgv,
  protectedPaths,
  reclaim,
  resolveBackend,
  runSandboxed,
  sandboxedEnv,
  seatbeltArgv,
  threadRoot,
} from "../src/sandbox/index";
import {
  closeWorktreePath,
  ensureWorktree,
  inspectWorktree,
  isWorktreeCwd,
  parseWorktreePath,
  scanWorktrees,
} from "../src/home/worktrees";

const temps: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "agx-sb-wt-"));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("sandbox", () => {
  it("resolves backends, builds bwrap & seatbelt argvs, and wraps engine env", () => {
    const fakeHome = makeTemp();
    mkdirSync(join(fakeHome, "worktrees", "agent-a", "demo"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "agentix"), { recursive: true });
    writeFileSync(join(fakeHome, ".config", "agentix", "sandbox"), "bwrap\n");

    expect(resolveBackend("direct", fakeHome)).toBe("direct");
    expect(resolveBackend("auto", fakeHome, (b) => b === "bwrap")).toBe("bwrap");
    expect(resolveBackend("auto", fakeHome, () => false)).toBe("direct");

    const wt = join(fakeHome, "worktrees", "agent-a", "demo");
    expect(threadRoot(wt, fakeHome)).toBe(join(fakeHome, "worktrees", "agent-a"));
    expect(protectedPaths(fakeHome).some((p) => p.endsWith(".config/agentix/sandbox"))).toBe(true);

    const bArgs = bwrapArgv(["/bin/echo", "hi"], wt, "run-1", fakeHome, { HOME: fakeHome });
    expect(bArgs[0]).toMatch(/bwrap$/);
    expect(bArgs).toContain("--ro-bind");
    expect(bArgs).toContain("--die-with-parent");
    expect(bArgs.slice(-2)).toEqual(["/bin/echo", "hi"]);

    const sArgs = seatbeltArgv(["/bin/echo", "hi"], wt, fakeHome, { HOME: fakeHome });
    expect(sArgs[0]).toBe("/usr/bin/sandbox-exec");
    expect(sArgs.slice(-2)).toEqual(["/bin/echo", "hi"]);

    const directEnv = sandboxedEnv("direct", "claude", { PATH: "/usr/bin" });
    expect(directEnv.PATH).toBe("/usr/bin");
  });

  it("reclaims idle regenerable caches while leaving busy dirs intact", async () => {
    const fakeHome = makeTemp();
    const remote = join(fakeHome, "remote.git");
    const base = join(fakeHome, "projects", "repo");
    mkdirSync(join(fakeHome, "projects"), { recursive: true });
    const git = (args: string[], cwd: string) =>
      execFileSync("git", args, {
        cwd,
        env: { ...process.env, GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "ada@example.com", GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "ada@example.com" },
        stdio: "pipe",
      });
    git(["init", "--bare", remote], fakeHome);
    git(["clone", remote, base], fakeHome);
    git(["checkout", "-b", "main"], base);
    writeFileSync(join(base, "README.md"), "# Repo\n");
    writeFileSync(join(base, ".gitignore"), "node_modules/\n");
    git(["add", "README.md", ".gitignore"], base);
    git(["commit", "-m", "init"], base);
    git(["push", "-u", "origin", "main"], base);
    git(["symbolic-ref", "HEAD", "refs/heads/main"], remote);

    const idleWt = (await ensureWorktree("idle-agent", "repo", { home: fakeHome })).path;
    const busyWt = (await ensureWorktree("busy-agent", "repo", { home: fakeHome })).path;
    mkdirSync(join(idleWt, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(busyWt, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(idleWt, "node_modules", "pkg", "index.js"), "x".repeat(2048));
    writeFileSync(join(busyWt, "node_modules", "pkg", "index.js"), "y".repeat(2048));

    const futureNow = Date.now() / 1000 + 48 * 3600;
    const rep = await reclaim({ h: fakeHome, busyFn: () => [busyWt], now: futureNow, depsIdle: 3600, diskHigh: 0, used: 0.9 });
    expect(existsSync(join(idleWt, "node_modules"))).toBe(false);
    expect(existsSync(join(busyWt, "node_modules"))).toBe(true);
    expect(rep.deps.length).toBeGreaterThan(0);
  });

  it("executes a real command under bwrap and enforces filesystem/worktree isolation", async () => {
    if (!available("bwrap")) return;
    const fakeHome = makeTemp();
    const wtA = join(fakeHome, "worktrees", "agent-a", "repo");
    const wtB = join(fakeHome, "worktrees", "agent-b", "repo");
    mkdirSync(wtA, { recursive: true });
    mkdirSync(wtB, { recursive: true });
    writeFileSync(join(wtB, "secret.txt"), "private-b");
    mkdirSync(join(fakeHome, ".config", "agentix"), { recursive: true });
    writeFileSync(join(fakeHome, ".config", "agentix", "sandbox"), "bwrap\n");

    // 1. Inside agent-a's worktree, writing to own worktree succeeds.
    const ownOk = await runSandboxed(["/bin/sh", "-c", "echo ok > own.txt"], "bwrap", wtA, fakeHome);
    expect(ownOk).toBe(0);
    expect(existsSync(join(wtA, "own.txt"))).toBe(true);

    // 2. Sibling worktree (agent-b) is hidden by tmpfs overlay — cannot be read!
    const siblingRead = await runSandboxed(["/bin/cat", join(wtB, "secret.txt")], "bwrap", wtA, fakeHome);
    expect(siblingRead).not.toBe(0);

    // 3. Protected ~/.config/agentix/sandbox switch is read-only — writes fail!
    const protectedWrite = await runSandboxed(
      ["/bin/sh", "-c", `echo direct > "${join(fakeHome, ".config", "agentix", "sandbox")}"`],
      "bwrap",
      wtA,
      fakeHome,
    );
    expect(protectedWrite).not.toBe(0);
  });
});

describe("git worktrees", () => {
  it("creates, inspects, scans, and closes real git worktrees", async () => {
    const fakeHome = makeTemp();
    const remote = join(fakeHome, "remote.git");
    const base = join(fakeHome, "projects", "demo");
    mkdirSync(join(fakeHome, "projects"), { recursive: true });

    const git = (args: string[], cwd: string) =>
      execFileSync("git", args, {
        cwd,
        env: { ...process.env, GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "ada@example.com", GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "ada@example.com" },
        stdio: "pipe",
      });

    git(["init", "--bare", remote], fakeHome);
    git(["clone", remote, base], fakeHome);
    git(["checkout", "-b", "main"], base);
    writeFileSync(join(base, "README.md"), "# Demo\n");
    git(["add", "README.md"], base);
    git(["commit", "-m", "initial"], base);
    git(["push", "-u", "origin", "main"], base);
    git(["symbolic-ref", "HEAD", "refs/heads/main"], remote);

    const created = await ensureWorktree("worker-1", "demo", { home: fakeHome });
    expect(created.reused).toBe(false);
    expect(existsSync(join(created.path, "README.md"))).toBe(true);
    expect(isWorktreeCwd(created.path, fakeHome)).toBe(true);
    expect(parseWorktreePath(created.path, fakeHome)).toEqual(["worker-1", "demo"]);

    const reused = await ensureWorktree("worker-1", "demo", { home: fakeHome });
    expect(reused.reused).toBe(true);

    const info = await inspectWorktree(created.path, "worker-1");
    expect(info.branch).toBe("worker-1");
    expect(info.dirty).toBe(false);

    const scanned = await scanWorktrees({ home: fakeHome });
    expect(scanned.length).toBe(1);
    expect(scanned[0].repo).toBe("demo");

    const other = (await ensureWorktree("worker-2", "demo", { home: fakeHome })).path;
    git(["config", "status.showUntrackedFiles", "no"], other);
    writeFileSync(join(other, "scratch"), "recoverable fixture");
    await expect(closeWorktreePath(other, { home: fakeHome })).rejects.toThrow(/dirty/);
    expect(existsSync(join(other, "scratch"))).toBe(true);
    git(["add", "scratch"], other);
    git(["commit", "-m", "local only"], other);
    git(["branch", "local-copy"], other);
    git(["branch", "--set-upstream-to=local-copy"], other);
    await expect(closeWorktreePath(other, { home: fakeHome })).rejects.toThrow(/unpushed/);
    expect(existsSync(other)).toBe(true);

    const closed = await closeWorktreePath(created.path, { home: fakeHome });
    expect(closed.repo).toBe("demo");
    expect(existsSync(created.path)).toBe(false);
  });
});
