// V2-B Liquid Glass top-left edge hover-expand floating annotator for Chat, FileViewer, and Artifact WebViews.
// Resting state: quiet 34px circular Liquid Glass orb anchored at the top-left edge of the selection
// (focus stays on the selection so native Cmd+C copy works naturally). Hovering expands smoothly
// rightward into a Liquid Glass inline note input; clicking or typing locks it open; Enter commits
// a structured annotation capsule to the composer without cluttering the message field.

import { HOVER_CHECK_SVG, HOVER_COPY_SVG } from "./TranscriptBlocks";
import type { LineRect } from "./selection";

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
  readonly isExpanded: boolean;
  readonly isLocked: boolean;
  readonly isInputFocused: boolean;
  reset(): void;
  expand(lock?: boolean, focusInput?: boolean, seedChar?: string): void;
  collapse(): void;
  reclampForExpanded(rightLimit: number, leftLimit: number): void;
  handleGlobalKeydown(e: KeyboardEvent): boolean;
}

const COLLAPSE_GRACE_MS = 220;
const EXPANDED_WIDTH = 252;

export function createAnnotatorController(deps: AnnotatorDeps): AnnotatorController {
  const { pillEl } = deps;
  const inputEl = pillEl.querySelector<HTMLInputElement>(".sel-ann-input");
  const copyBtn = pillEl.querySelector<HTMLElement>("[data-sel-action='copy']");
  const quoteBtn = pillEl.querySelector<HTMLElement>("[data-sel-action='quote']");

  let expanded = false;
  let locked = false;
  let collapseTimer = 0;
  let copyTimer = 0;
  let restAnchorLeft: number | null = null;
  let boundsLeft = 12;
  let boundsRight = window.innerWidth - 12;

  function applyLeftForState() {
    if (restAnchorLeft === null) return;
    if (expanded) {
      const expW = Math.min(EXPANDED_WIDTH, Math.max(180, window.innerWidth - 24));
      const clamped = Math.max(boundsLeft, Math.min(restAnchorLeft, Math.max(boundsLeft, boundsRight - expW)));
      pillEl.style.left = `${Math.round(clamped)}px`;
    } else {
      pillEl.style.left = `${Math.round(restAnchorLeft)}px`;
    }
  }

  function syncClasses() {
    const hasNote = Boolean(inputEl && inputEl.value.trim().length > 0);
    pillEl.classList.toggle("expanded", expanded);
    pillEl.classList.toggle("locked", locked);
    pillEl.classList.toggle("has-note", hasNote);
    pillEl.setAttribute("aria-expanded", expanded ? "true" : "false");
    applyLeftForState();
  }

  function reset() {
    clearTimeout(collapseTimer);
    expanded = false;
    locked = false;
    restAnchorLeft = null;
    if (inputEl) {
      inputEl.value = "";
      if (document.activeElement === inputEl) inputEl.blur();
    }
    syncClasses();
  }

  function expand(lock = false, focusInput = false, seedChar = "") {
    clearTimeout(collapseTimer);
    expanded = true;
    if (lock) locked = true;
    syncClasses();
    if (inputEl) {
      if (seedChar) inputEl.value += seedChar;
      if (focusInput) {
        inputEl.focus({ preventScroll: true });
      }
    }
  }

  function collapse() {
    clearTimeout(collapseTimer);
    if (locked || (inputEl && inputEl.value.trim().length > 0)) return;
    expanded = false;
    syncClasses();
  }

  function scheduleCollapse() {
    clearTimeout(collapseTimer);
    if (locked || (inputEl && (inputEl.value.trim().length > 0 || document.activeElement === inputEl))) return;
    collapseTimer = window.setTimeout(() => {
      if (locked || (inputEl && (inputEl.value.trim().length > 0 || document.activeElement === inputEl))) return;
      expanded = false;
      syncClasses();
    }, COLLAPSE_GRACE_MS); // design-lint: allow (brief pointer hover grace before collapsing orb)
  }

  function commitNow() {
    const text = deps.getSelectionText();
    if (!text) return;
    const note = (inputEl?.value || "").trim();
    const source = deps.getSourceMeta();
    const preserveWhitespace = deps.shouldPreserveWhitespace();
    reset();
    deps.onCommit({ text, note, source, preserveWhitespace });
  }

  function copyNow() {
    const text = deps.getSelectionText();
    if (!text) return;
    deps.onCopy(text);
    if (copyBtn) {
      copyBtn.classList.add("copied");
      copyBtn.innerHTML = HOVER_CHECK_SVG;
      clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        copyBtn.classList.remove("copied");
        copyBtn.innerHTML = HOVER_COPY_SVG;
      }, 900); // design-lint: allow (brief copied checkmark feedback matching hover bar)
    }
  }

  // Hover on pointer devices smoothly morphs the 34px Liquid Glass orb rightward into the input pill.
  pillEl.addEventListener("mouseenter", () => {
    if (pillEl.hidden) return;
    expand(false, false);
  });
  pillEl.addEventListener("mouseleave", () => {
    scheduleCollapse();
  });

  // Preserve DOM text selection highlight when interacting with orb / buttons; allow normal focus on <input>.
  const preserveSelection = (e: Event) => {
    if (inputEl && (e.target === inputEl || inputEl.contains(e.target as Node))) return;
    e.preventDefault();
  };
  pillEl.addEventListener("mousedown", preserveSelection);
  pillEl.addEventListener("pointerdown", preserveSelection);

  pillEl.addEventListener("click", (e) => {
    e.stopPropagation();
    const target = e.target as HTMLElement;
    const actBtn = target.closest<HTMLElement>("[data-sel-action]");
    if (actBtn?.dataset.selAction === "copy") {
      copyNow();
      return;
    }
    if (actBtn?.dataset.selAction === "quote") {
      commitNow();
      return;
    }
    if (!expanded || !locked) {
      expand(true, true);
    } else if (inputEl && document.activeElement !== inputEl) {
      inputEl.focus({ preventScroll: true });
    }
  });

  if (inputEl) {
    inputEl.addEventListener("focus", () => {
      clearTimeout(collapseTimer);
      expanded = true;
      locked = true;
      syncClasses();
    });
    inputEl.addEventListener("input", () => {
      if (inputEl.value.length > 0) locked = true;
      syncClasses();
    });
    inputEl.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229 || e.which === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c" && !inputEl.value) {
        e.preventDefault();
        copyNow();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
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

  // Keep quoteBtn clickable even if synthetic clicks target it directly.
  if (quoteBtn) {
    quoteBtn.setAttribute("data-sel-action", "quote");
  }

  function reclampForExpanded(rightLimit: number, leftLimit: number) {
    boundsLeft = leftLimit;
    boundsRight = rightLimit;
    restAnchorLeft = parseFloat(pillEl.style.left) || leftLimit;
    applyLeftForState();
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
    // Printable non-space character typed directly after selecting text -> auto-expand & capture into the orb input!
    // Spacebar is left alone so scrolling a long transcript/document still works when the orb is merely resting.
    if (e.key.length === 1 && e.key !== " ") {
      e.preventDefault();
      expand(true, true, e.key);
      return true;
    }
    return false;
  }

  return {
    get isExpanded() { return expanded; },
    get isLocked() { return locked; },
    get isInputFocused() { return Boolean(inputEl && document.activeElement === inputEl); },
    reset,
    expand,
    collapse,
    reclampForExpanded,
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

const GUTTER_CONTAINER_SELECTOR =
  ".agent-body, .user-card, .icard, .inbox-card, .question-card, .block-failure, .artifact-doc, .fv-md-article";
const STRUCTURED_FILE_SELECTOR =
  ".fv-code-surface, .fv-data-table, .fv-tree-card, .fv-jsonl-list, .fv-diff-table";

/** Builds a deduplicable bridge payload for the native Liquid Glass floating selection annotator. */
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
  const gutterContainer = input.startEl.closest<HTMLElement>(GUTTER_CONTAINER_SELECTOR);
  const isStructuredFile = Boolean(input.startEl.closest(STRUCTURED_FILE_SELECTOR));
  const preferLeftGutter = Boolean(gutterContainer) && !isStructuredFile;
  const containerLeft = gutterContainer ? gutterContainer.getBoundingClientRect().left : minLeft;
  const gutterEdgeX = Math.min(minLeft, containerLeft);
  const payload: Record<string, unknown> = {
    visible: true,
    rect: {
      x: Math.round(minLeft),
      y: Math.round(firstLine.top),
      w: Math.max(1, Math.round(maxRight - minLeft)),
      h: Math.max(1, Math.round(lastLine.bottom - firstLine.top)),
    },
    firstLineHeight: Math.max(12, Math.round(firstLine.bottom - firstLine.top)),
    gutterEdgeX: Math.round(gutterEdgeX),
    preferLeftGutter,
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
  let scrollTimer = 0;
  let suppressNextKeyup = false;

  function post(payload: Record<string, unknown>, conditionalHide = false) {
    const key = JSON.stringify(payload);
    if (key === lastSent) return;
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
    }
    postToSwift({ action: "selectionAnchor", ...payload });
  }

  function hide(opts?: { scrolling?: boolean; reason?: string }) {
    if (!isEnabled()) return;
    const conditional = Boolean(opts?.scrolling || opts?.reason);
    if (!mightBeOpen && !visible) return;
    const payload: Record<string, unknown> = { visible: false };
    if (opts?.scrolling) payload.scrolling = true;
    if (opts?.reason) payload.reason = opts.reason;
    post(payload, conditional);
  }

  return {
    get visible() { return visible; },
    get mightBeOpen() { return mightBeOpen; },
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
        scrollTimer = window.setTimeout(reanchor, 100); // design-lint: allow (re-anchor native orb after scroll settles)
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
