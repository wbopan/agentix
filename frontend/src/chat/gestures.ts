// Selection floating Reply pill, message context menu, swipe-to-quote (touch & trackpad),
// rich selection copy (preserving KaTeX TeX and agent chip names), and transcript keyboard shortcuts.
import {
  createAnnotatorController, createNativeAnchorBridge, installOutsideTouchDismiss,
  installPageKeyFocusBridge, resolveWebViewAnnotationSource, setSelectionReplyHighlight,
  type AnnotationSourceMeta,
} from "./annotator";
import { formatSpan } from "./format";
import { CHAT_MOTION_SPEED } from "./motion";
import {
  ANNOTATABLE_BODY, clampNum, collectSelectionLines, computeSelectionPillPosition,
  elementOf, extractMessageText, insideBody, isRichSelection, MESSAGE_BODY,
  readRootSelection, selectedTextFromRange, trimSelectionText, type LineRect,
} from "./selection";
import { createSwipeController } from "./swipe";
import type { ChatBlock, MemberLook } from "./types";

export interface InsertQuoteOptions {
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
}

export interface GestureDeps {
  root: HTMLElement;
  dock: HTMLElement | null;
  selectionReplyBtn: HTMLElement | null;
  msgContextMenu: HTMLElement | null;
  nativeHandler: { postMessage(msg: unknown): void } | null;
  esc: (s: unknown) => string;
  sym: (name: string, size?: number) => string;
  postToSwift: (msg: Record<string, unknown>) => void;
  getScreen: () => string;
  getPlatform: () => string;
  isNativeAnnotator?: () => boolean;
  isReadOnly: () => boolean;
  getSessionId: () => string | null;
  getLook: () => MemberLook | null;
  getArtifact: () => { name?: string; relPath?: string } | null;
  getSafeTop: () => number;
  getSafeBottom: () => number;
  syncTopFade: () => void;
  isAutoScrolling: () => boolean;
  isReaderScroll: () => boolean;
  getLastBlocks: () => ChatBlock[];
  metaClock: (ts: number) => string;
  insertQuote: (text: string, opts?: InsertQuoteOptions) => void;
  dismissLiveCard: () => void;
}

const MSG_CONTEXT_SELECTOR = ".block-user, .agent-body, .inbox-card";

export { plainText, trimSelectionText } from "./selection";

