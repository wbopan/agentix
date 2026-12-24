// Shared motion primitives for all Agentix in-app web views (index.html, pages.html, channels.html).
// Keeps every overlay, geometry morph, content reveal, and panel swap on the same tokens, curves,
// WebKit start-time lag compensation, and prefers-reduced-motion handling.
(() => {
  "use strict";

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const activeMorphs = new WeakMap();
  const activePresents = new WeakMap();
  const activeGhosts = new WeakMap();
  const presentSeq = new WeakMap();

  const EASE_OUT = "cubic-bezier(.2, .8, .2, 1)";
  const EASE_SPRING = "cubic-bezier(.22, 1, .36, 1)";
  const EASE_IN = "cubic-bezier(.4, 0, 1, 1)";

  function reduced() {
    return reduceMotion.matches || document.hidden;
  }

  // WebKit binds WAAPI startTime to the start of the frame; when synchronous render/layout took
  // tens of milliseconds, advance startTime to now so Frame 1 does not jump past half completion.
  function syncStart(anim) {
    if (!anim || !document.timeline || typeof document.timeline.currentTime !== "number") return;
    const tl = document.timeline.currentTime;
    const lag = performance.now() - tl;
    if (lag > 4 && lag < 120) {
      try {
        anim.startTime = tl + lag;
        // A start in the future leaves the animation in its before phase for this frame: without a
        // backwards fill the element paints its end state first (a block grown in from 0 showed at
        // full height for one frame, then collapsed).
        const effect = anim.effect;
        const fill = effect && effect.getTiming ? effect.getTiming().fill : "";
        if (fill === "none" || fill === "auto") effect.updateTiming({ fill: "backwards" });
      } catch (_) {}
    }
  }

  function effectiveRadius(raw, rect) {
    const px = parseFloat(raw);
    if (!Number.isFinite(px) || !rect) return raw || "";
    const maxR = Math.max(0, Math.min(rect.width, rect.height) / 2);
    return `${Math.round(Math.min(px, maxR) * 10) / 10}px`;
  }

  // Unified overlay presentation (menus, dialogs, toasts, banners, drop rings, popovers).
  // Uses individual `translate`/`scale` properties so existing `transform` centering is preserved.
  function presentFrames(variant, opening, speed) {
    const scale = speed > 0 ? speed : 1;
    const dur = (ms) => Math.round(ms / scale);
    if (variant === "pop") {
      const a = { opacity: 0, translate: "0 4px", scale: "0.95" };
      const b = { opacity: 1, translate: "0 0", scale: "1" };
      return {
        frames: opening ? [a, b] : [b, a],
        duration: dur(opening ? 200 : 150),
        easing: opening ? EASE_SPRING : EASE_IN,
      };
    }
    if (variant === "toast") {
      const a = { opacity: 0, translate: "0 8px", scale: "0.96" };
      const b = { opacity: 1, translate: "0 0", scale: "1" };
      return {
        frames: opening ? [a, b] : [b, a],
        duration: dur(opening ? 220 : 150),
        easing: opening ? EASE_SPRING : EASE_IN,
      };
    }
    if (variant === "pill") {
      const a = { opacity: 0, translate: "0 4px", scale: "0.94" };
      const b = { opacity: 1, translate: "0 0", scale: "1" };
      return {
        frames: opening ? [a, b] : [b, a],
        duration: dur(opening ? 200 : 150),
        easing: opening ? EASE_SPRING : EASE_IN,
      };
    }
    const a = { opacity: 0 };
    const b = { opacity: 1 };
    return {
      frames: opening ? [a, b] : [b, a],
      duration: dur(150),
      easing: opening ? EASE_OUT : EASE_IN,
    };
  }

  function clearGhost(el) {
    const g = activeGhosts.get(el);
    if (g) {
      g.remove();
      activeGhosts.delete(el);
    }
  }

  function spawnExitGhost(el, spec) {
    if (!el.parentNode || !el.isConnected) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    clearGhost(el);
    const ghost = el.cloneNode(true);
    ghost.removeAttribute("id");
    ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    ghost.setAttribute("aria-hidden", "true");
    ghost.dataset.motionGhost = "1";
    ghost.inert = true;
    ghost.style.pointerEvents = "none";
    el.parentNode.insertBefore(ghost, el.nextSibling);
    activeGhosts.set(el, ghost);
    const anim = ghost.animate(spec.frames, { duration: spec.duration, easing: spec.easing, fill: "forwards" });
    syncStart(anim);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (activeGhosts.get(el) === ghost) activeGhosts.delete(el);
      ghost.remove();
    };
    anim.addEventListener("finish", cleanup, { once: true });
    anim.addEventListener("cancel", cleanup, { once: true });
    setTimeout(cleanup, spec.duration + 90);
    return anim;
  }

  function present(el, open, variant = "fade", opts = {}) {
    if (!el) return null;
    const seq = (presentSeq.get(el) || 0) + 1;
    presentSeq.set(el, seq);

    const prev = activePresents.get(el);
    if (prev) {
      prev.cancel();
      activePresents.delete(el);
    }
    clearGhost(el);

    const animate = opts.animate !== false && !reduced();

    if (open) {
      const wasOpen = !el.hidden && el.dataset.motionOpen === "1";
      el.hidden = false;
      el.inert = false;
      el.dataset.motionOpen = "1";
      if (wasOpen || !animate || !el.isConnected) {
        if (opts.onDone) opts.onDone();
        return null;
      }
      const spec = presentFrames(variant, true, opts.speed);
      const anim = el.animate(spec.frames, { duration: spec.duration, easing: spec.easing, fill: "backwards" });
      syncStart(anim);
      activePresents.set(el, anim);
      const finish = () => {
        if (activePresents.get(el) === anim) activePresents.delete(el);
        if (presentSeq.get(el) === seq && opts.onDone) opts.onDone();
      };
      anim.addEventListener("finish", finish, { once: true });
      anim.addEventListener("cancel", () => {
        if (activePresents.get(el) === anim) activePresents.delete(el);
      }, { once: true });
      return anim;
    }

    el.dataset.motionOpen = "0";
    if ((el.hidden && !opts.remove) || !el.isConnected || !animate) {
      el.inert = false;
      if (opts.remove) el.remove();
      else el.hidden = true;
      if (opts.onDone) opts.onDone();
      return null;
    }

    const spec = presentFrames(variant, false, opts.speed);
    if (!opts.remove && opts.immediateHide !== false) {
      // Spawn a non-interactive visual ghost to fade out while hiding the real node immediately
      // so keyboard/click routing and DOM state stay synchronous and race-free.
      const anim = spawnExitGhost(el, spec);
      el.hidden = true;
      el.inert = false;
      if (opts.onDone) opts.onDone();
      return anim;
    }

    el.inert = true;
    el.style.pointerEvents = "none";
    const anim = el.animate(spec.frames, { duration: spec.duration, easing: spec.easing, fill: "forwards" });
    syncStart(anim);
    activePresents.set(el, anim);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (activePresents.get(el) === anim) activePresents.delete(el);
      if (presentSeq.get(el) !== seq) return;
      try { anim.cancel(); } catch (_) {}
      el.inert = false;
      el.style.pointerEvents = "";
      if (opts.remove) el.remove();
      else el.hidden = true;
      if (opts.onDone) opts.onDone();
    };
    anim.addEventListener("finish", finish, { once: true });
    setTimeout(finish, spec.duration + 90);
    return anim;
  }

  // Unified geometry morph primitive: interpolates real width/height/border-radius via WAAPI
  // without transform-squashing text.
  function morphFrom(el, beforeRect, beforeRadius, opts = {}) {
    if (!el || !el.isConnected || reduced() || !beforeRect) return null;
    const prev = activeMorphs.get(el);
    if (prev) prev.cancel();
    const afterRect = opts.toRect || el.getBoundingClientRect();
    const afterRadiusRaw = opts.toRadius != null ? opts.toRadius : getComputedStyle(el).borderRadius;
    const fromR = effectiveRadius(beforeRadius, beforeRect);
    const toR = effectiveRadius(afterRadiusRaw, afterRect);
    const morphWidth = opts.morphWidth !== false;
    const dw = morphWidth ? Math.abs(afterRect.width - beforeRect.width) : 0;
    const dh = Math.abs(afterRect.height - beforeRect.height);
    const hasCustomStyle = Boolean(opts.fromStyle || opts.toStyle);
    if (dw < 1 && dh < 1 && fromR === toR && !hasCustomStyle) return null;

    if (opts.onBeforeAnimate) opts.onBeforeAnimate(beforeRect, afterRect);

    const fromFrame = Object.assign({ height: `${beforeRect.height}px`, overflow: "hidden" }, opts.fromStyle || {});
    const toFrame = Object.assign({ height: `${afterRect.height}px`, overflow: "hidden" }, opts.toStyle || {});
    if (morphWidth && (dw >= 1 || hasCustomStyle)) {
      fromFrame.width = `${beforeRect.width}px`;
      toFrame.width = `${afterRect.width}px`;
    }
    if (fromR && toR && (fromR !== toR || hasCustomStyle)) {
      fromFrame.borderRadius = fromR;
      toFrame.borderRadius = toR;
    }

    const duration = opts.duration || 280;
    const easing = opts.easing || EASE_SPRING;
    const anim = el.animate([fromFrame, toFrame], { duration, easing, fill: "backwards" });
    syncStart(anim);
    activeMorphs.set(el, anim);
    const clear = () => { if (activeMorphs.get(el) === anim) activeMorphs.delete(el); };
    anim.addEventListener("finish", clear, { once: true });
    anim.addEventListener("cancel", clear, { once: true });
    if (opts.onTrack) opts.onTrack(anim, duration);
    return anim;
  }

  function morph(el, mutate, opts = {}) {
    if (!el || !el.isConnected || reduced()) {
      mutate();
      return null;
    }
    const prev = activeMorphs.get(el);
    if (prev) prev.cancel();
    const beforeRect = el.getBoundingClientRect();
    const beforeRadius = getComputedStyle(el).borderRadius;
    mutate();
    return morphFrom(el, beforeRect, beforeRadius, opts);
  }

  // Smooth height + opacity reveal for newly inserted rows, expansion panels, or cards.
  function reveal(el, fromHeight = 0, opts = {}) {
    if (!el || !el.isConnected || reduced()) return null;
    const to = el.offsetHeight;
    if (Math.abs(to - fromHeight) < 2) return null;
    const cs = getComputedStyle(el);
    const fromFrame = { height: `${fromHeight}px`, overflow: "hidden" };
    const toFrame = { height: `${to}px`, overflow: "hidden" };
    if (fromHeight === 0) {
      fromFrame.paddingTop = "0px";
      fromFrame.paddingBottom = "0px";
      toFrame.paddingTop = cs.paddingTop;
      toFrame.paddingBottom = cs.paddingBottom;
      if (opts.gap) {
        fromFrame.marginTop = `${-opts.gap}px`;
        toFrame.marginTop = cs.marginTop;
      }
      if (opts.fade !== false) {
        fromFrame.opacity = 0;
        toFrame.opacity = 1;
      }
    }
    const duration = opts.duration || (fromHeight === 0 ? 240 : 200);
    const animOpts = {
      duration,
      easing: opts.easing || (fromHeight === 0 ? EASE_SPRING : EASE_OUT),
      fill: "backwards",
    };
    if (opts.delay && opts.delay > 0) {
      animOpts.delay = opts.delay;
    }
    const anim = el.animate([fromFrame, toFrame], animOpts);
    syncStart(anim);
    if (opts.onTrack) opts.onTrack(anim, duration + (opts.delay || 0));
    return anim;
  }

  // Quiet opacity arrival for a container whose content was replaced (DESIGN.md "Page transitions").
  function swap(el, mutate, opts = {}) {
    if (mutate) mutate();
    if (!el || !el.isConnected || opts.animate === false || reduced()) return;
    el.classList.remove("arrive");
    void el.offsetWidth;
    el.classList.add("arrive");
  }

  function cancelMorph(el) {
    const prev = activeMorphs.get(el);
    if (prev) {
      prev.cancel();
      activeMorphs.delete(el);
    }
  }

  window.SwarmMotion = {
    reduced,
    syncStart,
    effectiveRadius,
    present,
    morphFrom,
    morph,
    cancelMorph,
    reveal,
    swap,
  };
})();
