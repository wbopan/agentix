// Automatic /compact scheduling for Antigravity sessions once context exceeds threshold.

import { policies } from "../policies";
import { AcpDetached } from "../acp/rpc";
import { agyContextUsage } from "../engines/sqlite";
import { log, sleep } from "../env/log";
import { type Session } from "../transcript/session";
import { STEP_STATUS_CLEARED, STEP_STATUS_DONE, STEP_TYPE_CHECKPOINT } from "../transcript/shape";
import { type Store } from "./index";

const AUTO_COMPACT_SETTLE_MS = 2000;
const AUTO_COMPACT_TIMEOUT_MS = 180_000;
const AUTO_COMPACT_COOLDOWN_SEC = 1800;
const AUTO_COMPACT_FAIL_COOLDOWN_SEC = 3600;

function capCompactThreshold(threshold: number, window = 0): number {
  return window > 0 && window < threshold ? Math.trunc(window * 0.8) : threshold;
}

export function scheduleAutoCompact(store: Store, s: Session): void {
  if (!policies.agyCompactEnabled || s.source !== "cli" || s.compacting || s.compactScheduled) return;
  const nowMono = performance.now() / 1000;
  if (nowMono < s.compactCooldownUntil) return;
  if (s.userSteps <= s.compactLastUserSteps && s.plannerDone <= s.compactLastPlannerDone) return;
  s.compactScheduled = true;
  void runAutoCompact(store, s);
}

async function runAutoCompact(store: Store, s: Session): Promise<boolean> {
  let scheduledCleared = false;
  let compactingSet = false;
  try {
    await sleep(AUTO_COMPACT_SETTLE_MS);
    s.compactScheduled = false;
    scheduledCleared = true;
    const nowMono = performance.now() / 1000;
    if (!policies.agyCompactEnabled || s.source !== "cli" || s.compacting || s.loading || store.inTurn(s) || s.working || s.busy || s.question || !s.loaded) return false;
    if (nowMono < s.compactCooldownUntil) return false;
    if (s.userSteps <= s.compactLastUserSteps && s.plannerDone <= s.compactLastPlannerDone) return false;

    const [used, window] = agyContextUsage(s.dbPath);
    const effective = capCompactThreshold(policies.agyCompactTokens ?? policies.compactTokens, window);
    if (used < effective) return false;

    s.compacting = true;
    compactingSet = true;
    const preMaxStep = s.steps.size ? Math.max(...s.steps.keys()) : 0;
    let preCleared = 0;
    for (const step of s.steps.values()) if (step.status === STEP_STATUS_CLEARED) preCleared++;
    log("auto-compact triggered for", s.id, `used=${used} threshold=${effective}`);

    let failed = false;
    try {
      const acp = await store.acpOf(s);
      await acp.call("session/prompt", { sessionId: s.id, prompt: [{ type: "text", text: "/compact" }] }, { timeoutMs: AUTO_COMPACT_TIMEOUT_MS });
    } catch (e) {
      if (e instanceof AcpDetached) return false;
      failed = true;
      log("auto-compact failed for", s.id, e);
    }

    s.readDb();
    const newSteps = [...s.steps.keys()].filter((idx) => idx > preMaxStep);
    const checkpoints = newSteps.filter((idx) => {
      const st = s.steps.get(idx)!;
      return st.kind === STEP_TYPE_CHECKPOINT && (st.status === STEP_STATUS_DONE || st.status === STEP_STATUS_CLEARED);
    });
    let postCleared = 0;
    for (const step of s.steps.values()) if (step.status === STEP_STATUS_CLEARED) postCleared++;
    const dbCompacted = checkpoints.length > 0 || postCleared > preCleared;
    const [postUsed] = !failed && !dbCompacted ? agyContextUsage(s.dbPath) : [0, 0];
    const ineffective = !failed && !dbCompacted && !(postUsed > 0 && postUsed < Math.trunc(used * 0.9));
    const cooldown = failed || ineffective ? AUTO_COMPACT_FAIL_COOLDOWN_SEC : AUTO_COMPACT_COOLDOWN_SEC;

    if (newSteps.length) {
      for (const idx of newSteps) s.compactSteps.add(idx);
      const st = store.notifications.sessionState(s.id, s.updated);
      st.notified_step = Math.max(st.notified_step, Math.max(...newSteps));
      store.notifications.save();
    }
    const doneMono = performance.now() / 1000;
    s.compactLastAt = doneMono;
    s.compactCooldownUntil = doneMono + cooldown;
    s.compactLastUserSteps = s.userSteps;
    s.compactLastPlannerDone = s.plannerDone;
    s.tail = [];
    s.tailOpen = false;
    s.dirty = true;
    return !failed;
  } finally {
    if (!scheduledCleared) s.compactScheduled = false;
    if (compactingSet) {
      s.compacting = false;
      if (s.queue.length) store.wake();
    }
  }
}
