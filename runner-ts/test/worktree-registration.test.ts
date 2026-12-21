import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { setup, wait } from "./cli-fixture";
import { closeWorktreePath, ensureWorktree, hasMismatchedRegistration, inspectWorktree, runGit } from "../src/home/worktrees";

it("refuses a stale worktree whose Git admin ID now belongs to a sibling", async () => {
  const { home, state, runner, engine, log } = setup();
  const base = join(home, "projects", "demo");
  const old = join(home, "worktrees", "old", "demo");
  const owner = join(home, "worktrees", "owner", "demo");
  mkdirSync(base, { recursive: true });
  await runGit(base, ["init", "-b", "main"]);
  await runGit(base, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init"]);
  await runGit(base, ["worktree", "add", "-b", "old", old]);
  writeFileSync(join(old, "local"), "unsaved");
  renameSync(old, join(home, "hidden"));
  await runGit(base, ["worktree", "prune", "--expire", "now"]);
  renameSync(join(home, "hidden"), old);
  expect(hasMismatchedRegistration(old)).toBe(false);
  await runGit(base, ["worktree", "add", "-b", "owner", owner]);
  expect(hasMismatchedRegistration(owner)).toBe(false);
  expect(hasMismatchedRegistration(old)).toBe(true);

  const { e, sessionId: sid } = await engine();
  e.detach();
  writeFileSync(join(state, "claude.json"), JSON.stringify({ [sid]: { cwd: old, created: Date.now() / 1000 } }));
  const { post } = await runner();
  const create = await post("/v1/sessions", { cwd: old, agent: "old", repo: "demo", text: "test" });
  expect(create.status).toBe(409);
  const send = await post("/v1/sessions/" + sid + "/messages", { text: "test" });
  expect(send.status).toBe(409);
  expect(await send.json()).toMatchObject({ error: expect.stringContaining("another checkout") });

  expect(readFileSync(log, "utf8")).not.toContain('"session/prompt"');
  const valid = await post("/v1/sessions", { cwd: owner, agent: "owner", repo: "demo", engine: "claude-code", text: "ok" });
  expect(valid.status).toBe(200);
  await vi.waitFor(() => expect(readFileSync(log, "utf8").match(/"session\/prompt"/g)).toHaveLength(1), wait);

  // Git follows the stale pointer and happily returns the other checkout's branch.
  expect((await runGit(old, ["branch", "--show-current"])).stdout.trim()).toBe("owner");
  await expect(ensureWorktree("old", "demo", { home, fetch: false })).rejects.toThrow(/not a valid worktree/);
  expect(await inspectWorktree(old, "old")).toMatchObject({ valid: false, branch: null });
  await expect(closeWorktreePath(old, { home, force: true, fetchBeforeCheck: false })).rejects.toThrow(/refusing to close/);
  expect(readFileSync(join(old, "local"), "utf8")).toBe("unsaved");
  expect((await ensureWorktree("owner", "demo", { home, fetch: false })).reused).toBe(true);
  expect(await inspectWorktree(owner, "owner")).toMatchObject({ valid: true, branch: "owner" });
  expect((await inspectWorktree(base, "base")).valid).toBe(true);
});
