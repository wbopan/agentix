// Selection floating Reply pill, message context menu, swipe-to-quote (touch & trackpad),
// rich selection copy (preserving KaTeX TeX and agent chip names), and transcript keyboard shortcuts.
import {
  createAnnotatorController, createNativeAnchorBridge,
  resolveWebViewAnnotationSource, type AnnotationSourceMeta,
} from "./annotator";
import { formatSpan, splitLeadingQuote } from "./format";
import { CHAT_MOTION_SPEED, motionMs } from "./motion";
import {
  ANNOTATABLE_BODY, clampNum, collectSelectionLines, computeSelectionPillPosition,
  elementOf, insideBody, INLINE_CHROME, isRichSelection, MESSAGE_BODY, plainText,
  readRootSelection, selectedTextFromRange, trimSelectionText, type LineRect,
} from "./selection";
import type { ChatBlock, MemberLook } from "./types";

interface SwipeState {
  hit: { el: HTMLElement; kind: string };
  text: string;
  x0: number;
  y0: number;
  touch: boolean;
  engaged: boolean;
  armed: boolean;
  scroller: boolean;
  targets: HTMLElement[];
  rect: DOMRect | null;
  wheelX: number;
}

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
const SWIPE_QUOTE_AT = 60;
const SWIPE_WHEEL_OVER = 24;

export { plainText, trimSelectionText } from "./selection";

