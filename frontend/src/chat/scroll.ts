// Explicit scroll anchoring, floor spacer, visual viewport sync, dock height sync, arrival reveal,
// back-to-bottom navigation state, composer state sync, and drag-and-drop file forwarding.
import { installFileDropForwarder } from "./drop";
import { createComposerState } from "./composer-state";
import { captureAnchors, cardFold, motionMs, pinMovement, readerFoldAnchor, type FoldAnchor, type PinState } from "./motion";
import { createWheelTracker } from "./wheel";
import type { AppState, DockState, ProgressRow } from "./types";
import { t } from "../shared/i18n";

export interface ScrollDeps {
  root: HTMLElement;
  composerMask: HTMLElement | null;
  pendingTray: HTMLElement | null;
  dropRing: HTMLElement | null;
  appState: AppState;
  reduceMotion: MediaQueryList;
  postToSwift: (msg: Record<string, unknown>) => void;
  getTranscriptEl: () => HTMLElement | null;
  getActiveHeightAnims: () => number;
  isFillingOlder: () => boolean;
  visiblePinAnchors: (fromBottom: boolean, top: number) => HTMLElement[];
  setUserClampHeight: (vh: number) => void;
  syncPendingScrollable: () => void;
  dismissLiveCard: () => void;
  onReaderScroll: (checkOlder: boolean) => void;
}

