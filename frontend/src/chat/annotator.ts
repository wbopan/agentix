// Claude Duet style floating Liquid Glass `Reply` capsule for Web Chat, FileViewer, and Artifact WebViews,
// plus native `selectionAnchor` bridge coordination for the native macOS/iOS Liquid Glass Reply overlay.

import type { LineRect } from "./selection";
import { lang, t } from "../shared/i18n";
import { matchLang } from "@agentix/protocol/lang";

export interface AnnotationSourceMeta {
  kind: "chat" | "file" | "artifact";
  label: string;
  location?: string;
  lines?: string;
}

export interface AnnotatorCommitPayload {
  text: string;
  note: string;
  source: AnnotationSourceMeta;
  preserveWhitespace: boolean;
}

export interface AnnotatorDeps {
  pillEl: HTMLElement;
  getSelectionText: () => string;
  getSourceMeta: () => AnnotationSourceMeta;
  shouldPreserveWhitespace: () => boolean;
  onCopy: (text: string) => void;
  onCommit: (payload: AnnotatorCommitPayload) => void;
  onDismiss: () => void;
}

export interface AnnotatorController {
  readonly isInputFocused: boolean;
  readonly isVoiceActive: boolean;
  readonly hasNote: boolean;
  open(opts?: { autoFocus?: boolean; range?: Range | null; highlightRanges?: Range[] }): void;
  reset(): void;
  canCopySelectionFromInput(): boolean;
  consumeAutoFocusSelectionChange(): boolean;
  isRecentInputInteraction(): boolean;
  handleGlobalKeydown(e: KeyboardEvent): boolean;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0?: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function setSelectionReplyHighlight(input: Range[] | Range | null): boolean {
  const cssHighlights = (globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!cssHighlights || !HighlightCtor) return false;
  const list = Array.isArray(input) ? input : (input ? [input] : []);
  const valid = list
    .filter((r) => Boolean(r && !r.collapsed && r.commonAncestorContainer.isConnected))
    .map((r) => r.cloneRange());
  if (!valid.length) {
    cssHighlights.delete("selection-reply");
    return false;
  }
  try {
    cssHighlights.set("selection-reply", new HighlightCtor(...valid));
    return true;
  } catch {
    cssHighlights.delete("selection-reply");
    return false;
  }
}

export function createAnnotatorController(deps: AnnotatorDeps): AnnotatorController {
  const { pillEl } = deps;
  const inputEl = pillEl.querySelector<HTMLInputElement>(".sel-reply-input");
  const micBtn = pillEl.querySelector<HTMLButtonElement>("[data-sel-action='voice']");
  const submitBtn = pillEl.querySelector<HTMLButtonElement>("[data-sel-action='quote']");

  let recognition: SpeechRecognitionLike | null = null;
  let recording = false;
  let commitAfterVoice = false;
  let preVoiceValue = "";
  let ignoreAutoFocusSelChange = false;
  let autoFocusClearRaf = 0;
  let lastInputInteractionAt = 0;

  const speechCtor = getSpeechRecognitionCtor();
  if (micBtn && !speechCtor) {
    micBtn.disabled = true;
  }

  function syncClasses() {
    const hasNote = Boolean(inputEl && inputEl.value.trim().length > 0);
    pillEl.classList.toggle("has-note", hasNote);
    pillEl.classList.toggle("recording", recording);
    if (micBtn) {
      micBtn.setAttribute("aria-label", recording ? t("Stop voice input") : t("Voice input"));
      micBtn.setAttribute("aria-pressed", recording ? "true" : "false");
    }
    if (inputEl) {
      inputEl.placeholder = recording ? t("Listening…") : t("Reply");
    }
  }

  function stopVoice(commit: boolean) {
    if (!recognition) {
      recording = false;
      commitAfterVoice = false;
      syncClasses();
      return;
    }
    commitAfterVoice = commit;
    try {
      if (commit) recognition.stop();
      else recognition.abort();
    } catch {
      recording = false;
      recognition = null;
      commitAfterVoice = false;
      syncClasses();
    }
  }

  function startVoice() {
    if (!speechCtor || !inputEl) return;
    if (recording) {
      stopVoice(false);
      return;
    }
    try {
      const rec = new speechCtor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = matchLang([navigator.language]) === lang() ? navigator.language : document.documentElement.lang;
      preVoiceValue = inputEl.value;
      commitAfterVoice = false;
      rec.onresult = (ev) => {
        const parts: string[] = [];
        for (let i = 0; i < ev.results.length; i += 1) {
          const t = ev.results[i]?.[0]?.transcript?.trim();
          if (t) parts.push(t);
        }
        const spoken = parts.join(" ").trim();
        const prefix = preVoiceValue.trim();
        inputEl.value = prefix && spoken ? `${prefix} ${spoken}` : (spoken || preVoiceValue);
        syncClasses();
      };
      rec.onerror = () => {
        recording = false;
        recognition = null;
        commitAfterVoice = false;
        syncClasses();
      };
      rec.onend = () => {
        const shouldCommit = commitAfterVoice;
        recording = false;
        recognition = null;
        commitAfterVoice = false;
        syncClasses();
        if (shouldCommit) commitNow();
      };
      recognition = rec;
      recording = true;
      syncClasses();
      rec.start();
    } catch {
      recording = false;
      recognition = null;
      syncClasses();
    }
  }

  function reset() {
    if (autoFocusClearRaf) {
      cancelAnimationFrame(autoFocusClearRaf);
      autoFocusClearRaf = 0;
    }
    ignoreAutoFocusSelChange = false;
    if (recording || recognition) {
      const rec = recognition;
      recognition = null;
      recording = false;
      commitAfterVoice = false;
      try { rec?.abort(); } catch { /* ignore */ }
    }
    setSelectionReplyHighlight(null);
    if (inputEl) {
      inputEl.value = "";
      if (document.activeElement === inputEl) inputEl.blur();
    }
    syncClasses();
  }

  function open(opts?: { autoFocus?: boolean; range?: Range | null; highlightRanges?: Range[] }) {
    if (opts?.highlightRanges?.length) {
      setSelectionReplyHighlight(opts.highlightRanges);
    } else if (opts?.range) {
      setSelectionReplyHighlight(opts.range);
    }
    syncClasses();
    if (opts?.autoFocus && inputEl && document.activeElement !== inputEl) {
      ignoreAutoFocusSelChange = true;
      if (autoFocusClearRaf) cancelAnimationFrame(autoFocusClearRaf);
      inputEl.focus({ preventScroll: true });
      autoFocusClearRaf = requestAnimationFrame(() => {
        autoFocusClearRaf = 0;
        ignoreAutoFocusSelChange = false;
      });
    }
  }

  function commitNow() {
    if (recording) {
      stopVoice(true);
      return;
    }
    const text = deps.getSelectionText();
    if (!text) return;
    const note = (inputEl?.value || "").trim();
    const source = deps.getSourceMeta();
    const preserveWhitespace = deps.shouldPreserveWhitespace();
    reset();
    deps.onCommit({ text, note, source, preserveWhitespace });
  }

  function canCopySelectionFromInput(): boolean {
    if (!inputEl || document.activeElement !== inputEl) return false;
    return (inputEl.selectionStart ?? 0) === (inputEl.selectionEnd ?? 0);
  }

  function consumeAutoFocusSelectionChange(): boolean {
    if (!ignoreAutoFocusSelChange) return false;
    ignoreAutoFocusSelChange = false;
    if (autoFocusClearRaf) {
      cancelAnimationFrame(autoFocusClearRaf);
      autoFocusClearRaf = 0;
    }
    return true;
  }

  function isRecentInputInteraction(): boolean {
    return performance.now() - lastInputInteractionAt < 120;
  }

  // Preserve input focus & selection when clicking capsule buttons; let the <input> handle its own pointer events.
  const preserveOnChrome = (e: Event) => {
    if (inputEl && (e.target === inputEl || inputEl.contains(e.target as Node))) return;
    e.preventDefault();
  };
  pillEl.addEventListener("mousedown", preserveOnChrome);
  pillEl.addEventListener("pointerdown", preserveOnChrome);

  pillEl.addEventListener("click", (e) => {
    e.stopPropagation();
    const target = e.target as HTMLElement;
    const actBtn = target.closest<HTMLElement>("[data-sel-action]");
    if (actBtn?.dataset.selAction === "voice") {
      startVoice();
      return;
    }
    if (actBtn?.dataset.selAction === "quote") {
      commitNow();
      return;
    }
    if (inputEl && document.activeElement !== inputEl) {
      inputEl.focus({ preventScroll: true });
    }
  });

  if (inputEl) {
    const markInputInteraction = () => { lastInputInteractionAt = performance.now(); };
    inputEl.addEventListener("pointerdown", markInputInteraction);
    inputEl.addEventListener("mousedown", markInputInteraction);
    inputEl.addEventListener("input", () => {
      markInputInteraction();
      syncClasses();
    });
    inputEl.addEventListener("keydown", (e) => {
      markInputInteraction();
      if (e.isComposing || e.keyCode === 229 || e.which === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (recording) {
          stopVoice(false);
          inputEl.value = preVoiceValue;
          syncClasses();
          return;
        }
        reset();
        deps.onDismiss();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        commitNow();
      }
    });
  }

  if (submitBtn) {
    submitBtn.setAttribute("data-sel-action", "quote");
  }

  function handleGlobalKeydown(e: KeyboardEvent): boolean {
    if (pillEl.hidden) return false;
    if (e.isComposing || e.keyCode === 229 || e.which === 229) return false;
    if (inputEl && document.activeElement === inputEl) return false;
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae !== document.documentElement &&
      ((ae as HTMLElement).isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName))) {
      return false;
    }
    if (e.key.length === 1 && e.key !== " ") {
      e.preventDefault();
      if (inputEl) {
        inputEl.value += e.key;
        syncClasses();
        inputEl.focus({ preventScroll: true });
      }
      return true;
    }
    return false;
  }

  return {
    get isInputFocused() { return Boolean(inputEl && document.activeElement === inputEl); },
    get isVoiceActive() { return recording; },
    get hasNote() { return Boolean(inputEl && inputEl.value.trim().length > 0); },
    open,
    reset,
    canCopySelectionFromInput,
    consumeAutoFocusSelectionChange,
    isRecentInputInteraction,
    handleGlobalKeydown,
  };
}