export function createGestureController(deps: GestureDeps) {
  const { root, dock, selectionReplyBtn, msgContextMenu, nativeHandler, esc, sym, postToSwift } = deps;

  let lastCanReplySent = "";
  const nativeAnchor = createNativeAnchorBridge(postToSwift, () => Boolean(deps.isNativeAnnotator?.()));
  let lastValidSelectionText = "";
  let lastValidSource: AnnotationSourceMeta = { kind: "chat", label: "Chat" };
  let lastValidPreserveWS = true;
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
  document.addEventListener("touchstart", () => {
    lastPointerType = "touch";
  }, { capture: true, passive: true });

  document.addEventListener("copy", (e) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !e.clipboardData) return;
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
    const { range, text, isCode } = info;
    const startEl = elementOf(range.startContainer);
    const endEl = elementOf(range.endContainer);
    if (!startEl || !endEl) return null;
    const bbox = range.getBoundingClientRect();
    if ((!bbox.width && !bbox.height) || bbox.bottom < 0 || bbox.top > window.innerHeight) return null;
    const selector = isDocumentSurface() ? ANNOTATABLE_BODY : MESSAGE_BODY;
    const lines = includeLines ? collectSelectionLines(range, window.innerHeight, selector) : [];
    if (includeLines && !lines.length) return null;
    const source = resolveWebViewAnnotationSource(range, deps.getScreen(), deps.getArtifact());
    return {
      text, lines, startEl, endEl, source, preserveWhitespace: true, isCode,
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

  function hideSelectionPill(opts?: { scrolling?: boolean; reason?: string }) {
    if (selectionRaf) { cancelAnimationFrame(selectionRaf); selectionRaf = 0; }
    nativeAnchor.cancelPendingScroll();
    nativeAnchor.hide(opts);
    if (!selectionReplyBtn) return;
    annotator?.reset();
    const wasVisible = !selectionReplyBtn.hidden;
    selectionReplyBtn.classList.remove("visible");
    if (window.SwarmMotion?.present) {
      window.SwarmMotion.present(selectionReplyBtn, false, "pill", { animate: wasVisible, speed: CHAT_MOTION_SPEED });
    } else {
      selectionReplyBtn.hidden = true;
    }
  }

  function clearSelection() {
    nativeAnchor.reset();
    lastValidSelectionText = "";
    isPointerSelecting = false;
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
    if (swipe) {
      if (!swipe.touch) clearTimeout(wheelQuiet);
      swipeEnd(false);
    }
  }

  function positionSelectionPill(lines: LineRect[], info?: { text: string; startEl: Element; source: AnnotationSourceMeta; preserveWhitespace: boolean }) {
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

    // Native macOS/iOS host renders the floating annotator with real Liquid Glass above WKWebView.
    if (deps.isNativeAnnotator?.() && info) {
      if (selectionReplyBtn && !selectionReplyBtn.hidden) {
        selectionReplyBtn.classList.remove("visible");
        selectionReplyBtn.hidden = true;
      }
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
    const restOrbSize = isCoarse ? 36 : 30;
    const pillWidth = restOrbSize;
    const pillHeight = selectionReplyBtn.offsetHeight || restOrbSize;
    const expandedWidth = Math.min(252, Math.max(180, window.innerWidth - 24));
    const gap = isCoarse ? 10 : 6;

    const stage = root.getBoundingClientRect();
    const leftLimit = Math.max(12, stage.left);
    const rightLimit = Math.min(window.innerWidth - 12, stage.right);
    const pos = computeSelectionPillPosition({
      lines,
      pillWidth,
      pillHeight,
      expandedWidth,
      leftLimit,
      rightLimit,
      topLimit,
      bottomLimit,
      visibleBottom,
      gap,
    });
    if (!pos) {
      hideSelectionPill();
      return;
    }

    selectionReplyBtn.style.left = `${pos.left}px`;
    selectionReplyBtn.style.top = `${pos.top}px`;
    annotator?.reclampForExpanded(rightLimit, leftLimit);
    if (wasHidden) void selectionReplyBtn.offsetWidth;
    selectionReplyBtn.classList.add("visible");
    if (wasHidden && window.SwarmMotion?.present) {
      selectionReplyBtn.dataset.motionOpen = "0";
      window.SwarmMotion.present(selectionReplyBtn, true, "pill", { speed: CHAT_MOTION_SPEED });
    }
  }

  function syncSelectionUI() {
    selectionRaf = 0;
    if (document.documentElement.classList.contains("host-hidden")) {
      hideSelectionPill();
      return;
    }
    if (annotator?.isInputFocused) return;
    if (isPointerSelecting) {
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
    const ae = document.activeElement;
    if (ae && selectionReplyBtn?.contains(ae)) return;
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

  function extractMessageText(msgEl: Element | null): string {
    if (!msgEl) return "";
    if (msgEl.classList.contains("block-user")) {
      const bodyEl = msgEl.querySelector<HTMLElement>(".user-text");
      const text = bodyEl ? bodyEl.innerText || bodyEl.textContent || "" : "";
      const parsed = splitLeadingQuote(text);
      return trimSelectionText(parsed.body.trim() ? parsed.body : text);
    }
    if (msgEl.classList.contains("inbox-card")) {
      const bodyEl = msgEl.querySelector<HTMLElement>(".inbox-body");
      return bodyEl ? trimSelectionText(bodyEl.innerText || bodyEl.textContent || "") : "";
    }
    const clone = msgEl.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(".md-code-head, .md-carousel-nav, .embed-expand-btn").forEach((n) => n.remove());
    if (!clone.querySelector(".katex")) return trimSelectionText(clone.innerText || clone.textContent || "");
    return trimSelectionText(plainText(clone));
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
  const swipeEdge = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--edge-swipe")) || 56;
  const swipeMark = document.createElement("div");
  swipeMark.className = "swipe-mark";
  swipeMark.innerHTML = sym("reply", 18);
  swipeMark.hidden = true;
  document.body.append(swipeMark);

  function swipeBlockAt(target: EventTarget | null) {
    const el: HTMLElement | null = target instanceof HTMLElement
      ? target
      : (target instanceof Node ? target.parentElement : null);
    if (!el || deps.getScreen() !== "chat" || deps.isReadOnly()) return null;
    if (el.closest("a, button, input, textarea, [contenteditable], .member-ref, [data-open-member], .user-quote-toggle, details > summary")) return null;
    const bubble = el.closest<HTMLElement>(".block-user .user-bubble, .inbox-card");
    if (bubble) return { el: bubble, kind: bubble.classList.contains("user-bubble") ? "user" : "inbox" };
    const body = el.closest(".agent-body");
    if (!body || el === body || !body.contains(el)) return null;
    const unit = el.closest<HTMLElement>(".md-code, .md-mermaid, .md-math, .katex-display, tr, li, h1, h2, h3, h4, h5, h6, p, .md-alert, blockquote");
    if (!unit || unit === body || !body.contains(unit)) return null;
    if (unit.classList.contains("katex-display")) {
      const math = unit.closest<HTMLElement>(".md-math");
      return { el: math && body.contains(math) ? math : unit, kind: "block" };
    }
    return { el: unit, kind: unit.tagName === "TR" ? "row" : "block" };
  }

  function swipeQuoteText(hit: { el: HTMLElement; kind: string }): string {
    const el = hit.el;
    if (hit.kind === "user" || hit.kind === "inbox") return extractMessageText(el.closest(".block-user") || el);
    if (el.classList.contains("md-code")) {
      const code = (el.querySelector("pre code")?.textContent || "").replace(/\n+$/, "");
      const lang = (el.querySelector(".md-code-lang")?.textContent || "").trim();
      return code ? "```" + (lang && lang !== "code" ? lang : "") + "\n" + code + "\n```" : "";
    }
    if (el.classList.contains("md-mermaid")) {
      const src = el.dataset.mermaidSrc || "";
      return src ? "```mermaid\n" + src.trim() + "\n```" : "";
    }
    if (hit.kind === "row") {
      const table = el.closest("table");
      const heads = el.parentElement && el.parentElement.tagName === "TBODY"
        ? [...(table?.querySelectorAll("thead th") || [])].map((th) => trimSelectionText(plainText(th.cloneNode(true))))
        : [];
      return [...el.children].map((cell, i) => {
        const value = trimSelectionText(plainText(cell.cloneNode(true))).replace(/\s*\n\s*/g, " ");
        return heads[i] ? `${heads[i]}: ${value}` : value;
      }).filter(Boolean).join("\n");
    }
    const clone = el.cloneNode(true) as HTMLElement;
    if (el.tagName === "LI") clone.querySelectorAll("ul, ol").forEach((n) => n.remove());
    clone.querySelectorAll(".md-code-head, .md-carousel-nav, .embed-expand-btn").forEach((n) => n.remove());
    return trimSelectionText(plainText(clone));
  }

  const swipeTargets = (hit: { el: HTMLElement; kind: string }): HTMLElement[] =>
    hit.kind === "row" ? (Array.from(hit.el.children) as HTMLElement[]) : [hit.el];

  function swipeScrollerWants(target: HTMLElement | null): boolean {
    if (!target) return false;
    const stop = target.closest?.(".agent-body, .block-user, .inbox-card");
    for (let el: HTMLElement | null = target; el && el !== stop; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible" &&
          el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
    }
    return false;
  }

  let swipe: SwipeState | null = null;
  let wheelQuiet = 0;
  let fingersDown = false;
  let wheelCoasting = false;

  function swipeMove(dx: number) {
    if (!swipe) return;
    const pull = Math.max(0, -dx);
    const over = pull - SWIPE_QUOTE_AT;
    const shown = over <= 0 ? pull : SWIPE_QUOTE_AT + (swipe.touch ? over * 0.3 : SWIPE_WHEEL_OVER * (1 - Math.exp(-over / SWIPE_WHEEL_OVER)));
    for (const t of swipe.targets) t.style.transform = shown ? `translateX(${-shown}px)` : "";
    const armed = pull >= SWIPE_QUOTE_AT;
    if (armed !== swipe.armed) {
      swipe.armed = armed;
      if (armed) postToSwift({ action: "haptic", style: "light" });
    }
    const r = swipe.rect;
    if (!r) return;
    const p = Math.min(1, shown / SWIPE_QUOTE_AT);
    swipeMark.hidden = false;
    swipeMark.style.left = `${Math.round(r.right - 14 - Math.min(shown, SWIPE_QUOTE_AT) / 2)}px`;
    swipeMark.style.top = `${Math.round(Math.max(r.top, Math.min(r.bottom, r.top + r.height / 2)) - 14)}px`;
    swipeMark.style.opacity = String(p);
    swipeMark.style.transform = `scale(${0.6 + 0.4 * p})`;
    swipeMark.classList.toggle("armed", armed);
  }

  function swipeEnd(commit: boolean) {
    const s = swipe;
    swipe = null;
    if (!s) return;
    if (s.engaged) window.SwarmTrace?.log?.("swipe", { end: s.touch ? "touch" : fingersDown ? "fingers down" : "wheel", armed: s.armed, quote: Boolean(commit && s.armed) });
    if (s.engaged) {
      for (const t of s.targets) {
        t.classList.add("swipe-back");
        t.style.transform = "";
        const done = () => { t.classList.remove("swipe-back"); t.removeEventListener("transitionend", done); };
        t.addEventListener("transitionend", done);
        setTimeout(done, motionMs(400)); // design-lint: allow (fallback for a transition that never ends, past --t-slow)
      }
      swipeMark.classList.add("swipe-back");
      swipeMark.style.opacity = "0";
      swipeMark.style.transform = "scale(0.6)";
      setTimeout(() => { if (!swipe) { swipeMark.hidden = true; swipeMark.classList.remove("swipe-back", "armed"); } }, motionMs(300)); // design-lint: allow (hides the mark after its --t-slow fade)
    }
    if (commit && s.armed) {
      deps.insertQuote(s.text, { focus: !s.touch, unique: true });
    }
  }

  function swipeBegin(target: EventTarget | null, x: number, y: number, touch: boolean) {
    if (swipe) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    const hit = swipeBlockAt(target);
    if (!hit) return;
    // An in-place promotion can reuse the element before the finger lifts.
    const text = swipeQuoteText(hit);
    if (!text) return;
    const tEl = target as HTMLElement | null;
    swipe = {
      hit, text, x0: x, y0: y, touch, engaged: false, armed: false,
      scroller: swipeScrollerWants(tEl?.closest ? tEl : tEl?.parentElement || null),
      targets: swipeTargets(hit), rect: null, wheelX: 0,
    };
  }

  function swipeDecide(dx: number, dy: number): boolean {
    if (!swipe || swipe.engaged) return Boolean(swipe && swipe.engaged);
    const ax = Math.abs(dx), ay = Math.abs(dy);
    if (ay > 10 && ay >= ax) { swipe = null; return false; }
    if (ax < 10) return false;
    const sel = window.getSelection();
    if (dx > 0 || ax < ay * 1.5 || swipe.scroller || (sel && !sel.isCollapsed && sel.toString().trim())) { swipe = null; return false; }
    swipe.engaged = true;
    swipe.rect = swipe.hit.el.getBoundingClientRect();
    hideSelectionPill();
    return true;
  }

  document.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) { swipeEnd(false); return; }
    const t = e.touches[0];
    const edge = swipeEdge();
    if (t.clientX < edge || t.clientX > window.innerWidth - edge) return;
    swipeBegin(e.target, t.clientX, t.clientY, true);
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    if (!swipe || !swipe.touch) return;
    if (e.touches.length !== 1) { swipeEnd(false); return; }
    const t = e.touches[0];
    const dx = t.clientX - swipe.x0, dy = t.clientY - swipe.y0;
    if (!swipeDecide(dx, dy)) return;
    if (e.cancelable) e.preventDefault();
    swipeMove(dx);
  }, { passive: false });
  document.addEventListener("touchend", () => { if (swipe && swipe.touch) swipeEnd(true); }, { passive: true });
  document.addEventListener("touchcancel", () => { if (swipe && swipe.touch) swipeEnd(false); }, { passive: true });
  let swipeSwallowClick = -1e9;
  document.addEventListener("touchend", () => { if (swipe && swipe.engaged) swipeSwallowClick = performance.now(); }, { capture: true, passive: true });
  document.addEventListener("click", (e) => {
    if (performance.now() - swipeSwallowClick < 400) { e.preventDefault(); e.stopPropagation(); } // design-lint: allow (a tap's click follows its touchend within this)
  }, true);

  function quietThen(fn: () => void) {
    clearTimeout(wheelQuiet);
    wheelQuiet = window.setTimeout(fn, 140); // design-lint: allow (a wheel gesture without phases has no end event; quiet this long ends it)
  }

  function trackpad(state: string) {
    window.SwarmTrace?.log?.("trackpad", { state, swipe: swipe && !swipe.touch ? Math.round(-swipe.wheelX) : undefined });
    fingersDown = state === "down";
    if (state === "down") { clearTimeout(wheelQuiet); wheelCoasting = false; return; }
    if (state === "cancel") {
      clearTimeout(wheelQuiet);
      wheelCoasting = false;
      if (swipe && !swipe.touch) swipeEnd(false);
      return;
    }
    if (swipe && !swipe.touch) swipeEnd(true);
    wheelCoasting = state === "lift";
    if (wheelCoasting) quietThen(() => { wheelCoasting = false; });
  }

  window.addEventListener("wheel", (e) => {
    if (e.ctrlKey) return;
    const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.5;
    if (wheelCoasting) {
      if (horizontal && e.cancelable) e.preventDefault();
      quietThen(() => { wheelCoasting = false; });
      return;
    }
    let cur: SwipeState | null = swipe;
    if (!cur) {
      if (!horizontal || e.deltaX <= 0) return;
      swipeBegin(e.target, 0, 0, false);
      cur = swipe;
      if (!cur) return;
      cur.wheelX = 0;
      if (!swipeDecide(-11, 0)) return;
    } else if (cur.touch) return;
    if (e.cancelable) e.preventDefault();
    cur.wheelX = Math.max(-(SWIPE_QUOTE_AT + 4 * SWIPE_WHEEL_OVER), Math.min(0, cur.wheelX - e.deltaX));
    swipeMove(cur.wheelX);
    if (fingersDown) clearTimeout(wheelQuiet);
    else quietThen(() => swipeEnd(true));
  }, { passive: false });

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
  document.addEventListener("keyup", () => {
    if (nativeAnchor.consumeSuppressedKeyup()) return;
    if (!pillSuppressed) scheduleSelectionSync();
  });

  document.addEventListener("mousedown", (e) => {
    const t = e.target as HTMLElement;
    if (msgContextMenu && !msgContextMenu.hidden && !t.closest<HTMLElement>("#msg-context-menu")) hideContextMenu();
    if (!t.closest<HTMLElement>("#selection-reply")) {
      if (nativeAnchor.mightBeOpen || (selectionReplyBtn && !selectionReplyBtn.hidden)) {
        pillSuppressed = true;
        hideSelectionPill();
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

  const endPointerSelection = () => {
    if (!isPointerSelecting) return;
    isPointerSelecting = false;
    setIsSelecting(false);
    pillSuppressed = false;
    scheduleSelectionSync();
  };

  window.addEventListener("mouseup", (e) => {
    // Keep native word/paragraph granularity and deliberate cross-message drags.
    if (isPointerSelecting && e.target instanceof Element && e.detail >= 2 &&
        Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY) <= 3) {
      const body = e.target.closest(ANNOTATABLE_BODY);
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
    endPointerSelection();
  });
  document.addEventListener("dragstart", endPointerSelection);
  document.addEventListener("dragend", endPointerSelection);
  document.addEventListener("pointercancel", endPointerSelection);

  const repositionOnLayout = () => {
    if (pillSuppressed || isPointerSelecting) return;
    scheduleSelectionSync();
  };
  window.addEventListener("resize", repositionOnLayout, { passive: true });
  window.addEventListener("swarm:viewport", repositionOnLayout);
  window.addEventListener("swarm:dock", repositionOnLayout);
  dock?.addEventListener("transitionend", repositionOnLayout);

  function pageOwnsKey(): boolean {
    const el = document.activeElement;
    return Boolean(el && el !== document.body && el !== document.documentElement &&
      ((el as HTMLElement).isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(el.tagName)));
  }

  document.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229 || e.which === 229) return;
    if (!pageOwnsKey() && nativeAnchor.handleKeydown(e, clearSelection)) return;
    if (annotator?.handleGlobalKeydown(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      if (!pageOwnsKey()) {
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

  window.addEventListener("scroll", () => {
    deps.syncTopFade();
    if (deps.isAutoScrolling()) return;
    if (deps.isNativeAnnotator?.()) {
      nativeAnchor.handleScroll(() => !pillSuppressed && !isPointerSelecting, scheduleSelectionSync);
    } else if (deps.isReaderScroll()) {
      pillSuppressed = true;
      hideSelectionPill();
    } else if (!pillSuppressed && !isPointerSelecting) {
      scheduleSelectionSync();
    }
    if (msgContextMenu && !msgContextMenu.hidden && Math.abs(window.scrollY - contextMenuScrollY) > 6) hideContextMenu();
  }, { passive: true });

  root.addEventListener("scroll", (e) => {
    if (e.target === root) return;
    if (deps.isNativeAnnotator?.()) {
      nativeAnchor.handleScroll(() => !pillSuppressed && !isPointerSelecting, scheduleSelectionSync);
      return;
    }
    pillSuppressed = true;
    hideSelectionPill();
  }, { capture: true, passive: true });

  window.addEventListener("blur", () => {
    if (selectionRaf) { cancelAnimationFrame(selectionRaf); selectionRaf = 0; }
    nativeAnchor.cancelPendingScroll();
    isPointerSelecting = false;
    setIsSelecting(false);
    if (deps.isNativeAnnotator?.()) nativeAnchor.hide({ reason: "blur" });
    else { pillSuppressed = true; hideSelectionPill(); }
    hideContextMenu();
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
