// Unified Fixed-Height Editorial Paper Capsule (.live-area) & collapsible Liquid Glass progress
// overlay controller. Preserves CSS shimmer continuity across WAAPI box morphs.
import { esc, sym, toolIconHtml, type AgentHelpers } from "./agents";
import { hasCite, hiddenRevive } from "./blocks";
import { capsulePhasePhrase, capsulePhrase, capsuleSummaryPhrase } from "./capsule";
import { isPendingLook, L as LBase, stepIcon, stepWaits, subagentCall } from "./format";
import { motionMs } from "./motion";
import {
  activeSummaryEntries, LIVE_ROWS, liveRowHtml, liveRowSig, liveRunning,
  phaseEntries, phaseLimit, phaseRowHtml, phaseSpan, progressRowHtml,
  readPlayedSeq, thoughtLines, waitPhaseEntry, writePlayedSeq,
} from "./phases";
import type {
  AppState, BlockEntry, ChatBlock, ChatItem, LiveSummaryEntry, PhaseEntry,
  ProgressRow, SendPhases, ThoughtLineEntry,
} from "./types";

const AFTER_TEXT_MS = 3000;

type LiveEntry = ChatItem | PhaseEntry | ThoughtLineEntry | ProgressRow;

interface LiveState {
  el: HTMLElement;
  phases: SendPhases | null;
  opener: string;
  rows: Map<string, HTMLElement>;
  block: ChatBlock | null;
  seen: Set<string>;
  items: Map<string, LiveEntry>;
  order: string[];
  last: number;
  lastKind: string;
  timer: number;
  clock: number;
  clockPeriod?: number;
  summaryTimer: number;
  summaryPlaying: LiveSummaryEntry | null;
  summaryQueue: LiveSummaryEntry[];
  summarySession: string;
  capsuleKey: string;
  expanded: boolean;
  after?: string;
  afterAt?: number;
  afterTimer?: number;
  rawSteps?: ChatItem[];
  progress?: ProgressRow[];
  rest?: boolean;
  restingCard?: boolean;
  idleStepRows?: LiveEntry[];
  idleStepFrom?: string;
  waiting?: boolean;
  waitStart?: number;
  waitFrom?: string;
  waitTimedOut?: boolean;
  done?: boolean;
  primed?: boolean;
}

export interface LiveAreaDeps {
  appState: AppState;
  agents: AgentHelpers;
  reduceMotion: MediaQueryList;
  blockNodes: Map<string, BlockEntry>;
  isHostHidden: () => boolean;
  postToSwift: (msg: Record<string, unknown>) => void;
  setComposerProgress: (steps: ProgressRow[] | null | undefined, expanded: boolean, hasProgress?: boolean) => void;
  isStickToBottom: () => boolean;
  holdFloor: (now: number) => boolean;
  animateBoxFrom: (el: HTMLElement, beforeRect: DOMRect | { width: number; height: number }, beforeRadius: string, opts?: Record<string, unknown>) => Animation | null;
  syncAnimStart: (anim: Animation | null | undefined) => void;
}