/** Extracts `#L<start>` / `#L<start>-L<end>` source metadata when selecting inside FileViewer or Artifact views. */
export function resolveWebViewAnnotationSource(
  range: Range,
  screen: string,
  artifact: { name?: string; relPath?: string } | null,
): AnnotationSourceMeta {
  const fv = window.SwarmFileView?.getState?.();
  if (fv?.active) {
    const path = String(fv.path || "");
    const baseName = String(fv.name || path.split("/").pop() || "File");
    const elOf = (n: Node | null) => (n && n.nodeType === 1 ? (n as Element) : n?.parentElement || null);
    const lineOf = (n: Node | null): number | null => {
      const row = elOf(n)?.closest<HTMLElement>("tr.fv-row[id^='fv-L'], [data-fv-line]");
      if (!row) return null;
      const fromData = Number(row.dataset.fvLine);
      if (fromData > 0) return fromData;
      const m = /^fv-L(\d+)$/.exec(row.id || "");
      return m ? Number(m[1]) : null;
    };
    const sLn = lineOf(range.startContainer);
    const eLn = lineOf(range.endContainer);
    let lines: string | undefined;
    let label = baseName;
    if (sLn) {
      const lo = eLn ? Math.min(sLn, eLn) : sLn;
      const hi = eLn ? Math.max(sLn, eLn) : sLn;
      lines = lo === hi ? `${lo}` : `${lo}-${hi}`;
      label = lo === hi ? `${baseName}#L${lo}` : `${baseName}#L${lo}-L${hi}`;
    }
    return { kind: "file", label, location: path || undefined, lines };
  }
  if (screen === "artifact") {
    const label = artifact?.name || artifact?.relPath?.split("/").pop() || "Artifact";
    return { kind: "artifact", label, location: artifact?.relPath || undefined };
  }
  return { kind: "chat", label: "Chat" };
}

