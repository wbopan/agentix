// Explicit WAAPI box morphing, height growth, and leaving/folding block orchestration.
import type { AppState } from "./types";

export interface PinAnchor {
  el: HTMLElement;
  top: number;
  height?: number;
}

export interface PinState {
  anchors: PinAnchor[];
  readingFold: boolean;
  y: number;
}

export interface FoldAnchor {
  el: HTMLElement;
  top: number;
}

/** Chat animation playback speed (0.7x = ~1.43x duration). */
export const CHAT_MOTION_SPEED = 0.7;

export function motionMs(baseMs: number): number {
  return Math.round(baseMs / CHAT_MOTION_SPEED);
}

export const TEXT_FADE_MS = motionMs(220);

export function skipLeaving(el: Element | null): HTMLElement | null {
  let cur = el as HTMLElement | null;
  while (cur && (cur.classList.contains("leaving") || cur.classList.contains("kept"))) {
    cur = cur.nextElementSibling as HTMLElement | null;
  }
  return cur;
}

export function keptAtTop(el: HTMLElement): boolean {
  if (!el.isConnected || el.getBoundingClientRect().bottom > 0) return false;
  for (let p = el.previousElementSibling; p; p = p.previousElementSibling) {
    if (!p.classList.contains("kept")) return false;
  }
  return true;
}

export function gapAbove(el: HTMLElement): number {
  const parent = el.parentElement;
  return el.previousElementSibling && parent ? parseFloat(getComputedStyle(parent).rowGap) || 0 : 0;
}

// Drive the shared height curve on the same frame that compensates the viewport.
// When rendering stalls, do not skip the steep first part of the spring in one paint.
export function cardFold(el: HTMLElement, animation: Animation, duration: number) {
  animation.pause();
  animation.currentTime = 0;
  let last = performance.now();
  let elapsed = 0;
  return {
    height: el.offsetHeight,
    active: true,
    advance(now: number) {
      const step = Math.max(0, now - last);
      // The back half of the curve moves only a few pixels. Let it settle on time.
      elapsed += elapsed < duration / 2 ? Math.min(50, step) : step;
      last = Math.max(last, now);
      if (el.isConnected && elapsed < duration && animation.playState !== "idle") {
        animation.currentTime = elapsed;
      } else {
        // Release the paused effect explicitly. The receipt already has its final layout.
        animation.cancel();
        this.active = false;
      }
    },
  };
}

// One projection block can span several viewports. Track the first visible card
// inside it, or the following content when the reader sees only a folding tail.
export function readerFoldAnchor(blocks: HTMLElement[], folds: ReadonlyMap<HTMLElement, unknown>): HTMLElement {
  const block = blocks[0];
  const cards = Array.from(block.querySelectorAll<HTMLElement>(".live-decision, .widget-draft"));
  for (const card of cards) {
    const rect = card.getBoundingClientRect();
    if (rect.bottom > 0 && (rect.top >= 0 || !folds.has(card))) return card;
  }
  return cards.length && blocks[1] ? blocks[1] : block;
}

export function layoutDocTop(el: HTMLElement): number {
  const parent = el.offsetParent as HTMLElement | null;
  if (parent && el.classList.contains("live-decision")) return layoutDocTop(parent) + el.offsetTop;
  if (parent && parent.classList.contains("transcript-blocks")) {
    return parent.getBoundingClientRect().top + window.scrollY + el.offsetTop;
  }
  return el.getBoundingClientRect().top + window.scrollY;
}

function isCardBlock(el: HTMLElement): boolean {
  const type = el.dataset.blockType;
  return type === "widget" || type === "card" || type === "outputs";
}

export function captureAnchors(blocks: HTMLElement[], bottom: boolean, getSafeTop: () => number): PinAnchor[] {
  const first = blocks[0];
  if (!bottom && blocks.length > 1 && isCardBlock(first)) {
    // A clipped tail shorter than one line cannot hold the reader's place.
    // Prefer the following message, but keep the top of a tall card stable
    // when the reader is partway through it.
    const rect = first.getBoundingClientRect();
    const top = getSafeTop();
    if (rect.top < top && rect.bottom < top + parseFloat(getComputedStyle(first).lineHeight)) {
      blocks = blocks.slice(1);
    }
  }
  // A tail card can grow without moving its top. Track its lower edge so
  // hydration stays in view, while new messages and dock changes keep their glide.
  return blocks.map(el => ({
    el, top: layoutDocTop(el), height: bottom && isCardBlock(el) ? el.offsetHeight : undefined,
  }));
}

