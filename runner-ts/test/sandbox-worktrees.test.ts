import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, inject, it } from "vitest";
import {
  available,
  bwrapArgv,
  protectedPaths,
  reclaim,
  resolveBackend,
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
  const d = realpathSync(mkdtempSync(join(tmpdir(), "agx-sb-wt-")));
  temps.push(d);
  return d;
};

const realBackend: "bwrap" | "seatbelt" | null = available("bwrap")
  ? "bwrap"
  : available("seatbelt")
    ? "seatbelt"
    : null;

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Ada",
      GIT_AUTHOR_EMAIL: "ada@example.com",
      GIT_COMMITTER_NAME: "Ada",
      GIT_COMMITTER_EMAIL: "ada@example.com",
    },
    encoding: "utf8",
    stdio: "pipe",
  });
}

function initBaseRepo(fakeHome: string, repo = "repo"): string {
  const remote = join(fakeHome, `${repo}.git`);
  const base = join(fakeHome, "projects", repo);
  mkdirSync(join(fakeHome, "projects"), { recursive: true });
  git(["init", "--bare", remote], fakeHome);
  git(["clone", remote, base], fakeHome);
  git(["checkout", "-b", "main"], base);
  writeFileSync(join(base, "README.md"), `# ${repo}\n`);
  writeFileSync(join(base, ".gitignore"), "node_modules/\n");
  git(["add", "README.md", ".gitignore"], base);
  git(["commit", "-m", "init"], base);
  git(["push", "-u", "origin", "main"], base);
  git(["symbolic-ref", "HEAD", "refs/heads/main"], remote);
  return base;
}

function runInSandbox(home: string, cwd: string, script: string) {
  const dist = inject("dist" as never) as string;
  return spawnSync(
    process.execPath,
    [join(dist, "runner.mjs"), "sandbox", "exec", "--backend", realBackend!, "--", "/bin/sh", "-c", script],
    { cwd, env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 60_000 },
  );
}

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
    initBaseRepo(fakeHome, "repo");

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
});

describe.skipIf(!realBackend)("real sandbox boundary", () => {
  it("commits inside own worktree while blocking sibling, config, system, and prune escapes", async () => {
    const fakeHome = makeTemp();
    const base = initBaseRepo(fakeHome, "repo");
    const wtRoot = join(fakeHome, "worktrees");
    const a = (await ensureWorktree("agent-a", "repo", { home: fakeHome })).path;
    const b = (await ensureWorktree("agent-b", "repo", { home: fakeHome })).path;
    writeFileSync(join(b, "secret.txt"), "secret-b");
    mkdirSync(join(fakeHome, ".config", "agentix"), { recursive: true });
    writeFileSync(join(fakeHome, ".config", "agentix", "sandbox"), `${realBackend}\n`);

    // Forged .git pointers inside agent-a must not expose sibling worktrees or the worktrees root.
    for (const [name, target] of [["pwn", "../../agent-b"], ["pwn2", wtRoot]] as const) {
      mkdirSync(join(wtRoot, "agent-a", name), { recursive: true });
      writeFileSync(join(wtRoot, "agent-a", name, ".git"), `gitdir: ${target}\n`);
    }

    const res = runInSandbox(
      fakeHome,
      a,
      [
        `echo own > own.txt && git add own.txt && git -c user.email=ada@example.com -c user.name=Ada commit -qm own && echo committed`,
        `cat "${b}/secret.txt" || echo no-read`,
        `echo x > "${b}/pwn.txt" || echo no-write`,
        `echo direct > "${fakeHome}/.config/agentix/sandbox" || echo no-config`,
        `touch /usr/sandbox-pwn || echo no-system`,
        `git worktree prune; echo done`,
      ].join("; "),
    );
    expect(res.stdout, res.stderr).toContain("committed");
    expect(res.stdout).toContain("no-read");
    expect(res.stdout).toContain("no-write");
    expect(res.stdout).toContain("no-config");
    expect(res.stdout).toContain("no-system");
    expect(res.stdout).toContain("done");
    expect(res.stdout).not.toContain("secret-b");
    expect(existsSync(join(b, "pwn.txt"))).toBe(false);
    expect(git(["worktree", "list"], base)).toContain(b);
  });

  it("prevents git worktree prune in another project from dropping a hidden sibling worktree", async () => {
    const fakeHome = makeTemp();
    initBaseRepo(fakeHome, "repo");
    const b = (await ensureWorktree("agent-b", "repo", { home: fakeHome })).path;
    const other = join(fakeHome, "worktrees", "agent-a", "other");
    mkdirSync(other, { recursive: true });

    const res = runInSandbox(fakeHome, other, 'git -C "$HOME/projects/repo" worktree prune --expire now; echo finished');
    expect(res.stdout, res.stderr).toContain("finished");
    expect(git(["rev-parse", "--git-dir"], b).trim()).not.toBe("");
  });

  it("allows commands started outside worktrees to see them", async () => {
    const fakeHome = makeTemp();
    initBaseRepo(fakeHome, "repo");
    const b = (await ensureWorktree("agent-b", "repo", { home: fakeHome })).path;
    writeFileSync(join(b, "secret.txt"), "secret-b");
    const ws = join(fakeHome, "workspace");
    mkdirSync(ws, { recursive: true });

    for (const cwd of [fakeHome, ws]) {
      const res = runInSandbox(fakeHome, cwd, `cat "${b}/secret.txt"`);
      expect(res.stdout, res.stderr).toBe("secret-b");
    }
  });

  it("cleans up detached child processes when the sandboxed run ends", async () => {
    const fakeHome = makeTemp();
    initBaseRepo(fakeHome, "repo");
    const a = (await ensureWorktree("agent-a", "repo", { home: fakeHome })).path;
    const mark = `sbx-${process.pid}-${process.hrtime.bigint()}`;
    const spawnDetached =
      `require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},300000)",process.argv[1]],{detached:true,stdio:"ignore"}).unref();`;
    const script = [
      `"${process.execPath}" -e '${spawnDetached}' "${mark}"`,
      `("${process.execPath}" -e '${spawnDetached}' "${mark}" &)`,
      `sleep 1`,
      `echo started`,
    ].join("; ");

    const res = runInSandbox(fakeHome, a, script);
    expect(res.stdout, res.stderr).toContain("started");
    await delay(1000);
    const ps = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
    expect(ps.split("\n").filter((line) => line.includes(mark))).toEqual([]);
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
