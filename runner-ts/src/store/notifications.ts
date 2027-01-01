// Notification, unread state, presence, and APNs dispatch queue through the local Hub.
// Port of runner/runner.py notification state machine.

import { policies } from "../policies";
import { join } from "node:path";
import { buildAlertPayload, buildBackgroundClearPayload } from "../apns";
import { readJson, writeJsonAtomic } from "../env/fsx";
import { shuttingDown } from "../env/lifecycle";
import { log } from "../env/log";
import { STATE } from "../env/paths";
import { cleanNotificationText, folderLabel } from "../plugins/settings";
import * as messaging from "../transcript/messaging";
import { type Session } from "../transcript/session";
import { DONE, type Item } from "../transcript/shape";
import { ValidationError } from "./errors";

export const TURN_DEBOUNCE_FAST = 0.5;
export const TURN_DEBOUNCE_SLOW = 2.0;
export const MAX_NOTIFY_AGE = 300.0;
export const PRESENCE_TTL = 60.0;
export const ACTIVE_REPLY_DELAY = 90.0;

type ReplyStep = [number, number, Item, number];
interface LatestSteps {
  alert: ReplyStep | null;
  quiet: ReplyStep | null;
}

export interface NotifyEntry {
  quiet_step?: number;
  alert_message_id?: string;
  notified_step: number;
  deferred_until?: number;
  deferred_at?: number;
  sort_at: number;
  unread_at: number;
  read_at: number;
  alert_at: number;
  dismissed_at: number;
  cleared_at: number;
}

export interface PushJob {
  kind: "alert" | "clear";
  message_id?: string;
  session_id: string | string[];
  badge?: number | null;
  title?: string;
  subtitle?: string | null;
  body?: string;
  thread_id?: string;
  category?: string;
  interruption_level?: string;
  collapse_id?: string;
  user_info?: Record<string, unknown>;
  extra_session_ids?: string[] | null;
}

export interface NotifyHost {
  now(): number;
  readonly sessions: Map<string, Session>;
  readonly boardNames: Map<string, string>;
  readonly boardNotify: Map<string, boolean>;
  emitList(quiet?: boolean): void;
  recordTelemetry(kind: string, data: Record<string, unknown>): void;
}

export function swarmdPushBody(job: PushJob): Record<string, unknown> {
  if (job.kind === "alert") {
    const payload = buildAlertPayload({
      title: job.title || "",
      body: job.body || "",
      subtitle: job.subtitle,
      threadId: job.thread_id,
      category: job.category,
      interruptionLevel: job.interruption_level ?? "active",
      badge: job.badge,
      userInfo: job.user_info,
    });
    return {
      push_type: "alert",
      message_id: job.message_id,
      priority: "10",
      collapse_id: job.collapse_id,
      payload,
      session: job.session_id,
      badge: job.badge,
    };
  }
  const sid = job.session_id;
  const primary = Array.isArray(sid) ? String(sid[0] || "") : String(sid || "");
  const payload = buildBackgroundClearPayload(sid, job.badge, job.extra_session_ids);
  return {
    push_type: "background",
    priority: "5",
    collapse_id: `clear-${primary}`,
    payload,
    session: primary,
    badge: job.badge,
  };
}

export class NotificationManager {
  readonly statePath: string;
  localPush?: (body: unknown) => Promise<unknown>;
  sessionsMeta: Record<string, NotifyEntry> = {};
  presence = new Map<string, { session: string; expires: number }>();
  archiveReplies = new Map<string, string>();
  // An interim message observed live can be older than MAX_NOTIFY_AGE by
  // turn end. Never infer liveness from a newly loaded transcript alone.
  private liveReply = new WeakMap<Session, string>();
  private pendingNotify = new Map<string, { idx: number; kind: number; due: number; delay: number }>();
  private notifiedRids: string[] = [];
  private notifiedRidSet = new Set<string>();
  private pushQueue: PushJob[] = [];
  private pushDraining = false;

