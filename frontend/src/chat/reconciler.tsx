// Keyed transcript reconciler (React 19 portals + explicit DOM ordering/orphan remapping),
// live question slot management, and older-message autoload controller.
import { sym, type AgentHelpers } from "./agents";
import { blockKey, blockSignature, latestTurnFailed, partitionItems, transcriptTailKey } from "./block-meta";
import { buildBlocks } from "./blocks";
import { AnsweredCard, LiveQuestionCard, type CardRenderCtx } from "./Cards";
import type { WidgetRenderCtx } from "./WidgetCard";
import { ChatPlaceholder, type RootSurface } from "./RootSurface";
import type { LiveAreaController } from "./live";
import { anchorAbove, CHAT_MOTION_SPEED, keptAtTop, motionMs, skipLeaving, type createMotionController } from "./motion";
import type { createSendTracker } from "./phases";
import type { ScrollController } from "./scroll";
import { renderTranscriptBlock, type BlockRenderEnv, type createUserClampController } from "./TranscriptBlocks";
import { lang } from "../shared/i18n";
import { TranscriptPortalHost } from "./TranscriptPortals";
import type {
  AnsweredQuestionState, AppState, BlockEntry, BoardPost, CardReceipt, ChatBlock, ChatItem,
  RenderCtx,
} from "./types";

const OLDER_TIMEOUT_MS = 8000;
const OLDER_RETRY_BASE_MS = 2000;
const OLDER_MAX_RETRIES = 2;
const RECYCLED_BLOCK_PREFIXES = ["m:", "cl:", "art:", "b:", "g:", "tb:"];

function remapRecycledBlockId(blockId: string, histPrefix: string): string | null {
  if (blockId === "live") return null;
  for (const p of RECYCLED_BLOCK_PREFIXES) {
    if (blockId.startsWith(p)) {
      const rest = blockId.slice(p.length);
      return rest && !rest.startsWith("sh~") ? `${p}${histPrefix}${rest}` : null;
    }
  }
  return !blockId.startsWith("sh~") ? `${histPrefix}${blockId}` : null;
}

export interface ReconcilerDeps {
  root: HTMLElement;
  appState: AppState;
  reduceMotion: MediaQueryList;
  rootSurface: RootSurface;
  agents: AgentHelpers;
  scroll: ScrollController;
  motion: ReturnType<typeof createMotionController>;
  liveArea: LiveAreaController;
  sendTracker: ReturnType<typeof createSendTracker>;
  clamps: ReturnType<typeof createUserClampController>;
  blockNodes: Map<string, BlockEntry>;
  itemSeenBatch: Map<string, number>;
  openFolds: Set<string>;
  openQuoteFolds: Set<string>;
  localCardReceipts: Map<string, CardReceipt>;
  localCardChoices: Map<string, string>;
  dismissedQuickReplies: Set<string>;
  boardMessages: Map<string, BoardPost>;
  cardCtx: () => CardRenderCtx;
  widgetCtx: () => WidgetRenderCtx;
  hydrateRichContent: (container: HTMLElement) => void;
  renderPendingTray: (items: ChatItem[], animate: boolean) => boolean;
  clearPendingTray: () => boolean;
  postToSwift: (msg: Record<string, unknown>) => void;
  onQuestionStored: (slot: HTMLElement, block: HTMLElement) => void;
  onTranscriptUpdated?: () => void;
}