export function createScrollController(deps: ScrollDeps) {
  const { root, composerMask, pendingTray, dropRing, appState, reduceMotion, postToSwift } = deps;

  let stickToBottom = true;
  let isAutoScrolling = false;
  let touching = false;
  let touchMoved = false;
  let releasedAt = 0;
  let lastNativeScroll = 0;
  let viewportBusyUntil = 0;
  let lastScrollY = 0;
  let lastReaderScroll = -1e9;
  let ownScrollY = -1;
  const wheel = createWheelTracker();
  let lastScrollKey = -1e9;

  const glideMs = 80;
  const jumpMs = motionMs(240);
  const jumpK = 4;
  const jumpNorm = 1 - Math.exp(-jumpK);
  interface BottomJump { start: number; end: number; gap: number; force: boolean }
  let bottomJump: BottomJump | null = null;

  const folds = new Map<HTMLElement, ReturnType<typeof cardFold>>();
  let pin: PinState | null = null;
  let foldAnchor: FoldAnchor | null = null;
  let floorEl: HTMLDivElement | null = null;
  let floorTotal = 0;
  let floorKeepUntil = 0;
  let sendFollowUntil = 0;
  let floorLastN = -1;
  let floorSteadyAt = 0;
  let floorEasing = false;
  let floorGiving = false;
  let floorEaseTimer = 0;
  let inRenderChat = false;
  let lastReportedContentHeight = -1;

  let arriveUntil = 0;
  let arriveOk = 0;
  let snapUntil = 0;
  let fromPlaceholder = false;

  let loopRaf = 0;
  let loopLast = 0;
  let loopUntil = 0;
  let loopContent = 0;

  let belowUnread = false;
  let lastTailKey = "";
  let navSyncRaf = 0;

  const dockState: DockState = { covers: 0, keyboard: 0, panel: null, mask: 0 };
  let dockReported = -1;
  let dockLayoutDeferred = false;
  let dockDeferTimer = 0;
  let dockPanelKey = "";
  let dockGrowth = 0;
  let dockGlideUntil = 0;
  let dockShrinkImmediate = false;
  let lastViewportWidth = window.innerWidth;
  let lastVvHeight = 0;
  let lastKbOpen = false;

  function distanceFromBottom(): number {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollHeight - (window.scrollY + window.innerHeight));
  }

  function readerScrolling(now: number): boolean {
    return touching || now - lastReaderScroll < 160 ||
      (releasedAt > 0 && (now - releasedAt < 120 || now - lastNativeScroll < 160));
  }

  function settling(now: number): boolean {
    return now < viewportBusyUntil || readerScrolling(now);
  }

  function setScroll(y: number, smooth?: boolean): void {
    isAutoScrolling = true;
    window.scrollTo({ left: 0, top: y, behavior: smooth ? "smooth" : "auto" });
    lastScrollY = ownScrollY = window.scrollY;
    requestAnimationFrame(() => { isAutoScrolling = false; });
  }

  const topFade = (() => {
    const el = document.createElement("div");
    el.id = "top-fade";
    el.className = "top-fade";
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
    return el;
  })();

  function syncTopFade(): void {
    topFade.classList.toggle("on", appState.topFade && appState.screen === "chat" && window.scrollY > 4);
  }

  const safeProbe = document.createElement("div");
  safeProbe.setAttribute("aria-hidden", "true");
  safeProbe.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-top:calc(var(--inset-top) + var(--safe-top));padding-bottom:calc(var(--inset-bottom) + var(--safe-bottom));";
  document.body.appendChild(safeProbe);

  function getSafeTop(): number {
    return parseFloat(getComputedStyle(safeProbe).paddingTop) || 0;
  }
  function getSafeBottom(): number {
    return parseFloat(getComputedStyle(safeProbe).paddingBottom) || 0;
  }

  function hasHardwareKeyboard(): boolean {
    return appState.platform === "mac" || appState.hardwareKeyboard;
  }

  function setHardwareKeyboard(connected: boolean): void {
    const next = Boolean(connected);
    document.documentElement.dataset.hwKeyboard = next ? "1" : "0";
    appState.hardwareKeyboard = next;
  }

  function tellTrace(): void {
    if (window.SwarmTrace && window.SwarmTrace.spacer) {
      window.SwarmTrace.spacer(floorGiving, floorEasing, floorHeight);
    }
  }

  function setFloorEasing(on: boolean): void {
    floorEasing = on;
    if (on) floorGiving = true;
    tellTrace();
  }

  function floorHeight(): number {
    return floorEl && floorEl.parentNode === root ? floorEl.offsetHeight : 0;
  }

  function contentHeight(): number {
    const height = appState.screen === "chat" ? root.offsetHeight : document.documentElement.scrollHeight;
    return height - floorHeight();
  }

  function reportContentHeight(force = false): void {
    const sid = appState.sessionId;
    if (appState.screen !== "chat" || !sid) return;
    if (!force && (folds.size || deps.getActiveHeightAnims() > 0)) return;
    const h = Math.max(0, Math.round(contentHeight()));
    if (Math.abs(h - lastReportedContentHeight) < 1) return;
    lastReportedContentHeight = h;
    // Ambient layout metric for native WKWebView keyboard math only; omit from standalone
    // `window.__swarmSent` action logs so tap/action assertions stay clean.
    window.webkit?.messageHandlers?.swarm?.postMessage({ action: "contentHeight", sessionId: sid, height: h });
  }

  function clearFloorEaseTimer(): void {
    if (floorEaseTimer) {
      window.clearTimeout(floorEaseTimer);
      floorEaseTimer = 0;
    }
  }

  function scheduleFloorEaseWake(now: number): void {
    clearFloorEaseTimer();
    if (floorHeight() <= 0 || appState.screen !== "chat" || reduceMotion.matches) return;
    const holdMs = appState.working ? 1800 : 400;
    const wait = Math.max(24, holdMs - (now - floorSteadyAt) + 16);
    floorEaseTimer = window.setTimeout(() => {
      floorEaseTimer = 0;
      if (appState.screen === "chat" && floorHeight() > 0) followBottom();
    }, wait);
  }

  function setFloor(h: number): void {
    h = Math.max(0, Math.round(h));
    const was = floorHeight();
    if (h === was) return;
    if (h < was && !floorGiving) { floorGiving = true; tellTrace(); }
    if (!floorEl) {
      floorEl = document.createElement("div");
      floorEl.setAttribute("aria-hidden", "true");
    }
    if (floorEl.parentNode !== root) root.appendChild(floorEl);
    floorEl.style.height = `${h}px`;
  }
  tellTrace();

  function readableBottom(): number {
    // The host reports the composer. The laid-out dock also includes the pending tray.
    return Math.max(0, window.innerHeight - Math.max(dockState.covers, dockReported));
  }

  function maxFloorHeight(): number {
    const visible = readableBottom();
    // Always keep at least half of the visible transcript viewport above the dock/keyboard
    // occupied by real messages so a floor spacer can never push the entire list off-screen.
    return Math.max(0, Math.min(window.innerHeight * 0.45, visible * 0.45));
  }

  function preserveFloor(delta: number): void {
    if (appState.screen !== "chat" || reduceMotion.matches || !(delta > 0.5)) return;
    if (!inRenderChat) floorTotal = Math.max(floorTotal, contentHeight());
    setFloor(Math.min(maxFloorHeight(), floorHeight() + delta));
  }

  function pinBlock(destination?: HTMLElement): void {
    if (pin?.readingFold && folds.size && !stickToBottom && pin.anchors[0].el.isConnected && !readerScrolling(performance.now())) return;
    pin = null;
    if (appState.screen !== "chat" || !deps.getTranscriptEl()) return;
    // Ignore every block behind native chrome before selecting a reading or fold anchor.
    const top = stickToBottom ? 0 : getSafeTop();
    const anchors = deps.visiblePinAnchors(stickToBottom, top);
    if (anchors.length) {
      const readingFold = !stickToBottom && folds.size > 0;
      if (readingFold) anchors[0] = destination ?? readerFoldAnchor(anchors, folds, top);
      pin = { anchors: captureAnchors(anchors, stickToBottom, top), y: window.scrollY, readingFold };
    }
  }

  function holdPin(now: number, lost: boolean): void {
    if (!pin) return;
    // Never undo native input that has moved ahead of its scroll event.
    // Shrinkage can clamp scrollY to the new end before we restore the pin.
    const clamped = window.scrollY < pin.y && window.scrollY >= contentHeight() - innerHeight - 1;
    const reading = !stickToBottom && !pin.readingFold && (window.scrollY === pin.y || clamped);
    const busy = pin.readingFold ? readerScrolling(now) : settling(now);
    if (!reading && (touching || (!lost && busy))) return;
    const moved = pinMovement(pin, stickToBottom, foldAnchor);
    if (moved === undefined) return;
    const short = pin.y + moved - (document.documentElement.scrollHeight - window.innerHeight);
    if (short > 0.5 && !folds.size && floorHeight() > 0) {
      const n = contentHeight();
      floorTotal = Math.min(n + maxFloorHeight(), floorTotal + short);
      setFloor(floorTotal - n);
    }
    const want = Math.max(0, Math.min(pin.y + moved, document.documentElement.scrollHeight - window.innerHeight));
    if (Math.abs(want - window.scrollY) >= 0.5) setScroll(want);
  }

  function trackCardFold(el: HTMLElement, animation: Animation, duration: number, y: number): void {
    folds.set(el, cardFold(el, animation, duration));
    // Let all sibling morphs restore their heights before undoing browser anchoring or clamping.
    queueMicrotask(() => {
      if (!el.isConnected) return;
      if (window.scrollY !== y) setScroll(y);
      if (pin?.readingFold && pin.anchors[0].el === el) pin = null;
      if (!stickToBottom) pinBlock();
    });
    followBottom(duration + 110);
  }

  function holdFloor(now: number): boolean {
    const n = contentHeight();
    // Bypass the spacer for each folding card while preserving unrelated space.
    for (const [el, fold] of folds) {
      if (el.isConnected) {
        const height = el.offsetHeight;
        // The card and root round their offset heights independently.
        floorTotal -= Math.max(0, fold.height - height);
        if (floorTotal - n <= floorHeight() + 1) floorTotal = Math.min(floorTotal, n + floorHeight());
        fold.height = height;
      }
      if (!el.isConnected || !fold.active) folds.delete(el);
    }
    if (Math.abs(n - floorLastN) > 0.5) {
      floorLastN = n;
      floorSteadyAt = now;
      floorEasing = false;
      floorGiving = false;
      tellTrace();
    }
    if (appState.screen !== "chat" || reduceMotion.matches || n >= floorTotal ||
        floorTotal <= document.documentElement.clientHeight) {
      floorTotal = n;
      setFloor(0);
      return false;
    }
    const wanted = floorTotal;
    floorTotal = Math.min(floorTotal, n + maxFloorHeight());
    const keepY = pin ? Math.max(pin.y, window.scrollY) : window.scrollY;
    floorTotal = Math.min(floorTotal, Math.max(n, keepY + window.innerHeight));
    if (floorTotal < wanted - 0.5 && !floorGiving) { floorGiving = true; tellTrace(); }
    const lost = floorTotal - n > floorHeight() + 0.5;
    setFloor(floorTotal - n);
    return lost;
  }

  function easeFloor(now: number): void {
    const h = floorHeight();
    if (h <= 0 || appState.screen !== "chat" || reduceMotion.matches) {
      if (h <= 0) dockShrinkImmediate = false;
      return;
    }
    if (arriveUntil || now < snapUntil || now < floorKeepUntil) return;
    if (document.querySelector<HTMLElement>(".leaving")) { floorSteadyAt = now; return; }
    const holdMs = dockShrinkImmediate ? 0 : (appState.working ? 1800 : 400);
    if (now - floorSteadyAt < holdMs || settling(now)) return;
    const n = contentHeight();
    const step = dockShrinkImmediate ? Math.max(2, Math.min(18, h * 0.16)) : Math.max(2, Math.min(18, h * 0.12));
    floorTotal = Math.max(n, floorTotal - step);
    if (!floorEasing) setFloorEasing(true);
    setFloor(floorTotal - n);
    if (floorHeight() <= 0) dockShrinkImmediate = false;
    const end = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (window.scrollY > end + 0.5) setScroll(end);
    pinBlock();
  }

  function stabilize(): void {
    if (appState.screen !== "chat") { pin = null; return; }
    const now = performance.now();
    holdPin(now, holdFloor(now));
    pinBlock();
  }

  function reportArrival(sessionId: string | null): void {
    if (appState.screen !== "chat" || appState.sessionId !== sessionId) return;
    const h = Math.max(0, Math.round(contentHeight()));
    lastReportedContentHeight = h;
    postToSwift({ action: "arrived", sessionId, loading: appState.loading && !appState.itemsMap.size, contentHeight: h });
  }

  function isArriving(): boolean {
    return arriveUntil > 0 || root.classList.contains("arriving");
  }

  function prepareArrive(nativeCover = false): void {
    if (reduceMotion.matches) return;
    if (nativeCover) root.classList.remove("arriving");
    else root.classList.add("arriving");
  }

  function arrive(nativeCover = false): void {
    if (reduceMotion.matches) {
      arriveUntil = 0;
      arriveOk = 0;
      root.classList.remove("arriving");
      const id = appState.sessionId;
      requestAnimationFrame(() => reportArrival(id));
      return;
    }
    snapUntil = performance.now() + 800;
    arriveUntil = performance.now() + (
      appState.loading ? 1000
      : deps.isFillingOlder() ? 900
      : appState.refreshing ? 500
      : 300
    );
    arriveOk = 0;
    prepareArrive(nativeCover);
    followBottom(300);
  }

  function arriveInstant(): void {
    const id = appState.sessionId;
    arriveUntil = 0;
    arriveOk = 0;
    root.classList.remove("arriving");
    snapUntil = performance.now() + 800;
    const target = Math.max(0, contentHeight() - window.innerHeight);
    if (Math.abs(window.scrollY - target) >= 1) setScroll(target);
    pinBlock();
    followBottom(300);
    requestAnimationFrame(() => {
      if (appState.screen !== "chat" || appState.sessionId !== id) return;
      const end = Math.max(0, contentHeight() - window.innerHeight);
      if (stickToBottom && Math.abs(window.scrollY - end) >= 1) setScroll(end);
      reportContentHeight();
      reportArrival(id);
    });
  }

  function arrived(): void {
    if (!arriveUntil) return;
    arriveUntil = 0;
    root.classList.remove("arriving");
    reportContentHeight();
    reportArrival(appState.sessionId);
  }

  function resetReaderInput(): void {
    lastReaderScroll = lastScrollKey = -1e9;
    releasedAt = 0;
    wheel.reset();
  }

  function startBottomJump(end: number, gap: number): void {
    const jump: BottomJump = bottomJump = { start: performance.now(), end, gap, force: false };
    window.setTimeout(() => {
      if (bottomJump === jump) {
        jump.force = true;
        followNow(loopContent);
      }
    }, jumpMs + 16);
  }

  function scrollToBottom(smooth: boolean): void {
    floorTotal = 0;
    setFloor(0);
    floorTotal = contentHeight();
    stickToBottom = true;
    bottomJump = null;
    if (smooth) {
      resetReaderInput();
      const end = floorTotal - window.innerHeight;
      startBottomJump(end, end - window.scrollY);
      if (loopRaf) cancelAnimationFrame(loopRaf);
      loopRaf = 0;
      followBottom();
    } else {
      setScroll(Math.max(0, document.documentElement.scrollHeight - window.innerHeight));
    }
    pinBlock();
  }

  function followBottom(holdMs?: number): void {
    if (reduceMotion.matches) {
      if (stickToBottom) scrollToBottom(false);
      return;
    }
    loopUntil = Math.max(loopUntil, performance.now() + (holdMs || 0));
    if (!loopRaf) {
      loopLast = performance.now();
      loopContent = contentHeight();
      loopRaf = requestAnimationFrame(scrollFrame);
    }
  }

  function followNow(before: number): void {
    if (reduceMotion.matches) { scrollToBottom(false); return; }
    if (loopRaf) cancelAnimationFrame(loopRaf);
    else { loopLast = performance.now(); loopContent = before; }
    scrollFrame(performance.now());
  }

  function scrollFrame(now: number): void {
    loopRaf = 0;
    if (appState.screen !== "chat") { bottomJump = null; pin = null; arrived(); return; }
    if (arriveUntil) {
      const target = Math.max(0, contentHeight() - window.innerHeight);
      if (!stickToBottom || now > arriveUntil) arrived();
      else if (appState.refreshing || (appState.loading && !appState.itemsMap.size) || deps.isFillingOlder()) {
        arriveOk = 0;
        if (Math.abs(window.scrollY - target) >= 1) setScroll(target);
      } else if (Math.abs(window.scrollY - target) < 1) {
        if (++arriveOk >= 2) arrived();
      } else {
        arriveOk = 0;
        setScroll(target);
      }
    }
    for (const fold of folds.values()) fold.advance(now);
    // The exponential glide cannot overshoot. Count the full interval when
    // layout stalls the main thread while a large reply finishes unfolding.
    const dt = Math.max(0, now - loopLast);
    loopLast = now;
    holdPin(now, holdFloor(now));
    easeFloor(now);
    let gliding = false;
    if (!stickToBottom || settling(now)) bottomJump = null;
    else {
      releasedAt = 0;
      const target = Math.max(0, contentHeight() - window.innerHeight);
      const y = window.scrollY;
      const d = target - y;
      const grew = loopContent ? Math.max(0, contentHeight() - loopContent) : 0;
      const dockGrew = dockGrowth;
      dockGrowth = 0;
      const activeAnims = folds.size + deps.getActiveHeightAnims();
      const glidingDock = now < dockGlideUntil && activeAnims === 0 && dockGrew === 0;
      const trackGrew = glidingDock ? 0 : Math.max(dockGrew, activeAnims > 0 || grew <= 24 ? grew : 0);
      const nonDockJump = Math.max(0, grew - dockGrew);
      if (!bottomJump && nonDockJump > 24 && activeAnims === 0 && now >= snapUntil && d >= 2) {
        const jump: BottomJump = bottomJump = { start: performance.now(), end: target, gap: d, force: false };
        window.setTimeout(() => {
          if (bottomJump === jump) {
            jump.force = true;
            followNow(loopContent);
          }
        }, jumpMs + 16);
      }
      let jumpStep = 0;
      if (bottomJump) {
        const { start, gap, end, force } = bottomJump;
        const p = Math.min(1, Math.max(0, (performance.now() - start) / jumpMs));
        if (force || p >= 1 || Math.min(target, end) - y < 2) {
          jumpStep = Math.max(0, target - y);
          bottomJump = null;
        } else {
          const remain = 1 - (1 - Math.exp(-jumpK * p)) / jumpNorm;
          jumpStep = end - gap * remain - y;
        }
      }
      if (d >= 0.5) {
        const rem = Math.max(0, d - trackGrew);
        const catchup = rem > 0 ? Math.min(rem, Math.max(1, rem * (1 - Math.exp(-dt / glideMs)))) : 0;
        setScroll(d < 2 || now < snapUntil ? target : y + Math.min(d, Math.max(1, trackGrew + catchup, jumpStep, d * (1 - Math.exp(-dt / glideMs)))));
        gliding = true;
      }
    }
    pinBlock();
    loopContent = contentHeight();
    reportContentHeight();
    if (folds.size || gliding || arriveUntil || now < loopUntil || (stickToBottom && settling(now)) ||
        (floorHeight() > 0 && (!appState.working || floorEasing || dockShrinkImmediate || now - floorSteadyAt >= 1800))) {
      clearFloorEaseTimer();
      loopRaf = requestAnimationFrame(scrollFrame);
    } else if (floorHeight() > 0 && appState.working) {
      scheduleFloorEaseWake(now);
    }
  }

  // ---- Composer state & dock sync ------------------------------------------
  const { composerState, pushComposerState } = createComposerState(appState, postToSwift);

  function trayHeight(): number {
    return pendingTray && !pendingTray.hidden ? Math.ceil(pendingTray.getBoundingClientRect().height) + 8 : 0;
  }

  function clearDockDeferTimer(): void {
    if (dockDeferTimer) {
      window.clearTimeout(dockDeferTimer);
      dockDeferTimer = 0;
    }
  }

  function flushDeferredDock(): void {
    clearDockDeferTimer();
    if (!dockLayoutDeferred) return;
    dockLayoutDeferred = false;
    viewportBusyUntil = 0;
    syncDock(0, { deferLayout: false });
  }

  function syncDock(duration?: number, opts?: { deferLayout?: boolean; ackSeq?: number; spring?: boolean }): void {
    const rootStyle = document.documentElement.style;
    const covers = dockState.covers;
    const h = covers > 0 ? Math.round(covers + trayHeight()) : 0;
    if (dockLayoutDeferred && opts?.deferLayout === undefined && viewportBusyUntil > 0 && performance.now() >= viewportBusyUntil) {
      clearDockDeferTimer();
      dockLayoutDeferred = false;
    }
    const deferLayout = opts?.deferLayout ?? dockLayoutDeferred;
    rootStyle.setProperty("--dock-dur", `${Math.max(0, Math.round((duration || 0) * 1000))}ms`);
    // The panel's own spring when it changes height, the keyboard's curve otherwise.
    if (opts?.spring) rootStyle.setProperty("--dock-ease", "var(--ease-surface)");
    else rootStyle.removeProperty("--dock-ease");
    rootStyle.setProperty("--dock-float", `${h}px`);
    rootStyle.setProperty("--kb-offset", `${dockState.keyboard}px`);
    let panelChanged = false;
    if (dockState.panel) {
      const [x, w, ph] = dockState.panel;
      const nextKey = `${x},${w},${ph}`;
      panelChanged = nextKey !== dockPanelKey;
      dockPanelKey = nextKey;
      if (w > 0) {
        rootStyle.setProperty("--panel-x", `${x}px`);
        rootStyle.setProperty("--panel-w", `${w}px`);
      } else {
        rootStyle.removeProperty("--panel-x");
        rootStyle.removeProperty("--panel-w");
      }
      const mask = covers > 0 ? Math.max(0, covers - ph / 2) : 0;
      rootStyle.setProperty("--composer-mask-height", `${mask}px`);
      rootStyle.setProperty("--composer-mask-fade", `${Math.min(mask, ph / 2)}px`);
      if (composerMask) composerMask.hidden = mask <= 0;
    }
    const ackSeq = opts?.ackSeq;
    const sendAck = () => {
      if (typeof ackSeq === "number") {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          postToSwift({ action: "dockApplied", seq: ackSeq });
        }));
      }
    };
    if (deferLayout) {
      if (panelChanged) window.dispatchEvent(new Event("swarm:dock"));
      sendAck();
      return;
    }
    rootStyle.setProperty("--native-dock", `${covers}px`);
    const heightChanged = h !== dockReported;
    if (!heightChanged) {
      if (panelChanged) window.dispatchEvent(new Event("swarm:dock"));
      sendAck();
      return;
    }
    const durMs = Math.max(0, Math.round((duration || 0) * 1000));
    const animateDock = durMs > 0 && !reduceMotion.matches && !document.hidden && appState.screen === "chat";
    let preserveDockShrink = false;
    if (appState.screen === "chat" && dockReported >= 0 && h > dockReported + 0.5) {
      dockShrinkImmediate = false;
      if (animateDock) {
        dockGlideUntil = Math.max(dockGlideUntil, performance.now() + durMs);
      } else {
        dockGrowth += h - dockReported;
      }
    }
    if (appState.screen === "chat" && dockReported >= 0 && h < dockReported - 0.5 && performance.now() > floorKeepUntil) {
      const shrink = dockReported - h;
      if (animateDock) {
        floorTotal = Math.max(floorTotal, contentHeight());
        preserveDockShrink = true;
        dockShrinkImmediate = true;
      } else {
        dockShrinkImmediate = false;
        floorTotal = Math.max(contentHeight() - shrink, floorTotal - shrink);
      }
    }
    dockReported = h;
    rootStyle.setProperty("--dock-height", `${h}px`);
    window.dispatchEvent(new Event("swarm:dock"));
    reportContentHeight();
    sendAck();
    if (appState.screen !== "chat") return;
    stabilize();
    if (preserveDockShrink) floorSteadyAt = 0;
    followBottom(Math.max(120, animateDock ? durMs + 110 : 120));
  }

  function receiveDock(msg: Record<string, unknown>): void {
    const prevKeyboard = dockState.keyboard;
    dockState.covers = Math.max(0, Number(msg.height) || 0);
    dockState.keyboard = Math.max(0, Number(msg.keyboard) || 0);
    if (Array.isArray(msg.panel) && msg.panel.length >= 3) {
      dockState.panel = msg.panel.map((v) => Number(v) || 0);
    }
    const kbOpen = dockState.keyboard > 0;
    const kbChanged = Math.abs(dockState.keyboard - prevKeyboard) > 0.5;
    if (kbOpen !== lastKbOpen) {
      lastKbOpen = kbOpen;
      document.documentElement.classList.toggle("keyboard-open", kbOpen);
    }
    const duration = Number(msg.duration) || 0;
    const keyboardAnimating = !msg.settled && (
      msg.keyboardMoving === true ||
      (duration > 0 && msg.keyboardMoving !== false && kbChanged) ||
      (dockLayoutDeferred && msg.keyboardMoving !== false && !kbChanged && kbOpen)
    );
    dockLayoutDeferred = keyboardAnimating;
    clearDockDeferTimer();
    if (msg.settled) {
      viewportBusyUntil = 0;
    } else if (keyboardAnimating) {
      if (!touchMoved) releasedAt = 0;
      const busyMs = Math.max(duration * 1000, 300) + 500;
      viewportBusyUntil = performance.now() + busyMs;
      // Self-heal if native drops `settled` (e.g. interactive dismiss or view detachment).
      dockDeferTimer = window.setTimeout(flushDeferredDock, busyMs);
    }
    const ackSeq = typeof msg.dockSeq === "number" ? msg.dockSeq : undefined;
    syncDock(duration, { deferLayout: keyboardAnimating, ackSeq, spring: msg.spring === true && !keyboardAnimating });
    if (msg.settled && appState.screen === "chat") followBottom(120);
    if (kbOpen) deps.dismissLiveCard();
  }

  const composer = {
    setCanContinue(on: boolean) { composerState.canContinue = Boolean(on); pushComposerState(); },
    setStopping(on: boolean) { composerState.stopping = Boolean(on); pushComposerState(); },
    setBelow(badge: string | null) { composerState.below = badge == null ? null : String(badge); pushComposerState(); },
    setProgress(steps: ProgressRow[] | null | undefined, expanded: boolean, hasProgress = false) {
      const count = steps?.length
        ? `${steps.filter((r) => r.step.status === "completed").length}/${steps.length}`
        : hasProgress ? t("Progress") : "";
      composerState.progress = steps ? { count, expanded: Boolean(expanded), wide: steps.length >= 10 } : null;
      pushComposerState();
    },
    insertQuote(
      text: string,
      opts: {
        focus?: boolean;
        unique?: boolean;
        preserveWhitespace?: boolean;
        note?: string;
        sourceKind?: string;
        sourceLabel?: string;
        sourceLocation?: string;
        sourceLines?: string;
        before?: string;
        after?: string;
      } = {},
    ) {
      const fromDocument = opts.sourceKind === "file" || opts.sourceKind === "artifact";
      if (!fromDocument && (appState.screen !== "chat" || appState.readOnly)) return;
      const msg: Record<string, unknown> = {
        action: "composerQuote",
        draftId: appState.draftId,
        text: String(text || ""),
        focus: opts.focus !== false,
        unique: Boolean(opts.unique),
        preserveWhitespace: Boolean(opts.preserveWhitespace),
      };
      if (opts.note) msg.note = opts.note;
      if (opts.sourceKind) msg.sourceKind = opts.sourceKind;
      if (opts.sourceLabel) msg.sourceLabel = opts.sourceLabel;
      if (opts.sourceLocation) msg.sourceLocation = opts.sourceLocation;
      if (opts.sourceLines) msg.sourceLines = opts.sourceLines;
      if (opts.before) msg.before = opts.before;
      if (opts.after) msg.after = opts.after;
      postToSwift(msg);
    },
    syncHeight: () => syncDock(),
  };

  function belowBadge(): string {
    const st = appState.look && appState.look.state ? String(appState.look.state) : "";
    if (appState.question || st === "asking") return "waiting";
    if (belowUnread) return "unread";
    return "";
  }

  function hideChatNav(): void {
    belowUnread = false;
    lastTailKey = "";
    dockGlideUntil = 0;
    dockShrinkImmediate = false;
    composer.setBelow(null);
    composer.setCanContinue(false);
  }

  function syncBackBottom(): void {
    if (appState.screen !== "chat" || !deps.getTranscriptEl()) {
      belowUnread = false;
      composer.setBelow(null);
      return;
    }
    const dist = distanceFromBottom();
    if (stickToBottom || dist <= 60) belowUnread = false;
    // The host draws this button outside the page. Leave room for its badge
    // and keep it behind modal views even when the page is a short iframe.
    const show = !stickToBottom && dist > 120 && innerHeight >= 56 && !document.querySelector("dialog[open]");
    composer.setBelow(show ? belowBadge() : null);
  }

  function scheduleNavSync(): void {
    if (navSyncRaf) return;
    navSyncRaf = requestAnimationFrame(() => {
      navSyncRaf = 0;
      if (appState.screen !== "chat") return;
      syncBackBottom();
    });
  }

  function markUserSending(): void {
    const now = performance.now();
    floorKeepUntil = now + 900;
    if (appState.screen === "chat" && (stickToBottom || distanceFromBottom() <= 120)) {
      stickToBottom = true;
      belowUnread = false;
      lastReaderScroll = -1e9;
      releasedAt = 0;
      sendFollowUntil = now + 1500;
      syncBackBottom();
    }
  }

  function continueTurn(): void {
    if (appState.screen !== "chat" || appState.readOnly || appState.working) return;
    markUserSending();
    composer.setCanContinue(false);
    postToSwift({ action: "send", sessionId: appState.sessionId, text: t("Continue"), mode: "steer", attachments: [] });
  }

  function syncVisualViewport(): void {
    const vv = window.visualViewport;
    const vw = window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const widthChanged = Math.abs(vw - lastViewportWidth) > 20;
    if (widthChanged) {
      lastViewportWidth = vw;
      if (appState.screen === "chat") { floorGiving = true; floorTotal = contentHeight(); setFloor(0); }
    }
    deps.setUserClampHeight(vh);
    const vhPx = Math.round(vh);
    const heightChanged = vhPx !== lastVvHeight;
    if (heightChanged) {
      lastVvHeight = vhPx;
      document.documentElement.style.setProperty("--vv-height", `${vhPx}px`);
    }
    if (widthChanged || heightChanged) {
      deps.syncPendingScrollable();
      syncDock();
      if (appState.screen === "chat" && stickToBottom) followBottom();
    }
  }

  // ---- Window & ResizeObserver listeners -----------------------------------
  document.addEventListener("toggle", scheduleNavSync, true);
  document.addEventListener("close", scheduleNavSync, true);
  window.addEventListener("resize", () => {
    syncVisualViewport();
    if (appState.screen === "chat") {
      followBottom(120);
      syncBackBottom();
    }
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncVisualViewport);
    window.visualViewport.addEventListener("scroll", syncVisualViewport);
  }

  window.addEventListener("touchstart", () => { touching = true; touchMoved = false; }, { passive: true });
  window.addEventListener("touchmove", () => { touchMoved = true; }, { passive: true });
  const untouch = () => {
    touching = false;
    lastNativeScroll = performance.now();
    releasedAt = !touchMoved && lastNativeScroll < viewportBusyUntil ? 0 : lastNativeScroll;
    if (appState.screen === "chat") followBottom();
  };
  window.addEventListener("touchend", untouch, { passive: true });
  window.addEventListener("touchcancel", untouch, { passive: true });

  function readerGoesUp(): void {
    if (appState.screen !== "chat" || (distanceFromBottom() <= 0 && window.scrollY <= 0)) return;
    stickToBottom = false;
  }

  window.addEventListener("wheel", (e) => {
    lastReaderScroll = performance.now();
    wheel.start(e, lastReaderScroll, lastScrollY);
    if (e.deltaY < 0) readerGoesUp();
  }, { passive: true });

  window.addEventListener("keydown", (e) => {
    const typing = (e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable]");
    if (!/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key) || typing) return;
    lastScrollKey = lastReaderScroll = performance.now();
    if (/^(PageUp|Home|ArrowUp)$/.test(e.key) || (e.key === " " && e.shiftKey)) readerGoesUp();
  }, true);

  root.addEventListener("focusin", e => {
    // Chromium scrolls a keyboard target into view before focusin, WebKit
    // follows it afterwards. Treat that scroll like keyboard navigation.
    if (appState.screen !== "chat" || !(e.target instanceof Element) || !e.target.matches(":focus-visible")) return;
    const rect = e.target.getBoundingClientRect();
    if (window.scrollY !== lastScrollY || rect.top < 0 || rect.bottom > innerHeight) lastReaderScroll = performance.now();
  });

  function isReaderScroll(): boolean {
    const now = performance.now();
    return touching || releasedAt > 0 || wheel.active(now) || now - lastScrollKey < 600 ||
      now - lastReaderScroll < 160;
  }

  window.addEventListener("scroll", () => {
    const y = window.scrollY;
    const now = performance.now();
    const own = isAutoScrolling && Math.abs(y - ownScrollY) < 1;
    const input = isReaderScroll();
    const tail = wheel.scroll(lastScrollY, y, own, input);
    const reader = !own && (input || (tail && !folds.size && contentHeight() === floorLastN));
    if (reader) {
      if (touching || releasedAt > 0) lastNativeScroll = now;
      else lastReaderScroll = now;
      const end = document.documentElement.scrollHeight - window.innerHeight;
      if (y < lastScrollY - 0.5 && y < end - 1) stickToBottom = false;
      else if (distanceFromBottom() <= 60) stickToBottom = true;
      // An active scrollFrame refreshes the visible blocks. When idle, refresh them here
      // so the next reflow doesn't compensate for wrapping all the way to the old anchor.
      if (pin && loopRaf) pin.y = y;
      else pinBlock();
      if (floorEasing) setFloorEasing(false);
      if (floorHeight() > 0) holdFloor(now);
      if (appState.screen === "chat") deps.onReaderScroll(appState.hasOlder && !stickToBottom);
    } else if (!own && appState.screen === "chat") {
      followBottom(120);
    }
    lastScrollY = y;
    scheduleNavSync();
  }, { passive: true });

  const contentObserver = new ResizeObserver(() => {
    if (appState.screen !== "chat") return;
    reportContentHeight();
    if (folds.size || deps.getActiveHeightAnims() > 0) {
      followBottom(120);
      return;
    }
    stabilize();
    const now = performance.now();
    if (stickToBottom && !settling(now) && now < snapUntil) {
      const target = Math.max(0, contentHeight() - window.innerHeight);
      if (target - window.scrollY >= 0.5) { setScroll(target); pinBlock(); }
    }
    followBottom(120);
  });
  contentObserver.observe(root, { box: "border-box" });
  if (pendingTray) new ResizeObserver(() => syncDock()).observe(pendingTray);

  installFileDropForwarder(dropRing, appState, postToSwift);

  return {
    composer,
    dockState,
    distanceFromBottom,
    jumpTo(y: number, destination?: HTMLElement) {
      bottomJump = null;
      resetReaderInput();
      snapUntil = 0;
      setScroll(Math.max(0, y));
      stickToBottom = distanceFromBottom() < 1;
      pin = null; // A jump supersedes the position captured at the start of a fold.
      pinBlock(destination);
      syncBackBottom();
    },
    setUnreadCount(count: number) {
      if (composerState.belowUnreadCount === count) return;
      composerState.belowUnreadCount = count;
      if (count) belowUnread = true;
      syncBackBottom();
    },
    scrollToBottom,
    settling,
    setScroll,
    syncTopFade,
    getSafeTop,
    getSafeBottom,
    readableBottom,
    hasJumpButton: () => composerState.below !== null,
    hasHardwareKeyboard,
    setHardwareKeyboard,
    syncVisualViewport,
    trackCardFold,
    pinBlock,
    floorHeight,
    contentHeight,
    setFloor,
    preserveFloor,
    holdFloor,
    stabilize,
    isArriving,
    prepareArrive,
    arrive,
    arriveInstant,
    followBottom,
    followNow,
    syncDock,
    receiveDock,
    flushDeferredDock,
    reportContentHeight,
    resetReportedContentHeight() { lastReportedContentHeight = -1; },
    pushComposerState,
    hideChatNav,
    syncBackBottom,
    scheduleNavSync,
    markUserSending,
    continueTurn,
    triggerSendJump: startBottomJump,
    isStickToBottom: () => stickToBottom,
    setStickToBottom: (v: boolean) => { stickToBottom = v; wheel.reset(); },
    isAutoScrolling: () => isAutoScrolling,
    isReaderScroll,
    isLoopActive: () => Boolean(loopRaf),
    isFloorEasing: () => floorEasing,
    getFloorTotal: () => floorTotal,
    setFloorTotal: (v: number) => { floorTotal = v; },
    getPin: () => pin,
    getFoldAnchor: () => foldAnchor,
    setFoldAnchor: (a: FoldAnchor | null) => { foldAnchor = a; },
    setInRenderChat: (v: boolean) => { inRenderChat = v; },
    getSendFollowUntil: () => sendFollowUntil,
    setSendFollowUntil: (v: number) => { sendFollowUntil = v; },
    getSnapUntil: () => snapUntil,
    setSnapUntil: (v: number) => { snapUntil = v; },
    getFromPlaceholder: () => fromPlaceholder,
    setFromPlaceholder: (v: boolean) => { fromPlaceholder = v; },
    isKbOpen: () => lastKbOpen,
    getLastTailKey: () => lastTailKey,
    setLastTailKey: (k: string) => { lastTailKey = k; },
    setBelowUnread: (v: boolean) => { belowUnread = v; },
  };
}

export type ScrollController = ReturnType<typeof createScrollController>;