  constructor(private readonly host: NotifyHost, stateDir = STATE) {
    this.statePath = join(stateDir, "notify_state.json");
    this.load();
  }

  load(): void {
    const raw = readJson<{ sessions?: Record<string, Record<string, unknown>> } | null>(this.statePath, null);
    const cleaned: Record<string, NotifyEntry> = {};
    if (raw && typeof raw.sessions === "object" && raw.sessions) {
      for (const [sid, entry] of Object.entries(raw.sessions)) {
        if (!entry || typeof entry !== "object") continue;
        cleaned[sid] = {
          quiet_step: Number(entry.quiet_step) || 0,
          alert_message_id: typeof entry.alert_message_id === "string" ? entry.alert_message_id : undefined,
          notified_step: Math.trunc(Number(entry.notified_step) || 0),
          deferred_until: Number(entry.deferred_until) || 0,
          deferred_at: Number(entry.deferred_at) || undefined,
          sort_at: Number(entry.sort_at) || 0,
          unread_at: Number(entry.unread_at) || 0,
          read_at: Number(entry.read_at) || 0,
          alert_at: Number(entry.alert_at) || 0,
          dismissed_at: Number(entry.dismissed_at) || 0,
          cleared_at: Number(entry.cleared_at) || 0,
        };
      }
    }
    this.sessionsMeta = cleaned;
  }

  save(): void {
    try {
      writeJsonAtomic(this.statePath, { sessions: this.sessionsMeta }, 1);
    } catch (e) {
      log("save notify_state failed", e);
    }
  }

  sessionState(sid: string, defaultSort = 0): NotifyEntry {
    let st = this.sessionsMeta[sid];
    if (!st) {
      const sVal = Number(defaultSort) || 0;
      st = {
        notified_step: 0,
        sort_at: sVal,
        unread_at: 0,
        read_at: sVal,
        alert_at: 0,
        dismissed_at: 0,
        cleared_at: 0,
      };
      this.sessionsMeta[sid] = st;
    }
    return st;
  }

  notifyFields(sid: string, fallbackUpdated = 0): [number, number, number] {
    const st = this.sessionsMeta[sid];
    if (!st) return [Number(fallbackUpdated) || 0, 0, 0];
    return [st.sort_at || Number(fallbackUpdated) || 0, st.unread_at || 0, st.read_at || 0];
  }

  pushesTurns(s: Session | null | undefined): boolean {
    if (!s || s.subagentOf) return false;
    return Boolean(this.host.boardNotify.get(s.id));
  }

  unreadCount(): number {
    let count = 0;
    for (const s of this.host.sessions.values()) {
      if (!this.pushesTurns(s)) continue;
      const st = this.sessionsMeta[s.id];
      if (st && st.unread_at > st.read_at) count++;
    }
    return count;
  }

  prunePresence(nowT = this.host.now()): void {
    for (const [did, p] of [...this.presence.entries()]) {
      if (p.expires <= nowT) this.presence.delete(did);
    }
  }

  hasActiveViewer(sid: string, nowT = this.host.now()): boolean {
    this.prunePresence(nowT);
    for (const p of this.presence.values()) if (p.session === sid) return true;
    return false;
  }

  updatePresence(deviceId: unknown, activeSession: unknown, active: boolean): { ok: true; ttl: number } {
    if (typeof deviceId !== "string" || !deviceId.trim()) throw new ValidationError("device_id is required");
    const did = deviceId.trim().slice(0, 128);
    const sess = typeof activeSession === "string" ? activeSession.trim() : "";
    const t = this.host.now();
    this.prunePresence(t);
    if (active) this.presence.set(did, { session: sess, expires: t + PRESENCE_TTL });
    else this.presence.delete(did);
    return { ok: true, ttl: PRESENCE_TTL };
  }

  dispatchApns(jobs: PushJob[]): void {
    if (shuttingDown() || !jobs.length || !this.localPush) return;
    for (const job of jobs) {
      if (this.pushQueue.length >= 1000) {
        log("push queue full, dropping", job.kind);
        continue;
      }
      this.pushQueue.push(job);
    }
    if (!this.pushDraining) void this.drainPushes(this.localPush);
  }