export interface NativeAnchorInput {
  lines: LineRect[];
  text: string;
  startEl: Element;
  source: AnnotationSourceMeta;
  preserveWhitespace: boolean;
  topLimit: number;
  bottomLimit: number;
  visibleBottom: number;
  pointerType: string;
  sessionId?: string | null;
}

/** Builds a deduplicable bridge payload for the native Liquid Glass inline `Reply` capsule. */
export function buildNativeSelectionAnchorPayload(input: NativeAnchorInput): Record<string, unknown> | null {
  const visible = input.lines.filter((l) => l.bottom > 0 && l.top < input.visibleBottom);
  if (!visible.length) return null;
  const firstLine = visible[0];
  const lastLine = visible[visible.length - 1];
  let minLeft = firstLine.left;
  let maxRight = firstLine.right;
  for (const l of visible) {
    if (l.left < minLeft) minLeft = l.left;
    if (l.right > maxRight) maxRight = l.right;
  }
  const payload: Record<string, unknown> = {
    visible: true,
    rect: {
      x: Math.round(minLeft),
      y: Math.round(firstLine.top),
      w: Math.max(1, Math.round(maxRight - minLeft)),
      h: Math.max(1, Math.round(lastLine.bottom - firstLine.top)),
    },
    firstLineHeight: Math.max(12, Math.round(firstLine.bottom - firstLine.top)),
    topLimit: Math.round(input.topLimit),
    bottomLimit: Math.round(input.bottomLimit),
    text: input.text,
    sourceKind: input.source.kind,
    sourceLabel: input.source.label,
    preserveWhitespace: input.preserveWhitespace,
    pointerType: input.pointerType,
  };
  if (input.sessionId !== undefined) payload.sessionId = input.sessionId;
  if (input.source.location) payload.sourceLocation = input.source.location;
  if (input.source.lines) payload.sourceLines = input.source.lines;
  return payload;
}

