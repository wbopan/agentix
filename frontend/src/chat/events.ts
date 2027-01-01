// Delegated DOM event handlers for the chat transcript, cards, quick replies, and pending tray.
import { boardMessagePayload } from "./agents";
import type { CopyText } from "./clipboard";
import { localClock, splitLeadingQuote } from "./format";
import { countAgentUnits, extractUnitText } from "./hover";
import type { LiveAreaController } from "./live";
import { motionMs, type createMotionController } from "./motion";
import type { ScrollController } from "./scroll";
import { trimSelectionText } from "./selection";
import { HOVER_CHECK_SVG, HOVER_COPY_SVG } from "./TranscriptBlocks";
import type { AppState, BoardPost, CardReceipt, ChatBlock } from "./types";

export interface EventsDeps {
  root: HTMLElement;
  pendingTray: HTMLElement | null;
  copyText: CopyText;
  appState: AppState;
  scroll: ScrollController;
  motion: ReturnType<typeof createMotionController>;
  liveArea: LiveAreaController;
  openFolds: Set<string>;
  openQuoteFolds: Set<string>;
  localCardReceipts: Map<string, CardReceipt>;
  localCardChoices: Map<string, string>;
  dismissedQuickReplies: Set<string>;
  boardMessages: Map<string, BoardPost>;
  syncUserClamps: (els: HTMLElement[]) => void;
  goToSlide: (carousel: HTMLElement, track: HTMLElement, next: number, count: number) => void;
  renderChat: (opts?: { noAnimate?: boolean }) => void;
  resetOlderPaging: () => void;
  postToSwift: (msg: Record<string, unknown>) => void;
  openLiveAvatarMenu: (el: HTMLElement, tab: string) => void;
  extractMessageText: (el: HTMLElement) => string;
  getHoverUnit: (bubble: HTMLElement) => HTMLElement | null;
  getBlockMarkdown: (slot: HTMLElement | null) => string;
  turnOfMessage: (el: HTMLElement) => ChatBlock | null;
  applyQuoteReply: (text?: string) => void;
  showContextMenu: (x: number, y: number, text: string, sel: string, turn: ChatBlock | null) => void;
}

interface ArmedButton extends HTMLElement {
  _origHtml?: string;
}

function previewRectOf(el: HTMLElement | null): { x: number; y: number; w: number; h: number } | undefined {
  if (!el) return undefined;
  const r = el.getBoundingClientRect();
  if (r.width <= 4 || r.height <= 4) return undefined;
  return {
    x: Math.round(r.left * 10) / 10,
    y: Math.round(r.top * 10) / 10,
    w: Math.round(r.width * 10) / 10,
    h: Math.round(r.height * 10) / 10,
  };
}

