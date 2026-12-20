// Send-phase tracking, stop-request state, progress row rendering, and live-summary helpers.
import { esc, sym, toolIconHtml } from "./agents";
import {
  formatSpan, L as LBase, pendingContentKey, stepIcon, stepParts, stepWaits,
  subagentCall, thoughtSections, type Lang,
} from "./format";
import type {
  AppState, ChatBlock, ChatItem, LiveSummaryEntry, PhaseEntry, ProgressRow,
  ProgressState, SendPhases, StopState, ThoughtLineEntry,
} from "./types";

export const LIVE_ROWS = 5;
export const STOP_RETRY = 6000;

export function liveSecs(item: ChatItem): string {
  const s = item.tool && item.tool.secs;
  return typeof s === "number" && s >= 1 ? formatSpan(s) : "";
}

export function liveRunning(item: ChatItem | PhaseEntry | ThoughtLineEntry | { kind: string; running?: boolean; tool?: ChatItem["tool"] }): boolean {
  if (item.kind === "phase") return Boolean((item as PhaseEntry).running);
  if (item.kind === "thought-line" || item.kind === "summary") return true;
  const t = (item as ChatItem).tool || {};
  return t.status === "running" && !stepWaits(item);
}

export function thoughtLines(item: ChatItem, done: boolean): ThoughtLineEntry[] {
  const sections = thoughtSections(item.text || "");
  const out: ThoughtLineEntry[] = [];
  sections.forEach((sec, k) => {
    const lines = sec.split("\n");
    const head = /^\s*\*\*([^*\n]+)\*\*\s*$/.exec(lines[0] || "");
    const body = (head ? lines.slice(1) : lines).join(" ").replace(/\*\*/g, "").replace(/\s+/g, " ").trim()
      .replace(/\s*(?:\.\.\.|…)$/, "");
    const whole = done || k < sections.length - 1;
    let text = head ? head[1].trim() : "";
    if (!text) {
      let from = 0;
      if (/^[a-z]/.test(body)) {
        const m = /[.!?](?:["')\]]*)\s+|[。！？]\s*/.exec(body);
        from = m ? m.index + m[0].length : body.length;
      }
      const rest = body.slice(from);
      const m = /^[\s\S]*?[.!?。！？](?:["')\]]*)(?=\s|$)/.exec(rest);
      if (!m && !whole) return;
      text = (m ? m[0] : rest).trim();
    }
    if (!text || /^I'm thinking through how to approach this\.?$/i.test(text)) return;
    out.push({ id: `${item.id}#${k}`, kind: "thought-line", text, ts: item.ts });
  });
  return out;
}

export function modelOutput(it: ChatItem): boolean {
  if (it.kind === "thought" || it.kind === "agent" || it.kind === "commentary") {
    return Boolean(String(it.text || "").trim());
  }
  return it.kind === "tool" || it.kind === "question" || it.kind === "error";
}

export function phaseSpan(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 1) return `${Math.round(s * 1000)}ms`;
  if (s < 10) return `${s.toFixed(1)}s`;
  return formatSpan(s);
}

export function phaseLimit(lang: Lang, id: string): [number, string, string?] | null {
  const L = (en: string, zh: string) => LBase(lang, en, zh);
  switch (id) {
    case "ph:send": return [30000, L("Message failed to send", "消息没发出去")];
    case "ph:start": return [120000, L("Failed to start", "一直没启动起来")];
    case "ph:prep": return [90000, L("Received, but never started", "收到了，但一直没开始处理")];
    case "ph:behind": return [600000, L("Received, queued behind previous step", "收到了，还排在上一步后面"), L("Received, but never started", "收到了，但一直没开始处理")];
    case "ph:ttft": return [300000, L("Timed out waiting for a response", "等了太久没回应")];
    default: return null;
  }
}

export function timedOutPhase(appState: AppState, id: string, ms: number): PhaseEntry {
  const failed = id === "ph:send" || !appState.working;
  const limit = phaseLimit(appState.lang, id)!;
  return {
    kind: "phase",
    id,
    icon: failed ? "error" : "hourglass_top",
    running: false,
    error: failed,
    quiet: !failed,
    act: (failed && limit[2]) || limit[1],
    secs: phaseSpan(ms),
    since: 0,
  };
}

export function phaseEntries(
  appState: AppState,
  p: SendPhases,
  now: number,
  onRetryLoad: () => void,
): PhaseEntry[] {
  const L = (en: string, zh: string) => LBase(appState.lang, en, zh);
  const out: PhaseEntry[] = [];
  const add = (id: string, icon: string, running: boolean, doing: string, done: string, ms: number | null) => {
    const limit = running && !appState.linkDown ? phaseLimit(appState.lang, id) : null;
    if (limit && ms != null && ms > limit[0]) {
      if (!p.timedOut) { p.timedOut = id; onRetryLoad(); }
      out.push(timedOutPhase(appState, id, ms));
      return;
    }
    out.push({
      kind: "phase",
      id,
      icon,
      running,
      act: running ? doing : done,
      secs: ms == null ? "" : phaseSpan(ms),
      since: running && ms != null ? now - ms : 0,
    });
  };
  const sentLbl = L("Received your message", "收到你的消息");
  add("ph:send", "arrow_upward", !p.sent, sentLbl, sentLbl, p.sent ? p.sent - p.t0 : null);
  if (!p.sent) return out;
  const startKind = p.startKind || p.starting;
  const starting = Boolean(p.starting) && p.startMs == null && !p.taken;
  if (startKind) {
    const load = startKind === "load";
    const label = load ? L("Loading previous context", "正在载入上次上下文") : L("Starting", "正在启动");
    add("ph:start", "rocket_launch", starting, label, label,
      p.startMs != null ? p.startMs : now - (p.startT0 || p.sent));
    if (starting) return out;
  }
  const startMs = p.startMs || 0;
  const from = p.sent + startMs;
  const hand: [string, string] = p.behind
    ? ["ph:behind", L("Finishing previous step", "还在处理上一步")]
    : ["ph:prep", L("Preparing to handle", "准备开始处理")];
  if (!p.taken) {
    add(hand[0], "hourglass_top", true, hand[1], hand[1], now - from);
    return out;
  }
  const pending = (p.pendingMs != null ? p.pendingMs : p.taken - p.sent) - startMs;
  add(hand[0], "hourglass_top", false, hand[1], hand[1], Math.max(0, pending) + (p.prepMs || 0));
  const thinkLbl = L("Thinking", "正在组织思路");
  if (!p.first) add("ph:ttft", "bolt", true, thinkLbl, thinkLbl, now - p.taken);
  else add("ph:ttft", "bolt", false, thinkLbl, thinkLbl, p.ttft || (p.blind ? null : p.first - p.taken));
  return out;
}

export function waitPhaseEntry(
  appState: AppState,
  st: { waitStart: number; waitTimedOut: boolean },
  now: number,
  onRetryLoad: () => void,
): PhaseEntry {
  const ms = Math.max(0, now - st.waitStart);
  const limit = !appState.linkDown ? phaseLimit(appState.lang, "ph:ttft") : null;
  if (limit && ms > limit[0]) {
    if (!st.waitTimedOut) { st.waitTimedOut = true; onRetryLoad(); }
    return timedOutPhase(appState, "ph:ttft", ms);
  }
  return {
    kind: "phase",
    id: "ph:ttft",
    icon: "bolt",
    running: true,
    act: LBase(appState.lang, "Thinking", "正在组织思路"),
    secs: phaseSpan(ms),
    since: st.waitStart,
  };
}

const SUMMARY_PLAYED_KEY = "agentix.liveSummary.played";

export function readPlayedSeq(sid: string): number {
  if (!sid) return 0;
  try {
    const map = JSON.parse(localStorage.getItem(SUMMARY_PLAYED_KEY) || "{}") as Record<string, unknown>;
    return typeof map[sid] === "number" ? map[sid] : 0;
  } catch { return 0; }
}

export function writePlayedSeq(sid: string, seq: number): void {
  if (!sid || typeof seq !== "number" || seq <= 0) return;
  try {
    const map = JSON.parse(localStorage.getItem(SUMMARY_PLAYED_KEY) || "{}") as Record<string, number>;
    if ((map[sid] || 0) >= seq) return;
    map[sid] = seq;
    const keys = Object.keys(map);
    if (keys.length > 80) for (const k of keys.slice(0, keys.length - 80)) delete map[k];
    localStorage.setItem(SUMMARY_PLAYED_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

export function currentTurnAnchorId(
  appState: AppState,
  block: ChatBlock | null,
  hiddenRevive: (t: string | undefined) => boolean,
  hasCite: (it: ChatItem | undefined) => boolean,
): string {
  if (block && block.opener) return String(block.opener);
  for (let i = appState.itemsOrder.length - 1; i >= 0; i--) {
    const it = appState.itemsOrder[i];
    if (!it) continue;
    if (it.kind === "user" || it.kind === "wake" || (it.kind === "inbox" && !hiddenRevive(it.text))) {
      if (it.kind === "inbox") {
        while (i > 0 && appState.itemsOrder[i - 1] && appState.itemsOrder[i - 1].kind === "inbox" &&
          !hasCite(appState.itemsOrder[i - 1]) &&
          !hiddenRevive(appState.itemsOrder[i - 1].text)) {
          i -= 1;
        }
        return String(appState.itemsOrder[i].id || appState.itemsOrder[i].ord || "");
      }
      return String(it.id || it.ord || "");
    }
  }
  return "";
}

export function activeSummaryEntries(
  appState: AppState,
  block: ChatBlock,
  hiddenRevive: (t: string | undefined) => boolean,
  hasCite: (it: ChatItem | undefined) => boolean,
): LiveSummaryEntry[] {
  const sum = appState.liveSummary;
  if (!sum || !Array.isArray(sum.entries) || !sum.entries.length) return [];
  const turnId = String(sum.turnId || sum.turn_id || "");
  const anchor = currentTurnAnchorId(appState, block, hiddenRevive, hasCite);
  const openerIds = block.summaryTurn ? block.summaryTurn.openerIds : [];
  const matched = !turnId || !anchor || turnId === anchor || openerIds.includes(turnId);
  if (!matched) return [];
  return sum.entries.filter((e) => e && typeof e.text === "string" && e.text.trim());
}

export function progressRows(progress: ProgressState | null): ProgressRow[] {
  return (progress?.groups || []).flatMap((g, gi) => (Array.isArray(g.steps) ? g.steps : [])
    .map((step) => ({ kind: "progress" as const, id: `p:${gi}:${step.id}`, step })));
}

export function statusGlyph(state: string, fraction: number | null | undefined): string {
  const open = `<svg class="glyph ${state}" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">`;
  if (state === "completed") return `${open}<circle cx="8" cy="8" r="7" class="fill"/><path d="M4.9 8.2l2.1 2.1 4.1-4.5" fill="none" class="mark" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  if (state === "failed") return `${open}<circle cx="8" cy="8" r="7" class="fill"/><path d="M8 4.6v4.2M8 11.3v.1" fill="none" class="mark" stroke-width="1.6" stroke-linecap="round"/></svg>`;
  if (state === "cancelled") return `${open}<circle cx="8" cy="8" r="6.25" fill="none" class="line" stroke-width="1.5"/><path d="M5.3 8h5.4" fill="none" class="line" stroke-width="1.5" stroke-linecap="round"/></svg>`;
  if (state === "working" && fraction !== null && fraction !== undefined) {
    const c = 2 * Math.PI * 5.9;
    return `${open}<circle cx="8" cy="8" r="5.9" fill="none" stroke-width="2.2" class="track"/>` +
      `<circle cx="8" cy="8" r="5.9" fill="none" stroke-width="2.2" stroke-linecap="round" class="arc" stroke-dasharray="${(c * Math.max(0.04, fraction)).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`;
  }
  if (state === "working") {
    return `<span class="glyph working" aria-hidden="true"><span class="spinner sm"></span></span>`;
  }
  return `${open}<circle cx="8" cy="8" r="6.25" fill="none" class="line" stroke-width="1.5"/></svg>`;
}

export function progressRowHtml({ step }: ProgressRow, agentTextHtml: (text: string) => string): string {
  const state = ["working", "completed", "cancelled"].includes(step.status) ? step.status : "pending";
  return `<span class="progress-marks">${statusGlyph(state, null)}</span><span class="progress-title">${agentTextHtml(step.title)}</span>`;
}

export function liveRowSig(it: ChatItem): string {
  const t = (it.tool || {}) as Record<string, unknown>;
  return `${t.status}|${(Array.isArray(t.act) ? t.act : []).join("/")}|${t.detail || ""}|${t.secs || ""}|${t.doing || ""}|${t.done || ""}`;
}

export function metaClock(ts: number | undefined): string {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function phaseRowHtml(item: PhaseEntry): string {
  return `<span class="live-icon">${sym(item.icon, 16)}</span><span class="live-act">${esc(item.act)}</span>` +
    `<span class="live-detail"></span><span class="live-time">${esc(item.secs || "")}</span>`;
}

export function liveRowHtml(
  item: ChatItem,
  done: boolean,
  agentTextHtml: (text: string) => string,
  cloneHtml: (size: number) => string,
): string {
  const t = item.tool || {};
  const waits = t.status === "running" && stepWaits(item);
  const running = !done && t.status === "running" && !waits;
  const [act, detail] = stepParts(item, running);
  let right = `<span class="live-time">${esc(liveSecs(item))}</span>`;
  if (waits) right = `<span class="live-time">${item.ts ? `since ${esc(metaClock(item.ts))}` : ""}</span>`;
  else if (t.status === "failed") right = `<span class="live-state failed">${sym("error", 14)}</span>`;
  else if (t.status === "canceled") right = `<span class="live-state">${sym("block", 14)}</span>`;
  const code = t.name === "run_command" || (Array.isArray(t.act) && /^(Run|Ran|Running) on /.test(t.act[running ? 0 : 1] || ""));
  const icon = running
    ? `<span class="spinner sm"></span>`
    : ((subagentCall(item) && cloneHtml(16)) || toolIconHtml(stepIcon(item), 16));
  return `<span class="live-icon">${icon}</span>` +
    `<span class="live-act">${agentTextHtml(act)}</span>` +
    `<span class="live-detail${code && t.name !== "run_command" ? " mono" : ""}">${agentTextHtml(detail)}</span>${right}`;
}

export function createSendTracker(deps: {
  appState: AppState;
  postToSwift: (msg: Record<string, unknown>) => void;
  setStopping: (on: boolean) => void;
  scheduleChatRender: () => void;
}) {
  const { appState, postToSwift, setStopping, scheduleChatRender } = deps;
  const sendPhasesBy = new Map<string | null, SendPhases>();
  let stopState: StopState | null = null;
  let stopTimer = 0;

  function currentSendPhases(): SendPhases | null {
    const p = sendPhasesBy.get(appState.sessionId);
    return p && !p.done ? p : null;
  }

  function syncStop(): void {
    const st = stopState && stopState.session === appState.sessionId ? stopState : null;
    if (st && !st.done && !st.failed && !appState.working) st.done = Date.now();
    const left = st && !st.done && !st.failed ? STOP_RETRY - (Date.now() - st.at) : 0;
    setStopping(left > 0);
    window.clearTimeout(stopTimer);
    if (left > 0) stopTimer = window.setTimeout(syncStop, left + 50);
  }

  function requestStop(): void {
    if (appState.readOnly || appState.screen !== "chat" || !appState.working) return;
    const cur = stopState && stopState.session === appState.sessionId && !stopState.done ? stopState : null;
    if (cur && !cur.failed && Date.now() - cur.at < STOP_RETRY) return;
    const p = currentSendPhases();
    stopState = {
      session: appState.sessionId,
      at: Date.now(),
      opener: cur ? cur.opener : undefined,
      phases: cur ? cur.phases : p,
      done: 0,
      failed: false,
    };
    postToSwift({ action: "stop", sessionId: appState.sessionId });
    syncStop();
    scheduleChatRender();
  }

  function markStopFailed(): void {
    if (stopState && stopState.session === appState.sessionId && !stopState.done) {
      stopState.failed = true;
      syncStop();
      scheduleChatRender();
    }
  }

  function promoteSession(fromId: string, toId: string | null): void {
    const prevPhases = sendPhasesBy.get(fromId);
    if (prevPhases && !sendPhasesBy.has(toId)) {
      prevPhases.session = toId;
      const histPrefix = `sh~${fromId}~`;
      for (const id of Array.from(prevPhases.before)) {
        if (!id.startsWith("sh~")) prevPhases.before.add(`${histPrefix}${id}`);
      }
      prevPhases.before.add(`${histPrefix}ev:boundary`);
      sendPhasesBy.delete(fromId);
      sendPhasesBy.set(toId, prevPhases);
    }
    if (stopState && stopState.session === fromId) {
      stopState.session = toId;
    }
  }

  function trackSend(items: ChatItem[]): SendPhases | null {
    const now = Date.now();
    const local = items.filter((it) => it.kind === "user" && it.local === "sending" && !it.queued).pop();
    const had = sendPhasesBy.get(appState.sessionId);
    if (local && !(had && had.local === local.id)) {
      sendPhasesBy.set(appState.sessionId, {
        session: appState.sessionId,
        local: local.id,
        key: pendingContentKey(local),
        busy: appState.working,
        before: new Set(items.filter((it) => it.id !== local.id).map((it) => it.id)),
        t0: local.ts ? Math.min(now, local.ts * 1000) : now,
        sent: 0,
        taken: 0,
        first: 0,
        worked: false,
        done: false,
      });
    } else if (!local && appState.working && !had) {
      const last = items[items.length - 1];
      const at = last && last.ts ? Math.min(now, last.ts * 1000) : 0;
      if (last && last.kind === "user" && !last.local && !last.queued && at && (last.live || now - at < 120000)) {
        sendPhasesBy.set(appState.sessionId, {
          session: appState.sessionId,
          local: last.id,
          key: pendingContentKey(last),
          busy: false,
          adopted: true,
          before: new Set(items.filter((it) => it.id !== last.id).map((it) => it.id)),
          t0: at,
          sent: last.live ? at : now,
          taken: last.live ? 0 : now,
          first: 0,
          worked: false,
          done: false,
        });
      }
    }
    const p = sendPhasesBy.get(appState.sessionId);
    if (!p || p.done) return null;
    const isNew = (it: ChatItem) => !p.before.has(it.id) && it.id !== p.local;
    const copies = items.filter((it) => isNew(it) && it.kind === "user" && !it.local && pendingContentKey(it) === p.key);
    const mine = items.find((it) => it.id === p.local);
    const saved = copies.find((it) => !it.live && !it.queued) || (p.adopted && mine && !mine.live ? mine : undefined);
    if (mine && mine.local === "failed") { p.done = true; return null; }
    if (!p.sent && (copies.length || !mine)) p.sent = now;
    const live = copies.find((it) => it.live) || (mine && mine.live ? mine : undefined);
    if (live && !p.taken) p.behind = Boolean(live.behind || live.held);
    for (const c of copies.concat(saved ? [saved] : [])) {
      if (c.starting && !p.starting) { p.starting = c.starting; p.startT0 = now; }
      if (c.startSecs != null) { p.startMs = c.startSecs * 1000; p.startKind = c.startKind || p.starting; }
    }
    if (!p.taken && saved) p.taken = now;
    if (saved && saved.ttft) {
      p.ttft = saved.ttft * 1000;
      if (saved.pendingSecs != null) p.pendingMs = saved.pendingSecs * 1000;
      if (saved.prepSecs != null) p.prepMs = saved.prepSecs * 1000;
    }
    const after = saved ? items.slice(items.indexOf(saved) + 1) : p.busy ? [] : items;
    if (!p.first && after.some((it) => isNew(it) && modelOutput(it))) {
      p.first = now;
      if (!p.taken || p.taken === now) p.blind = true;
    }
    if (p.first && !p.taken) p.taken = p.first;
    if (p.taken && !p.sent) p.sent = p.taken;
    p.copies = copies.map((it) => it.id);
    if (p.taken && appState.working) p.worked = true;
    const answeredAndIdle = !appState.working && Boolean(p.first) && !after.some((it) => isNew(it) && it.live);
    const savedAt = saved && saved.ts ? saved.ts * 1000 : 0;
    const refTs = savedAt && savedAt <= now ? Math.min(p.t0 || savedAt, savedAt) : (p.sent || p.t0 || now);
    const idle = !appState.working && (p.worked || answeredAndIdle || now - refTs > 120000);
    if (idle && (p.taken || (!mine && !copies.length))) {
      p.done = true;
      sendPhasesBy.delete(p.session);
      return null;
    }
    return p;
  }

  return {
    getStopState: () => stopState,
    clearStopState: () => { stopState = null; },
    syncStop,
    requestStop,
    markStopFailed,
    promoteSession,
    trackSend,
  };
}