export function createLiveArea(deps: LiveAreaDeps) {
  const { appState, agents, reduceMotion, blockNodes, postToSwift } = deps;
  const L = (en: string, zh: string) => LBase(appState.lang, en, zh);
  const connText = () => L("Cannot reach model service", "连不上模型服务");
  const isHiddenRevive = (t: string | undefined) => hiddenRevive(appState, t);
  const onRetryLoad = () => postToSwift({ action: "retryLoad" });

  const states = new WeakMap<HTMLElement, LiveState>();
  const tracked = new Set<LiveState>();

  function stopClock(st: LiveState | undefined): void {
    if (st && st.clock) {
      window.clearInterval(st.clock);
      st.clock = 0;
    }
  }

  function activeTool(st: LiveState) {
    const step = st.rawSteps?.at(-1);
    return step?.kind === "tool" && step.ts > 0 && liveRunning(step) ? step : undefined;
  }

  function waitingLong(phase?: PhaseEntry) {
    return phase?.id === "ph:ttft" && phase.running && phase.since && Date.now() - phase.since >= 45000;
  }

  function updateDetail(st: LiveState, phase?: PhaseEntry) {
    const suffix = st.el.querySelector<HTMLElement>(".live-elapsed");
    if (!suffix) return;
    const tool = activeTool(st);
    const start = tool ? tool.ts * 1000 : !st.rawSteps?.length && phase?.running ? phase.since : 0;
    const elapsed = start ? Date.now() - start : 0;
    const notice = st.summaryPlaying?.text || "";
    let detail = "";
    if (!st.done && !st.rest) {
      if (notice && /rate[\s-]?limit|\b429\b|throttl|限流/i.test(notice)) detail = L("Rate limit", "限流");
      else if (!notice && elapsed >= 20000) {
        // A queued prompt is waiting behind a step. It is not a running tool.
        if (phase?.id === "ph:behind" && !tool) detail = L("Queued", "排队中");
        else if (tool || phase?.id === "ph:ttft") detail = phaseSpan(elapsed);
      }
    }
    if (detail !== suffix.textContent) suffix.textContent = detail;
  }

  function needsClock(st: LiveState | undefined): boolean {
    if (!st || !st.el.isConnected || st.done || st.rest || st.restingCard || deps.isHostHidden() || document.hidden) return false;
    if (activeTool(st)) return true;
    if (st.phases) return phaseEntries(appState, st.phases, Date.now(), onRetryLoad).some((it) => it.running);
    return Boolean(st.waiting && st.waitStart && !st.waitTimedOut);
  }

  function syncClock(st: LiveState | undefined): void {
    if (!st) return;
    if (!st.el.isConnected) {
      stopClock(st);
      tracked.delete(st);
      return;
    }
    if (needsClock(st)) {
      tracked.add(st);
      const period = activeTool(st) ? 1000 : 100;
      if (st.clockPeriod !== period) stopClock(st);
      st.clockPeriod = period;
      if (!st.clock) st.clock = window.setInterval(() => tick(st), period);
    } else {
      stopClock(st);
      if ((!st.phases && !st.waiting && !activeTool(st)) || st.done) tracked.delete(st);
    }
  }

  function setHidden(hidden: boolean): void {
    for (const st of Array.from(tracked)) {
      if (!st.el.isConnected) {
        stopClock(st);
        tracked.delete(st);
        continue;
      }
      if (hidden || document.hidden) {
        stopClock(st);
      } else {
        tick(st);
        syncClock(st);
      }
    }
  }

  function cleanup(el: HTMLElement): void {
    const st = states.get(el);
    if (st) {
      stopClock(st);
      window.clearTimeout(st.afterTimer);
      window.clearTimeout(st.timer);
      window.clearTimeout(st.summaryTimer);
      tracked.delete(st);
      states.delete(el);
    }
    deps.setComposerProgress(null, false);
  }

  function dismissCard(): void {
    const el = blockNodes.get("live")?.el;
    if (el && states.get(el)?.expanded) toggleCard(el);
  }

  function toggleCard(el: HTMLElement | undefined = blockNodes.get("live")?.el): void {
    if (!el) return;
    const st = states.get(el);
    if (!st) return;
    const motion = !reduceMotion.matches && !document.hidden;
    st.expanded = !st.expanded;
    render(st, motion);
  }

  function tick(st: LiveState): void {
    if (!st.el.isConnected) { stopClock(st); tracked.delete(st); return; }
    if ((!st.phases && !st.waiting && !activeTool(st)) || st.done || st.rest || st.restingCard || deps.isHostHidden() || document.hidden) {
      stopClock(st);
      return;
    }
    const now = Date.now();
    const waitObj = { waitStart: st.waitStart || 0, waitTimedOut: Boolean(st.waitTimedOut) };
    const list = st.phases
      ? phaseEntries(appState, st.phases, now, onRetryLoad)
      : st.waitStart ? [waitPhaseEntry(appState, waitObj, now, onRetryLoad)] : [];
    st.waitTimedOut = waitObj.waitTimedOut;
    let anyRunning = false;
    let runningSecs = "";
    for (const it of list) {
      const shown = st.items.get(it.id) as PhaseEntry | undefined;
      if ((it.error || it.quiet) && shown && !shown.error && !shown.quiet) {
        if (st.block) update(st.el, st.block);
        return;
      }
      if (it.running) {
        anyRunning = true;
        runningSecs = it.secs || "";
      }
    }
    const cap = st.el.querySelector<HTMLElement>(".live-capsule-body");
    if (cap && runningSecs) cap.dataset.elapsed = runningSecs;
    const latest = list.at(-1);
    if (waitingLong(latest) && !st.rawSteps?.length && !st.summaryPlaying) renderCapsule(st, list, undefined);
    else updateDetail(st, latest);
    if (!anyRunning && !activeTool(st)) {
      stopClock(st);
      tracked.delete(st);
    }
  }

  function setCapsuleContent(slot: HTMLElement, iconHtml: string, textHtml: string): void {
    let icoEl = slot.querySelector<HTMLElement>(":scope > .live-capsule-ico");
    let textEl = slot.querySelector<HTMLElement>(":scope > .live-capsule-text");
    if (!icoEl || !textEl) {
      slot.replaceChildren();
      icoEl = document.createElement("span");
      icoEl.className = "live-capsule-ico";
      icoEl.setAttribute("aria-hidden", "true");
      textEl = document.createElement("span");
      textEl.className = "live-capsule-text";
      slot.append(icoEl, textEl);
    }
    if (iconHtml) {
      icoEl.hidden = false;
      if (icoEl.dataset.iconHtml !== iconHtml) {
        icoEl.innerHTML = iconHtml;
        icoEl.dataset.iconHtml = iconHtml;
      }
    } else {
      icoEl.hidden = true;
      if (icoEl.dataset.iconHtml) {
        icoEl.replaceChildren();
        icoEl.dataset.iconHtml = "";
      }
    }
    if (textEl.dataset.textHtml !== textHtml) {
      textEl.innerHTML = textHtml;
      textEl.dataset.textHtml = textHtml;
    }
  }

  function capsuleTextHtml(text: string): string {
    // Keep the status capsule avatar-free: resolve known @agent mentions to their display label
    // in plain text instead of rendering inline mini avatar chips.
    return esc(String(text || "").replace(/(^|[\s(])@([A-Za-z0-9][A-Za-z0-9_-]*)/g, (full, lead: string, id: string) => {
      const ref = agents.agentRef(id, false);
      return ref?.known ? `${lead}${ref.label}` : full;
    }));
  }

  function renderCapsule(st: LiveState, all: LiveEntry[], terminal: PhaseEntry | undefined): void {
    const slot = st.el.querySelector<HTMLElement>(".live-capsule-body");
    if (!slot) return;
    let iconHtml = "";
    let text = L("Working", "处理中");
    let isErr = false;
    let isQuiet = false;
    let isRunning = true;
    let elapsed = "";
    if (terminal) {
      iconHtml = sym(terminal.icon || "error", 15);
      text = capsulePhasePhrase(terminal, appState.lang) + (terminal.id === "ph:error" && terminal.secs ? ` ${terminal.secs}` : "");
      isErr = Boolean(terminal.error);
      isQuiet = Boolean(terminal.quiet);
      isRunning = terminal.id === "ph:stop" ? Boolean(terminal.running) : false;
      elapsed = terminal.secs || "";
    } else if (st.summaryPlaying) {
      iconHtml = sym("info", 15);
      text = capsuleSummaryPhrase(st.summaryPlaying.text, appState.lang);
    } else {
      const rawSteps = st.rawSteps || [];
      const latest = rawSteps.length ? rawSteps[rawSteps.length - 1] : null;
      if (latest && latest.kind === "tool") {
        const t = latest.tool || {};
        const running = t.status === "running" && !stepWaits(latest);
        iconHtml = (subagentCall(latest) && agents.cloneHtml(15)) || toolIconHtml(stepIcon(latest), 15);
        text = capsulePhrase(latest, running, appState.lang);
      } else if (latest && latest.kind === "thought") {
        iconHtml = sym("lightbulb", 15);
        text = capsulePhrase(latest, true, appState.lang);
      } else {
        const ph = all[all.length - 1] as PhaseEntry | undefined;
        iconHtml = sym((ph && ph.icon) || "more_horiz", 15);
        text = waitingLong(ph) ? L("Still working…", "仍在处理…") : capsulePhasePhrase(ph, appState.lang);
        isErr = Boolean(ph && ph.error);
        isQuiet = Boolean(ph && ph.quiet);
        isRunning = Boolean(ph && !st.done && !ph.error && !ph.quiet && liveRunning(ph));
        elapsed = (ph && ph.secs) || "";
      }
    }
    slot.dataset.elapsed = elapsed;
    updateDetail(st, terminal ?? (all.at(-1)?.kind === "phase" ? all.at(-1) as PhaseEntry : undefined));
    const key = `work|${isErr ? 1 : 0}|${isQuiet ? 1 : 0}|${isRunning ? 1 : 0}|${iconHtml}|${text}`;
    if (st.capsuleKey === key) return;
    st.capsuleKey = key;
    slot.classList.toggle("live-error", isErr);
    slot.classList.toggle("live-quiet", isQuiet);
    slot.classList.toggle("running", isRunning);
    setCapsuleContent(slot, iconHtml, capsuleTextHtml(text));
  }

  function sig(st: LiveState, it: LiveEntry): string {
    if (it.kind === "progress") {
      const { step } = it as ProgressRow;
      return JSON.stringify(step) + agents.relevantMembersKey(step.title, true);
    }
    if (it.kind === "phase") {
      const ph = it as PhaseEntry;
      return `ph|${ph.act}|${ph.running ? "" : ph.secs}`;
    }
    const rowDone = Boolean(st.done || st.rest);
    if (it.kind === "thought-line") return `t|${(it as ThoughtLineEntry).text}`;
    return `${rowDone ? 1 : 0}|${liveRowSig(it as ChatItem)}`;
  }

  function fill(st: LiveState, r: HTMLElement, it: LiveEntry): void {
    const prevSig = r.dataset.sig;
    r.dataset.sig = sig(st, it);
    if (it.kind === "progress") {
      const pr = it as ProgressRow;
      const status = ["working", "completed", "cancelled"].includes(pr.step.status) ? pr.step.status : "pending";
      const prevStatus = r.dataset.stepStatus || "";
      r.dataset.stepStatus = status;
      r.className = `live-row progress-row ${status}`;
      r.innerHTML = progressRowHtml(pr, agents.agentTextHtml);
      if (prevSig && prevStatus && prevStatus !== status && status === "completed" &&
          !reduceMotion.matches && !document.hidden) {
        const glyph = r.querySelector<HTMLElement>(".glyph");
        if (glyph) {
          glyph.classList.add("glyph-pop");
          for (const anim of glyph.getAnimations()) deps.syncAnimStart(anim);
        }
      }
      return;
    }
    r.className = "live-row";
    if (it.kind === "thought-line") {
      r.innerHTML = `<span class="live-icon">${sym("lightbulb", 16)}</span><span class="live-thought-line">${esc((it as ThoughtLineEntry).text)}</span>`;
    } else if (it.kind === "phase") {
      const ph = it as PhaseEntry;
      r.innerHTML = phaseRowHtml(ph);
      r.classList.toggle("live-error", Boolean(ph.error));
      r.classList.toggle("live-quiet", Boolean(ph.quiet));
    } else {
      r.innerHTML = liveRowHtml(it as ChatItem, Boolean(st.done || st.rest), agents.agentTextHtml, agents.cloneHtml);
    }
  }

  function row(st: LiveState, it: LiveEntry): HTMLElement {
    const r = document.createElement("div");
    r.className = "live-row";
    r.dataset.id = it.id;
    st.rows.set(it.id, r);
    return r;
  }

  function patchRows(st: LiveState, shown: LiveEntry[], animate: boolean, collapsed: boolean): void {
    const pane = st.el.querySelector<HTMLElement>(".live-pane")!;
    const area = st.el.querySelector<HTMLElement>(".live-area")!;
    const card = st.el.querySelector<HTMLElement>(".live-card")!;
    const keep = new Set(shown.map((it) => it.id));
    const opening = !collapsed && area.classList.contains("no-card");
    const hasProgress = Boolean(st.progress && st.progress.length);
    const motion = !opening && !hasProgress && !pane.querySelector(".progress-row") && animate !== false && !reduceMotion.matches && !document.hidden;
    const hideCard = Boolean(collapsed);
    area.classList.toggle("collapsed", hideCard);
    card.inert = hideCard;
    card.style.setProperty("--shown-rows", String(Math.max(1, shown.length)));
    const before = new Map<string, number>();
    if (motion && !hideCard) for (const [id, r] of st.rows) before.set(id, r.getBoundingClientRect().top);
    const leaving: HTMLElement[] = [];
    for (const [id, r] of st.rows) {
      if (keep.has(id)) continue;
      st.rows.delete(id);
      if (!motion || hideCard) { r.remove(); continue; }
      r.style.top = `${r.offsetTop}px`;
      r.classList.add("leaving");
      leaving.push(r);
    }
    const entering: HTMLElement[] = [];
    shown.forEach((it, i) => {
      let r = st.rows.get(it.id);
      if (!r) { r = row(st, it); entering.push(r); }
      if (pane.children[i] !== r) pane.insertBefore(r, pane.children[i] || null);
      if (r.dataset.sig !== sig(st, it)) fill(st, r, it);
      r.classList.toggle("newest", i === 0 && !hasProgress);
    });
    area.classList.toggle("no-card", hideCard);
    if (hasProgress) {
      pane.classList.remove("over");
      if (opening) card.scrollTop = 0;
      return;
    }
    const rowH = parseFloat(getComputedStyle(pane).getPropertyValue("--live-row")) || 26;
    const content = Array.from(pane.children).reduce((h, child) => {
      const r = child as HTMLElement;
      return h + (r.classList.contains("leaving") ? 0 : (r.offsetHeight || rowH));
    }, 0);
    const max = LIVE_ROWS * rowH;
    pane.classList.toggle("over", content > max + 1 || leaving.length > 0);
    if (!motion || hideCard) {
      if (!motion && !opening) {
        area.classList.add("still");
        void area.offsetHeight;
        area.classList.remove("still");
      }
      return;
    }
    const ease = { duration: motionMs(240), easing: "cubic-bezier(.2, .8, .2, 1)" };
    const done = (r: HTMLElement) => {
      r.remove();
      const cur = Array.from(pane.children).reduce((h, x) => h + (x as HTMLElement).offsetHeight, 0);
      pane.classList.toggle("over", cur > max + 1);
    };
    let shift = 0;
    const moves: [HTMLElement, number][] = [];
    for (const [id, r] of st.rows) {
      const from = before.get(id);
      if (from === undefined) continue;
      const dy = from - r.getBoundingClientRect().top;
      shift = Math.max(shift, -dy);
      if (Math.abs(dy) > 0.5) moves.push([r, dy]);
    }
    if (!shift) shift = entering.reduce((h, r) => h + r.offsetHeight, 0);
    for (const [r, dy] of moves) {
      for (const prev of r.getAnimations()) prev.cancel();
      deps.syncAnimStart(r.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { ...ease, fill: "backwards" }));
    }
    for (const r of leaving) {
      const a = r.animate([{ transform: "none", opacity: 1 }, { transform: `translateY(${shift}px)`, opacity: 0 }],
        { fill: "forwards", ...ease });
      deps.syncAnimStart(a);
      a.onfinish = a.oncancel = () => done(r);
    }
    for (const r of entering) {
      deps.syncAnimStart(r.animate([{ transform: `translateY(${-shift}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], { ...ease, fill: "backwards" }));
    }
  }

  function render(st: LiveState, motion: boolean): void {
    const all = st.order.filter((id) => st.seen.has(id)).map((id) => st.items.get(id)!).filter(Boolean);
    const terminal = all.slice().reverse().find((it) => it.id === "ph:error" || it.id === "ph:stop") as PhaseEntry | undefined;
    const area = st.el.querySelector<HTMLElement>(".live-area");
    const shell = st.el.querySelector<HTMLElement>(".live-shell");
    const prevMode = area && area.classList.contains("working-capsule") ? "capsule" : "rest";
    const working = !st.rest && !st.restingCard;
    const showCapsule = working;
    const nextMode = showCapsule ? "capsule" : "rest";
    const shouldMorph = Boolean(motion && shell && shell.isConnected && !reduceMotion.matches && !document.hidden);
    const prevCapsuleKey = st.capsuleKey;
    const beforeRect = shouldMorph && shell && prevMode === "capsule" && nextMode === "capsule"
      ? shell.getBoundingClientRect()
      : null;
    const beforeStyle = beforeRect && shell ? getComputedStyle(shell) : null;
    const beforeRadius = beforeStyle ? beforeStyle.borderRadius : "";
    if (area) area.classList.toggle("working-capsule", working);
    const canInspectSteps = showCapsule && !isPendingLook(appState.look);
    if (shell) {
      const errorId = canInspectSteps && terminal?.id === "ph:error" && st.block?.errors?.at(-1)?.id;
      if (errorId) shell.dataset.inspectSteps = errorId;
      else delete shell.dataset.inspectSteps;
      if (canInspectSteps) {
        shell.setAttribute("role", "button");
        shell.setAttribute("aria-label", errorId ? L("Inspect failure", "查看错误详情") : L("Inspect live steps", "查看实时步骤"));
        shell.tabIndex = 0;
      } else {
        shell.removeAttribute("role");
        shell.removeAttribute("aria-label");
        shell.removeAttribute("tabindex");
      }
    }
    const capsuleBody = st.el.querySelector<HTMLElement>(".live-capsule-body");
    if (capsuleBody) {
      capsuleBody.hidden = !showCapsule;
      if (!showCapsule && st.capsuleKey) {
        capsuleBody.replaceChildren();
        st.capsuleKey = "";
      }
    }

    const prevIconHtml = capsuleBody?.querySelector<HTMLElement>(":scope > .live-capsule-ico")?.dataset.iconHtml || "";
    const recent = all.filter((it) => it.kind === "tool" || it.kind === "thought-line");
    if (showCapsule) renderCapsule(st, all, terminal);

    if (shouldMorph && shell) {
      if (prevMode === "rest" && nextMode === "capsule") {
        const enter = shell.animate(
          [{ opacity: 0, transform: "translateY(4px) scale(0.96)" }, { opacity: 1, transform: "none" }],
          { duration: motionMs(200), easing: "cubic-bezier(.2, .8, .2, 1)", fill: "backwards" },
        );
        deps.syncAnimStart(enter);
      } else if (prevMode === "capsule" && nextMode === "capsule" && st.capsuleKey !== prevCapsuleKey &&
                 beforeRect && beforeRect.width > 0) {
        window.SwarmMotion?.cancelMorph(shell);
        const afterRect = shell.getBoundingClientRect();
        if (Math.abs(afterRect.width - beforeRect.width) >= 4 || Math.abs(afterRect.height - beforeRect.height) >= 4) {
          deps.animateBoxFrom(shell, beforeRect, beforeRadius, { duration: motionMs(220) });
        }
        const capText = capsuleBody && capsuleBody.querySelector<HTMLElement>(".live-capsule-text");
        if (capText) {
          const fade = capText.animate(
            [{ opacity: 0.28, transform: "translateY(3px)" }, { opacity: 1, transform: "none" }],
            { duration: motionMs(180), easing: "cubic-bezier(.2, .8, .2, 1)", fill: "backwards" },
          );
          deps.syncAnimStart(fade);
        }
        const capIco = capsuleBody && capsuleBody.querySelector<HTMLElement>(":scope > .live-capsule-ico");
        if (capIco && !capIco.hidden && capIco.dataset.iconHtml !== prevIconHtml) {
          const icoFade = capIco.animate(
            [{ opacity: 0.3, transform: "scale(0.86)" }, { opacity: 1, transform: "none" }],
            { duration: motionMs(180), easing: "cubic-bezier(.2, .8, .2, 1)", fill: "backwards" },
          );
          deps.syncAnimStart(icoFade);
        }
      }
    }

    const prog = st.progress || [];
    const cardRows: LiveEntry[] = prog.length ? prog : (st.rest && !st.block?.after ? (st.idleStepRows || []) : recent.slice(-LIVE_ROWS).reverse());
    patchRows(st, cardRows, motion, !st.expanded);
    deps.setComposerProgress(st.block?.topRows, st.expanded, prog.length > 0);
  }

  function scheduleNextSummary(st: LiveState, motion: boolean): void {
    window.clearTimeout(st.summaryTimer);
    st.summaryTimer = 0;
    if (!st.summaryQueue.length) return;
    const curText = (st.summaryPlaying && st.summaryPlaying.text) || "";
    const delay = Math.min(2500, Math.max(1500, 1150 + curText.length * 48));
    st.summaryTimer = window.setTimeout(() => {
      st.summaryTimer = 0;
      if (states.get(st.el) !== st || !st.el.isConnected || st.rest || st.restingCard || st.done) return;
      const next = st.summaryQueue.shift();
      if (!next) return;
      st.summaryPlaying = next;
      writePlayedSeq(appState.sessionId || "", next.seq);
      render(st, motion && !reduceMotion.matches && !document.hidden);
      if (st.summaryQueue.length) scheduleNextSummary(st, motion);
    }, delay);
  }

  function syncSummary(st: LiveState): void {
    const sid = appState.sessionId || "";
    if (st.summarySession !== sid) {
      window.clearTimeout(st.summaryTimer);
      st.summaryTimer = 0;
      st.summaryPlaying = null;
      st.summaryQueue = [];
      st.summarySession = sid;
    }
    const list = st.block ? activeSummaryEntries(appState, st.block, isHiddenRevive, hasCite) : [];
    if (!list.length || st.rest || st.restingCard || st.done) {
      window.clearTimeout(st.summaryTimer);
      st.summaryTimer = 0;
      st.summaryQueue = [];
      if (!st.block?.summaryTurn?.working || !st.block.summaryTurn.steps.length || st.done) st.summaryPlaying = null;
      return;
    }
    const played = readPlayedSeq(sid);
    const unseen = list.filter((e) => e.seq > played).slice(-8);
    const canPlay = !reduceMotion.matches && !document.hidden;
    if (st.summaryPlaying) {
      const curSeq = st.summaryPlaying.seq;
      const more = list.filter((e) => e.seq > curSeq);
      st.summaryQueue = more;
      if (!st.summaryTimer && more.length) scheduleNextSummary(st, canPlay);
      return;
    }
    if (!canPlay || unseen.length <= 1) {
      const latest = list[list.length - 1];
      st.summaryPlaying = latest;
      st.summaryQueue = [];
      writePlayedSeq(sid, latest.seq);
      return;
    }
    st.summaryPlaying = unseen[0];
    st.summaryQueue = unseen.slice(1);
    writePlayedSeq(sid, unseen[0].seq);
    scheduleNextSummary(st, canPlay);
  }

  function update(el: HTMLElement, block: ChatBlock, animate?: boolean): void {
    let st = states.get(el);
    const fresh = !st;
    const phases = block.phases || null;
    const opener = block.summaryTurn?.first || block.opener || "";
    const sameSendOpener = Boolean(
      phases && st && st.phases === phases && opener &&
      ((phases.copies || []).includes(opener) || opener === phases.local),
    );
    if (!st || (!block.rest && opener && st.opener && st.opener !== opener && !sameSendOpener)) {
      if (st) {
        stopClock(st);
        window.clearTimeout(st.afterTimer);
        window.clearTimeout(st.timer);
        window.clearTimeout(st.summaryTimer);
        tracked.delete(st);
      }
      st = {
        el, phases, opener, rows: new Map(), block: null, seen: new Set(), items: new Map(), order: [],
        last: -1e9, lastKind: "", timer: 0, clock: 0, summaryTimer: 0,
        summaryPlaying: null, summaryQueue: [], summarySession: appState.sessionId || "",
        capsuleKey: "",
        expanded: st?.expanded ?? false,
      };
      const prev = el.querySelector<HTMLElement>(".live-area");
      if (prev && prev.querySelector(".live-shell") && prev.querySelector(".live-capsule-body") && prev.querySelector(".live-card")) {
        prev.querySelector(".live-pane")!.replaceChildren();
        prev.classList.add("no-card");
        prev.classList.remove("collapsed");
        if (block.rest) {
          prev.querySelector(".live-capsule-body")!.replaceChildren();
          prev.classList.remove("working-capsule");
        }
      } else {
        el.innerHTML = `<div class="live-area paned no-card">` +
          `<div class="live-shell">` +
          `<div class="live-head">` +
          `<div class="live-head-main"><div class="live-capsule-body" hidden></div><span class="live-elapsed"></span></div>` +
          `</div></div>` +
          `<div class="live-card glass" data-open-reasoning=""><div class="live-pane live-tools"></div></div></div>`;
      }
      states.set(el, st);
    } else if (opener && (!st.opener || sameSendOpener)) {
      st.opener = opener;
      if (!sameSendOpener) st.last = -1e9;
    }
    st.phases = phases;
    st.block = block;
    const area = el.querySelector<HTMLElement>(".live-area")!;
    const card = el.querySelector<HTMLElement>(".live-card");
    let rest = Boolean(block.rest);
    window.clearTimeout(st.afterTimer);
    if (block.after && appState.working) {
      if (st.after !== block.after) { st.after = block.after; st.afterAt = Date.now(); }
      const left = (st.afterAt || 0) + AFTER_TEXT_MS - Date.now();
      if (left > 0) {
        const curSt = st;
        st.afterTimer = window.setTimeout(() => { if (states.get(el) === curSt && curSt.block === block) update(el, block, animate); }, left + 20);
      } else {
        rest = false;
      }
    } else {
      st.after = "";
    }
    const steps = (block.items || []).filter((it) => it.kind === "tool" || (it.kind === "thought" && Boolean(String(it.text || "").trim())));
    st.rawSteps = steps;
    st.progress = block.checklist || [];
    const restingCard = rest && st.progress.length > 0;
    st.rest = rest && !restingCard;
    st.restingCard = restingCard;

    const idleStepEntries: LiveEntry[] = [];
    if (st.rest && !block.after && block.lastSteps && Array.isArray(block.lastSteps.items) && block.lastSteps.items.length) {
      const idleCopies = new Map<string, number>();
      for (const it of block.lastSteps.items) {
        if (it.kind === "tool") { idleStepEntries.push(it); continue; }
        if (it.kind === "thought") {
          for (const line of thoughtLines(it, true)) {
            const n = (idleCopies.get(line.text) || 0) + 1;
            idleCopies.set(line.text, n);
            idleStepEntries.push({ ...line, id: `it:${n}:${line.text}` });
          }
        }
      }
    }
    st.idleStepRows = idleStepEntries.slice(-LIVE_ROWS).reverse();
    st.idleStepFrom = st.idleStepRows.length && block.lastSteps && block.lastSteps.from ? block.lastSteps.from : "";
    area.classList.toggle("rest", st.rest);
    area.classList.toggle("rest-progress", restingCard);
    const latestSilent = Array.isArray(block.silent) ? [...block.silent].reverse().find((s) => s && s.from) : null;
    const silentFrom = latestSilent ? latestSilent.from : "";
    let cardOpenReasoning = "";
    if (st.rest) cardOpenReasoning = st.idleStepFrom || silentFrom || (block.after ? block.from || "" : "");
    else if (!isPendingLook(appState.look)) cardOpenReasoning = block.from || "";
    if (card) {
      const checklist = st.progress.length > 0;
      card.classList.toggle("checklist-card", checklist);
      card.dataset.openReasoning = checklist ? "" : cardOpenReasoning;
      card.tabIndex = card.dataset.openReasoning ? 0 : -1;
    }
    area.classList.toggle("has-silent-steps", Boolean(st.rest && silentFrom));
    area.classList.toggle("pending", isPendingLook(appState.look));
    area.classList.toggle("static", restingCard && !cardOpenReasoning);
    area.classList.toggle("joined", Boolean(block.joined));

    st.waiting = Boolean(block.waiting) && !phases && !rest && !steps.length && !(block.errors && block.errors.length) && !block.stop;
    if (st.waiting) {
      if (!st.waitStart || st.waitFrom !== block.from) {
        st.waitFrom = block.from;
        st.waitTimedOut = false;
        const now = Date.now();
        const startedMs = block.start ? block.start * 1000 : 0;
        const ttftLimit = phaseLimit(appState.lang, "ph:ttft")![0];
        st.waitStart = startedMs > 0 && now >= startedMs && now - startedMs < ttftLimit ? startedMs : now;
      }
    } else {
      st.waitStart = 0;
      st.waitFrom = "";
      st.waitTimedOut = false;
    }

    const entries: LiveEntry[] = phases ? phaseEntries(appState, phases, block.stop && block.stopAt ? block.stopAt : Date.now(), onRetryLoad) : [];
    if (st.waiting) {
      const waitObj = { waitStart: st.waitStart || 0, waitTimedOut: Boolean(st.waitTimedOut) };
      entries.push(waitPhaseEntry(appState, waitObj, Date.now(), onRetryLoad));
      st.waitTimedOut = waitObj.waitTimedOut;
    }
    for (const it of entries) st.seen.add(it.id);
    const copies = new Map<string, number>();
    steps.forEach((it, k) => {
      if (it.kind === "tool") { entries.push(it); return; }
      for (const line of thoughtLines(it, !it.live || k < steps.length - 1)) {
        const n = (copies.get(line.text) || 0) + 1;
        copies.set(line.text, n);
        entries.push({ ...line, id: `t:${n}:${line.text}` });
      }
    });
    const errs = block.errors || [];
    st.done = errs.length > 0;
    if (errs.length) {
      const lastErr = errs[errs.length - 1];
      entries.push({
        kind: "phase", id: "ph:error", icon: lastErr.conn ? "cloud_off" : "error",
        error: !lastErr.conn, quiet: Boolean(lastErr.conn), running: false,
        act: lastErr.conn ? connText() : lastErr.text || L("Run failed", "执行出错"),
        secs: errs.length > 1 ? `×${errs.length}` : "",
      });
      st.seen.add("ph:error");
    }
    if (block.stop) {
      st.done = true;
      const stopping = block.stop === "stopping";
      const failed = block.stop === "failed";
      entries.push({
        kind: "phase", id: "ph:stop", icon: "stop_circle", running: stopping, error: failed,
        act: failed ? L("Could not stop", "没能停下来") : stopping ? L("Stopping", "正在停下来") : L("Stopped", "已停下"),
        secs: block.stopSecs != null ? phaseSpan(block.stopSecs * 1000) : "",
      });
      st.seen.add("ph:stop");
    }
    if (st.done) {
      for (const it of entries) if (it.kind === "phase" && it.id !== "ph:stop") (it as PhaseEntry).running = false;
    }
    if (!entries.length && !rest) {
      entries.push({ kind: "phase", id: "ph:work", icon: "more_horiz", running: true, act: L("Working on your request", "开始处理你的请求"), secs: "" });
      st.seen.add("ph:work");
    }
    st.items = new Map(entries.map((it) => [it.id, it]));
    st.order = entries.map((it) => it.id);
    for (const it of entries) st.seen.add(it.id);
    st.primed = true;
    const motion = animate !== false && !reduceMotion.matches && !document.hidden;
    syncSummary(st);
    render(st, motion);
    if (!fresh && !deps.isStickToBottom()) deps.holdFloor(performance.now());
    syncClock(st);
  }

  return { setHidden, cleanup, dismissCard, toggleCard, update };
}

export type LiveAreaController = ReturnType<typeof createLiveArea>;