export interface NativeAnchorBridge {
  readonly visible: boolean;
  readonly mightBeOpen: boolean;
  readonly highlightActive: boolean;
  setHighlightActive(active: boolean): void;
  emit(input: NativeAnchorInput): void;
  hide(opts?: { scrolling?: boolean; reason?: string }): void;
  handleScroll(shouldReanchor: () => boolean, reanchor: () => void): void;
  cancelPendingScroll(): void;
  handleKeydown(e: KeyboardEvent, onClear: () => void): boolean;
  consumeSuppressedKeyup(): boolean;
  reset(): void;
}

/** Coordinates deduplicated `selectionAnchor` / `selectionAnchorKey` IPC for native Liquid Glass overlays. */
export function createNativeAnchorBridge(
  postToSwift: (msg: Record<string, unknown>) => void,
  isEnabled: () => boolean,
): NativeAnchorBridge {
  let lastSent = "";
  let visible = false;
  // Tracks whether Swift may still be keeping the overlay open across conditional hides (`blur` / `scrolling`).
  let mightBeOpen = false;
  // Tracks whether the native Reply overlay currently owns the persistent CSS highlight (and therefore
  // macOS WKWebView's resignFirstResponder selection clear must not dismiss the active capsule).
  let highlightActive = false;
  let scrollTimer = 0;
  let suppressNextKeyup = false;

  function post(payload: Record<string, unknown>, conditionalHide = false, force = false) {
    const key = JSON.stringify(payload);
    if (!force && key === lastSent) return;
    lastSent = key;
    if (payload.visible) {
      visible = true;
      mightBeOpen = true;
    } else if (conditionalHide) {
      visible = false;
      // Keep `mightBeOpen = true` so a subsequent unconditional hide (empty selection / off-screen)
      // is guaranteed to reach Swift even if Swift ignored `blur` / `scrolling` while editing.
    } else {
      visible = false;
      mightBeOpen = false;
      highlightActive = false;
    }
    postToSwift({ action: "selectionAnchor", ...payload });
  }

  function hide(opts?: { scrolling?: boolean; reason?: string }) {
    if (!isEnabled()) return;
    const isOutside = opts?.reason === "outside";
    const conditional = Boolean(opts?.scrolling || opts?.reason === "blur");
    if (!conditional) highlightActive = false;
    if (!mightBeOpen && !visible && !highlightActive && !isOutside) return;
    const payload: Record<string, unknown> = { visible: false };
    if (opts?.scrolling) payload.scrolling = true;
    if (opts?.reason) payload.reason = opts.reason;
    post(payload, conditional, isOutside);
  }

  return {
    get visible() { return visible; },
    get mightBeOpen() { return mightBeOpen; },
    get highlightActive() { return highlightActive; },
    setHighlightActive(active: boolean) {
      highlightActive = active;
      if (active) {
        // Recover from a WKWebView focus-transfer race where an empty selectionchange fired before
        // Swift's `selectionHighlight(true)` arrived, ensuring a later outside tap still reaches Swift.
        mightBeOpen = true;
        lastSent = "";
      }
    },
    emit(input: NativeAnchorInput) {
      if (!isEnabled()) return;
      const payload = buildNativeSelectionAnchorPayload(input);
      if (!payload) hide();
      else post(payload, false);
    },
    hide,
    handleScroll(shouldReanchor: () => boolean, reanchor: () => void) {
      if (!isEnabled()) return;
      if (mightBeOpen || visible) hide({ scrolling: true });
      clearTimeout(scrollTimer);
      if (shouldReanchor()) {
        scrollTimer = window.setTimeout(reanchor, 100); // design-lint: allow (re-anchor native capsule after scroll settles)
      }
    },
    cancelPendingScroll() {
      clearTimeout(scrollTimer);
      scrollTimer = 0;
    },
    handleKeydown(e: KeyboardEvent, onClear: () => void): boolean {
      if (!isEnabled() || !visible) return false;
      if (e.key === "Escape") {
        e.preventDefault();
        suppressNextKeyup = true;
        postToSwift({ action: "selectionAnchorKey", key: "Escape" });
        onClear();
        return true;
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1 && e.key !== " ") {
        e.preventDefault();
        suppressNextKeyup = true;
        postToSwift({ action: "selectionAnchorKey", key: e.key });
        return true;
      }
      return false;
    },
    consumeSuppressedKeyup(): boolean {
      if (!suppressNextKeyup) return false;
      suppressNextKeyup = false;
      return true;
    },
    reset() {
      clearTimeout(scrollTimer);
      scrollTimer = 0;
      suppressNextKeyup = false;
      hide();
    },
  };
}