export function pinMovement(pin: PinState, bottom: boolean, fold: FoldAnchor | null): number | undefined {
  const anchor = pin.anchors.find(({ el }) => el.isConnected && !el.classList.contains("leaving") && !el.classList.contains("kept"));
  if (!anchor) return;
  const top = layoutDocTop(anchor.el);
  if (bottom && fold?.el === anchor.el) return top - fold.top - pin.y;
  const growth = bottom && anchor.height !== undefined ? anchor.el.offsetHeight - anchor.height : 0;
  return top - anchor.top + growth;
}

export function anchorAbove(el: HTMLElement, anchor: HTMLElement | null): boolean {
  return Boolean(anchor && (el.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING));
}

export function syncAnimStart(anim: Animation | null | undefined): void {
  if (anim) window.SwarmMotion?.syncStart(anim);
}

export function syncElementAnims(el: HTMLElement | null | undefined): void {
  if (!el || !el.isConnected || !el.getAnimations) return;
  for (const anim of el.getAnimations({ subtree: true })) {
    if (anim.playState === "running" || anim.pending) {
      syncAnimStart(anim);
    }
  }
}

export interface MotionDeps {
  appState: AppState;
  reduceMotion: MediaQueryList;
  getTranscriptEl: () => HTMLElement | null;
  isStickToBottom: () => boolean;
  getPin: () => PinState | null;
  setFoldAnchor: (a: FoldAnchor | null) => void;
  getFoldAnchor: () => FoldAnchor | null;
  preserveFloor: (delta: number) => void;
  getFloorHeight: () => number;
  setFloor: (h: number) => void;
  getFloorTotal: () => number;
  setFloorTotal: (h: number) => void;
  contentHeight: () => number;
  holdFloor: (now: number) => boolean;
  stabilize: () => void;
  followBottom: (holdMs?: number) => void;
  onRemoveElement: (el: HTMLElement) => void;
}