export function attachTranscriptEvents(deps: EventsDeps): void {
  const {
    root, pendingTray, copyText, appState, scroll, motion, liveArea,
    openFolds, openQuoteFolds, localCardReceipts, localCardChoices,
    dismissedQuickReplies, boardMessages, postToSwift,
  } = deps;

  let armedDiscardBtn: ArmedButton | null = null;
  let armedDiscardTimer = 0;

  function disarmDiscard(btn?: ArmedButton | null): void {
    const target = btn || armedDiscardBtn;
    if (!target) return;
    if (target === armedDiscardBtn) {
      window.clearTimeout(armedDiscardTimer);
      armedDiscardTimer = 0;
      armedDiscardBtn = null;
    }
    if (target.dataset.armed) {
      delete target.dataset.armed;
      target.classList.remove("armed");
      if (typeof target._origHtml === "string") target.innerHTML = target._origHtml;
      target.setAttribute("aria-label", "Discard");
    }
  }

  function handleDiscardClick(btn: ArmedButton): void {
    if (!btn || !btn.dataset.discard) return;
    if (btn.dataset.armed === "1") {
      const id = btn.dataset.discard;
      disarmDiscard(btn);
      postToSwift({ action: "haptic", style: "interrupt" });
      postToSwift({ action: "discard", itemId: id });
      return;
    }
    disarmDiscard();
    armedDiscardBtn = btn;
    btn._origHtml = btn.innerHTML;
    btn.dataset.armed = "1";
    btn.classList.add("armed");
    btn.textContent = "Delete";
    btn.setAttribute("aria-label", "Confirm delete");
    postToSwift({ action: "haptic", style: "warning" });
    armedDiscardTimer = window.setTimeout(() => disarmDiscard(btn), 3000);
  }

  root.addEventListener("pointerover", e => {
    const time = e.target;
    if (e.pointerType !== "touch" && time instanceof HTMLTimeElement && time.dataset.offset) {
      time.title = localClock(time.dateTime, Number(time.dataset.offset), appState.lang);
    }
  });

  // Strip one-shot entrance classes once finished so WebKit never replays them on later DOM updates.
  root.addEventListener("animationend", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (e.animationName === "swarm-fade-in" && target.classList?.contains("fade-in")) {
      target.classList.remove("fade-in");
    } else if ((e.animationName === "bubble-pop" || e.animationName === "bubble-pop-tall") && target.classList?.contains("bubble-pop")) {
      target.classList.remove("bubble-pop", "tall");
      target.style.animationDelay = "";
      target.style.removeProperty("--enter-delay");
    } else if (e.animationName === "icard-receipt-in" && target.classList?.contains("morph-in")) {
      target.classList.remove("morph-in");
    } else if (e.animationName === "user-bubble-in" && target.closest) {
      const host = target.closest<HTMLElement>(".user-in");
      if (host) host.classList.remove("user-in");
    }
  });

  if (pendingTray) {
    pendingTray.addEventListener("animationend", (e) => {
      const target = e.target as HTMLElement | null;
      if (e.animationName === "pending-in" && target?.classList?.contains("pending-in")) {
        target.classList.remove("pending-in");
      }
    });
  }

  root.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement | null;
    if (e.key === "Enter" && !e.isComposing && !e.repeat && target?.matches('.member-ref[role="link"][data-open-member]')) {
      e.preventDefault();
      e.stopPropagation();
      target.click();
      return;
    }
    if ((e.key === "Enter" || e.key === " ") && target?.closest) {
      const toggle = target.closest<HTMLElement>(".user-quote-toggle");
      if (toggle) {
        e.preventDefault();
        toggle.click();
      }
    }
  });

  let hadMediaTouch = false;

  document.addEventListener("pointerdown", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target?.closest?.(".live-card, .live-head")) liveArea.dismissCard();

    const tile = target?.closest?.<HTMLElement>(".user-media-tile, .att-media-tile, .pending-media-tile, .md img");
    if (!tile || (tile.tagName === "IMG" && target?.closest?.("a"))) {
      if (hadMediaTouch) {
        hadMediaTouch = false;
        postToSwift({ action: "mediaTouchClear" });
      }
      return;
    }
    const img = tile.tagName === "IMG" ? tile as HTMLImageElement : tile.querySelector<HTMLImageElement>("img");
    let url = "";
    if (tile.classList.contains("att-media-tile")) {
      const group = tile.closest<HTMLElement>("[data-att-media-urls]");
      const idx = Number(tile.dataset.attMediaIdx) || 0;
      try {
        const urls = JSON.parse(group?.dataset.attMediaUrls || "[]") as string[];
        if (urls[idx]) url = urls[idx];
      } catch { /* ignore */ }
    } else if (tile.classList.contains("user-media-tile") || tile.classList.contains("pending-media-tile")) {
      const group = tile.closest<HTMLElement>("[data-media-urls]");
      const idx = Number(tile.dataset.mediaIdx) || 0;
      try {
        const urls = JSON.parse(group?.dataset.mediaUrls || "[]") as string[];
        if (urls[idx]) url = urls[idx];
      } catch { /* ignore */ }
    }
    if (!url && img) url = img.dataset.fullSrc || img.getAttribute("src") || img.src || "";
    if (!url) return;
    const rectEl = img || tile;
    const rect = rectEl.getBoundingClientRect();
    if (rect.width <= 4 || rect.height <= 4) return;
    const name = img?.getAttribute("alt") || tile.getAttribute("aria-label") || "";
    hadMediaTouch = true;
    postToSwift({
      action: "mediaTouch",
      url,
      name,
      x: rect.left,
      y: rect.top,
      w: rect.width,
      h: rect.height,
    });
  }, true);

  root.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;

    const details = target.closest<HTMLElement>("[data-inspect-steps]");
    if (details) {
      deps.openLiveAvatarMenu(details, "steps");
      return;
    }
    const copyBtn = target.closest<HTMLElement>("[data-copy-code]");
    if (copyBtn) {
      const codeEl = copyBtn.closest<HTMLElement>(".md-code")?.querySelector<HTMLElement>("pre code");
      const text = codeEl ? codeEl.textContent || "" : "";
      copyText(text, () => {
        if (copyBtn.classList.contains("copied")) return;
        copyBtn.classList.add("copied");
        const label = copyBtn.querySelector<HTMLElement>("span:last-child");
        const icon = copyBtn.querySelector<HTMLElement>(".sym");
        const glyph = icon && icon !== label ? icon.textContent : null;
        if (label && label.textContent === "Copy") label.textContent = "Copied";
        if (glyph && icon) icon.textContent = "check";
        window.setTimeout(() => {
          copyBtn.classList.remove("copied");
          if (label && label.textContent === "Copied") label.textContent = "Copy";
          if (glyph && icon) icon.textContent = glyph;
        }, 1400);
      });
      return;
    }

    const artifactEl = target.closest<HTMLElement>("[data-open-artifact-path]");
    if (artifactEl) {
      e.preventDefault();
      const relPath = artifactEl.dataset.openArtifactPath || "";
      const sessionId = artifactEl.dataset.openArtifactConv || appState.sessionId || "";
      const url = artifactEl.dataset.openArtifactUrl || "";
      if (relPath) {
        const msg: Record<string, unknown> = { action: "openArtifact", sessionId, relPath };
        if (url) msg.url = url;
        postToSwift(msg);
      }
      return;
    }

    const swarmEl = target.closest<HTMLElement>("[data-open-swarm-target]");
    if (swarmEl) {
      e.preventDefault();
      e.stopPropagation();
      const msg: Record<string, unknown> = { action: "openSwarmPane", target: swarmEl.dataset.openSwarmTarget || "board" };
      if (swarmEl.dataset.openSwarmSeq) msg.seq = Number(swarmEl.dataset.openSwarmSeq);
      if (swarmEl.dataset.openSwarmChannel) msg.channel = swarmEl.dataset.openSwarmChannel;
      if (swarmEl.dataset.openSwarmFocus) msg.focus = swarmEl.dataset.openSwarmFocus;
      postToSwift(msg);
      return;
    }

    const hoverBtn = target.closest<HTMLElement>("[data-hover-action]");
    if (hoverBtn) {
      e.preventDefault();
      e.stopPropagation();
      // Pointer clicks should not pin focus on the hover button after the cursor leaves.
      if (e.detail > 0) hoverBtn.blur();
      const act = hoverBtn.dataset.hoverAction;
      const flashCopied = () => {
        hoverBtn.classList.add("copied");
        hoverBtn.innerHTML = HOVER_CHECK_SVG;
        window.setTimeout(() => {
          hoverBtn.classList.remove("copied");
          hoverBtn.innerHTML = HOVER_COPY_SVG;
        }, 1200);
      };

      const userBubble = hoverBtn.closest<HTMLElement>(".user-bubble");
      if (userBubble) {
        const textEl = userBubble.querySelector<HTMLElement>(".user-text");
        const raw = textEl ? textEl.innerText || textEl.textContent || "" : "";
        const parsed = splitLeadingQuote(raw);
        const text = trimSelectionText(parsed.body.trim() ? parsed.body : raw);
        if (act === "copy" && text) {
          copyText(text, flashCopied);
        } else if (act === "reply" && text) {
          deps.applyQuoteReply(text);
        }
        return;
      }

      const bubble = hoverBtn.closest<HTMLElement>(".agent-bubble");
      const body = bubble && bubble.querySelector<HTMLElement>(".agent-body");
      if (bubble && body) {
        const slot = bubble.closest<HTMLElement>("[data-block-id]");
        const activeUnit = deps.getHoverUnit(bubble);
        const isMultiUnit = Boolean(activeUnit && countAgentUnits(body) > 1);
        const unitText = isMultiUnit && activeUnit ? extractUnitText(activeUnit) : "";
        const fullText = deps.extractMessageText(body);
        const bubbleMd = deps.getBlockMarkdown(slot);
        const turn = deps.turnOfMessage(body);
        if (act === "copy") {
          const toCopy = unitText || bubbleMd || fullText;
          if (toCopy) {
            copyText(toCopy, flashCopied);
          }
        } else if (act === "reply") {
          const toQuote = unitText || fullText;
          if (toQuote) deps.applyQuoteReply(toQuote);
        } else if (act === "more") {
          const r = hoverBtn.getBoundingClientRect();
          const codeText = activeUnit?.classList.contains("md-code")
            ? (activeUnit.querySelector("pre code")?.textContent || "").replace(/\n+$/, "")
            : "";
          deps.showContextMenu(r.left, r.bottom + 4, fullText, codeText, turn);
        }
      }
      return;
    }

    const attImgBtn = target.closest<HTMLElement>(".att-media-tile[data-att-media-idx]");
    if (attImgBtn) {
      e.preventDefault();
      const group = attImgBtn.closest<HTMLElement>("[data-att-media-urls]");
      let urls: string[] = [];
      try { urls = JSON.parse(group?.dataset.attMediaUrls || "[]") as string[]; } catch { /* ignore */ }
      const idx = Number(attImgBtn.dataset.attMediaIdx) || 0;
      if (urls.length) postToSwift({ action: "previewImage", urls, index: idx, rect: previewRectOf(attImgBtn) });
      return;
    }

    const fileLinkEl = target.closest<HTMLElement>("[data-open-file-path]");
    if (fileLinkEl) {
      e.preventDefault();
      const msg: Record<string, unknown> = {
        action: "openFileLink",
        path: fileLinkEl.dataset.openFilePath || "",
        href: fileLinkEl.getAttribute("href") || "",
      };
      if (fileLinkEl.dataset.lineStart) msg.lineStart = Number(fileLinkEl.dataset.lineStart);
      if (fileLinkEl.dataset.lineEnd) msg.lineEnd = Number(fileLinkEl.dataset.lineEnd);
      postToSwift(msg);
      return;
    }

    const carDirBtn = target.closest<HTMLElement>("[data-carousel-dir]");
    if (carDirBtn && !(carDirBtn as HTMLButtonElement).disabled) {
      const carousel = carDirBtn.closest<HTMLElement>(".md-carousel");
      const track = carousel && carousel.querySelector<HTMLElement>(".md-carousel-track");
      if (carousel && track) {
        const slides = track.querySelectorAll<HTMLElement>(".md-carousel-slide");
        const cur = Number(carousel.dataset.carouselIdx || "0");
        const next = Math.max(0, Math.min(slides.length - 1, cur + Number(carDirBtn.dataset.carouselDir || "0")));
        deps.goToSlide(carousel, track, next, slides.length);
      }
      return;
    }

    const carDotBtn = target.closest<HTMLElement>("[data-carousel-to]");
    if (carDotBtn) {
      const carousel = carDotBtn.closest<HTMLElement>(".md-carousel");
      const track = carousel && carousel.querySelector<HTMLElement>(".md-carousel-track");
      if (carousel && track) {
        const slides = track.querySelectorAll<HTMLElement>(".md-carousel-slide");
        const next = Math.max(0, Math.min(slides.length - 1, Number(carDotBtn.dataset.carouselTo || "0")));
        deps.goToSlide(carousel, track, next, slides.length);
      }
      return;
    }

    const mdImg = target.closest<HTMLElement>("img[data-md-img], img[data-artifact-img]");
    if (mdImg && !target.closest("a")) {
      const scope = mdImg.closest<HTMLElement>(".md-carousel") || mdImg.closest<HTMLElement>(".md") || mdImg.parentElement;
      const imgs = scope ? Array.from(scope.querySelectorAll<HTMLElement>("img[data-md-img], img[data-artifact-img]")) : [mdImg];
      const urls = imgs.map((im) => im.dataset.fullSrc || im.getAttribute("src") || (im as HTMLImageElement).currentSrc || "").filter(Boolean);
      const idx = Math.max(0, imgs.indexOf(mdImg));
      if (urls.length) postToSwift({ action: "previewImage", urls, index: idx, rect: previewRectOf(mdImg) });
      return;
    }

    const memberBtn = target.closest<HTMLElement>("[data-open-member]");
    if (memberBtn && !(memberBtn as HTMLButtonElement).disabled && memberBtn.dataset.openMember) {
      postToSwift({ action: "openMember", sessionId: memberBtn.dataset.openMember });
      return;
    }

    const annThumb = target.closest<HTMLElement>("[data-ann-img]");
    if (annThumb?.dataset.annImg) {
      postToSwift({ action: "previewImage", urls: [annThumb.dataset.annImg], index: 0, rect: previewRectOf(annThumb) });
      return;
    }

    const quoteToggle = target.closest<HTMLElement>(".user-quote-toggle");
    const collapsedQuote = !quoteToggle && !target.closest("a, .member-ref")
      ? target.closest<HTMLElement>(".user-quote-fold.clamp:not(.open)")
      : null;
    if (quoteToggle || collapsedQuote) {
      const sel = window.getSelection();
      if (collapsedQuote && sel && !sel.isCollapsed) return;
      const fold = (quoteToggle || collapsedQuote)!.closest<HTMLElement>(".user-quote-fold");
      if (fold && fold.classList.contains("clamp")) {
        const key = fold.dataset.quoteFold;
        const morphTarget = fold.closest<HTMLElement>(".user-quote-pill") || fold;
        const beforeRect = morphTarget.getBoundingClientRect();
        const beforeRadius = getComputedStyle(morphTarget).borderRadius;
        const beforeBottom = fold.getBoundingClientRect().bottom;
        const opening = !fold.classList.contains("open");
        if (key) {
          if (opening) openQuoteFolds.add(key);
          else openQuoteFolds.delete(key);
        }
        fold.classList.toggle("open", opening);
        const btn = fold.querySelector<HTMLElement>(".user-quote-toggle");
        if (btn) btn.setAttribute("aria-expanded", String(opening));
        const textEl = fold.closest<HTMLElement>(".block-user")?.querySelector<HTMLElement>(".user-text") || fold.closest<HTMLElement>(".user-text");
        if (textEl) deps.syncUserClamps([textEl]);
        if (!opening) {
          const moved = fold.getBoundingClientRect().bottom - beforeBottom;
          if (Math.abs(moved) >= 1) scroll.setScroll(Math.max(0, window.scrollY + moved));
        }
        motion.animateBoxFrom(morphTarget, beforeRect, beforeRadius, { morphWidth: false, duration: motionMs(220) });
      }
      return;
    }

    const moreBtn = target.closest<HTMLElement>("[data-user-more]");
    if (moreBtn) {
      const id = moreBtn.dataset.userMore || "";
      const bubble = moreBtn.closest<HTMLElement>(".user-bubble");
      const box = moreBtn.closest<HTMLElement>(".block-user");
      const card = moreBtn.closest<HTMLElement>(".user-card") || bubble?.querySelector<HTMLElement>(".user-card") || null;
      const beforeRect = card ? card.getBoundingClientRect() : null;
      const beforeRadius = card ? getComputedStyle(card).borderRadius : "";
      const before = moreBtn.getBoundingClientRect().top;
      const opening = !openFolds.has(id);
      if (opening) openFolds.add(id);
      else openFolds.delete(id);
      if (bubble) bubble.classList.toggle("open", opening);
      if (box) box.classList.toggle("open", Boolean(box.querySelector(".user-bubble.open")));
      if (!opening) {
        const moved = moreBtn.getBoundingClientRect().top - before;
        if (Math.abs(moved) >= 1) scroll.setScroll(Math.max(0, window.scrollY + moved));
      }
      if (card && beforeRect) {
        motion.animateBoxFrom(card, beforeRect, beforeRadius, { morphWidth: false, duration: motionMs(240) });
      }
      scroll.pinBlock();
      return;
    }

    const boardEl = target.closest<HTMLElement>("[data-open-board-msg]");
    if (boardEl) {
      const post = boardMessages.get(boardEl.dataset.openBoardMsg || "");
      if (post) postToSwift({ action: "openBoardMessage", message: boardMessagePayload(post) });
      return;
    }

    const liveCapsule = target.closest<HTMLElement>(".live-area.working-capsule .live-shell");
    if (liveCapsule) {
      e.preventDefault();
      deps.openLiveAvatarMenu(liveCapsule, "steps");
      return;
    }

    const reasonBtn = target.closest<HTMLElement>("[data-open-reasoning]");
    if (reasonBtn && reasonBtn.dataset.openReasoning) {
      postToSwift({ action: "openReasoning", fromId: reasonBtn.dataset.openReasoning });
      return;
    }

    const sessionBtn = target.closest<HTMLElement>("[data-open-session]");
    if (sessionBtn && sessionBtn.dataset.openSession) {
      postToSwift({ action: "openSession", sessionId: sessionBtn.dataset.openSession });
      return;
    }

    const mediaBtn = target.closest<HTMLElement>("[data-media-idx]");
    if (mediaBtn) {
      const grid = mediaBtn.closest<HTMLElement>("[data-media-urls]");
      if (grid) {
        try {
          const urls = JSON.parse(grid.dataset.mediaUrls || "[]") as string[];
          postToSwift({ action: "previewImage", urls, index: Number(mediaBtn.dataset.mediaIdx) || 0, rect: previewRectOf(mediaBtn) });
        } catch { /* ignore */ }
      }
      return;
    }

    // Choice radio inside an InteractiveCard: React re-renders declaratively inside morphBox.
    const choiceRadio = target.closest<HTMLElement>(".icard-radio[data-icard-choice-msg]");
    if (choiceRadio) {
      const msgId = choiceRadio.dataset.icardChoiceMsg || "";
      const choiceId = choiceRadio.dataset.icardChoiceId || "";
      if (msgId && choiceId) {
        if (localCardChoices.get(msgId) !== choiceId) {
          postToSwift({ action: "haptic", style: "selection" });
        }
        localCardChoices.set(msgId, choiceId);
        const cardEl = choiceRadio.closest<HTMLElement>(".icard");
        if (cardEl && appState.screen === "chat") {
          motion.morphBox(cardEl, () => deps.renderChat({ noAnimate: true }), { duration: motionMs(240), morphWidth: false });
          for (const part of cardEl.querySelectorAll<HTMLElement>(".icard-sub, .icard-callout")) {
            part.classList.remove("morph-in");
            void part.offsetWidth;
            part.classList.add("morph-in");
            motion.syncElementAnims(part);
          }
        } else if (appState.screen === "chat") {
          deps.renderChat({ noAnimate: true });
        }
      }
      return;
    }

    const cardBtn = target.closest<HTMLElement>(".icard-btn[data-icard-msg]");
    if (cardBtn && !(cardBtn as HTMLButtonElement).disabled) {
      const msgId = cardBtn.dataset.icardMsg || "";
      const actionId = cardBtn.dataset.icardAction || "";
      const label = cardBtn.dataset.icardLabel || "";
      const doneLabel = cardBtn.dataset.icardDone || label;
      const style = cardBtn.dataset.icardStyle || "default";
      if (msgId && actionId) {
        if (style === "danger") postToSwift({ action: "haptic", style: "interrupt" });
        localCardReceipts.set(msgId, { actionId, label, doneLabel, style, ts: Date.now() / 1000 });
        scroll.markUserSending();
        if (appState.screen === "chat") deps.renderChat({ noAnimate: false });
        postToSwift({
          action: "send",
          sessionId: appState.sessionId,
          text: `Pressed the button "${label}" (action_id: ${actionId}) on card ${msgId}.`,
          mode: "steer",
          attachments: [],
        });
      }
      return;
    }

    const qrBtn = target.closest<HTMLElement>(".qr-chip[data-quick-reply]");
    if (qrBtn && !(qrBtn as HTMLButtonElement).disabled) {
      if (appState.readOnly || appState.quickRepliesDisabled) return;
      const text = qrBtn.dataset.quickReply || "";
      if (e.altKey) {
        if (appState.fillReply && text) postToSwift({ action: "fillReply", sessionId: appState.sessionId, text });
        return;
      }
      const key = qrBtn.dataset.quickReplyKey || "";
      if (key) dismissedQuickReplies.add(key);
      if (text) scroll.markUserSending();
      if (appState.screen === "chat") deps.renderChat({ noAnimate: false });
      if (text) {
        postToSwift({ action: "send", sessionId: appState.sessionId, text, mode: "steer", attachments: [] });
      }
      return;
    }

    const qOptBtn = target.closest<HTMLElement>(".question-opt");
    if (qOptBtn && !(qOptBtn as HTMLButtonElement).disabled) {
      postToSwift({ action: "haptic", style: "selection" });
      return;
    }

    const retryBtn = target.closest<HTMLElement>("[data-retry]");
    if (retryBtn) {
      postToSwift({ action: "retry", itemId: retryBtn.dataset.retry });
      return;
    }
    const discardBtn = target.closest<ArmedButton>("[data-discard]");
    if (discardBtn) {
      handleDiscardClick(discardBtn);
      return;
    }

    const retryLoadBtn = target.closest<HTMLElement>("[data-retry-load]");
    if (retryLoadBtn) {
      postToSwift({ action: "retryLoad" });
      return;
    }

    const olderBtn = target.closest<HTMLElement>("[data-load-older]");
    if (olderBtn) {
      deps.resetOlderPaging();
      return;
    }
  });

  if (pendingTray) {
    pendingTray.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      const retryBtn = target.closest<HTMLElement>("[data-retry]");
      if (retryBtn) {
        e.stopPropagation();
        disarmDiscard();
        postToSwift({ action: "retry", itemId: retryBtn.dataset.retry });
        return;
      }
      const discardBtn = target.closest<ArmedButton>("[data-discard]");
      if (discardBtn) {
        e.stopPropagation();
        handleDiscardClick(discardBtn);
        return;
      }
      const mediaBtn = target.closest<HTMLElement>("[data-media-idx]");
      if (mediaBtn) {
        const grid = mediaBtn.closest<HTMLElement>("[data-media-urls]");
        if (grid) {
          try {
            const urls = JSON.parse(grid.dataset.mediaUrls || "[]") as string[];
            postToSwift({ action: "previewImage", urls, index: Number(mediaBtn.dataset.mediaIdx) || 0, rect: previewRectOf(mediaBtn) });
          } catch { /* ignore */ }
        }
      }
    });
  }
}
