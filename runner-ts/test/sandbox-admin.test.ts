import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { runGit } from "../src/home/worktrees";
import { bwrapArgv, reclaim, seatbeltArgv } from "../src/sandbox/index";

it("protects Git registrations in every project while opening only the thread's own entry", () => {
  const h = realpathSync(mkdtempSync(join(tmpdir(), "ax-admin-")));
  onTestFinished(() => rmSync(h, { recursive: true, force: true }));
  const cwd = join(h, "worktrees/worker/first");
  const shared = join(h, "projects/first/.git/worktrees");
  const own = join(shared, "first");
  const other = join(h, "projects/second/.git/worktrees");
  for (const path of [cwd, own, join(other, "second")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(cwd, ".git"), "gitdir: " + own + "\n");
  writeFileSync(join(own, "gitdir"), join(cwd, ".git") + "\n");

  // Never bind arbitrary targets reached through a project, .git, or worktrees symlink.
  mkdirSync(join(h, "outside/.git/worktrees"), { recursive: true });
  mkdirSync(join(h, "projects/link-git"));
  mkdirSync(join(h, "projects/link-admin/.git"), { recursive: true });
  symlinkSync(join(h, "outside"), join(h, "projects/link-project"));
  symlinkSync(join(h, "outside/.git"), join(h, "projects/link-git/.git"));
  symlinkSync(join(h, "outside/.git/worktrees"), join(h, "projects/link-admin/.git/worktrees"));

  const argv = bwrapArgv(["true"], cwd, "1.ab", h, {});
  const mounts = argv.filter((x, i) => x.startsWith(join(h, "projects/")) && argv[i - 1]?.endsWith("bind"));
  expect(mounts).toEqual([shared, other, own]);
  expect(argv[argv.indexOf(other) - 1]).toBe("--ro-bind");
  expect(argv[argv.indexOf(own) - 1]).toBe("--bind");
  expect(argv).not.toContain(join(h, "outside/.git/worktrees"));
  const profile = seatbeltArgv(["true"], cwd, h, {}).at(-4)!;
  expect(profile).toContain(`(deny file-write* (subpath "${other}"))`);
  expect(profile).toContain(`(allow file-write* (subpath "${own}"))`);
  expect(profile).not.toContain(join(h, "outside"));
  expect(profile).not.toContain(join(h, "projects/link-"));
});

it("keeps ignored dependencies inside an invalid checkout", async () => {
  const h = realpathSync(mkdtempSync(join(tmpdir(), "ax-invalid-")));
  onTestFinished(() => rmSync(h, { recursive: true, force: true }));
  const nested = join(h, "worktrees/worker/broken/child");
  const deps = join(nested, "node_modules");
  mkdirSync(deps, { recursive: true });
  await runGit(nested, ["init", "-q"]);
  writeFileSync(join(nested, ".gitignore"), "node_modules/\n");
  const report = await reclaim({ h, now: Date.now() / 1000 + 30 * 86400, used: 0.1 });
  expect(report.deps).toEqual([]);
  expect(existsSync(deps)).toBe(true);
});