export function createMotionController(deps: MotionDeps) {
  let activeHeightAnims = 0;

  function visiblePinAnchors(fromBottom: boolean): HTMLElement[] {
    const transcriptEl = deps.getTranscriptEl();
    if (!transcriptEl) return [];
    const slot = transcriptEl.querySelector<HTMLElement>("[data-slot='blocks']");
    if (!slot) return [];
    const out: HTMLElement[] = [];
    if (fromBottom) {
      for (let el = slot.lastElementChild as HTMLElement | null; el && out.length < 6; el = el.previousElementSibling as HTMLElement | null) {
        if (el.classList.contains("leaving") || el.classList.contains("kept") || el.classList.contains("meta-host") ||
            el.dataset.blockId === "live" || el.dataset.blockType === "source") continue;
        if (el.getBoundingClientRect().top < window.innerHeight) out.push(el);
      }
    } else {
      for (const child of Array.from(slot.children)) {
        const el = child as HTMLElement;
        if (out.length >= 6) break;
        if (el.classList.contains("leaving") || el.classList.contains("kept") || el.classList.contains("meta-host")) continue;
        if (el.getBoundingClientRect().bottom > 0) out.push(el);
      }
    }
    return out;
  }

  function unpinFirstBlock(): void {
    const pin = deps.getPin();
    if (!pin || pin.anchors.length < 2) return;
    const transcriptEl = deps.getTranscriptEl();
    const slot = transcriptEl && transcriptEl.querySelector<HTMLElement>("[data-slot='blocks']");
    let top = slot && (slot.firstElementChild as HTMLElement | null);
    while (top && (top.classList.contains("leaving") || top.classList.contains("kept") || top.classList.contains("meta-host"))) {
      top = top.nextElementSibling as HTMLElement | null;
    }
    if (top && pin.anchors[0].el === top) pin.anchors.shift();
  }

  function firstVisibleBlock(): HTMLElement | null {
    return visiblePinAnchors(false)[0] || null;
  }

  function removeEl(el: HTMLElement): void {
    deps.onRemoveElement(el);
    if (el.isConnected) el.remove();
  }

  function trackHeightAnim(anim: Animation | null | undefined, maxMs?: number): void {
    if (!anim) return;
    activeHeightAnims += 1;
    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      activeHeightAnims = Math.max(0, activeHeightAnims - 1);
    };
    anim.addEventListener("finish", finish, { once: true });
    anim.addEventListener("cancel", finish, { once: true });
    window.setTimeout(finish, (maxMs || motionMs(320)) + 160);
  }

  function animateBoxFrom(
    el: HTMLElement,
    beforeRect: DOMRect | { width: number; height: number },
    beforeRadius: string,
    opts: Record<string, unknown> = {},
  ): Animation | null {
    if (!window.SwarmMotion) return null;
    const userBefore = opts.onBeforeAnimate as ((f: DOMRect, t: DOMRect) => void) | undefined;
    const userTrack = opts.onTrack as ((a: Animation, d: number) => void) | undefined;
    return window.SwarmMotion.morphFrom(el, beforeRect, beforeRadius, {
      ...opts,
      onBeforeAnimate(fromR: DOMRect, toR: DOMRect) {
        if (toR.height < fromR.height - 1) deps.preserveFloor(fromR.height - toR.height);
        if (userBefore) userBefore(fromR, toR);
      },
      onTrack(anim: Animation, dur: number) {
        trackHeightAnim(anim, dur);
        deps.followBottom(dur + 110);
        if (userTrack) userTrack(anim, dur);
      },
    });
  }

  function morphBox(el: HTMLElement | null, mutate: () => void, opts: Record<string, unknown> = {}): Animation | null {
    if (!el || !el.isConnected || deps.reduceMotion.matches || document.hidden || !window.SwarmMotion) {
      mutate();
      return null;
    }
    window.SwarmMotion.cancelMorph(el);
    const beforeRect = el.getBoundingClientRect();
    const beforeRadius = getComputedStyle(el).borderRadius;
    mutate();
    return animateBoxFrom(el, beforeRect, beforeRadius, opts);
  }

  function growHeight(el: HTMLElement, from: number, inGap: boolean, delayMs = 0): Animation | undefined {
    if (deps.reduceMotion.matches || document.hidden || !el.isConnected) return undefined;
    const to = el.offsetHeight;
    if (Math.abs(to - from) < 2) return undefined;
    let frames: Keyframe[] = [{ height: `${from}px` }, { height: `${to}px` }];
    if (from === 0) {
      const cs = getComputedStyle(el);
      const gap = inGap ? gapAbove(el) : 0;
      frames = [
        { height: "0px", paddingTop: "0px", paddingBottom: "0px", marginTop: `${-gap}px` },
        { height: `${to}px`, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop },
      ];
    }
    for (const frame of frames) (frame as Record<string, unknown>).overflow = "hidden";
    // Scale entrance unfold slightly for tall multi-paragraph bubbles so they glide instead of ripping open.
    const duration = !inGap
      ? TEXT_FADE_MS
      : from === 0
        ? motionMs(Math.round(280 + Math.min(60, Math.max(0, (to - 320) * 0.2))))
        : motionMs(240);
    const opts: KeyframeAnimationOptions = {
      duration,
      easing: from === 0 ? "cubic-bezier(.22, 1, .36, 1)" : "cubic-bezier(.2, .8, .2, 1)",
      fill: "backwards",
    };
    if (delayMs > 0) {
      opts.delay = delayMs;
    }
    const a = el.animate(frames, opts);
    syncAnimStart(a);
    trackHeightAnim(a, duration + delayMs);
    deps.followBottom(duration + 110 + delayMs);
    return a;
  }

  function foldCommentary(rows: HTMLElement[]): void {
    const parent = rows[0].parentElement;
    const gap = parent ? parseFloat(getComputedStyle(parent).rowGap) || 0 : 0;
    const sizes: [HTMLElement, number, number][] = rows.map((el) => [el, el.getBoundingClientRect().height, el.nextElementSibling ? gap : 0]);
    const joins: HTMLElement[] = [];
    for (const [el, height, after] of sizes) {
      el.inert = true;
      el.classList.remove("fade-in");
      for (const a of el.getAnimations()) a.cancel();
      el.style.setProperty("--fold-height", `${height}px`);
      el.style.setProperty("--fold-gap", `${-after}px`);
      el.classList.add("leaving", "folding");
    }
    const answer = deps.isStickToBottom() ? visiblePinAnchors(true)[0] : null;
    const fixed: FoldAnchor | null = answer && answer.dataset.blockType === "agent"
      ? { el: answer, top: layoutDocTop(answer) - window.scrollY }
      : null;
    deps.setFoldAnchor(fixed);
    for (const el of rows) {
      const prev = el.previousElementSibling as HTMLElement | null;
      if (prev?.dataset.blockType !== "user") continue;
      const next = skipLeaving(el);
      if (next?.querySelector(":scope > .block-user:not(.with-time)")) {
        prev.classList.add("joins-next");
        next.classList.add("joins-prev");
        joins.push(prev, next);
      }
    }
    Promise.allSettled(rows.flatMap((el) => el.getAnimations().map((a) => a.finished))).then(() => {
      if (deps.getFoldAnchor() === fixed) deps.setFoldAnchor(null);
      if (!rows[0].isConnected) return;
      for (const el of rows) removeEl(el);
      for (const el of joins) el.classList.remove("joins-next", "joins-prev");
      deps.stabilize();
    });
    deps.followBottom(motionMs(320));
  }

  function crossfadeOut(el: HTMLElement): void {
    const top = el.offsetTop;
    deps.setFloorTotal(Math.max(deps.getFloorTotal(), deps.contentHeight()));
    if (deps.isStickToBottom() && deps.appState.screen === "chat") {
      deps.setFloor(deps.getFloorHeight() + el.offsetHeight + gapAbove(el));
    }
    el.inert = true;
    el.classList.remove("fade-in", "user-in", "bubble-pop", "tall");
    el.classList.add("leaving");
    el.style.position = "absolute";
    el.style.left = "0";
    el.style.right = "0";
    el.style.top = `${top}px`;
    el.style.zIndex = "1";
    deps.holdFloor(performance.now());
    const a = el.animate(
      [
        { opacity: 1, transform: "translateY(0) scale(1)" },
        { opacity: 0, transform: "translateY(-4px) scale(.985)" },
      ],
      { duration: motionMs(200), easing: "cubic-bezier(.4, 0, .2, 1)", fill: "forwards" },
    );
    syncAnimStart(a);
    let cleaned = false;
    const done = () => {
      if (cleaned) return;
      cleaned = true;
      removeEl(el);
    };
    a.onfinish = a.oncancel = done;
    window.setTimeout(done, motionMs(280));
    deps.followBottom(motionMs(260));
  }

  function leave(el: HTMLElement, animated: boolean): void {
    if (!animated || !el.isConnected || deps.reduceMotion.matches || document.hidden) {
      if (el.isConnected) deps.preserveFloor(el.offsetHeight + gapAbove(el));
      removeEl(el);
      return;
    }
    if (deps.isStickToBottom() && deps.appState.screen === "chat") {
      crossfadeOut(el);
      return;
    }
    const fromHeight = el.offsetHeight;
    const gap = gapAbove(el);
    const cs = getComputedStyle(el);
    el.inert = true;
    el.classList.remove("fade-in", "user-in", "bubble-pop", "tall");
    el.classList.add("leaving");
    const a = el.animate(
      [
        {
          height: `${fromHeight}px`,
          paddingTop: cs.paddingTop,
          paddingBottom: cs.paddingBottom,
          borderTopWidth: cs.borderTopWidth,
          borderBottomWidth: cs.borderBottomWidth,
          marginTop: cs.marginTop,
          opacity: 1,
          overflow: "hidden",
        },
        {
          height: "0px",
          paddingTop: "0px",
          paddingBottom: "0px",
          borderTopWidth: "0px",
          borderBottomWidth: "0px",
          marginTop: `${-gap}px`,
          opacity: 0,
          overflow: "hidden",
        },
      ],
      { duration: motionMs(240), easing: "cubic-bezier(.2, .8, .2, 1)", fill: "forwards" },
    );
    syncAnimStart(a);
    trackHeightAnim(a, motionMs(240));
    let cleaned = false;
    const done = () => {
      if (cleaned) return;
      cleaned = true;
      if (el.isConnected) deps.preserveFloor(el.offsetHeight + gapAbove(el));
      removeEl(el);
      if (deps.appState.screen === "chat") deps.stabilize();
    };
    a.onfinish = a.oncancel = done;
    window.setTimeout(done, motionMs(320));
    deps.followBottom(motionMs(300));
  }

  return {
    getActiveHeightAnims: () => activeHeightAnims,
    visiblePinAnchors,
    unpinFirstBlock,
    firstVisibleBlock,
    trackHeightAnim,
    animateBoxFrom,
    morphBox,
    growHeight,
    syncElementAnims,
    foldCommentary,
    crossfadeOut,
    leave,
  };
}