export function createGestureController(deps: GestureDeps) {
  const { root, dock, selectionReplyBtn, msgContextMenu, nativeHandler, esc, sym, postToSwift } = deps;

  let lastCanReplySent = "";
  const nativeAnchor = createNativeAnchorBridge(postToSwift, () => Boolean(deps.isNativeAnnotator?.()));
  let lastValidSelectionText = "";
  let lastValidSource: AnnotationSourceMeta = { kind: "chat", label: "Chat" };
  let lastValidPreserveWS = true;
  let savedSelectionRange: Range | null = null;
  let savedHighlightRanges: Range[] = [];
  let isShiftSelecting = false;
  let doubleClickTimer = 0;
  let selectionRaf = 0;
  let activeContextText = "";
  let activeContextCode = "";
  let activeContextTurn: ChatBlock | null = null;
  let contextMenuScrollY = 0;
  let lastPointerType = "";
  let selectionTurn: ChatBlock | null = null;
  let isPointerSelecting = false;
  let pillSuppressed = false;
  let dragStartX = 0;
  let dragStartY = 0;

  function isDocumentSurface(): boolean {
    if (window.SwarmFileView?.getState?.().active) return true;
    return deps.getScreen() === "artifact";
  }

  function canAnnotateSurface(): boolean {
    if (isDocumentSurface()) return true;
    return deps.getScreen() === "chat" && !deps.isReadOnly();
  }

  function setHasSelection(active: boolean) {
    document.documentElement.classList.toggle("has-selection", active);
  }
  function setIsSelecting(active: boolean) {
    document.documentElement.classList.toggle("is-selecting", active);
  }

  document.addEventListener("pointerdown", (e) => {
    if (e && e.pointerType) lastPointerType = e.pointerType;
    document.documentElement.classList.toggle("pointer-mouse", e.pointerType === "mouse");
  }, { capture: true, passive: true });
  installOutsideTouchDismiss({
    isOpen: () => nativeAnchor.mightBeOpen || nativeAnchor.highlightActive || Boolean(selectionReplyBtn && !selectionReplyBtn.hidden),
    isInside: (t) => Boolean(t?.closest?.("#selection-reply")),
    onTouchStart: () => { lastPointerType = "touch"; },
    onOutsideTap: () => { pillSuppressed = true; setHasSelection(false); hideSelectionPill({ reason: "outside" }); },
  });

  document.addEventListener("copy", (e) => {
    if (!e.clipboardData) return;
    if (annotator?.canCopySelectionFromInput() && lastValidSelectionText) {
      e.clipboardData.setData("text/plain", lastValidSelectionText);
      e.preventDefault();
      postToSwift({ action: "copyText", text: lastValidSelectionText });
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const raw = sel.getRangeAt(0);
    const info = readRootSelection(sel, root, isDocumentSurface());
    if (info?.native) return;
    if (info) {
      e.clipboardData.setData("text/plain", info.text);
    } else {
      if (elementOf(raw.commonAncestorContainer)?.closest(".transcript-blocks") || !isRichSelection(raw)) return;
      e.clipboardData.setData("text/plain", trimSelectionText(selectedTextFromRange(raw)));
    }
    e.preventDefault();
  });

  function getMessageSelection(includeLines = false) {
    if (!canAnnotateSurface()) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const info = readRootSelection(sel, root, isDocumentSurface());
    if (!info?.text) return null;
    const { range, highlightRanges, text, isCode } = info;
    const startEl = elementOf(range.startContainer);
    const endEl = elementOf(range.endContainer);
    if (!startEl || !endEl) return null;
    const source = resolveWebViewAnnotationSource(range, deps.getScreen(), deps.getArtifact());
    const bbox = range.getBoundingClientRect();
    const offscreen = (!bbox.width && !bbox.height) || bbox.bottom < 0 || bbox.top > window.innerHeight;
    if (offscreen) {
      return {
        range, highlightRanges, text, lines: [] as LineRect[], startEl, endEl, source,
        preserveWhitespace: true, isCode, offscreen: true,
        hasOffscreenAbove: bbox.top < 0, hasOffscreenBelow: bbox.bottom > window.innerHeight,
      };
    }
    const selector = isDocumentSurface() ? ANNOTATABLE_BODY : MESSAGE_BODY;
    const lines = includeLines ? collectSelectionLines(range, window.innerHeight, selector) : [];
    if (includeLines && !lines.length) {
      return {
        range, highlightRanges, text, lines: [] as LineRect[], startEl, endEl, source,
        preserveWhitespace: true, isCode, offscreen: true,
        hasOffscreenAbove: bbox.top < 0, hasOffscreenBelow: bbox.bottom > window.innerHeight,
      };
    }
    return {
      range, highlightRanges, text, lines, startEl, endEl, source, preserveWhitespace: true, isCode,
      offscreen: false,
      hasOffscreenAbove: bbox.top < 0, hasOffscreenBelow: bbox.bottom > window.innerHeight,
    };
  }

  function turnOfMessage(msgEl: Element | null) {
    let el = msgEl?.closest<HTMLElement>("[data-block-id]") || null;
    for (; el; el = el.nextElementSibling as HTMLElement | null) {
      const id = el.dataset.blockId || "";
      if (id.startsWith("m:")) return (deps.getLastBlocks() || []).find((b) => b.id === id && b.type === "meta") || null;
      if (el.querySelector(".block-user")) return null;
    }
    return null;
  }

  function syncNativeSelectionState(canReply: boolean, info?: { startEl: Element; endEl: Element } | null) {
    const msgEl = canReply && info ? info.startEl.closest(".agent-body") : null;
    const turn = msgEl && info && info.endEl.closest(".agent-body") === msgEl ? turnOfMessage(msgEl) : null;
    const actions: { id: string; title: string; icon: string }[] = [];
    if (turn && turn.md) {
      actions.push({ id: "copy-md", title: "Copy Message", icon: "doc.on.doc" });
      actions.push({ id: "view-md", title: "View Markdown", icon: "doc.plaintext" });
    }
    if (turn && turn.steps) {
      actions.push({ id: "reasoning", title: `${turn.steps} step${turn.steps === 1 ? "" : "s"}`, icon: "list.bullet" });
    }
    selectionTurn = turn;
    const key = JSON.stringify([canReply, actions]);
    if (key === lastCanReplySent) return;
    lastCanReplySent = key;
    postToSwift({ action: "selectionState", canReply, actions });
  }

  function pickSelectionAction(id: string) {
    const turn = selectionTurn;
    if (!turn) return;
    if (id === "copy-md") postToSwift({ action: "copyText", text: turn.md });
    else if (id === "view-md") postToSwift({ action: "showMarkdown", text: turn.md });
    else if (id === "reasoning") postToSwift({ action: "openReasoning", fromId: turn.from });
  }

  function syncNativeReplyHighlight(active: boolean) {
    const ranges = savedHighlightRanges.length
      ? savedHighlightRanges
      : (savedSelectionRange ? [savedSelectionRange] : []);
    if (active && ranges.length) {
      const applied = setSelectionReplyHighlight(ranges);
      document.documentElement.classList.toggle("native-reply-highlight", applied);
    } else {
      setSelectionReplyHighlight(null);
      document.documentElement.classList.remove("native-reply-highlight");
    }
  }

  function setSelectionHighlight(active: boolean) {
    if (!deps.isNativeAnnotator?.()) return;
    nativeAnchor.setHighlightActive(active);
    if (active) {
      if (!savedHighlightRanges.length && (!savedSelectionRange || !savedSelectionRange.commonAncestorContainer.isConnected)) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
          const parsed = readRootSelection(sel, root, isDocumentSurface());
          if (parsed) {
            savedSelectionRange = parsed.range.cloneRange();
            savedHighlightRanges = parsed.highlightRanges;
          }
        }
      }
      syncNativeReplyHighlight(true);
    } else {
      syncNativeReplyHighlight(false);
      const sel = window.getSelection();
      if (savedSelectionRange && (!sel || sel.isCollapsed || sel.rangeCount === 0)) {
        scheduleSelectionSync();
      }
    }
  }

  function cancelDoubleClickTimer() {
    if (doubleClickTimer) {
      clearTimeout(doubleClickTimer);
      doubleClickTimer = 0;
    }
  }

  function hideSelectionPill(opts?: { scrolling?: boolean; reason?: string; keepSelection?: boolean }) {
    if (selectionRaf) { cancelAnimationFrame(selectionRaf); selectionRaf = 0; }
    cancelDoubleClickTimer();
    nativeAnchor.cancelPendingScroll();
    nativeAnchor.hide(opts);
    const keepForNativeConditional = Boolean(deps.isNativeAnnotator?.() && (opts?.scrolling || opts?.reason === "blur"));
    if (!opts?.keepSelection && !keepForNativeConditional) {
      nativeAnchor.setHighlightActive(false);
      savedSelectionRange = null;
      savedHighlightRanges = [];
      syncNativeReplyHighlight(false);
    }
    if (!selectionReplyBtn) return;
    annotator?.reset();
    const wasVisible = !selectionReplyBtn.hidden;
    selectionReplyBtn.classList.remove("visible");
    if (!wasVisible) return;
    if (window.SwarmMotion?.present) {
      window.SwarmMotion.present(selectionReplyBtn, false, "pill", { animate: true, speed: CHAT_MOTION_SPEED });
    } else {
      selectionReplyBtn.hidden = true;
    }
  }

  function clearSelection() {
    nativeAnchor.reset();
    lastValidSelectionText = "";
    savedSelectionRange = null;
    savedHighlightRanges = [];
    syncNativeReplyHighlight(false);
    isPointerSelecting = false;
    isShiftSelecting = false;
    pillSuppressed = false;
    setIsSelecting(false);
    setHasSelection(false);
    hideSelectionPill();
    syncNativeSelectionState(false);
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
  }

  function hideContextMenu() {
    if (!msgContextMenu) return;
    window.SwarmMotion?.present?.(msgContextMenu, false, "pop", { speed: CHAT_MOTION_SPEED });
    msgContextMenu.innerHTML = "";
    activeContextText = "";
    activeContextCode = "";
    activeContextTurn = null;
  }

  function resetReplyGestures() {
    lastValidSelectionText = "";
    isPointerSelecting = false;
    pillSuppressed = false;
    setIsSelecting(false);
    setHasSelection(false);
    hideSelectionPill();
    // Lift and the wheel fallback can arrive after the original transcript is gone.
    // Keep the separate momentum timeout when no swipe is pending.
    swipeController.reset();
  }

  function positionSelectionPill(
    lines: LineRect[],
    info?: { range?: Range; highlightRanges?: Range[]; text: string; startEl: Element; source: AnnotationSourceMeta; preserveWhitespace: boolean },
    opts?: { preserveFocusOnly?: boolean },
  ) {
    if (!lines.length) return;
    const viewportHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const topLimit = deps.getSafeTop() + 8;
    const dockRect = dock && !dock.hidden ? dock.getBoundingClientRect() : null;
    const dockFloat = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dock-float")) || 0;
    const dockTargetTop = dockFloat > 0 ? viewportHeight - dockFloat : viewportHeight;
    const effectiveDockTop = dockRect && dockRect.top > topLimit
      ? Math.min(dockRect.top, dockTargetTop)
      : (dockFloat > 0 && dockTargetTop > topLimit ? dockTargetTop : null);
    const bottomLimit = effectiveDockTop !== null ? effectiveDockTop - 10 : viewportHeight - deps.getSafeBottom() - 16;
    const visibleBottom = effectiveDockTop !== null ? effectiveDockTop : viewportHeight;

    // Native macOS/iOS host renders the floating Reply capsule with real Liquid Glass above WKWebView.
    if (deps.isNativeAnnotator?.() && info) {
      if (selectionReplyBtn && !selectionReplyBtn.hidden) {
        selectionReplyBtn.classList.remove("visible");
        selectionReplyBtn.hidden = true;
      }
      if (info.range) savedSelectionRange = info.range.cloneRange();
      if (info.highlightRanges) savedHighlightRanges = info.highlightRanges;
      if (!document.hasFocus() || nativeAnchor.highlightActive) syncNativeReplyHighlight(true);
      nativeAnchor.emit({
        lines, text: info.text, startEl: info.startEl, source: info.source,
        preserveWhitespace: info.preserveWhitespace, topLimit, bottomLimit, visibleBottom,
        pointerType: lastPointerType || (deps.getPlatform() === "ios" ? "touch" : "mouse"),
        sessionId: deps.getSessionId(),
      });
      return;
    }

    if (!selectionReplyBtn) return;
    const wasHidden = selectionReplyBtn.hidden;
    if (wasHidden) {
      if (window.SwarmMotion?.present) {
        window.SwarmMotion.present(selectionReplyBtn, true, "pill", { animate: false });
      } else {
        selectionReplyBtn.hidden = false;
      }
    }
    const isCoarse = lastPointerType === "mouse"
      ? false
      : (deps.getPlatform() === "ios" || Boolean(window.matchMedia?.("(pointer: coarse)").matches));
    const stage = root.getBoundingClientRect();
    const leftLimit = Math.max(12, stage.left);
    const rightLimit = Math.min(window.innerWidth - 12, stage.right);
    const pillWidth = Math.min(300, Math.max(180, rightLimit - leftLimit));
    const pillHeight = selectionReplyBtn.offsetHeight || (isCoarse ? 40 : 36);
    const gap = isCoarse ? 10 : 8;

    const pos = computeSelectionPillPosition({
      lines,
      pillWidth,
      pillHeight,
      leftLimit,
      rightLimit,
      topLimit,
      bottomLimit,
      visibleBottom,
      gap,
    });
    if (!pos) {
      hideSelectionPill({ keepSelection: Boolean(savedSelectionRange) });
      return;
    }

    selectionReplyBtn.style.left = `${pos.left}px`;
    selectionReplyBtn.style.top = `${pos.top}px`;
    if (wasHidden) void selectionReplyBtn.offsetWidth;
    selectionReplyBtn.classList.add("visible");
    if (wasHidden && window.SwarmMotion?.present) {
      selectionReplyBtn.dataset.motionOpen = "0";
      window.SwarmMotion.present(selectionReplyBtn, true, "pill", { speed: CHAT_MOTION_SPEED });
    }
    if (!opts?.preserveFocusOnly) {
      if (info?.range) savedSelectionRange = info.range.cloneRange();
      if (info?.highlightRanges) savedHighlightRanges = info.highlightRanges;
      annotator?.open({
        autoFocus: !isCoarse,
        range: savedSelectionRange,
        highlightRanges: savedHighlightRanges,
      });
    }
  }

  function syncSelectionUI() {
    selectionRaf = 0;
    // A frame queued by the first click can run after the second mouseup.
    if (doubleClickTimer) return;
    if (document.documentElement.classList.contains("host-hidden")) {
      hideSelectionPill();
      return;
    }
    if (annotator?.isInputFocused) {
      if (savedSelectionRange && savedSelectionRange.commonAncestorContainer.isConnected && selectionReplyBtn && !selectionReplyBtn.hidden) {
        const selector = isDocumentSurface() ? ANNOTATABLE_BODY : MESSAGE_BODY;
        const lines = collectSelectionLines(savedSelectionRange, window.innerHeight, selector);
        if (lines.length) positionSelectionPill(lines, undefined, { preserveFocusOnly: true });
        else hideSelectionPill({ keepSelection: true });
      }
      return;
    }
    if (isPointerSelecting || isShiftSelecting) {
      const sel = window.getSelection();
      const active = Boolean(
        canAnnotateSurface() && sel && !sel.isCollapsed && sel.rangeCount > 0,
      );
      setHasSelection(active);
      hideSelectionPill();
      return;
    }
    const suppressForNativeIOSChat = deps.getPlatform() === "ios" && Boolean(nativeHandler) &&
      lastPointerType !== "mouse" && !isDocumentSurface();
    const willShowPill = !pillSuppressed &&
      !suppressForNativeIOSChat &&
      !(msgContextMenu && !msgContextMenu.hidden);
    const info = getMessageSelection(willShowPill);
    // Resigning WKWebView first responder to the native Reply box clears DOM selection on macOS/iOS.
    const keepNativeReply = Boolean(
      deps.isNativeAnnotator?.() && (deps.getPlatform() === "mac" || deps.getPlatform() === "ios") && nativeAnchor.highlightActive,
    );
    if (!info && savedSelectionRange && savedSelectionRange.commonAncestorContainer.isConnected && lastValidSelectionText && willShowPill && (!deps.isNativeAnnotator?.() || keepNativeReply)) {
      const selector = isDocumentSurface() ? ANNOTATABLE_BODY : MESSAGE_BODY;
      const lines = collectSelectionLines(savedSelectionRange, window.innerHeight, selector);
      if (lines.length) {
        setHasSelection(true);
        if (keepNativeReply) syncNativeReplyHighlight(true);
        positionSelectionPill(lines, {
          range: savedSelectionRange,
          highlightRanges: savedHighlightRanges,
          text: lastValidSelectionText,
          startEl: elementOf(savedSelectionRange.startContainer) || root,
          source: lastValidSource,
          preserveWhitespace: lastValidPreserveWS,
        });
        return;
      }
      if (keepNativeReply) { setHasSelection(true); nativeAnchor.hide({ scrolling: true }); }
      else hideSelectionPill({ keepSelection: true });
      return;
    }
    if (info?.offscreen) {
      // Selection still exists in DOM, just scrolled out of the current viewport.
      // In nativeAnnotator mode, send a scrolling hide so Swift keeps an active typed/voice Reply
      // draft alive instead of wiping it when the user scrolls the selection off-screen.
      syncNativeSelectionState(Boolean(info.source.kind === "chat"), info);
      setHasSelection(true);
      lastValidSelectionText = info.text;
      lastValidSource = info.source;
      lastValidPreserveWS = info.preserveWhitespace;
      savedSelectionRange = info.range.cloneRange();
      savedHighlightRanges = info.highlightRanges;
      if (deps.isNativeAnnotator?.()) {
        nativeAnchor.hide({ scrolling: true });
      } else {
        hideSelectionPill({ keepSelection: true });
      }
      return;
    }
    syncNativeSelectionState(Boolean(info && info.source.kind === "chat"), info);
    setHasSelection(Boolean(info));
    if (!info) { hideSelectionPill(); return; }
    lastValidSelectionText = info.text;
    lastValidSource = info.source;
    lastValidPreserveWS = info.preserveWhitespace;
    if (!willShowPill) {
      hideSelectionPill();
      return;
    }
    positionSelectionPill(info.lines, info);
  }

  function scheduleSelectionSync() {
    if (doubleClickTimer) return;
    const ae = document.activeElement;
    if (ae && selectionReplyBtn?.contains(ae)) {
      if (annotator?.consumeAutoFocusSelectionChange()) return;
      const sel = window.getSelection();
      if (sel && sel.rangeCount === 0 && !annotator?.hasNote && !annotator?.isVoiceActive && !annotator?.isRecentInputInteraction()) {
        lastValidSelectionText = "";
        setHasSelection(false);
        hideSelectionPill();
        syncNativeSelectionState(false);
      }
      return;
    }
    if (ae && (ae.tagName === "TEXTAREA" || ae.tagName === "INPUT")) {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || (sel.anchorNode && ae.contains(sel.anchorNode))) {
        setHasSelection(false);
        if (selectionReplyBtn && !selectionReplyBtn.hidden) hideSelectionPill();
        if (lastCanReplySent && lastCanReplySent !== "[false,[]]") syncNativeSelectionState(false);
        return;
      }
    }
    if (selectionRaf) return;
    selectionRaf = requestAnimationFrame(syncSelectionUI);
  }

  function applyQuoteReply(explicitText?: string, opts?: { note?: string; source?: AnnotationSourceMeta; focus?: boolean; preserveWhitespace?: boolean }) {
    const info = getMessageSelection();
    const text = explicitText || info?.text || lastValidSelectionText;
    const source = opts?.source || info?.source || lastValidSource;
    const preserveWhitespace = opts?.preserveWhitespace ?? info?.preserveWhitespace ?? lastValidPreserveWS;
    hideSelectionPill();
    hideContextMenu();
    syncNativeSelectionState(false);
    setHasSelection(false);
    setIsSelecting(false);
    lastValidSelectionText = "";
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
    if (!text || !canAnnotateSurface()) return;
    deps.insertQuote(text, {
      focus: opts?.focus ?? true,
      preserveWhitespace,
      note: opts?.note,
      sourceKind: source.kind,
      sourceLabel: source.label,
      sourceLocation: source.location,
      sourceLines: source.lines,
    });
  }

  function showContextMenu(x: number, y: number, text: string, codeText: string, turn: ChatBlock | null) {
    if (!msgContextMenu || (!text && !codeText && !turn)) return;
    activeContextText = text || "";
    activeContextCode = codeText || "";
    activeContextTurn = turn || null;
    const items: string[] = [];
    if (turn && turn.ts) {
      const secs = turn.secs || 0;
      const took = secs >= 1 ? `, took ${formatSpan(secs)}` : "";
      items.push(`<div class="pop-item pop-meta" role="presentation">${sym("schedule", 16)}<span class="pop-item-label">${esc(deps.metaClock(turn.ts) + took)}</span></div>`);
    }
    if (text && deps.getScreen() === "chat" && !deps.isReadOnly()) {
      items.push(`<button class="pop-item" type="button" role="menuitem" data-ctx-action="reply">${sym("reply", 16)}<span class="pop-item-label">Reply</span></button>`);
    }
    if (turn && turn.md) {
      items.push(`<button class="pop-item" type="button" role="menuitem" data-ctx-action="copy-md">${sym("content_copy", 16)}<span class="pop-item-label">Copy</span></button>`);
      items.push(`<button class="pop-item" type="button" role="menuitem" data-ctx-action="view-md">${sym("article", 16)}<span class="pop-item-label">View Markdown</span></button>`);
    } else if (text) {
      items.push(`<button class="pop-item" type="button" role="menuitem" data-ctx-action="copy">${sym("content_copy", 16)}<span class="pop-item-label">Copy</span></button>`);
    }
    if (activeContextCode) {
      items.push(`<button class="pop-item" type="button" role="menuitem" data-ctx-action="copy-code">${sym("code", 16)}<span class="pop-item-label">Copy Code</span></button>`);
    }
    if (turn && turn.steps) {
      items.push(`<button class="pop-item" type="button" role="menuitem" data-ctx-action="reasoning">${sym("format_list_bulleted", 16)}<span class="pop-item-label">${turn.steps} step${turn.steps === 1 ? "" : "s"}</span></button>`);
    }

    if (nativeHandler) {
      const actions: { id: string; title: string; icon: string }[] = [];
      const add = (id: string, title: string, icon: string) => actions.push({ id, title, icon });
      if (text && deps.getScreen() === "chat" && !deps.isReadOnly()) add("reply", "Reply", "arrowshape.turn.up.left");
      if (turn && turn.md) {
        add("copy-md", "Copy", "doc.on.doc");
        add("view-md", "View Markdown", "doc.plaintext");
      } else if (text) {
        add("copy", "Copy", "doc.on.doc");
      }
      if (activeContextCode) add("copy-code", "Copy Code", "chevron.left.forwardslash.chevron.right");
      if (turn && turn.steps) add("reasoning", `${turn.steps} step${turn.steps === 1 ? "" : "s"}`, "list.bullet");
      if (!actions.length) return;
      let title: string | undefined;
      if (turn && turn.ts) {
        const secs = turn.secs || 0;
        title = deps.metaClock(turn.ts) + (secs >= 1 ? `, took ${formatSpan(secs)}` : "");
      }
      pillSuppressed = true;
      hideSelectionPill();
      postToSwift({ action: "menu", menu: "message", rect: { x: Math.round(x), y: Math.round(y), w: 1, h: 1 }, title, items: actions });
      return;
    }
    msgContextMenu.innerHTML = items.join("");
    window.SwarmMotion?.present?.(msgContextMenu, true, "pop", { speed: CHAT_MOTION_SPEED });
    contextMenuScrollY = window.scrollY;
    pillSuppressed = true;
    hideSelectionPill();

    const menuW = msgContextMenu.offsetWidth || 150;
    const menuH = msgContextMenu.offsetHeight || 76;
    const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const dockRect = dock && !dock.hidden ? dock.getBoundingClientRect() : null;
    const topLimit = deps.getSafeTop() + 10;
    const bottomLimit = dockRect ? dockRect.top - 10 : vh - deps.getSafeBottom() - 10;
    const left = clampNum(x, 10, window.innerWidth - menuW - 10);
    const top = clampNum(y, topLimit, Math.max(topLimit, bottomLimit - menuH));
    msgContextMenu.style.left = `${Math.round(left)}px`;
    msgContextMenu.style.top = `${Math.round(top)}px`;
  }

  const annotator = selectionReplyBtn
    ? createAnnotatorController({
        pillEl: selectionReplyBtn,
        getSelectionText: () => getMessageSelection()?.text || lastValidSelectionText,
        getSourceMeta: () => getMessageSelection()?.source || lastValidSource,
        shouldPreserveWhitespace: () => getMessageSelection()?.preserveWhitespace ?? lastValidPreserveWS,
        onCopy: (text) => {
          postToSwift({ action: "copyText", text });
          navigator.clipboard?.writeText(text).catch(() => {});
        },
        onCommit: (payload) => {
          applyQuoteReply(payload.text, {
            note: payload.note,
            source: payload.source,
            focus: false,
            preserveWhitespace: payload.preserveWhitespace,
          });
        },
        onDismiss: () => {
          hideSelectionPill();
          syncNativeSelectionState(false);
          setHasSelection(false);
          setIsSelecting(false);
          lastValidSelectionText = "";
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) sel.removeAllRanges();
        },
      })
    : null;

  // ---- Swipe to quote ------------------------------------------------------
  const swipeController = createSwipeController({
    sym,
    postToSwift,
    getScreen: deps.getScreen,
    isReadOnly: deps.isReadOnly,
    extractMessageText,
    hideSelectionPill,
    insertQuote: deps.insertQuote,
  });
  const trackpad = swipeController.trackpad;

  function pickContextAction(action: string) {
    const text = activeContextText;
    const code = activeContextCode;
    const turn = activeContextTurn;
    hideContextMenu();
    if (action === "reply") {
      applyQuoteReply(text, { focus: true });
    } else if (action === "copy" && text) {
      postToSwift({ action: "copyText", text });
      navigator.clipboard?.writeText(text).catch(() => {});
    } else if (action === "copy-md" && turn) {
      postToSwift({ action: "copyText", text: turn.md });
    } else if (action === "view-md" && turn) {
      postToSwift({ action: "showMarkdown", text: turn.md });
    } else if (action === "reasoning" && turn) {
      postToSwift({ action: "openReasoning", fromId: turn.from });
    } else if (action === "copy-code" && code) {
      postToSwift({ action: "copyText", text: code });
      navigator.clipboard?.writeText(code).catch(() => {});
    }
  }

  if (msgContextMenu) {
    msgContextMenu.addEventListener("mousedown", (e) => e.preventDefault());
    msgContextMenu.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-ctx-action]");
      if (btn?.dataset.ctxAction) pickContextAction(btn.dataset.ctxAction);
    });
  }

  document.addEventListener("selectionchange", () => {
    pillSuppressed = false;
    scheduleSelectionSync();
  });
  document.addEventListener("keyup", (e) => {
    if (nativeAnchor.consumeSuppressedKeyup()) return;
    if (isShiftSelecting && (e.key === "Shift" || !e.shiftKey)) {
      isShiftSelecting = false;
      pillSuppressed = false;
      scheduleSelectionSync();
      return;
    }
    if (!pillSuppressed && !annotator?.isInputFocused) scheduleSelectionSync();
  });

  document.addEventListener("mousedown", (e) => {
    cancelDoubleClickTimer();
    const t = e.target as HTMLElement;
    if (msgContextMenu && !msgContextMenu.hidden && !t.closest<HTMLElement>("#msg-context-menu")) hideContextMenu();
    if (!t.closest<HTMLElement>("#selection-reply")) {
      if (nativeAnchor.mightBeOpen || nativeAnchor.highlightActive || (selectionReplyBtn && !selectionReplyBtn.hidden)) {
        pillSuppressed = true;
        setHasSelection(false);
        hideSelectionPill({ reason: "outside" });
      }
    }
    if (e.button === 0 && t.closest("#root") && !t.closest("button, a, input, textarea, [contenteditable], .msg-hover-bar, #selection-reply, #msg-context-menu")) {
      isPointerSelecting = true;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
    }
  });

  document.addEventListener("mousemove", (e) => {
    if (!isPointerSelecting) return;
    if ((e.buttons & 1) === 0) {
      isPointerSelecting = false;
      setIsSelecting(false);
      pillSuppressed = false;
      scheduleSelectionSync();
      return;
    }
    if (Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY) > 3) {
      setIsSelecting(true);
      hideSelectionPill();
    }
  }, { passive: true });

  const endPointerSelection = (deferDoubleClick = false) => {
    if (!isPointerSelecting) return;
    isPointerSelecting = false;
    setIsSelecting(false);
    pillSuppressed = false;
    if (deferDoubleClick) {
      // Wait briefly on a double-click so a human triple-click finishes selecting the whole
      // paragraph before the inline Reply capsule claims focus.
      cancelDoubleClickTimer();
      doubleClickTimer = window.setTimeout(() => {
        doubleClickTimer = 0;
        if (!isPointerSelecting && !pillSuppressed) scheduleSelectionSync();
      }, 200); // design-lint: allow (triple-click disambiguation window after double-click)
      return;
    }
    scheduleSelectionSync();
  };

  window.addEventListener("mouseup", (e) => {
    // Keep native word/paragraph granularity and deliberate cross-message drags.
    const isMultiClickInPlace = isPointerSelecting && e.target instanceof Element && e.detail >= 2 &&
      Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY) <= 3;
    if (isMultiClickInPlace) {
      const body = (e.target as Element).closest(ANNOTATABLE_BODY);
      const sel = window.getSelection();
      if (body && sel?.rangeCount && !sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        if (!body.contains(range.commonAncestorContainer) && range.intersectsNode(body)) {
          const part = insideBody(range, body);
          sel.removeAllRanges();
          sel.addRange(part);
        }
      }
    }
    endPointerSelection(isMultiClickInPlace && e.detail === 2);
  });
  document.addEventListener("dragstart", () => endPointerSelection(false));
  document.addEventListener("dragend", () => endPointerSelection(false));
  document.addEventListener("pointercancel", () => endPointerSelection(false));

  const repositionOnLayout = () => {
    if (pillSuppressed || isPointerSelecting) return;
    if (annotator?.isInputFocused) {
      if (!selectionRaf) selectionRaf = requestAnimationFrame(syncSelectionUI);
      return;
    }
    scheduleSelectionSync();
  };
  window.addEventListener("resize", repositionOnLayout, { passive: true });
  window.addEventListener("swarm:viewport", repositionOnLayout);
  window.addEventListener("swarm:dock", repositionOnLayout);
  dock?.addEventListener("transitionend", repositionOnLayout);

  const INTERACTIVE_KEY_SELECTOR =
    'input, textarea, select, button, a, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], .live-card[tabindex="0"]';

  function pageOwnsKey(): boolean {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body || el === document.documentElement) return false;
    return Boolean(el.tagName === "IFRAME" || el.isContentEditable || el.closest?.(INTERACTIVE_KEY_SELECTOR));
  }
  installPageKeyFocusBridge(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.tagName === "IFRAME" || el.isContentEditable || el.closest?.("input, textarea, select")) return true;
    return Boolean(el.closest?.(INTERACTIVE_KEY_SELECTOR)?.matches?.(":focus-visible"));
  }, postToSwift);

  document.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229 || e.which === 229) return;
    if (doubleClickTimer && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1 && e.key !== " ") {
      cancelDoubleClickTimer();
      syncSelectionUI();
    }
    if (!pageOwnsKey() && e.shiftKey && /^(Arrow|Home|End|Page)/.test(e.key)) {
      isShiftSelecting = true;
      return;
    }
    if (!pageOwnsKey() && nativeAnchor.handleKeydown(e, clearSelection)) return;
    if (annotator?.handleGlobalKeydown(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      if (!e.repeat && !e.defaultPrevented && !pageOwnsKey()) {
        e.preventDefault();
        postToSwift({ action: "composerKey", key: "enter" });
      }
      return;
    }
    if (e.key !== "Escape") return;
    if (msgContextMenu && !msgContextMenu.hidden) { e.preventDefault(); hideContextMenu(); return; }
    if ((selectionReplyBtn && !selectionReplyBtn.hidden) || getMessageSelection()) {
      e.preventDefault();
      hideSelectionPill();
      syncNativeSelectionState(false);
      setHasSelection(false);
      setIsSelecting(false);
      lastValidSelectionText = "";
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) sel.removeAllRanges();
      return;
    }
    if (root.querySelector<HTMLElement>(".live-area:not(.no-card)")) {
      deps.dismissLiveCard();
      e.preventDefault();
      return;
    }
    if (!pageOwnsKey()) postToSwift({ action: "composerKey", key: "escape" });
  });

  function onNativeScroll() {
    if (deps.getPlatform() === "mac" && nativeAnchor.mightBeOpen) {
      // Measure at the scroll position WebKit reported. By the next frame the
      // transcript may have re-pinned or the Reply field may have taken focus.
      if (pillSuppressed || isPointerSelecting) return;
      if (selectionRaf) cancelAnimationFrame(selectionRaf);
      syncSelectionUI();
      return;
    }
    nativeAnchor.handleScroll(() => !pillSuppressed && !isPointerSelecting, scheduleSelectionSync);
  }

  window.addEventListener("scroll", () => {
    deps.syncTopFade();
    if (deps.isAutoScrolling()) return;
    if (deps.isNativeAnnotator?.()) {
      onNativeScroll();
    } else if (deps.isReaderScroll()) {
      if (!annotator?.hasNote && !annotator?.isVoiceActive) {
        pillSuppressed = true;
        setHasSelection(false);
        hideSelectionPill();
      } else if (annotator?.isInputFocused && !selectionRaf) {
        selectionRaf = requestAnimationFrame(syncSelectionUI);
      }
    } else if (!pillSuppressed && !isPointerSelecting) {
      if (annotator?.isInputFocused) {
        if (!selectionRaf) selectionRaf = requestAnimationFrame(syncSelectionUI);
      } else {
        scheduleSelectionSync();
      }
    }
    if (msgContextMenu && !msgContextMenu.hidden && Math.abs(window.scrollY - contextMenuScrollY) > 6) hideContextMenu();
  }, { passive: true });

  root.addEventListener("scroll", (e) => {
    if (e.target === root) return;
    if (deps.isNativeAnnotator?.()) {
      onNativeScroll();
      return;
    }
    pillSuppressed = true;
    hideSelectionPill();
  }, { capture: true, passive: true });

  window.addEventListener("blur", () => {
    // Before the double-click settles there is no Reply field to take focus.
    if (doubleClickTimer) {
      cancelDoubleClickTimer();
      pillSuppressed = true;
    }
    if (selectionRaf) { cancelAnimationFrame(selectionRaf); selectionRaf = 0; }
    nativeAnchor.cancelPendingScroll();
    isPointerSelecting = false;
    setIsSelecting(false);
    if (deps.isNativeAnnotator?.()) {
      nativeAnchor.hide({ reason: "blur" });
      if (nativeAnchor.mightBeOpen && savedSelectionRange) {
        syncNativeReplyHighlight(true);
      }
    } else {
      pillSuppressed = true;
      hideSelectionPill();
    }
    hideContextMenu();
  });

  window.addEventListener("focus", () => {
    if (deps.isNativeAnnotator?.() && !nativeAnchor.highlightActive) {
      syncNativeReplyHighlight(false);
    }
  });

  function liveCapsuleFrom(target: EventTarget | null): Element | null {
    const el = target && (target as Element).closest ? (target as Element) : (target as Node)?.parentElement || null;
    return el?.closest?.(".live-area.working-capsule:not(.pending) .live-shell[role=button]") || null;
  }

  function openLiveAvatarMenu(target: Element | null, tab = "steps") {
    const sid = deps.getSessionId();
    if (!target || deps.getScreen() !== "chat" || !sid || sid.startsWith("new-")) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
    const r = target.getBoundingClientRect();
    postToSwift({
      action: "agentMenu",
      sessionId: sid,
      ...(target.hasAttribute("data-inspect-steps") && { itemId: target.getAttribute("data-inspect-steps") }),
      tab: tab === "steps" ? "steps" : "status",
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.max(1, Math.round(r.width)),
        h: Math.max(1, Math.round(r.height)),
      },
    });
  }

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const t = e.target as HTMLElement;
    if (t?.matches?.(".live-area.working-capsule .live-shell[role=button]")) {
      e.preventDefault();
      t.click();
    }
  });

  document.addEventListener("contextmenu", (e) => {
    const liveCapsule = liveCapsuleFrom(e.target);
    if (liveCapsule) { e.preventDefault(); openLiveAvatarMenu(liveCapsule, "steps"); return; }
    const t = e.target as HTMLElement;
    if (nativeHandler && t.closest?.("a[href]")) return;
    const msgEl = t.closest?.<HTMLElement>(MSG_CONTEXT_SELECTOR);
    const codeBlockEl = t.closest?.<HTMLElement>(".md-code");
    const codeText = codeBlockEl ? (codeBlockEl.querySelector<HTMLElement>("pre code")?.textContent || "") : "";
    let selInfo = getMessageSelection();
    const selInClickedMsg = Boolean(selInfo && msgEl && msgEl.contains(selInfo.startEl) && msgEl.contains(selInfo.endEl));

    if (selInfo && msgEl && !selInClickedMsg) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) sel.removeAllRanges();
      syncNativeSelectionState(false);
      lastValidSelectionText = "";
      hideSelectionPill();
      selInfo = null;
    }

    if (nativeHandler && selInfo) {
      lastValidSelectionText = selInfo.text;
      syncNativeSelectionState(true, selInfo);
      pillSuppressed = true;
      hideSelectionPill();
      return;
    }
    if (msgEl) {
      const text = selInfo ? selInfo.text : extractMessageText(msgEl);
      if (text || codeText) {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, text, codeText, msgEl.classList.contains("agent-body") ? turnOfMessage(msgEl) : null);
        return;
      }
    }
    if (nativeHandler) e.preventDefault();
  });

  return {
    hideSelectionPill,
    clearSelection,
    setSelectionHighlight,
    hideContextMenu,
    syncNativeSelectionState,
    resetReplyGestures,
    applyQuoteReply,
    pickSelectionAction,
    pickContextAction,
    trackpad,
    openLiveAvatarMenu,
    extractMessageText,
    turnOfMessage,
    showContextMenu,
  };
}