/**
 * Recognizes a quick single-finger tap outside the inline Reply overlay on touch devices without
 * interfering with touch scrolling, pinch-zoom, or long-press text selection.
 */
export function installOutsideTouchDismiss(opts: {
  isOpen: () => boolean;
  isInside?: (target: HTMLElement | null) => boolean;
  onTouchStart?: () => void;
  onOutsideTap: () => void;
}): void {
  let tap: { x: number; y: number; t: number } | null = null;
  document.addEventListener("touchstart", (e) => {
    opts.onTouchStart?.();
    const target = e.target as HTMLElement | null;
    if (e.touches.length !== 1 || !opts.isOpen() || opts.isInside?.(target)) {
      tap = null;
      return;
    }
    const touch = e.touches[0];
    tap = { x: touch.clientX, y: touch.clientY, t: performance.now() };
  }, { capture: true, passive: true });
  document.addEventListener("touchmove", (e) => {
    if (!tap) return;
    if (e.touches.length !== 1) { tap = null; return; }
    const touch = e.touches[0];
    if (Math.hypot(touch.clientX - tap.x, touch.clientY - tap.y) >= 10) tap = null;
  }, { capture: true, passive: true });
  document.addEventListener("touchcancel", () => { tap = null; }, { capture: true, passive: true });
  document.addEventListener("touchend", (e) => {
    const start = tap;
    tap = null;
    if (!start || performance.now() - start.t >= 500) return;
    const touch = e.changedTouches[0];
    if (touch && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) >= 10) return;
    if (opts.isOpen()) opts.onOutsideTap();
  }, { capture: true, passive: true });
}

/** Emits deduplicated `pageKeyFocus` events so macOS hold-Spacebar never steals Space from DOM inputs, sandboxed iframes, or keyboard-focused controls. */
export function installPageKeyFocusBridge(
  pageOwnsKey: () => boolean,
  postToSwift: (msg: Record<string, unknown>) => void,
) {
  let lastOwned = false;
  const setOwned = (owned: boolean) => {
    if (owned === lastOwned) return;
    lastOwned = owned;
    postToSwift({ action: "pageKeyFocus", owned });
  };
  const sync = () => { setOwned(pageOwnsKey()); };
  document.addEventListener("focusin", sync, { capture: true, passive: true });
  document.addEventListener("focusout", () => { queueMicrotask(sync); }, { capture: true, passive: true });
  document.addEventListener("pointerdown", () => { if (lastOwned) queueMicrotask(sync); }, { capture: true, passive: true });
  window.addEventListener("focus", sync);
  window.addEventListener("blur", () => {
    // Clicking into a sandboxed HTML Artifact or `<agent-embed>` iframe blurs the outer window
    // while setting `document.activeElement` to the `<iframe>`; keep ownership true for Space typing.
    setOwned(document.activeElement?.tagName === "IFRAME");
  });
}
