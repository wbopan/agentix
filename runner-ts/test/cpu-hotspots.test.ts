import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agyPoolKey } from "../src/acp/pool";
import { ClaudeSession } from "../src/engines/claude-session";
import { CodexSession } from "../src/engines/codex-session";
import { reconcileLegacyAdoptedPrompt } from "../src/store/agy-recovery";
import { ARTIFACTS_SCAN_INTERVAL_SEC } from "../src/store/artifacts";
import { runCatalog } from "../src/store/catalog";
import { Store } from "../src/store/index";
import { Session } from "../src/transcript/session";

const temps: string[] = [];
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentix-cpu-hotspots-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("steady-state CPU hotspot regressions", () => {
  it("skips hostAcpSync/acpKey for idle sessions with populated agyByKey while preserving active host transitions", async () => {
    const root = makeTemp();
    const stateDir = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(agyDir, "conversations"), { recursive: true });

    const store = new Store({ agyDir, stateDir, readOnly: false });
    const now = store.now();
    const oldTs = now - 600;

    const agySid = "11111111-1111-4111-8111-111111111111";
    const childSid = "22222222-2222-4222-8222-222222222222";
    const claudeSid = "33333333-3333-4333-8333-333333333333";
    const codexSid = "44444444-4444-4444-8444-444444444444";

    const agySess = new Session(agySid, "cli", store.sessionBridge());
    agySess.cwd = root;
    agySess.updated = oldTs;
    agySess.steps.set(1, { kind: 14, status: 3, size: 10, items: [{ id: "s1", kind: "user", text: "hi", ts: oldTs }] });
    agySess.steps.set(2, { kind: 15, status: 3, size: 12, items: [{ id: "s2a", kind: "agent", text: "done", ts: oldTs }] });
    agySess.dbItems = [{ id: "s1", kind: "user", text: "hi", ts: oldTs }, { id: "s2a", kind: "agent", text: "done", ts: oldTs }];
    agySess.dbStamp = "ok";
    agySess.stepsVer = 1;
    agySess.lastStep = [15, 3, null];
    agySess.dirty = false;

    const childSess = new Session(childSid, "cli", store.sessionBridge());
    childSess.meta = { parent: agySid, role: "Worker" };
    childSess.updated = oldTs;
    childSess.dbStamp = "ok";
    childSess.dirty = false;

    const claudeSess = new ClaudeSession(claudeSid, store.sessionBridge(), root);
    claudeSess.updated = oldTs;
    claudeSess.dbStamp = "ok";
    claudeSess.dbItems = [{ id: "s1", kind: "user", text: "hello", ts: oldTs }];
    claudeSess.dirty = false;
    store.claude[claudeSid] = { cwd: root };

    const codexSess = new CodexSession(codexSid, store.sessionBridge(), root);
    codexSess.updated = oldTs;
    codexSess.dbStamp = "ok";
    codexSess.dbItems = [{ id: "s1", kind: "user", text: "hello", ts: oldTs }];
    codexSess.dirty = false;
    store.codex[codexSid] = { cwd: root };

    store.sessions.set(agySid, agySess);
    store.sessions.set(childSid, childSess);
    store.sessions.set(claudeSid, claudeSess);
    store.sessions.set(codexSid, codexSess);
    store.children.set(agySid, [childSid]);
    store.board.set(agySid, "alpha");
    store.board.set(claudeSid, "beta");
    store.board.set(codexSid, "gamma");
    store.scanned = true;
    store.booting = false;

    let hostAlive = true;
    const aliveSpy = vi.fn(() => hostAlive);
    const fakeHost = {
      kind: "agy",
      cwd: root,
      account: "antigravity",
      alive: aliveSpy,
      stopped: false,
      started: oldTs - 60,
      generation: 1,
      activePrompts: {} as Record<string, number>,
      legacyPromptChecks: new Map<string, { doneAt: number | null; startedAt: number; minUserSteps: number }>(),
      hello: { inherited_prompt_done: false },
      ready: { isOpen: true },
      handingOff: () => false,
      detach: () => {},
    };
    const idleSecondHost = {
      ...fakeHost,
      cwd: stateDir,
      alive: aliveSpy,
      activePrompts: {} as Record<string, number>,
      legacyPromptChecks: new Map<string, { doneAt: number | null; startedAt: number; minUserSteps: number }>(),
    };
    store.pools.agyByKey.set(agyPoolKey(root, "antigravity"), fakeHost as never);
    store.pools.agyByKey.set(agyPoolKey(stateDir, "antigravity"), idleSecondHost as never);
    store.boardNotify.set(agySid, true);
    store.boardNotify.set(claudeSid, true);
    store.boardNotify.set(codexSid, true);

    // Boot-init notifications so every idle session has sessionsMeta.
    store.notifications.process(true, 1);

    const hostSpy = vi.spyOn(store, "hostAcpSync");
    const acpKeySpy = vi.spyOn(store, "acpKey");
    aliveSpy.mockClear();

    try {
      // Steady-state idle sweep must perform zero hostAcpSync/acpKey/alive calls even with notifications enabled.
      store.notifications.process(false, 2);
      store.notifications.process(false, 3);
      for (const s of store.sessions.values()) {
        expect(reconcileLegacyAdoptedPrompt(store, s)).toBe(false);
        expect(s.working).toBe(false);
        expect(s.backgroundTasks).toEqual([]);
        expect(s.recycleHeld).toBe(false);
        s.commentary();
      }
      const listed1 = store.listed();
      expect(listed1.find((r) => r.id === agySid)?.subagents).toBe(0);
      store.emitList(false);
      const board = await store.boardState();
      expect(board.working).toEqual([]);
      expect(board.held).toEqual([]);

      expect(hostSpy).toHaveBeenCalledTimes(0);
      expect(acpKeySpy).toHaveBeenCalledTimes(0);
      expect(aliveSpy).toHaveBeenCalledTimes(0);

      // Summary cache hits on repeated listed() for idle sessions even with historical children.
      const summarySpy = vi.spyOn(agySess, "summary");
      store.listed();
      store.listed();
      expect(summarySpy).toHaveBeenCalledTimes(0);
      expect(aliveSpy).toHaveBeenCalledTimes(0);

      // Positive case 1: adopted prompt checks host liveness; live host marks working, dead host does not.
      fakeHost.activePrompts[agySid] = now;
      expect(agySess.working).toBe(true);
      expect(aliveSpy).toHaveBeenCalled();
      expect(store.listed().find((r) => r.id === agySid)?.working).toBe(true);
      hostAlive = false;
      expect(agySess.working).toBe(false);
      expect(store.listed().find((r) => r.id === agySid)?.working).toBe(false);
      hostAlive = true;
      delete fakeHost.activePrompts[agySid];
      expect(agySess.working).toBe(false);

      // Positive case 2: live child subagent immediately updates subagentsLive, backgroundTasks, recycleHeld, and listed().
      childSess.turn = true;
      expect(agySess.subagentsLive).toBe(1);
      expect(agySess.backgroundTasks.length).toBe(1);
      expect(agySess.recycleHeld).toBe(true);
      expect(store.listed().find((r) => r.id === agySid)?.subagents).toBe(1);
      childSess.turn = false;
      expect(agySess.subagentsLive).toBe(0);
      expect(store.listed().find((r) => r.id === agySid)?.subagents).toBe(0);

      // Positive case 3: pending legacyPromptCheck does invoke hostAcpSync.
      hostSpy.mockClear();
      fakeHost.legacyPromptChecks.set(agySid, { doneAt: now - 10, startedAt: now - 20, minUserSteps: 1 });
      reconcileLegacyAdoptedPrompt(store, agySess);
      expect(hostSpy).toHaveBeenCalled();
    } finally {
      store.telemetry.close();
    }
  });

  it("lazily evaluates and caches latestNotifiableStep while honoring step updates, compactSteps, boardNotify, and deferred alerts", () => {
    const root = makeTemp();
    const stateDir = join(root, "state");
    const agyDir = join(root, "agy");
    mkdirSync(stateDir, { recursive: true });

    const store = new Store({ agyDir, stateDir, readOnly: false });
    try {
      const now = store.now();
      const silentSid = "55555555-5555-4555-8555-555555555555";
      const notifySid = "66666666-6666-4666-8666-666666666666";

      const silentSess = new Session(silentSid, "cli", store.sessionBridge());
      silentSess.updated = now - 5;
      silentSess.steps.set(1, { kind: 14, status: 3, size: 10, items: [{ id: "s1", kind: "user", text: "hi", ts: now - 10 }] });
      silentSess.steps.set(2, { kind: 15, status: 3, size: 10, items: [{ id: "s2a", kind: "agent", text: "silent reply", ts: now - 5 }] });
      silentSess.dbItems = [silentSess.steps.get(1)!.items[0], silentSess.steps.get(2)!.items[0]];
      silentSess.stepsVer = 1;
      silentSess.dbStamp = "ok";

      const notifySess = new Session(notifySid, "cli", store.sessionBridge());
      notifySess.updated = now - 5;
      notifySess.steps.set(1, { kind: 14, status: 3, size: 10, items: [{ id: "s1", kind: "user", text: "hi", ts: now - 10 }] });
      notifySess.steps.set(2, { kind: 15, status: 3, size: 10, items: [{ id: "s2a", kind: "agent", text: "first reply", ts: now - 5 }] });
      notifySess.dbItems = [notifySess.steps.get(1)!.items[0], notifySess.steps.get(2)!.items[0]];
      notifySess.stepsVer = 1;
      notifySess.dbStamp = "ok";

      store.sessions.set(silentSid, silentSess);
      store.sessions.set(notifySid, notifySess);
      store.board.set(silentSid, "worker-a");
      store.board.set(notifySid, "lead-a");
      store.boardNotify.set(silentSid, false);
      store.boardNotify.set(notifySid, true);

      // Boot init records baseline notified_step=2.
      store.notifications.process(true, 10);

      // Non-notifiable session should not call commentary() after init.
      const silentCommentary = vi.spyOn(silentSess, "commentary");
      store.notifications.process(false, 11);
      store.notifications.process(false, 12);
      expect(silentCommentary).toHaveBeenCalledTimes(0);

      // Adding a new reply on the notifiable session invalidates the cache and triggers alert after debounce.
      const reply3 = { id: "s3a", kind: "agent", text: "second reply", ts: now };
      notifySess.steps.set(3, { kind: 15, status: 3, size: 12, items: [reply3] });
      notifySess.dbItems = [...notifySess.dbItems, reply3];
      notifySess.stepsVer = 2;
      notifySess.updated = now;

      const [jobs1] = store.notifications.process(false, 20);
      expect(jobs1.length).toBe(0); // debouncing
      const [jobs2] = store.notifications.process(false, 30);
      expect(jobs2.length).toBe(1);
      expect(jobs2[0].session_id).toBe(notifySid);
      expect(jobs2[0].body).toContain("second reply");

      // Silencing a new step via compactSteps must prevent alerting even without stepsVer change.
      const reply4 = { id: "s4a", kind: "agent", text: "compacted reply", ts: now };
      notifySess.steps.set(4, { kind: 15, status: 3, size: 12, items: [reply4] });
      notifySess.dbItems = [...notifySess.dbItems, reply4];
      notifySess.stepsVer = 3;
      notifySess.compactSteps.add(4);
      const [jobs3] = store.notifications.process(false, 40);
      const [jobs4] = store.notifications.process(false, 50);
      expect(jobs3.length).toBe(0);
      expect(jobs4.length).toBe(0);

      // Flipping boardNotify false -> true on silentSess detects its new reply.
      store.boardNotify.set(silentSid, true);
      const replySilent = { id: "s3a", kind: "agent", text: "now visible", ts: now };
      silentSess.steps.set(3, { kind: 15, status: 3, size: 12, items: [replySilent] });
      silentSess.dbItems = [...silentSess.dbItems, replySilent];
      silentSess.stepsVer = 2;
      silentSess.updated = now;
      store.notifications.process(false, 60);
      const [jobs5] = store.notifications.process(false, 70);
      expect(jobs5.length).toBe(1);
      expect(jobs5[0].session_id).toBe(silentSid);

      // In-place retriedSteps.add(errIdx) during debounce must suppress error alert and leave active_alerts clean.
      const errSid = "88888888-8888-4888-8888-888888888888";
      const errSess = new Session(errSid, "codex", store.sessionBridge());
      errSess.updated = now - 5;
      errSess.steps.set(1, { kind: 14, status: 3, size: 10, items: [{ id: "s1", kind: "user", text: "run", ts: now - 10 }] });
      errSess.dbItems = [errSess.steps.get(1)!.items[0]];
      errSess.stepsVer = 1;
      errSess.dbStamp = "ok";
      store.sessions.set(errSid, errSess);
      store.board.set(errSid, "codex-a");
      store.boardNotify.set(errSid, true);
      store.notifications.process(true, 80);

      const errItem = { id: "s2e", kind: "error", text: "401 unauthorized", ts: now };
      errSess.steps.set(2, { kind: 17, status: 3, size: 16, items: [errItem] });
      errSess.dbItems = [...errSess.dbItems, errItem];
      errSess.stepsVer = 2;
      errSess.updated = now;

      // Enter debounce for step 2.
      const [errDebouncing] = store.notifications.process(false, 90);
      expect(errDebouncing).toEqual([]);
      // Mutate the existing Set in place (same reference, unchanged stepsVer) as retry healing can do.
      errSess.retriedSteps.add(2);
      const [errAfterRetry] = store.notifications.process(false, 100);
      expect(errAfterRetry).toEqual([]);
      const sync = store.notifications.syncState();
      expect(sync.active_alerts).not.toContain(errSid);
      expect(store.notifications.sessionState(errSid).unread_at).toBe(0);
    } finally {
      store.telemetry.close();
    }
  });

  it("throttles ArtifactsManager.maybeScanAll while detecting new artifact dirs and annotation edits in runCatalog", async () => {
    const root = makeTemp();
    const stateDir = join(root, "state");
    const agyDir = join(root, "agy");
    const artifactsDir = join(root, "artifacts");
    const sid = "77777777-7777-4777-8777-777777777777";
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(agyDir, "conversations"), { recursive: true });
    mkdirSync(join(agyDir, "annotations"), { recursive: true });
    mkdirSync(join(agyDir, "brain", sid), { recursive: true });
    writeFileSync(join(agyDir, "conversations", `${sid}.db`), "");

    const store = new Store({ agyDir, stateDir, artifactsDir, readOnly: true });
    try {
      const scanSpy = vi.spyOn(store.artifacts, "scanAll");
      await store.artifacts.maybeScanAll(100, true);
      expect(scanSpy).toHaveBeenCalledTimes(1);
      await store.artifacts.maybeScanAll(105, false);
      expect(scanSpy).toHaveBeenCalledTimes(1);
      await store.artifacts.maybeScanAll(100 + ARTIFACTS_SCAN_INTERVAL_SEC, false);
      expect(scanSpy).toHaveBeenCalledTimes(2);

      // New artifact dir created later is picked up on scanAll().
      mkdirSync(join(artifactsDir, sid), { recursive: true });
      writeFileSync(join(artifactsDir, sid, "demo.html"), "<h1>demo</h1>");
      await store.artifacts.scanAll();
      expect(store.artifacts.sessionArtifacts(sid, false).some((a) => a.relPath === "demo.html")).toBe(true);

      // runCatalog picks up annotation creation, stays clean when unchanged, and picks up removal.
      expect(runCatalog(store)).toBe(true);
      const s = store.sessions.get(sid)!;
      s.dirty = false;
      expect(runCatalog(store)).toBe(true);
      expect(s.dirty).toBe(false);

      const annFile = join(agyDir, "annotations", `${sid}.pbtxt`);
      writeFileSync(annFile, 'title: "Initial title"\n');
      expect(runCatalog(store)).toBe(true);
      expect(s.meta.title).toBe("Initial title");
      expect(s.dirty).toBe(true);

      s.dirty = false;
      expect(runCatalog(store)).toBe(true);
      expect(s.dirty).toBe(false);

      unlinkSync(annFile);
      expect(runCatalog(store)).toBe(true);
      expect(s.meta.title).toBeUndefined();
      expect(s.dirty).toBe(true);

      // Execute-only (0311) annotations and artifacts dirs (readdir EACCES, direct stat allowed) fall back cleanly.
      const annDir = join(agyDir, "annotations");
      writeFileSync(annFile, 'title: "VISIBLE"\n');
      writeFileSync(join(artifactsDir, sid, "real.md"), "# real\n");
      chmodSync(annDir, 0o311);
      chmodSync(artifactsDir, 0o311);
      try {
        expect(runCatalog(store)).toBe(true);
        expect(s.meta.title).toBe("VISIBLE");
        await store.artifacts.scanAll();
        expect(store.artifacts.sessionArtifacts(sid, false).some((a) => a.relPath === "real.md")).toBe(true);
      } finally {
        chmodSync(annDir, 0o755);
        chmodSync(artifactsDir, 0o755);
      }

      // Cyclic parent chain A -> B -> A preserves starting session A for folder/account resolution.
      const dirA = join(root, "dirA");
      const dirB = join(root, "dirB");
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      const sidA = "aaaaaaaa-1111-4111-8111-111111111111";
      const sidB = "bbbbbbbb-2222-4222-8222-222222222222";
      const sessA = new Session(sidA, "cli", store.sessionBridge());
      const sessB = new Session(sidB, "cli", store.sessionBridge());
      sessA.meta = { parent: sidB, cwd: dirA };
      sessB.meta = { parent: sidA, cwd: dirB };
      store.sessions.set(sidA, sessA);
      store.sessions.set(sidB, sessB);
      expect(store.acpFolder(sidA)).toBe(dirA);
    } finally {
      store.telemetry.close();
    }
  });
});