  private async drainPushes(push: (body: unknown) => Promise<unknown>): Promise<void> {
    if (this.pushDraining) return;
    this.pushDraining = true;
    try {
      while (this.pushQueue.length && !shuttingDown()) {
        const job = this.pushQueue.shift()!;
        const body = swarmdPushBody(job);
        try {
          const answer = await push(body) as Record<string, unknown>;
          log("push via swarmd", body.push_type, body.collapse_id || "", `sent ${answer.sent} of ${answer.devices}`);
          this.host.recordTelemetry("push_swarmd", { session: body.session, push_type: body.push_type, sent: answer.sent });
        } catch (e) {
          log("push via swarmd failed:", String(e).slice(0, 200));
          this.host.recordTelemetry("push_swarmd_error", { session: body.session, reason: String(e).slice(0, 200) });
        }
      }
    } finally {
      this.pushDraining = false;
    }
  }

  private recentClearedIds(excludeIds: string[], nowT: number, window = 86400, limit = 16): string[] {
    const excluded = new Set(excludeIds);
    const recent: Array<[number, string]> = [];
    for (const [sid, st] of Object.entries(this.sessionsMeta)) {
      if (excluded.has(sid)) continue;
      if (st.cleared_at <= 0 || nowT - st.cleared_at > window) continue;
      if (st.alert_at > st.cleared_at) continue;
      recent.push([st.cleared_at, sid]);
    }
    recent.sort((a, b) => b[0] - a[0]);
    return recent.slice(0, limit).map(([, sid]) => sid);
  }

  markRead(s: Session, _deviceId?: string | null, sendClear = true) {
    const st = this.sessionState(s.id, s.updated);
    const t = this.host.now();
    const wasUnread = st.unread_at > st.read_at;
    this.consumePending(s, st);
    const hadPendingAlert = st.alert_at > st.cleared_at;
    st.read_at = Math.max(st.read_at, st.unread_at, st.sort_at, t);
    const deferred = st.deferred_until;
    delete st.deferred_until;
    const shouldClear = sendClear && (hadPendingAlert || (wasUnread && !deferred && this.pushesTurns(s)));
    if (shouldClear) st.cleared_at = Math.max(st.cleared_at, st.alert_at, t);
    this.save();
    s.dirty = true;
    s.flush(false);
    this.host.emitList();
    const badge = this.unreadCount();
    const dispatches: PushJob[] = [];
    if (shouldClear) {
      const extra = this.recentClearedIds([s.id], t);
      dispatches.push({ kind: "clear", session_id: s.id, badge, extra_session_ids: extra.length ? extra : null });
    }
    this.dispatchApns(dispatches);
    return { ok: true, session_id: s.id, read_at: st.read_at, unread_count: badge, cleared: dispatches.length > 0 };
  }

  dismissNotifications(s: Session, _deviceId?: string | null) {
    const st = this.sessionState(s.id, s.updated);
    const t = this.host.now();
    const hadPendingAlert = st.alert_at > st.cleared_at;
    const wasUndismissedUnread = st.alert_at === 0 && st.unread_at > Math.max(st.read_at, st.dismissed_at);
    const deferred = st.deferred_until;
    delete st.deferred_until;
    const shouldClear = hadPendingAlert || (wasUndismissedUnread && !deferred && this.pushesTurns(s));
    st.dismissed_at = Math.max(st.dismissed_at, st.alert_at, st.unread_at, t);
    if (shouldClear) st.cleared_at = Math.max(st.cleared_at, st.alert_at, t);
    this.save();
    const badge = this.unreadCount();
    const dispatches: PushJob[] = [];
    if (shouldClear) {
      const extra = this.recentClearedIds([s.id], t);
      dispatches.push({ kind: "clear", session_id: s.id, badge, extra_session_ids: extra.length ? extra : null });
    }
    this.dispatchApns(dispatches);
    return { ok: true, session_id: s.id, dismissed_at: st.dismissed_at, unread_count: badge, cleared: dispatches.length > 0 };
  }

