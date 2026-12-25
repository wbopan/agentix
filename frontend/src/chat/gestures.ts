// Selection floating Reply pill, message context menu, swipe-to-quote (touch & trackpad),
// rich selection copy (preserving KaTeX TeX and agent chip names), and transcript keyboard shortcuts.
import { formatSpan, splitLeadingQuote } from "./format";
import { CHAT_MOTION_SPEED, motionMs } from "./motion";
import { collectSelectionLines, computeSelectionPillPosition, insideBody, INLINE_CHROME, MESSAGE_BODY, messageRanges, type LineRect } from "./selection";
import { HOVER_CHECK_SVG, HOVER_COPY_SVG } from "./TranscriptBlocks";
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
  isReadOnly: () => boolean;
  getSessionId: () => string | null;
  getLook: () => MemberLook | null;
  getSafeTop: () => number;
  getSafeBottom: () => number;
  syncTopFade: () => void;
  isAutoScrolling: () => boolean;
  isReaderScroll: () => boolean;
  getLastBlocks: () => ChatBlock[];
  metaClock: (ts: number) => string;
  insertQuote: (text: string, opts?: { focus?: boolean; unique?: boolean; preserveWhitespace?: boolean }) => void;
  dismissLiveCard: () => void;
}

const MSG_CONTEXT_SELECTOR = ".block-user, .agent-body, .inbox-card";
const RICH_SELECTION = ".katex, .member-ref, pre, " + INLINE_CHROME;
const SWIPE_QUOTE_AT = 60;
const SWIPE_WHEEL_OVER = 24;

