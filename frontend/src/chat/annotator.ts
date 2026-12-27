// V2-B Liquid Glass top-left edge hover-expand floating annotator for Chat, FileViewer, and Artifact WebViews.
// Resting state: quiet 34px circular Liquid Glass orb anchored at the top-left edge of the selection
// (focus stays on the selection so native Cmd+C copy works naturally). Hovering expands smoothly
// rightward into a Liquid Glass inline note input; clicking or typing locks it open; Enter commits
// a structured annotation capsule to the composer without cluttering the message field.

import { HOVER_CHECK_SVG, HOVER_COPY_SVG } from "./TranscriptBlocks";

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
const EXPANDED_WIDTH = 268;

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
    pillEl.classList.toggle("expanded", expanded);
    pillEl.classList.toggle("locked", locked);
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