  syncState() {
    const activeAlerts: string[] = [];
    const cleared = new Set<string>();
    for (const [sid, st] of Object.entries(this.sessionsMeta)) {
      const handledAt = Math.max(st.read_at, st.dismissed_at, st.cleared_at);
      const closing = st.alert_message_id && st.alert_message_id === this.archiveReplies.get(sid);
      if (!closing && !this.pushesTurns(this.host.sessions.get(sid))) {
        if (st.alert_at > 0 || handledAt > 0 || st.unread_at > 0) cleared.add(sid);
        continue;
      }
      if (st.alert_at > 0) {
        if (st.alert_at > handledAt) activeAlerts.push(sid);
        else cleared.add(sid);
      } else if (handledAt > 0 && handledAt >= st.unread_at) {
        cleared.add(sid);
      }
    }
    return { active_alerts: activeAlerts.sort(), cleared: [...cleared].sort(), unread_count: this.unreadCount() };
  }

  private stepEventTs(s: Session, idx: number, item: Item): number {
    const ts = s.stepTimes.get(idx) || (typeof item.ts === "number" ? item.ts : 0) || 0;
    return ts > 0 ? ts : s.updated || 0;
  }

  private latestStepCache = new WeakMap<
    Session,
    {
      stepsMeta: unknown;
      items: Item[];
      compactKey: string;
      retriedKey: string;
      commentaryKey: string;
      updated: number;
      val: LatestSteps;
    }
  >();

  private latestSteps(s: Session): LatestSteps {
    const meta = s.stepsMeta();
    const compactKey = s.compactSteps.size ? [...s.compactSteps].join(",") : "";
    const retriedKey = s.retriedSteps.size ? [...s.retriedSteps].join(",") : "";
    const commentaryKey = s.commentaryKey();
    const cached = this.latestStepCache.get(s);
    if (
      cached &&
      cached.stepsMeta === meta &&
      cached.items === s.dbItems &&
      cached.compactKey === compactKey &&
      cached.retriedKey === retriedKey &&
      cached.commentaryKey === commentaryKey &&
      cached.updated === s.updated
    ) {
      return cached.val;
    }
    const folded = s.commentary();
    const [silentBase, descIdx] = meta;
    const silent = s.compactSteps.size ? new Set([...silentBase, ...s.compactSteps]) : silentBase;
    const val: LatestSteps = { alert: null, quiet: null };
    outer: for (const idx of descIdx) {
      const step = s.steps.get(idx)!;
      if (step.kind === 132 && DONE.has(step.status) && !silent.has(idx)) {
        for (let i = step.items.length - 1; i >= 0; i--) {
          const it = step.items[i];
          if (messaging.isUserMessageItem(it)) {
            if (!messaging.userMessageNotify(it)) {
              val.quiet ??= [idx, 132, it, this.stepEventTs(s, idx, it)];
              continue;
            }
            val.alert = [idx, 132, it, this.stepEventTs(s, idx, it)];
            break outer;
          }
        }
      } else if (step.kind === 15 && DONE.has(step.status) && !silent.has(idx)) {
        for (let i = step.items.length - 1; i >= 0; i--) {
          const it = step.items[i];
          if (it.kind === "agent" && !folded.has(it.id) && String(it.text || "").trim()) {
            val.alert = [idx, 15, it, this.stepEventTs(s, idx, it)];
            break outer;
          }
        }
      } else if (step.kind === 17 && DONE.has(step.status) && !s.retriedSteps.has(idx)) {
        for (let i = step.items.length - 1; i >= 0; i--) {
          if (step.items[i].kind === "error") {
            val.alert = [idx, 17, step.items[i], this.stepEventTs(s, idx, step.items[i])];
            break outer;
          }
        }
      }
    }
    this.latestStepCache.set(s, {
      stepsMeta: meta,
      items: s.dbItems,
      compactKey,
      retriedKey,
      commentaryKey,
      updated: s.updated,
      val,
    });
    return val;
  }