function clampNum(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

export function trimSelectionText(raw: unknown, preserveWhitespace = false): string {
  const lines = String(raw || "").replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && lines[0].trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  const text = lines.join("\n");
  return preserveWhitespace ? text : text.trim();
}

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

export function plainText(nodeOrFragment: Node, preserveWhitespace = false): string {
  const box = document.createElement("div");
  box.className = "md";
  box.style.cssText = "position:fixed;left:-10000px;top:0;width:600px;white-space:normal";
  if (preserveWhitespace) box.style.whiteSpace = "pre-wrap";
  box.append(nodeOrFragment);
  window.SwarmMarkdown.mathToTex(box);
  for (const ref of box.querySelectorAll<HTMLElement>(".member-ref")) {
    const name = ref.querySelector<HTMLElement>(".member-ref-name");
    ref.replaceWith(document.createTextNode(name ? (name.textContent || "") : (ref.textContent || "")));
  }
  document.body.append(box);
  const text = box.innerText;
  box.remove();
  return text;
}

export function createGestureController(deps: GestureDeps) {
  const { root, dock, selectionReplyBtn, msgContextMenu, nativeHandler, esc, sym, postToSwift } = deps;

  let lastCanReplySent = "";
  let lastValidSelectionText = "";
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
  let selCopyTimer = 0;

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

  function richSelection(range: Range): boolean {
    const anc = range.commonAncestorContainer;
    const el = anc.nodeType === 1 ? (anc as Element) : anc.parentElement;
    return Boolean(el && (el.closest(RICH_SELECTION) || el.querySelector(RICH_SELECTION)));
  }

  function selectedText(range: Range): string {
    const startEl = elementOf(range.startContainer);
    const endEl = elementOf(range.endContainer);
    const startKatex = startEl?.closest(".katex-display, .katex");
    const endKatex = endEl?.closest(".katex-display, .katex");
    const expanded = range.cloneRange();
    const startChrome = startEl?.closest(INLINE_CHROME);
    const endChrome = endEl?.closest(INLINE_CHROME);
    if (startChrome) expanded.setStartAfter(startChrome);
    else if (startKatex) expanded.setStartBefore(startKatex);
    if (endChrome) expanded.setEndBefore(endChrome);
    else if (endKatex) expanded.setEndAfter(endKatex);
    const fragment = expanded.cloneContents();
    fragment.querySelectorAll(INLINE_CHROME).forEach(el => el.remove());
    return plainText(fragment, Boolean(startEl?.closest(".user-text, pre")));
  }

  function readSelection(sel: Selection) {
    const raw = sel.getRangeAt(0);
    if (!root.contains(raw.commonAncestorContainer)) return null;
    const parts = messageRanges(raw);
    if (!parts.length) return null;
    const range = parts[0].cloneRange();
    const last = parts[parts.length - 1];
    range.setEnd(last.endContainer, last.endOffset);
    const native = parts[0] === raw && !richSelection(raw);
    const text = native ? trimSelectionText(sel.toString()) : parts.map(part => {
      const el = elementOf(part.commonAncestorContainer);
      return trimSelectionText(selectedText(part), Boolean(el?.closest("pre") || el?.querySelector("pre")));
    }).filter(Boolean).join("\n");
    return { range, text, native };
  }

  document.addEventListener("copy", (e) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !e.clipboardData) return;
    const raw = sel.getRangeAt(0);
    const info = readSelection(sel);
    if (info?.native) return;
    if (info) {
      e.clipboardData.setData("text/plain", info.text);
    } else {
      if (elementOf(raw.commonAncestorContainer)?.closest(".transcript-blocks") || !richSelection(raw)) return;
      e.clipboardData.setData("text/plain", trimSelectionText(selectedText(raw)));
    }
    e.preventDefault();
  });

  function getMessageSelection(includeLines = false) {
    if (deps.getScreen() !== "chat" || deps.isReadOnly()) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const info = readSelection(sel);
    if (!info?.text) return null;
    const { range, text } = info;
    const startEl = elementOf(range.startContainer);
    const endEl = elementOf(range.endContainer);
    if (!startEl || !endEl) return null;
    const bbox = range.getBoundingClientRect();
    if ((!bbox.width && !bbox.height) || bbox.bottom < 0 || bbox.top > window.innerHeight) return null;
    const lines = includeLines ? collectSelectionLines(range) : [];
    if (includeLines && !lines.length) return null;
    return { text, lines, startEl, endEl, hasOffscreenAbove: bbox.top < 0, hasOffscreenBelow: bbox.bottom > window.innerHeight };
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

  function hideSelectionPill() {
    if (!selectionReplyBtn) return;
    const wasVisible = !selectionReplyBtn.hidden;
    selectionReplyBtn.classList.remove("visible");
    if (window.SwarmMotion?.present) {
      window.SwarmMotion.present(selectionReplyBtn, false, "pill", { animate: wasVisible, speed: CHAT_MOTION_SPEED });
    } else {
      selectionReplyBtn.hidden = true;
    }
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

  function positionSelectionPill(lines: LineRect[], startEl: Element, endEl: Element, hasOffscreen = false) {
    if (!selectionReplyBtn || !lines.length) return;
    const wasHidden = selectionReplyBtn.hidden;
    if (wasHidden) {
      if (window.SwarmMotion?.present) {
        window.SwarmMotion.present(selectionReplyBtn, true, "pill", { animate: false });
      } else {
        selectionReplyBtn.hidden = false;
      }
    }
    const pillWidth = selectionReplyBtn.offsetWidth || 116;
    const pillHeight = selectionReplyBtn.offsetHeight || 34;
    const viewportHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const topLimit = deps.getSafeTop() + 10;
    const dockRect = dock && !dock.hidden ? dock.getBoundingClientRect() : null;
    const dockFloat = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dock-float")) || 0;
    const dockTargetTop = dockFloat > 0 ? viewportHeight - dockFloat : viewportHeight;
    const effectiveDockTop = dockRect && dockRect.top > topLimit
      ? Math.min(dockRect.top, dockTargetTop)
      : (dockFloat > 0 && dockTargetTop > topLimit ? dockTargetTop : null);
    const bottomLimit = effectiveDockTop !== null ? effectiveDockTop - 10 : viewportHeight - deps.getSafeBottom() - 16;
    const visibleBottom = effectiveDockTop !== null ? effectiveDockTop : viewportHeight;

    const isCoarse = lastPointerType === "mouse"
      ? false
      : (deps.getPlatform() === "ios" || Boolean(window.matchMedia?.("(pointer: coarse)").matches));
    const gap = isCoarse ? 10 : 6;

    // Only flip above for a short selection at the very top of its bubble (no text above inside
    // the bubble and no tightly stacked previous bubble) whose below position would cover a
    // tightly stacked next bubble (e.g. a 1-line bubble sitting 4px above another bubble).
    let preferAbove = false;
    if (!isCoarse && !hasOffscreen && lines.length <= 2) {
      const startSlot = startEl.closest<HTMLElement>("[data-block-id]");
      const endSlot = endEl.closest<HTMLElement>("[data-block-id]");
      const startBubble = startEl.closest<HTMLElement>(".agent-body, .user-card, .block-user, .inbox-card");
      const nextSib = endSlot?.nextElementSibling as HTMLElement | null;
      const prevSib = startSlot?.previousElementSibling as HTMLElement | null;
      const hasMsg = (el: HTMLElement | null) => Boolean(el && el.querySelector(".agent-body, .user-text, .inbox-body"));
      const atBubbleTop = Boolean(startBubble && lines[0].top - startBubble.getBoundingClientRect().top < 24);
      const prevTight = hasMsg(prevSib) && Boolean(
        startSlot && prevSib && startSlot.getBoundingClientRect().top - prevSib.getBoundingClientRect().bottom < pillHeight + 14,
      );
      const belowCoversNext = hasMsg(nextSib) && Boolean(
        nextSib && lines[lines.length - 1].bottom + gap + pillHeight > nextSib.getBoundingClientRect().top,
      );
      preferAbove = atBubbleTop && !prevTight && belowCoversNext;
    }

    const stage = root.getBoundingClientRect();
    const pos = computeSelectionPillPosition({
      lines,
      pillWidth,
      pillHeight,
      leftLimit: Math.max(12, stage.left),
      rightLimit: Math.min(window.innerWidth - 12, stage.right),
      topLimit,
      bottomLimit,
      visibleBottom,
      gap,
      preferAbove,
    });
    if (!pos) {
      hideSelectionPill();
      return;
    }

    selectionReplyBtn.style.left = `${pos.left}px`;
    selectionReplyBtn.style.top = `${pos.top}px`;
    selectionReplyBtn.classList.add("visible");
    if (wasHidden && window.SwarmMotion?.present) {
      selectionReplyBtn.dataset.motionOpen = "0";
      window.SwarmMotion.present(selectionReplyBtn, true, "pill", { speed: CHAT_MOTION_SPEED });
    }
  }

  function syncSelectionUI() {
    selectionRaf = 0;
    if (isPointerSelecting) {
      // Avoid measuring full range geometry or serializing large selections during active drag;
      // mouseup immediately re-runs full geometry + native state sync.
      const sel = window.getSelection();
      const active = Boolean(
        deps.getScreen() === "chat" && !deps.isReadOnly() && sel && !sel.isCollapsed && sel.rangeCount > 0,
      );
      setHasSelection(active);
      hideSelectionPill();
      return;
    }
    const willShowPill = !pillSuppressed &&
      !(deps.getPlatform() === "ios" && nativeHandler && lastPointerType !== "mouse") &&
      !(msgContextMenu && !msgContextMenu.hidden);
    const info = getMessageSelection(willShowPill);
    syncNativeSelectionState(Boolean(info), info);
    setHasSelection(Boolean(info));
    if (!info) { hideSelectionPill(); return; }
    lastValidSelectionText = info.text;
    if (!willShowPill) {
      hideSelectionPill();
      return;
    }
    positionSelectionPill(info.lines, info.startEl, info.endEl, info.hasOffscreenAbove || info.hasOffscreenBelow);
  }

  function scheduleSelectionSync() {
    const ae = document.activeElement;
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

  function applyQuoteReply(explicitText?: string) {
    const info = getMessageSelection();
    const text = explicitText || info?.text || lastValidSelectionText;
    hideSelectionPill();
    hideContextMenu();
    syncNativeSelectionState(false);
    setHasSelection(false);
    setIsSelecting(false);
    lastValidSelectionText = "";
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
    if (!text || deps.getScreen() !== "chat" || deps.isReadOnly()) return;
    deps.insertQuote(text, { preserveWhitespace: true });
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

  if (selectionReplyBtn) {
    const keepSelection = (e: Event) => e.preventDefault();
    selectionReplyBtn.addEventListener("mousedown", keepSelection);
    selectionReplyBtn.addEventListener("pointerdown", keepSelection);
    selectionReplyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const actBtn = (e.target as HTMLElement).closest<HTMLElement>("[data-sel-action]");
      if (actBtn?.dataset.selAction === "copy") {
        const info = getMessageSelection();
        const text = info?.text || lastValidSelectionText;
        if (text) {
          postToSwift({ action: "copyText", text });
          navigator.clipboard?.writeText(text).catch(() => {});
          actBtn.classList.add("copied");
          actBtn.innerHTML = HOVER_CHECK_SVG;
          clearTimeout(selCopyTimer);
          selCopyTimer = window.setTimeout(() => {
            actBtn.classList.remove("copied");
            actBtn.innerHTML = HOVER_COPY_SVG;
          }, 900); // design-lint: allow (brief copied checkmark feedback matching hover bar)
        }
        return;
      }
      applyQuoteReply();
    });
  }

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
      applyQuoteReply(text);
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
    if (!pillSuppressed) scheduleSelectionSync();
  });

  document.addEventListener("mousedown", (e) => {
    const t = e.target as HTMLElement;
    if (msgContextMenu && !msgContextMenu.hidden && !t.closest<HTMLElement>("#msg-context-menu")) hideContextMenu();
    if (!t.closest<HTMLElement>("#selection-reply")) {
      if (selectionReplyBtn && !selectionReplyBtn.hidden) {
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
      const body = e.target.closest(MESSAGE_BODY);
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
    if (deps.isReaderScroll()) {
      pillSuppressed = true;
      hideSelectionPill();
    } else if (!pillSuppressed && !isPointerSelecting) {
      scheduleSelectionSync();
    }
    if (msgContextMenu && !msgContextMenu.hidden && Math.abs(window.scrollY - contextMenuScrollY) > 6) hideContextMenu();
  }, { passive: true });

  root.addEventListener("scroll", (e) => {
    if (e.target === root) return;
    pillSuppressed = true;
    hideSelectionPill();
  }, { capture: true, passive: true });

  window.addEventListener("blur", () => {
    isPointerSelecting = false;
    pillSuppressed = true;
    setIsSelecting(false);
    hideSelectionPill();
    hideContextMenu();
  });

  function liveAvatarFrom(target: EventTarget | null): Element | null {
    const el = target && (target as Element).closest ? (target as Element) : (target as Node)?.parentElement || null;
    return el?.closest?.(".live-avatar") || null;
  }

  function openLiveAvatarMenu(target: Element | null, tab = "status") {
    const avatar = target?.closest
      ? (target.closest(".live-avatar") || target.closest(".live-shell")?.querySelector(".live-avatar"))
      : target;
    const look = deps.getLook();
    const sid = deps.getSessionId();
    if (!avatar || avatar.classList.contains("pending") || deps.getScreen() !== "chat" || !sid || !look || !look.shape) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
    const anchor = target && typeof target.getBoundingClientRect === "function" ? target : avatar;
    const r = anchor.getBoundingClientRect();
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
    if (t?.matches?.(".live-avatar[role=button]")) {
      e.preventDefault();
      t.click();
    }
  });

  document.addEventListener("contextmenu", (e) => {
    const liveAvatar = liveAvatarFrom(e.target);
    if (liveAvatar) { e.preventDefault(); openLiveAvatarMenu(liveAvatar); return; }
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
    hideContextMenu,
    syncNativeSelectionState,
    resetReplyGestures,
    applyQuoteReply,
    pickSelectionAction,
    pickContextAction,
    trackpad,
    openLiveAvatarMenu,
    liveAvatarFrom,
    extractMessageText,
    turnOfMessage,
    showContextMenu,
  };
}