export function createReconciler(deps: ReconcilerDeps) {
  const {
    root, appState, reduceMotion, rootSurface, agents, scroll, motion, liveArea,
    sendTracker, clamps, blockNodes, itemSeenBatch, openFolds, openQuoteFolds,
    localCardReceipts, localCardChoices, dismissedQuickReplies, boardMessages,
  } = deps;

  const portals = new TranscriptPortalHost();
  let transcriptEl: HTMLElement | null = null;
  let lastBlocks: ChatBlock[] = [];
  let portalSeq = 0;
  let pendingRenderRaf = 0;
  let answered: AnsweredQuestionState | null = null;
  let questionMembers = "";
  let lastStaggerTurn = { headId: "", nextStartAt: 0 };
  let deferPortalFlush = false;

  let olderFill: {
    session: string | null;
    waitingFor: string | null | undefined;
    since: number;
    pages: number;
    retries: number;
    retryAfter: number;
  } = { session: null, waitingFor: undefined, since: 0, pages: 0, retries: 0, retryAfter: 0 };
  let olderTimeoutTimer = 0;
  let olderRetryTimer = 0;
  let renderedFirst: string | null = null;
  let olderHold: string | null = null;
  let olderHoldTimer = 0;

  const blockEnv: BlockRenderEnv = {
    appState,
    agents,
    openFolds,
    openQuoteFolds,
    boardMessages,
    cardCtx: deps.cardCtx,
    widgetCtx: deps.widgetCtx,
  };

  function resetOlderFill(sessionId: string | null): void {
    window.clearTimeout(olderTimeoutTimer);
    olderTimeoutTimer = 0;
    window.clearTimeout(olderRetryTimer);
    olderRetryTimer = 0;
    olderFill = { session: sessionId, waitingFor: undefined, since: 0, pages: 0, retries: 0, retryAfter: 0 };
  }

  function expireOlderWait(now: number, failed = false): boolean {
    if (olderFill.session !== appState.sessionId || olderFill.waitingFor === undefined) return false;
    if (!failed && now - olderFill.since < OLDER_TIMEOUT_MS) return false;
    window.clearTimeout(olderTimeoutTimer);
    olderTimeoutTimer = 0;
    olderFill.waitingFor = undefined;
    olderFill.retries += 1;
    if (olderFill.retries <= OLDER_MAX_RETRIES) {
      const sid = olderFill.session;
      const delay = olderFill.retries * OLDER_RETRY_BASE_MS;
      olderFill.retryAfter = now + delay;
      window.clearTimeout(olderRetryTimer);
      olderRetryTimer = window.setTimeout(() => {
        olderRetryTimer = 0;
        if (olderFill.session === sid) olderFill.retryAfter = 0;
        fillOlder();
      }, delay);
    } else {
      olderFill.retryAfter = Infinity;
    }
    return true;
  }

  function fillingOlder(): boolean {
    return olderFill.session === appState.sessionId && olderFill.waitingFor !== undefined && Date.now() - olderFill.since < OLDER_TIMEOUT_MS;
  }

  function olderNearTop(): boolean {
    return !scroll.isStickToBottom() && window.scrollY <= Math.max(600, window.innerHeight);
  }

  function syncEarlier(): void {
    const slot = transcriptEl && transcriptEl.querySelector<HTMLElement>("[data-slot='earlier']");
    if (!slot) return;
    slot.hidden = !appState.hasOlder;
    const state = fillingOlder() || olderHold ? "load" : "button";
    if (slot.dataset.state !== state) slot.dataset.state = state;
  }

  function requestOlder(): void {
    window.clearTimeout(olderRetryTimer);
    olderRetryTimer = 0;
    olderFill.session = appState.sessionId;
    olderFill.waitingFor = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
    olderFill.since = Date.now();
    olderFill.retryAfter = 0;
    olderFill.pages += 1;
    deps.postToSwift({ action: "loadOlder", sessionId: appState.sessionId });
    window.clearTimeout(olderTimeoutTimer);
    olderTimeoutTimer = window.setTimeout(() => {
      olderTimeoutTimer = 0;
      expireOlderWait(Date.now());
      syncEarlier();
    }, OLDER_TIMEOUT_MS + 50);
    syncEarlier();
  }

  function fillOlder(): void {
    if (appState.screen !== "chat" || !transcriptEl) return;
    if (olderFill.session !== appState.sessionId) resetOlderFill(appState.sessionId);
    const first = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
    if (olderFill.waitingFor !== undefined && olderFill.waitingFor !== first) {
      window.clearTimeout(olderTimeoutTimer);
      olderTimeoutTimer = 0;
      window.clearTimeout(olderRetryTimer);
      olderRetryTimer = 0;
      olderFill.waitingFor = undefined;
      olderFill.retries = 0;
      olderFill.retryAfter = 0;
    }
    const now = Date.now();
    if (olderFill.waitingFor !== undefined && now - olderFill.since >= OLDER_TIMEOUT_MS) {
      expireOlderWait(now);
    }
    const short = document.documentElement.scrollHeight < window.innerHeight * 2;
    if (appState.hasOlder && !olderHold && olderFill.waitingFor === undefined && olderFill.pages < 12 &&
        olderFill.retries <= OLDER_MAX_RETRIES && now >= olderFill.retryAfter &&
        (short || olderNearTop())) {
      requestOlder();
    }
    syncEarlier();
  }

  function releaseOlder(): void {
    olderHoldTimer = 0;
    if (!olderHold) return;
    if (appState.screen !== "chat") { olderHold = null; return; }
    if (scroll.settling(performance.now())) { olderHoldTimer = window.setTimeout(releaseOlder, 80); return; }
    olderHold = null;
    renderChat({ preservePrepend: true, noAnimate: true });
  }

  function holdOlder(items: ChatItem[], prepend: boolean, fresh: boolean): ChatItem[] {
    if (fresh) olderHold = null;
    else if (!olderHold && prepend && renderedFirst && scroll.settling(performance.now())) olderHold = renderedFirst;
    if (olderHold) {
      const at = items.findIndex((it) => it.id === olderHold);
      if (at > 0) {
        items = items.slice(at);
        if (!olderHoldTimer) olderHoldTimer = window.setTimeout(releaseOlder, 80);
      } else {
        olderHold = null;
      }
    }
    renderedFirst = items[0] ? items[0].id : null;
    return items;
  }

  function olderAbove(prevFirst: string | null, nextFirst: string | null): boolean {
    return Boolean(prevFirst && nextFirst && prevFirst !== nextFirst && appState.itemsMap.has(prevFirst));
  }

  function takeAnswered(block: HTMLElement): number {
    const qSlot = transcriptEl && transcriptEl.querySelector<HTMLElement>("[data-slot='question']");
    if (!answered || !qSlot || answered.done) return 0;
    answered.done = true;
    if (qSlot.hidden || qSlot.dataset.qid !== answered.id) return 0;
    deps.onQuestionStored(qSlot, block);
    const h = qSlot.offsetHeight;
    qSlot.hidden = true;
    portals.delete("slot:question");
    return h;
  }

  function sendQuestion(qid: string, payload: Record<string, unknown>, rows: { title: string; answer: string }[]): void {
    const steps = new Set(
      appState.itemsOrder
        .filter((it) => it.tool && it.tool.name === "ask_question" && it.tool.status !== "done")
        .map((it) => it.id),
    );
    const mine: AnsweredQuestionState = { id: qid, steps, rows: rows.length ? rows : [{ title: "", answer: "" }] };
    answered = mine;
    window.setTimeout(() => {
      if (answered !== mine) return;
      answered = null;
      if (appState.screen === "chat") scheduleChatRender({});
    }, 30000);
    deps.postToSwift({ action: "answer", questionId: qid, payload: JSON.stringify(payload) });
  }

  function unmountBlockPortal(el: HTMLElement): void {
    const pid = el.dataset.portalId;
    if (pid && portals.has(pid)) {
      portals.delete(pid);
      if (!deferPortalFlush) portals.flush();
    }
  }

  function ensureTranscriptShell(): void {
    if (transcriptEl && root.contains(transcriptEl)) return;
    portals.clear();
    rootSurface.unmount();
    blockNodes.clear();
    root.innerHTML = `<div class="transcript">` +
      `<div class="earlier-wrap" data-slot="earlier" hidden>` +
      `<button class="earlier-btn" type="button" data-load-older="1">Earlier messages</button>` +
      `<span class="earlier-wait waits" aria-hidden="true"><span class="spinner"></span></span></div>` +
      `<div class="transcript-blocks" data-slot="blocks" style="display:flex;flex-direction:column;gap:8px"></div>` +
      `<div data-slot="question" hidden></div>` +
      `</div>`;
    transcriptEl = root.querySelector<HTMLElement>(".transcript");
  }

  function renderChat(opts?: {
    forceScrollBottom?: boolean;
    preservePrepend?: boolean;
    noAnimate?: boolean;
    tailEntranceOnly?: boolean;
    promotedFrom?: string;
    nativeCover?: boolean;
  }): void {
    const forceScrollBottom = Boolean(opts && opts.forceScrollBottom);
    const preservePrepend = Boolean(opts && opts.preservePrepend);
    const noAnimate = Boolean(opts && opts.noAnimate);
    const tailEntranceOnly = Boolean(opts && opts.tailEntranceOnly);
    const nativeCover = Boolean(opts && opts.nativeCover);

    if (appState.error && appState.itemsOrder.length === 0) {
      if (scroll.getFromPlaceholder()) {
        scroll.setFromPlaceholder(false);
        scroll.arrive();
      }
      portals.clear();
      transcriptEl = null;
      blockNodes.clear();
      deps.clearPendingTray();
      scroll.hideChatNav();
      scroll.syncTopFade();
      scroll.composer.syncHeight();
      rootSurface.render(<ChatPlaceholder mode="error" error={appState.error} symHtml={sym("sync", 28)} />);
      window.SwarmMotion?.swap(root);
      return;
    }

    if (appState.loading && appState.itemsOrder.length === 0) {
      portals.clear();
      transcriptEl = null;
      blockNodes.clear();
      deps.clearPendingTray();
      scroll.hideChatNav();
      scroll.syncTopFade();
      scroll.composer.syncHeight();
      rootSurface.render(<ChatPlaceholder mode="loading" />);
      scroll.setFromPlaceholder(true);
      return;
    }
    const fromPlaceholder = scroll.getFromPlaceholder();
    if (fromPlaceholder) {
      scroll.setFromPlaceholder(false);
      // Hide before portals.flush() so real transcript blocks never flash for one frame at opacity 1
      // before fading in from the loading placeholder.
      scroll.prepareArrive(nativeCover);
    }

    const wasSticky = forceScrollBottom || scroll.isStickToBottom();
    if (!scroll.isLoopActive()) scroll.pinBlock();
    if (preservePrepend) motion.unpinFirstBlock();
    if (!reduceMotion.matches) scroll.setFloorTotal(Math.max(scroll.getFloorTotal(), scroll.contentHeight()));
    const onScreen = motion.firstVisibleBlock();
    scroll.setInRenderChat(true);
    try {
      ensureTranscriptShell();
      const rawAnimate = blockNodes.size > 0 && !preservePrepend && !forceScrollBottom && !noAnimate && !scroll.isArriving();

      const parts = partitionItems(appState.itemsOrder, itemSeenBatch);
      const pendingItems = parts.pendingItems;
      const transcriptItems = holdOlder(parts.transcriptItems, preservePrepend, forceScrollBottom);
      if (deps.renderPendingTray(pendingItems, rawAnimate && !tailEntranceOnly)) {
        scroll.composer.syncHeight();
      }

      syncEarlier();

      const blocksSlot = transcriptEl!.querySelector<HTMLElement>("[data-slot='blocks']")!;
      sendTracker.syncStop();
      const blocks = buildBlocks(
        {
          appState,
          lastBlocks,
          localCardReceipts,
          dismissedQuickReplies,
          getStopState: sendTracker.getStopState,
          clearStopState: sendTracker.clearStopState,
        },
        transcriptItems,
        appState.working,
        sendTracker.trackSend(appState.itemsOrder),
      );
      let laterMessage = false;
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.widget?.type === "draft") b.newerMessages = laterMessage;
        if (["agent", "user", "card", "widget"].includes(b.type)) laterMessage = true;
      }
      const previous = lastBlocks;
      lastBlocks = blocks;
      scroll.composer.setCanContinue(latestTurnFailed(appState, blocks));
      const nextTailKey = transcriptTailKey(appState, blocks);
      if (rawAnimate && !scroll.isStickToBottom() && scroll.distanceFromBottom() > 80 && nextTailKey && nextTailKey !== scroll.getLastTailKey()) {
        scroll.setBelowUnread(true);
      }
      scroll.setLastTailKey(nextTailKey);

      const keepIds = new Set<string>();
      const nextIds = new Set(blocks.map((b) => b.id));
      for (const [id, entry] of blockNodes.entries()) {
        if (entry.kept && nextIds.has(id)) {
          entry.kept = false;
          entry.el.classList.remove("kept");
        }
      }
      const histPrefix = opts?.promotedFrom ? `sh~${opts.promotedFrom}~` : "";
      if (histPrefix) {
        for (const fid of Array.from(openFolds)) {
          const mapped = remapRecycledBlockId(fid, histPrefix);
          if (mapped && nextIds.has(mapped)) {
            openFolds.delete(fid);
            openFolds.add(mapped);
          }
        }
        for (const qid of Array.from(openQuoteFolds)) {
          if (!qid.startsWith("sh~")) {
            const colon = qid.indexOf(":");
            const base = colon >= 0 ? qid.slice(0, colon) : qid;
            const suffix = colon >= 0 ? qid.slice(colon) : "";
            const mappedBase = `${histPrefix}${base}`;
            if (nextIds.has(mappedBase)) {
              openQuoteFolds.delete(qid);
              openQuoteFolds.add(`${mappedBase}${suffix}`);
            }
          }
        }
        for (const [oldId, entry] of Array.from(blockNodes.entries())) {
          if (nextIds.has(oldId)) continue;
          const mapped = remapRecycledBlockId(oldId, histPrefix);
          if (mapped && nextIds.has(mapped) && !blockNodes.has(mapped)) {
            blockNodes.delete(oldId);
            blockNodes.set(mapped, entry);
            entry.el.dataset.blockId = mapped;
          }
        }
      }
      const orphans = new Map<string, string>();
      const sharedByItem = new Map<string, string>();
      for (const [id, entry] of blockNodes.entries()) {
        if (nextIds.has(id) || entry.kept) continue;
        if (entry.key && !orphans.has(entry.key)) orphans.set(entry.key, id);
        const kind = id.startsWith("b:") ? "board" : entry.el.dataset.blockType === "failure" ? "failure" : "";
        if (kind) {
          for (const itemId of entry.itemIds || []) sharedByItem.set(`${kind}:${itemId}`, id);
        }
      }
      const remappedOrphans = new Set<string>();
      for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i];
        if (blockNodes.has(block.id)) continue;
        const key = blockKey(block);
        const orphanKey = key && orphans.has(key) ? key : null;
        let oldId = orphanKey ? orphans.get(orphanKey) || null : null;
        if (orphanKey) orphans.delete(orphanKey);
        if (!oldId && (block.type === "board" || block.type === "failure") && block.items && block.items.length) {
          for (const it of block.items) {
            const hit = sharedByItem.get(`${block.type}:${it.id}`);
            if (hit) { oldId = hit; break; }
          }
          if (oldId) {
            for (const [k, v] of sharedByItem) if (v === oldId) sharedByItem.delete(k);
          }
        }
        if (oldId && blockNodes.has(oldId)) {
          const entry = blockNodes.get(oldId)!;
          blockNodes.delete(oldId);
          blockNodes.set(block.id, entry);
          entry.el.dataset.blockId = block.id;
          remappedOrphans.add(block.id);
          if (openFolds.delete(oldId)) openFolds.add(block.id);
          const quotePrefix = `${oldId}:`;
          for (const qid of Array.from(openQuoteFolds)) {
            if (qid.startsWith(quotePrefix)) {
              openQuoteFolds.delete(qid);
              openQuoteFolds.add(`${block.id}${qid.slice(oldId.length)}`);
            }
          }
        }
      }

      const enteringGroups = new Set<string>();
      for (let i = 0; i < blocks.length; i += 1) {
        const b = blocks[i];
        if (blockNodes.has(b.id) || b.type === "meta" || b.type === "live") continue;
        const groupKey = b.explicit && b.items && b.items[0] ? `exp:${b.items[0].id}` : b.id;
        enteringGroups.add(groupKey);
      }
      const enteringCount = enteringGroups.size;
      let leavingCount = 0;
      let substantiveLeaving = 0;
      for (const [id, entry] of blockNodes.entries()) {
        if (!nextIds.has(id) && !entry.kept && !(rawAnimate && keptAtTop(entry.el))) {
          leavingCount += 1;
          const bt = entry.el.dataset.blockType || "";
          if (bt !== "meta" && bt !== "live" && bt !== "source" && bt !== "quick-replies") {
            substantiveLeaving += 1;
          }
        }
      }
      const tailAnimatedIds = new Set<string>();
      const tailAnimatedGroups = new Set<string>();
      if (tailEntranceOnly && rawAnimate) {
        for (let i = blocks.length - 1; i >= 0 && tailAnimatedGroups.size < 6; i -= 1) {
          const b = blocks[i];
          if (b.type === "meta" || b.type === "live") continue;
          if (blockNodes.has(b.id)) {
            // Keep scanning past an optimistic user bubble remapped in place across a recycle
            // boundary so the newly inserted boundary divider right above it animates in smoothly.
            if (remappedOrphans.has(b.id) && b.type === "user") continue;
            break;
          }
          const groupKey = b.explicit && b.items && b.items[0] ? `exp:${b.items[0].id}` : b.id;
          tailAnimatedGroups.add(groupKey);
          tailAnimatedIds.add(b.id);
        }
      }
      const animate = tailEntranceOnly
        ? (rawAnimate && tailAnimatedIds.size > 0)
        : (rawAnimate && substantiveLeaving < 3 && enteringCount < 6);
      const patchAnimate = animate && !tailEntranceOnly;

      const fold = new Set<string>();
      if (!forceScrollBottom && !preservePrepend && !reduceMotion.matches && !document.hidden && leavingCount) {
        for (const b of previous) {
          if (b.type !== "agent" || nextIds.has(b.id) || !blockNodes.has(b.id)) continue;
          const saved = appState.itemsMap.get(b.id);
          if (saved?.kind === "commentary" || (!appState.working && b.item?.live && !saved)) fold.add(b.id);
        }
        if (fold.size) {
          for (const b of previous) {
            if (b.type === "source" && !nextIds.has(b.id) && appState.itemsMap.has(b.id)) fold.add(b.id);
          }
        }
      }

      const skipStale = (el: Element | null): HTMLElement | null => {
        let cur = skipLeaving(el);
        while (cur && !nextIds.has(cur.dataset.blockId || "")) cur = skipLeaving(cur.nextElementSibling);
        return cur;
      };
      let cursor = skipStale(blocksSlot.firstElementChild);
      const grown: [HTMLElement, number, number?][] = [];
      const enteringEls: HTMLElement[] = [];
      const updatedAgentEls: HTMLElement[] = [];
      const updatedHeights: [HTMLElement, number][] = [];
      const cardMorphs: [HTMLElement, DOMRect, string, boolean][] = [];
      const cardContentSig = (b: ChatBlock): string => {
        if (b.type !== "card") return "";
        const picked = b.msgId ? (localCardChoices.get(b.msgId) || "") : "";
        return `${b.msgId || ""}|${picked}|${JSON.stringify(b.card || {})}|${JSON.stringify(b.cardDesign || {})}`;
      };
      const cardReceiptSig = (b: ChatBlock): string => {
        if (b.type !== "card" || !b.receipt) return "";
        return `${b.receipt.actionId}:${b.receipt.doneLabel || b.receipt.label}`;
      };
      const userElsToSync: { el: HTMLElement; forceMeasure: boolean }[] = [];
      let liveUpdate: { el: HTMLElement; block: ChatBlock } | null = null;
      let staggerIdx = 0;
      let maxEnterDelayMs = 0;
      let enteredUser = false;

      let lastTs = 0;
      let prevVisibleType = "";
      const sigDeps = {
        readOnly: appState.readOnly,
        quickRepliesDisabled: appState.quickRepliesDisabled,
        fillReply: appState.fillReply,
        openFolds,
        localCardChoices,
        membersKey: agents.membersKey,
        relevantMembersKey: agents.relevantMembersKey,
      };

      for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i];
        const since = lastTs || null;
        const afterSource = prevVisibleType === "source" || prevVisibleType === "ref-source";
        if (block.type !== "meta" && block.type !== "live") {
          for (const it of block.items || []) if (it.ts > lastTs) lastTs = it.ts;
          prevVisibleType = block.type;
        }
        const ctx: RenderCtx = { isLast: i === blocks.length - 1, since, afterSource };
        const sig = `${lang()}|${blockSignature(block, ctx, sigDeps)}`;
        keepIds.add(block.id);

        const key = blockKey(block);
        let entry = blockNodes.get(block.id);
        const text = block.type === "agent" ? block.item?.text || "" : null;
        const animateThisBlock = animate && (!tailEntranceOnly || tailAnimatedIds.has(block.id));
        const isPortalBlock = block.type !== "meta" && block.type !== "live";
        let committedPortal = false;

        if (!entry) {
          const el = document.createElement("div");
          el.dataset.blockId = block.id;
          const portalId = isPortalBlock ? `p:${++portalSeq}` : undefined;
          if (portalId) el.dataset.portalId = portalId;
          entry = {
            el,
            sig,
            key,
            portalId,
            text: text === null ? undefined : text,
            textLength: text === null ? 0 : text.length,
            cardSig: cardContentSig(block),
            receiptSig: cardReceiptSig(block),
          };
          if (portalId) {
            portals.set(portalId, el, renderTranscriptBlock(block, ctx, blockEnv));
            committedPortal = true;
          }
          const fromAnswer = block.type === "asked" && answered && answered.steps.has(block.id) ? takeAnswered(el) : 0;
          if (block.type === "user") enteredUser = true;
          if (fromAnswer && animateThisBlock) {
            grown.push([el, fromAnswer, 0]);
          } else if (animateThisBlock && block.type !== "meta") {
            let delayMs = 0;
            if (!reduceMotion.matches && !document.hidden) {
              const staggerStepMs = motionMs(85);
              const staggerMaxMs = staggerStepMs * 5;
              if (block.type === "user") {
                el.className = "user-in";
                enteringEls.push(el);
                window.setTimeout(() => el.classList.remove("user-in"), motionMs(380));
              } else if (block.type === "ref-source") {
                delayMs = Math.min(staggerMaxMs, staggerIdx * staggerStepMs);
                el.className = "bubble-pop";
                if (delayMs > 0) {
                  el.style.animationDelay = `${delayMs}ms`;
                  el.style.setProperty("--enter-delay", `${delayMs}ms`);
                }
                enteringEls.push(el);
                window.setTimeout(() => { el.classList.remove("bubble-pop", "tall"); el.style.animationDelay = ""; el.style.removeProperty("--enter-delay"); }, motionMs(420) + delayMs);
              } else if (block.type === "agent" || block.type === "card" || block.type === "widget" || block.type === "outputs" || block.type === "quick-replies") {
                const seqIdx = staggerIdx;
                staggerIdx += 1;
                if (block.type === "quick-replies" && seqIdx === 0 && block.headId &&
                    lastStaggerTurn.headId === block.headId && performance.now() < lastStaggerTurn.nextStartAt) {
                  delayMs = Math.min(staggerMaxMs, Math.max(0, Math.round(lastStaggerTurn.nextStartAt - performance.now())));
                } else {
                  delayMs = Math.min(staggerMaxMs, seqIdx * staggerStepMs);
                }
                if (block.explicit && block.headId && block.type !== "quick-replies") {
                  const nextSlot = performance.now() + delayMs + staggerStepMs;
                  if (lastStaggerTurn.headId !== block.headId || nextSlot > lastStaggerTurn.nextStartAt) {
                    lastStaggerTurn = { headId: block.headId, nextStartAt: nextSlot };
                  }
                }
                maxEnterDelayMs = Math.max(maxEnterDelayMs, delayMs);
                el.className = "bubble-pop";
                if (delayMs > 0) {
                  el.style.animationDelay = `${delayMs}ms`;
                  el.style.setProperty("--enter-delay", `${delayMs}ms`);
                }
                enteringEls.push(el);
                window.setTimeout(() => { el.classList.remove("bubble-pop", "tall"); el.style.animationDelay = ""; el.style.removeProperty("--enter-delay"); }, motionMs(420) + delayMs);
              } else {
                el.className = "fade-in";
                enteringEls.push(el);
                window.setTimeout(() => el.classList.remove("fade-in"), motionMs(320));
              }
            }
            grown.push([el, 0, delayMs]);
          }
          blockNodes.set(block.id, entry);
        } else if (entry.sig !== sig) {
          const textChanged = text !== null && entry.text !== text;
          const nextCardSig = cardContentSig(block);
          const nextReceiptSig = cardReceiptSig(block);
          const cardChanged = block.type === "card" && (entry.cardSig !== nextCardSig || entry.receiptSig !== nextReceiptSig);
          const receiptChanged = block.type === "card" && entry.receiptSig !== nextReceiptSig && Boolean(nextReceiptSig);
          if (entry.el.classList.contains("user-in")) entry.el.classList.remove("user-in");
          if (patchAnimate && block.type === "card" && cardChanged && entry.el.isConnected) {
            const oldCard = entry.el.querySelector<HTMLElement>(".icard");
            const fromRect = oldCard ? oldCard.getBoundingClientRect() : null;
            const fromRadius = oldCard ? getComputedStyle(oldCard).borderRadius : "";
            if (fromRect && fromRect.height > 0) cardMorphs.push([entry.el, fromRect, fromRadius, receiptChanged]);
            else updatedHeights.push([entry.el, entry.el.offsetHeight]);
          } else if (patchAnimate && ((text === null && block.type !== "card") || (block.explicit && textChanged)) && entry.el.isConnected) {
            const from = entry.el.offsetHeight;
            updatedHeights.push([entry.el, from]);
            grown.push([entry.el, from]);
            if (block.type === "agent" && block.explicit && textChanged) updatedAgentEls.push(entry.el);
          } else if (entry.el.isConnected) {
            updatedHeights.push([entry.el, entry.el.offsetHeight]);
          }
          if (isPortalBlock) {
            if (!entry.portalId) {
              entry.portalId = `p:${++portalSeq}`;
              entry.el.dataset.portalId = entry.portalId;
            }
            portals.set(entry.portalId, entry.el, renderTranscriptBlock(block, ctx, blockEnv));
            committedPortal = true;
          }
          entry.text = text === null ? undefined : text;
          entry.textLength = text === null ? 0 : text.length;
          entry.cardSig = nextCardSig;
          entry.receiptSig = nextReceiptSig;
          entry.sig = sig;
          entry.key = key;
        }

        entry.itemIds = (block.items || []).map((it) => it.id);
        entry.el.dataset.blockType = block.type;
        if (block.type === "agent" && block.explicit && (block.bubbleIdx || 0) > 0) {
          entry.el.dataset.clusterCont = "1";
        } else {
          delete entry.el.dataset.clusterCont;
        }
        entry.el.classList.toggle("meta-host", block.type === "meta");
        if (entry.el !== cursor) {
          blocksSlot.insertBefore(entry.el, cursor);
        } else {
          cursor = skipStale(cursor.nextElementSibling);
        }
        if (block.type === "live") liveUpdate = { el: entry.el, block };
        if (block.type === "user") userElsToSync.push({ el: entry.el, forceMeasure: committedPortal });
      }

      // Live question slot (React 19 portal)
      const qSlot = transcriptEl!.querySelector<HTMLElement>("[data-slot='question']")!;
      let popQuestionSlot = false;
      let qMorphFrom: { rect: DOMRect; radius: string } | null = null;
      const people = appState.question || answered ? agents.membersKey() : "";
      const namesChanged = questionMembers !== people;
      questionMembers = people;
      if (appState.question && !(answered && answered.done && answered.id === appState.question.id)) {
        const q = appState.question;
        const wasHidden = qSlot.hidden;
        window.SwarmMotion?.present(qSlot, true, "fade", { animate: false });
        if (qSlot.dataset.qid !== q.id || qSlot.dataset.answered || namesChanged) {
          delete qSlot.dataset.answered;
          qSlot.dataset.qid = q.id;
          portals.set("slot:question", qSlot, <LiveQuestionCard key={q.id} q={q} agents={agents} sym={sym} onSend={sendQuestion} />);
          if (wasHidden && patchAnimate && !reduceMotion.matches && !document.hidden) {
            popQuestionSlot = true;
          }
        }
      } else if (!appState.question && answered && !answered.done && qSlot.dataset.qid === answered.id) {
        if (!qSlot.dataset.answered || namesChanged) {
          const oldCard = qSlot.querySelector<HTMLElement>(".question-card");
          if (patchAnimate && oldCard && !qSlot.hidden && !qSlot.dataset.answered) {
            qMorphFrom = { rect: oldCard.getBoundingClientRect(), radius: getComputedStyle(oldCard).borderRadius };
          }
          qSlot.dataset.answered = "1";
          portals.set("slot:question", qSlot, <AnsweredCard rows={answered.rows} agents={agents} />);
        }
      } else {
        const wasShown = !qSlot.hidden;
        if (wasShown && qSlot.offsetHeight > 0) scroll.preserveFloor(qSlot.offsetHeight);
        delete qSlot.dataset.answered;
        delete qSlot.dataset.qid;
        if (wasShown) {
          window.SwarmMotion?.present(qSlot, false, "fade", { animate: patchAnimate, speed: CHAT_MOTION_SPEED });
        } else {
          qSlot.hidden = true;
        }
        portals.delete("slot:question");
      }

      // Single synchronous React 19 commit for all created/updated transcript blocks + question slot.
      portals.flush();
      deps.onTranscriptUpdated?.();
      for (const [el, prevH] of updatedHeights) {
        if (!el.isConnected) continue;
        const shrink = prevH - el.offsetHeight;
        if (shrink > 0.5) scroll.preserveFloor(shrink);
      }

      const newUserTexts: HTMLElement[] = [];
      for (const { el, forceMeasure } of userElsToSync) clamps.watchUserClamp(el, newUserTexts, forceMeasure);
      clamps.syncUserClamps(newUserTexts);
      if (liveUpdate) liveArea.update(liveUpdate.el, liveUpdate.block, patchAnimate);

      const folding: HTMLElement[] = [];
      deferPortalFlush = true;
      try {
        for (const [id, entry] of blockNodes.entries()) {
          if (keepIds.has(id)) continue;
          if (!fold.has(id) && !preservePrepend && (entry.kept || (patchAnimate && keptAtTop(entry.el)))) {
            entry.kept = true;
            entry.el.classList.add("kept");
            continue;
          }
          blockNodes.delete(id);
          if (fold.has(id)) {
            folding.push(entry.el);
            continue;
          }
          if (id === "live") {
            liveArea.cleanup(entry.el);
            if (entry.el.parentNode === blocksSlot) blocksSlot.appendChild(entry.el);
          }
          motion.leave(entry.el, patchAnimate && !preservePrepend && !entry.el.classList.contains("meta-host") && !anchorAbove(entry.el, onScreen));
        }
        if (folding.length) motion.foldCommentary(folding);
      } finally {
        deferPortalFlush = false;
      }
      portals.flush();
      for (const el of enteringEls) {
        if (el.classList.contains("bubble-pop") && el.offsetHeight > 420) {
          el.classList.add("tall");
        }
      }
      for (const [el, from, delayMs] of grown) motion.growHeight(el, from, true, delayMs || 0);
      for (const el of enteringEls) motion.syncElementAnims(el);
      for (const el of updatedAgentEls) {
        const body = el.querySelector<HTMLElement>(".agent-body");
        if (body) {
          body.classList.remove("morph-in");
          void body.offsetWidth;
          body.classList.add("morph-in");
          motion.syncElementAnims(body);
        }
      }
      for (const [wrapEl, fromRect, fromRadius, receiptChanged] of cardMorphs) {
        const nextCard = wrapEl.querySelector<HTMLElement>(".icard");
        if (nextCard) {
          const anim = motion.animateBoxFrom(nextCard, fromRect, fromRadius, { duration: motionMs(260), morphWidth: false });
          if (!anim) {
            const shrink = fromRect.height - nextCard.getBoundingClientRect().height;
            if (shrink > 0.5) scroll.preserveFloor(shrink);
          }
          if (receiptChanged) {
            const receiptEl = nextCard.querySelector<HTMLElement>(".icard-receipt");
            if (receiptEl) {
              receiptEl.classList.add("morph-in");
              motion.syncElementAnims(receiptEl);
            }
          }
        } else if (wrapEl.isConnected) {
          const shrink = fromRect.height - wrapEl.offsetHeight;
          if (shrink > 0.5) scroll.preserveFloor(shrink);
        }
      }
      if (qMorphFrom) {
        const nextQCard = qSlot.querySelector<HTMLElement>(".question-card");
        if (nextQCard) {
          motion.animateBoxFrom(nextQCard, qMorphFrom.rect, qMorphFrom.radius, { duration: motionMs(240), morphWidth: false });
        }
      }
      deps.hydrateRichContent(blocksSlot);

      if (popQuestionSlot) {
        qSlot.classList.remove("bubble-pop", "tall");
        void qSlot.offsetWidth;
        qSlot.classList.add("bubble-pop");
        if (qSlot.offsetHeight > 420) qSlot.classList.add("tall");
        window.setTimeout(() => qSlot.classList.remove("bubble-pop", "tall"), motionMs(400));
        motion.growHeight(qSlot, 0, false, 0);
        motion.syncElementAnims(qSlot);
      }

      let sendJump = false;
      if (enteredUser && performance.now() < scroll.getSendFollowUntil()) {
        scroll.setStickToBottom(true);
        scroll.setBelowUnread(false);
        scroll.setSendFollowUntil(0);
        scroll.setSnapUntil(0);
        if (!wasSticky || scroll.distanceFromBottom() > 24) sendJump = true;
      }
      if ((enteredUser || grown.length > 0) && animate) scroll.setSnapUntil(0);
      if (wasSticky && !animate && !folding.length) {
        if (preservePrepend && !forceScrollBottom) {
          scroll.setSnapUntil(Math.max(scroll.getSnapUntil(), performance.now() + 800));
        }
        scroll.scrollToBottom(false);
      } else {
        scroll.stabilize();
        if (sendJump && !reduceMotion.matches) {
          const end = Math.max(0, scroll.contentHeight() - window.innerHeight);
          const gap = end - window.scrollY;
          if (gap > 2) scroll.triggerSendJump(end, gap);
        }
        scroll.followBottom(Math.max(motionMs(360), motionMs(420) + maxEnterDelayMs));
      }
      fillOlder();
      scroll.reportContentHeight();
      scroll.syncBackBottom();
      scroll.syncTopFade();
      if (fromPlaceholder) scroll.arrive(nativeCover);
    } finally {
      scroll.setInRenderChat(false);
    }
  }

  function scheduleChatRender(opts?: Parameters<typeof renderChat>[0]): void {
    if (opts && (opts.forceScrollBottom || opts.preservePrepend)) {
      cancelAnimationFrame(pendingRenderRaf);
      pendingRenderRaf = 0;
      renderChat(opts);
      return;
    }
    if (pendingRenderRaf) return;
    pendingRenderRaf = requestAnimationFrame(() => {
      pendingRenderRaf = 0;
      if (appState.screen === "chat") renderChat();
    });
  }

  function resetTranscript(): void {
    portals.clear();
    const prevLive = blockNodes.get("live");
    if (prevLive) liveArea.cleanup(prevLive.el);
    blockNodes.clear();
    transcriptEl = null;
  }

  function clearSessionState(): void {
    resetTranscript();
    openFolds.clear();
    openQuoteFolds.clear();
    localCardReceipts.clear();
    localCardChoices.clear();
    dismissedQuickReplies.clear();
    boardMessages.clear();
    lastStaggerTurn = { headId: "", nextStartAt: 0 };
  }

  return {
    blockNodes,
    portals,
    getTranscriptEl: () => transcriptEl,
    getLastBlocks: () => lastBlocks,
    unmountBlockPortal,
    renderChat,
    scheduleChatRender,
    resetOlderFill,
    requestOlder,
    fillOlder,
    isFillingOlder: fillingOlder,
    olderFailed() {
      if (expireOlderWait(Date.now(), true)) syncEarlier();
    },
    olderAbove,
    resetTranscript,
    clearSessionState,
    onReaderNearTop() {
      olderFill.pages = 0;
      fillOlder();
    },
    resetOlderPaging() {
      olderFill.pages = 0;
      olderFill.retries = 0;
      olderFill.retryAfter = 0;
      olderFill.waitingFor = undefined;
      requestOlder();
    },
  };
}

export type ReconcilerController = ReturnType<typeof createReconciler>;