  private backfillSortAt(s: Session): number {
    const [silentBase, descIdx] = s.stepsMeta();
    const silent = s.compactSteps.size ? new Set([...silentBase, ...s.compactSteps]) : silentBase;
    const folded = s.commentary();
    for (const idx of descIdx) {
      const step = s.steps.get(idx)!;
      if (step.kind === 14) {
        const it = step.items.find((i) => i.kind === "user");
        if (it) { const ts = this.stepEventTs(s, idx, it); if (ts > 0) return ts; }
      } else if (step.kind === 15 && DONE.has(step.status) && !silent.has(idx)) {
        const it = [...step.items].reverse().find((i) => i.kind === "agent" && !folded.has(i.id) && String(i.text || "").trim());
        if (it) { const ts = this.stepEventTs(s, idx, it); if (ts > 0) return ts; }
      } else if (step.kind === 132) {
        const it = step.items.find(
          (i) =>
            (i.kind === "tool" && i.tool?.name === "ask_question") ||
            (DONE.has(step.status) && !silent.has(idx) && messaging.isUserMessageItem(i)),
        );
        if (it) { const ts = this.stepEventTs(s, idx, it); if (ts > 0) return ts; }
      } else if (step.kind === 17 && DONE.has(step.status) && !s.retriedSteps.has(idx)) {
        const it = step.items.find((i) => i.kind === "error");
        if (it) { const ts = this.stepEventTs(s, idx, it); if (ts > 0) return ts; }
      }
    }
    return s.updated || 0;
  }

  // A read during a long turn or debounce must not be undone at turn end.
  private consumePending(s: Session, st: NotifyEntry): void {
    // GET can load the transcript before the first notification poll.
    const { alert, quiet } = this.latestSteps(s);
    st.notified_step = Math.max(st.notified_step, this.pendingNotify.get(s.id)?.idx ?? 0, alert?.[0] ?? 0);
    if (quiet) st.quiet_step = Math.max(st.quiet_step ?? 0, quiet[0]);
    this.liveReply.delete(s);
    this.pendingNotify.delete(s.id);
  }

  private replyKey([idx, , item, ts]: ReplyStep): string {
    return item.tool?.msg?.head_id || `${idx}:${ts}`;
  }

  markUserActivity(s: Session, ts = this.host.now()): void {
    const st = this.sessionState(s.id, ts);
    st.sort_at = Math.max(st.sort_at, ts);
    st.read_at = Math.max(st.read_at, st.unread_at, st.sort_at);
    this.consumePending(s, st);
    delete st.deferred_until;
    s.dirty = true;
    this.save();
  }

  private sender(s: Session): Record<string, unknown> {
    let agent: string | null = null;
    for (const [n, sid] of this.host.boardNames) if (sid === s.id) { agent = n; break; }
    const out: Record<string, unknown> = { id: s.id, name: s.title, key: agent || s.id, member: Boolean(agent) };
    if (s.mine.shape) out.shape = s.mine.shape;
    if (s.mine.color) out.color = s.mine.color;
    return out;
  }

  prepareQuestionNotify(s: Session, question: Item, rid: string): PushJob | null {
    if (this.notifiedRidSet.has(rid)) return null;
    this.notifiedRidSet.add(rid);
    if (this.notifiedRids.length >= 500) {
      const old = this.notifiedRids.shift()!;
      this.notifiedRidSet.delete(old);
    }
    this.notifiedRids.push(rid);
    if (!this.pushesTurns(s)) return null;

    const t = this.host.now();
    const st = this.sessionState(s.id, s.updated);
    st.sort_at = Math.max(st.sort_at, t);
    s.dirty = true;
    delete st.deferred_until;

    if (this.hasActiveViewer(s.id, t)) {
      st.read_at = Math.max(st.read_at, st.unread_at, st.sort_at);
      this.save();
      this.host.recordTelemetry("notify_suppressed", { session: s.id, reason: "presence", request_id: rid });
      return null;
    }
    st.unread_at = Math.max(st.unread_at, st.sort_at);
    delete st.alert_message_id;
    st.alert_at = Math.max(st.alert_at, t);
    this.save();

    const qs = Array.isArray(question.questions) ? question.questions : [];
    let rawQ = "";
    if (qs.length && qs[0] && typeof qs[0] === "object") {
      rawQ = String(qs[0].title || "").trim();
      if (qs.length > 1 && rawQ) rawQ = `${rawQ} (+${qs.length - 1} more)`;
    }
    if (!rawQ) rawQ = String(question.title || "").trim();
    const body = !rawQ || rawQ === "需要你的回答" || rawQ === "Response needed" ? "Waiting for your response" : cleanNotificationText(rawQ) || "Waiting for your response";

    return {
      kind: "alert",
      title: s.title,
      subtitle: "Needs your answer",
      body,
      thread_id: s.id,
      category: "SWARM_QUESTION",
      ...(policies.timeSensitiveQuestions ? { interruption_level: "time-sensitive" } : {}),
      collapse_id: `q-${s.id}`,
      badge: this.unreadCount(),
      user_info: { kind: "question", session_id: s.id, request_id: rid, sender: this.sender(s) },
      session_id: s.id,
    };
  }

  private turnAlert(s: Session, stepKind: number, item: Item): PushJob {
    let body: string;
    let subtitle: string | null;
    let notifKind: string;
    let needsInput = false;
    if (stepKind === 17) {
      const rawErr = String(item.text || "").trim();
      body = !rawErr || rawErr === "出错" || rawErr === "Error" ? "The run stopped with an error." : cleanNotificationText(rawErr) || "The run stopped with an error.";
      subtitle = "Run failed";
      notifKind = "error";
    } else if (stepKind === 132) {
      body = cleanNotificationText(messaging.userMessageText(item)) || "Finished";
      const msg = item.tool?.msg;
      const options = msg?.card_design?.options;
      const draft = msg?.widget?.type === "draft" ? msg.widget : null;
      const decision = Array.isArray(options) && options.length > 0;
      needsInput = decision || !!draft;
      subtitle = draft ? "Draft ready" : decision ? "Needs your decision" : folderLabel(s.effectiveCwd);
      // Show the author-provided preview, never the editable draft body.
      if (draft) body = cleanNotificationText(`${draft.recipient}: ${body}`);
      notifKind = "turn";
    } else {
      body = cleanNotificationText(String(item.text || "")) || "Finished";
      subtitle = folderLabel(s.effectiveCwd);
      notifKind = "turn";
    }
    return {
      kind: "alert",
      title: s.title,
      subtitle,
      body,
      thread_id: s.id,
      category: needsInput ? "SWARM_QUESTION" : "SWARM_REPLY",
      message_id: stepKind === 132 ? item.tool?.msg?.head_id : undefined,
      interruption_level: needsInput && policies.timeSensitiveQuestions ? "time-sensitive" : "active",
      collapse_id: `turn-${s.id}`,
      badge: null,
      user_info: { kind: notifKind, session_id: s.id, step_id: item.id, sender: this.sender(s) },
      session_id: s.id,
    };
  }

  nextWaitMs(): number | null {
    if (!this.pendingNotify.size) return null;
    const nowMono = performance.now() / 1000;
    let min = Infinity;
    for (const p of this.pendingNotify.values()) min = Math.min(min, p.due - nowMono);
    return Math.max(0, min * 1000);
  }

  clearPending(sid: string): void {
    this.pendingNotify.delete(sid);
  }

  process(boot = false, nowMono = performance.now() / 1000): [PushJob[], boolean] {
    const wall = this.host.now();
    const dispatches: PushJob[] = [];
    let stateDirty = false;
    let listChanged = false;

    for (const s of this.host.sessions.values()) {
      if (s.prevTurn && !s.turn) s.turnDroppedAt = nowMono;
      s.prevTurn = Boolean(s.turn);
      const maxUserStep = s.stepsMeta()[2];

      if (!(s.id in this.sessionsMeta)) {
        if (!(boot || s.steps.size || s.updated > 0 || s.pending.length)) continue;
        const backfill = this.backfillSortAt(s);
        if (boot) {
          const { alert: latest, quiet } = this.latestSteps(s);
          this.sessionsMeta[s.id] = {
            quiet_step: quiet?.[0],
            notified_step: latest ? latest[0] : 0,
            sort_at: backfill,
            unread_at: 0,
            read_at: backfill,
            alert_at: 0,
            dismissed_at: 0,
            cleared_at: 0,
          };
          s.seenUserStep = maxUserStep;
          stateDirty = true;
          continue;
        }
        const initTs = backfill || wall;
        this.sessionsMeta[s.id] = {
          notified_step: 0,
          sort_at: initTs,
          unread_at: 0,
          read_at: initTs,
          alert_at: 0,
          dismissed_at: 0,
          cleared_at: 0,
        };
        s.seenUserStep = maxUserStep;
        stateDirty = true;
        s.dirty = true;
        listChanged = true;
      }

      const st = this.sessionsMeta[s.id];
      if (maxUserStep > s.seenUserStep) {
        s.seenUserStep = maxUserStep;
        if (!boot) {
          st.sort_at = Math.max(st.sort_at, wall);
          st.read_at = Math.max(st.read_at, st.unread_at, st.sort_at);
          this.pendingNotify.delete(s.id);
          delete st.deferred_until;
          stateDirty = true;
          s.dirty = true;
          listChanged = true;
        }
      }

      if (!(s.source === "cli" || s.source === "claude" || s.source === "codex") || s.subagentOf) {
        if (this.pendingNotify.size) this.pendingNotify.delete(s.id);
        if (st.deferred_until) { delete st.deferred_until; stateDirty = true; }
        continue;
      }

      const { alert: latest, quiet } = this.latestSteps(s);
      // A quiet reply advances the preview and unread cursor independently.
      // It must neither supply alert text nor cancel a previous deferred reply.
      if (quiet && quiet[0] > (st.quiet_step ?? 0) && quiet[0] > st.notified_step) {
        st.quiet_step = quiet[0];
        stateDirty = true;
        if (!boot && quiet[0] > maxUserStep && (!quiet[3] || wall - quiet[3] <= MAX_NOTIFY_AGE)) {
          st.sort_at = Math.max(st.sort_at, wall);
          if (this.hasActiveViewer(s.id, wall)) {
            st.read_at = Math.max(st.read_at, st.unread_at, st.sort_at);
          } else {
            // A user step and its reply can arrive in the same poll.
            st.unread_at = Math.max(st.unread_at, st.sort_at, st.read_at + 0.001);
          }
          listChanged = s.dirty = true;
        }
      }

      const archiveId = this.archiveReplies.get(s.id);
      const notifiable = this.pushesTurns(s) || Boolean(archiveId && latest?.[1] === 132 && latest[2].tool?.msg?.head_id === archiveId);
      if (!notifiable && st.deferred_until) {
        delete st.deferred_until;
        stateDirty = true;
      }

      const deadline = notifiable ? st.deferred_until : undefined;
      if (deadline) {
        if (this.hasActiveViewer(s.id, wall)) {
          delete st.deferred_until;
          st.read_at = Math.max(st.read_at, st.unread_at, wall);
          stateDirty = listChanged = s.dirty = true;
        } else if (!this.presence.size || wall >= deadline) {
          if (latest && latest[0] === st.notified_step) {
            delete st.deferred_until;
            stateDirty = true;
            const [, kind, item] = latest;
            // The reply passed the age check when scheduled. Bound replay by
            // the original schedule, independent of later quiet messages.
            if ((kind === 15 || kind === 132) && st.unread_at > Math.max(st.read_at, st.dismissed_at)
                && wall - (st.deferred_at ?? deadline - ACTIVE_REPLY_DELAY) <= MAX_NOTIFY_AGE) {
              const job = this.turnAlert(s, kind, item);
              st.alert_at = wall;
              st.alert_message_id = job.message_id;
              dispatches.push(job);
            }
          }
        }
      }

      if (!latest || latest[0] <= st.notified_step) {
        this.pendingNotify.delete(s.id);
        continue;
      }

      const [idx, stepKind, item, eventTs] = latest;
      const stale = eventTs > 0 && wall - eventTs > MAX_NOTIFY_AGE;
      // Consume a visible interim reply while the viewer is still here.
      if (stepKind === 132 && this.hasActiveViewer(s.id, wall)) {
        this.consumePending(s, st);
        delete st.deferred_until;
        st.sort_at = Math.max(st.sort_at, wall);
        st.read_at = Math.max(st.read_at, st.unread_at, st.sort_at);
        stateDirty = listChanged = s.dirty = true;
        this.host.recordTelemetry("notify_suppressed", { session: s.id, reason: "presence", step: idx });
        continue;
      }
      // A new background turn can start inside the previous debounce.
      // Finish that debounce instead of discarding the previous reply.
      const pend = this.pendingNotify.get(s.id);
      if (s.busy && pend?.idx !== idx) {
        if (pend) this.pendingNotify.delete(s.id);
        if (!boot && stepKind === 132 && !stale) this.liveReply.set(s, this.replyKey(latest));
        continue;
      }
      if (idx < maxUserStep || (stale && this.liveReply.get(s) !== this.replyKey(latest) && pend?.idx !== idx)) {
        st.notified_step = idx;
        delete st.deferred_until;
        if (eventTs > st.sort_at) st.sort_at = eventTs;
        this.pendingNotify.delete(s.id);
        stateDirty = true;
        s.dirty = true;
        listChanged = true;
        continue;
      }

      const turnJustDropped = Boolean(s.turnDroppedAt && nowMono - s.turnDroppedAt < 10);
      const delay = turnJustDropped ? TURN_DEBOUNCE_FAST : TURN_DEBOUNCE_SLOW;
      if (!pend || pend.idx !== idx) {
        this.pendingNotify.set(s.id, { idx, kind: stepKind, due: nowMono + delay, delay });
        continue;
      }
      if (delay < pend.delay) {
        pend.delay = delay;
        pend.due = Math.min(pend.due, nowMono + delay);
      }
      if (nowMono < pend.due) continue;

      this.pendingNotify.delete(s.id);
      s.turnDroppedAt = 0;
      this.liveReply.delete(s);
      st.notified_step = idx;
      st.sort_at = Math.max(st.sort_at, wall);
      stateDirty = true;
      s.dirty = true;
      listChanged = true;

      if (this.hasActiveViewer(s.id, wall)) {
        delete st.deferred_until;
        st.read_at = Math.max(st.read_at, st.unread_at, st.sort_at);
        this.host.recordTelemetry("notify_suppressed", { session: s.id, reason: "presence", step: idx });
        continue;
      }
      st.unread_at = Math.max(st.unread_at, st.sort_at, st.read_at + 0.001);
      if (!notifiable) {
        delete st.deferred_until;
        continue;
      }
      // A newer reply can supersede a deferred one during a long turn.
      // Once the grace period has elapsed, deliver the fresh reply now.
      const grace = policies.notificationDelaySeconds;
      if ((stepKind === 15 || stepKind === 132) && this.presence.size && grace > 0 && (!deadline || deadline > wall)) {
        if (!st.deferred_until) {
          st.deferred_at = wall;
          st.deferred_until = wall + grace;
        }
        continue;
      }
      delete st.deferred_until;
      const job = this.turnAlert(s, stepKind, item);
      st.alert_at = Math.max(st.alert_at, wall);
      st.alert_message_id = job.message_id;
      dispatches.push(job);
    }

    if (stateDirty) this.save();
    if (dispatches.length) {
      const badge = this.unreadCount();
      for (const job of dispatches) job.badge = badge;
    }
    return [dispatches, listChanged];
  }
}
