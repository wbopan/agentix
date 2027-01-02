// Chat WebKit entry point: wires the Swift <-> JS bridge, React 19 views (ArtifactView,
// PendingTray, TranscriptBlocks, Cards, FileView), scroll/WAAPI/live-area controllers, and demo mode.
import {
  attSingleBox, cachedImgDims, createAgentHelpers, esc, installImageArrivalListener,
  installSpinnerObserver, reloadSessionImgDims, resolveMediaUrl, sym,
} from "./agents";
import { createArtifactRenderer } from "./ArtifactHost";
import { findSessionArtifact } from "./blocks";
import type { CardRenderCtx } from "./Cards";
import { draftCaretY } from "./DraftCard";
import type { WidgetRenderCtx } from "./WidgetCard";
import { createChatCopy } from "./clipboard";
import { attachTranscriptEvents } from "./events";
import { lookSig, normalizeItem } from "./format";
import { createGestureController } from "./gestures";
import { createMarkdownTools } from "./markdown-tools";
import { createChatFind } from "./find";
import { createUnread } from "./unread";
import { createHoverController } from "./hover";
import { RootSurface } from "./RootSurface";
import { createLiveArea, type LiveAreaController } from "./live";
import { CHAT_MOTION_SPEED, createMotionController, syncAnimStart } from "./motion";
import { PendingTrayController } from "./PendingTray";
import { createSendTracker, metaClock } from "./phases";
import { createReconciler, type ReconcilerController } from "./reconciler";
import { createScrollController, type ScrollController } from "./scroll";
import { createThemeAndRichHost } from "./theme";
import { createUserClampController } from "./TranscriptBlocks";
import type {
  AppState, BlockEntry, BoardPost, CardReceipt, ChatItem, MemberLook,
  ProgressState, QuestionState, ToolArtifact,
} from "./types";
import "../fileview/main";
import { lang, setLang, t } from "../shared/i18n";
import { sayInCss } from "./css-labels";

(function () {
  const root = document.getElementById("root") as HTMLElement;
  const rootSurface = new RootSurface(root);
  const composerMask = document.getElementById("composer-mask");
  const dock = document.getElementById("composer-dock");
  const pendingTray = document.getElementById("pending-tray");
  const pendingTrayCtrl = new PendingTrayController(pendingTray);
  const connPill = document.getElementById("conn-pill");
  const dropRing = document.getElementById("drop-ring");
  const selectionReplyBtn = document.getElementById("selection-reply") as HTMLElement;
  const msgContextMenu = document.getElementById("msg-context-menu") as HTMLElement;

  installSpinnerObserver(root);
  installImageArrivalListener(root, () => scroll?.isArriving() ?? false);

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const nativeHandler = window.webkit?.messageHandlers?.swarm || null;

  function postToSwift(message: Record<string, unknown>): void {
    if (message.action === "arrived") unread.schedule();
    if (message.action === "send" || message.action === "answer") unread.sent();
    if (nativeHandler) {
      nativeHandler.postMessage(message);
    } else {
      if (!window.__swarmSent) window.__swarmSent = [];
      window.__swarmSent.push(message);
    }
  }

  const appState: AppState = {
    platform: "ios",
    hardwareKeyboard: false,
    nativeAnnotator: false,
    theme: "auto",
    screen: "none",
    sessionId: null,
    title: "",
    working: false,
    linkDown: false,
    closedThrough: null,
    question: null,
    readOnly: false,
    model: null,
    models: [],
    members: [],
    agentLabels: {},
    agentLooks: {},
    artifacts: [],
    progress: null,
    liveSummary: null,
    look: null,
    backgroundTasks: [],
    artifactKey: "",
    artifact: null,
    insetTop: 0,
    insetBottom: 0,
    topFade: true,
    hasOlder: false,
    loading: false,
    error: null,
    itemsMap: new Map(),
    itemsOrder: [],
    display: { showEvents: false, hideRevive: false, showAgentMessages: false },
  };

  let hostHidden = false;
  let patchBatch = 0;
  const itemSeenBatch = new Map<string, number>();
  const openFolds = new Set<string>();
  const openQuoteFolds = new Set<string>();
  const localCardReceipts = new Map<string, CardReceipt>();
  const localCardChoices = new Map<string, string>();
  const dismissedQuickReplies = new Set<string>();
  const boardMessages = new Map<string, BoardPost>();

  // Late-bound controller references break mutual dependencies cleanly without circular imports.
  let scroll!: ScrollController;
  let liveArea!: LiveAreaController;
  let reconciler!: ReconcilerController;
  let hoverCtrl!: ReturnType<typeof createHoverController>;
  const clamps = createUserClampController();

  const agents = createAgentHelpers({
    appState,
    openQuoteFolds,
    onLooksChanged: () => {
      if (appState.screen === "chat" && reconciler) reconciler.scheduleChatRender({});
    },
  });

  const motion = createMotionController({
    appState,
    reduceMotion,
    getTranscriptEl: () => reconciler?.getTranscriptEl() || null,
    isStickToBottom: () => scroll.isStickToBottom(),
    getPin: () => scroll.getPin(),
    setFoldAnchor: (a) => scroll.setFoldAnchor(a),
    getFoldAnchor: () => scroll.getFoldAnchor(),
    preserveFloor: (d) => scroll.preserveFloor(d),
    getFloorHeight: () => scroll.floorHeight(),
    setFloor: (h) => scroll.setFloor(h),
    getFloorTotal: () => scroll.getFloorTotal(),
    setFloorTotal: (h) => scroll.setFloorTotal(h),
    contentHeight: () => scroll.contentHeight(),
    holdFloor: (now) => scroll.holdFloor(now),
    stabilize: () => scroll.stabilize(),
    followBottom: (ms) => scroll.followBottom(ms),
    onRemoveElement: (el) => reconciler?.unmountBlockPortal(el),
  });

  scroll = createScrollController({
    root,
    composerMask,
    pendingTray,
    dropRing,
    appState,
    reduceMotion,
    postToSwift,
    getTranscriptEl: () => reconciler?.getTranscriptEl() || null,
    getActiveHeightAnims: () => motion.getActiveHeightAnims(),
    isFillingOlder: () => Boolean(reconciler?.isFillingOlder()),
    visiblePinAnchors: motion.visiblePinAnchors,
    setUserClampHeight: (vh) => clamps.setUserClampHeight(vh),
    syncPendingScrollable: () => pendingTrayCtrl.syncScrollable(),
    dismissLiveCard: () => liveArea?.dismissCard(),
    onReaderScroll: checkOlder => {
      find.cancelSeek();
      if (checkOlder) reconciler?.onReaderNearTop();
    },
  });

  const themeHost = createThemeAndRichHost({
    getTheme: () => appState.theme,
    setThemeState: (next) => { appState.theme = next; },
    getPlatform: () => appState.platform,
    getScreen: () => appState.screen,
    getInsetTop: () => appState.insetTop,
    getInsetBottom: () => appState.insetBottom,
    getRoot: () => root,
    isReduceMotion: () => reduceMotion.matches,
    isLoopActive: () => scroll.isLoopActive(),
    pinBlock: () => scroll.pinBlock(),
    stabilize: () => scroll.stabilize(),
    followBottom: (ms) => scroll.followBottom(ms),
    findSessionArtifact: (relPath) => findSessionArtifact(appState, relPath),
  });
  const {
    liveEmbeds, effectiveTheme, registerEmbed, registerWidgetFrame, unregisterWidgetFrame,
    broadcastInsetToEmbeds, applyTheme, goToSlide, hydrateRichContent,
  } = themeHost;

  const sendTracker = createSendTracker({
    appState,
    postToSwift,
    setStopping: (on) => scroll.composer.setStopping(on),
    scheduleChatRender: () => reconciler?.scheduleChatRender(),
  });

  let draftScope = "";
  let editPending = false;
  let readTracking = false;
  // Owner is a structured board ID, even when the name lookup has not
  // completed. Keep its handle legible until a display name is available.
  const ownerHtml = (id: string) => {
    const ref = agents.agentRef(id, false);
    return ref ? agents.agentChipHtml(ref, ref.label === ref.id ? esc("@" + ref.id) : null) : "";
  };
  const ownerIconHtml = (id: string) => {
    const ref = agents.agentRef(id, false);
    return ref?.known ? agents.memberMarkHtml(ref.look, 14) : "";
  };
  const isSelfOwner = (id: string) => {
    const clean = String(id || "").trim().replace(/^@/, "");
    if (!clean) return false;
    if (appState.look?.name && appState.look.name === clean) return true;
    if (appState.look?.id && appState.look.id === clean) return true;
    const ref = agents.agentRef(clean, false);
    return Boolean(ref?.conv && appState.sessionId && ref.conv === appState.sessionId);
  };
  // Keep an explicit expansion in view without fighting the transcript's
  // reading anchor. A long answer starts at its first line.
  const revealCardTarget = (el: HTMLElement) => {
    const box = el.getBoundingClientRect();
    const top = scroll.getSafeTop() + 12;
    // The floating jump button sits above the dock. Keep the whole action
    // row clear of its hit area on both centered and trailing hosts.
    const bottom = scroll.readableBottom() - (scroll.hasJumpButton() ? 56 : 12);
    if (el instanceof HTMLTextAreaElement && box.height > bottom - top) {
      scroll.jumpTo(scrollY + draftCaretY(el, box) - (top + bottom) / 2, el);
      return;
    }
    if (box.top < top || box.height > bottom - top) scroll.jumpTo(scrollY + box.top - top, el);
    else if (box.bottom > bottom) scroll.jumpTo(scrollY + box.bottom - bottom, el);
  };
  const cardCtx = (): CardRenderCtx => ({
    ownerHtml,
    ownerIconHtml,
    isSelfOwner,
    scrollToItem: find.scrollToItem,
    revealCardTarget,
    trackFold: scroll.trackCardFold,
    draftScope, sessionId: appState.sessionId || "",
    agentTextHtml: agents.agentTextHtml,
    agentNames: agents.agentNames,
    sym,
    resolveMediaUrl,
    cachedImgDims,
    attSingleBox,
    localCardChoices, postToSwift, onReply: () => unread.sent(),
  });

  const copyText = createChatCopy(appState, postToSwift);
  const widgetCtx = (): WidgetRenderCtx => ({
    revealCardTarget,
    trackFold: scroll.trackCardFold,
    draftScope, sessionId: appState.sessionId || "",
    platform: appState.platform,
    agentTextHtml: agents.agentTextHtml,
    agentNames: agents.agentNames,
    ownerHtml,
    effectiveTheme,
    registerWidgetFrame,
    unregisterWidgetFrame,
    onCopy: copyText,
    onSendPrompt: (text) => {
      const clean = text.trim();
      if (!clean) return;
      scroll.markUserSending();
      postToSwift({
        action: "send",
        sessionId: appState.sessionId,
        text: clean,
        mode: "steer",
        attachments: [],
      });
    },
    onPressAction: (msgId, actionId, label, doneLabel, style) => {
      if (!msgId || !actionId) return;
      if (style === "danger") postToSwift({ action: "haptic", style: "interrupt" });
      localCardReceipts.set(msgId, { actionId, label, doneLabel: doneLabel || label, style, ts: Date.now() / 1000 });
      scroll.markUserSending();
      if (appState.screen === "chat") reconciler.renderChat({ noAnimate: false });
      postToSwift({
        action: "send",
        sessionId: appState.sessionId,
        text: `Pressed the button "${label}" (action_id: ${actionId}) on card ${msgId}.`,
        mode: "steer",
        attachments: [],
      });
    },
  });

  const clearPendingTray = () => pendingTrayCtrl.clear();
  const renderPendingTray = (items: ChatItem[], animate: boolean): boolean => {
    if (appState.screen !== "chat") return pendingTrayCtrl.clear();
    return pendingTrayCtrl.render(
      items,
      animate,
      {
        sym, resolveMediaUrl, postToSwift, userTextHtml: agents.userTextHtml,
        agentNames: agents.agentNames, membersKey: items.length ? agents.membersKey() : "",
        latestReply: items.length ? appState.itemsOrder.reduce((ts, it) =>
          !it.live && (it.kind === "agent" || it.tool?.name === "user_message" && it.tool.status === "done")
            ? Math.max(ts, it.ts) : ts, 0) : 0,
        edit: editPending && !appState.readOnly ? id => postToSwift({ action: "editPending", id, itemId: id, sessionId: appState.sessionId }) : undefined,
      },
      reduceMotion.matches,
    );
  };

  const blockNodes = new Map<string, BlockEntry>();
  liveArea = createLiveArea({
    appState,
    agents,
    reduceMotion,
    blockNodes,
    isHostHidden: () => hostHidden,
    postToSwift,
    setComposerProgress: (steps, expanded, hasProgress) => scroll.composer.setProgress(steps, expanded, hasProgress),
    isStickToBottom: () => scroll.isStickToBottom(),
    holdFloor: (now) => scroll.holdFloor(now),
    animateBoxFrom: motion.animateBoxFrom,
    syncAnimStart,
  });

  reconciler = createReconciler({
    root,
    appState,
    reduceMotion,
    rootSurface,
    agents,
    scroll,
    motion,
    liveArea,
    sendTracker,
    clamps,
    blockNodes,
    itemSeenBatch,
    openFolds,
    openQuoteFolds,
    localCardReceipts,
    localCardChoices,
    dismissedQuickReplies,
    boardMessages,
    cardCtx,
    widgetCtx,
    hydrateRichContent,
    renderPendingTray,
    clearPendingTray,
    postToSwift,
    onQuestionStored: (slot, block) => find.moveQuestion(slot, block),
    onTranscriptUpdated: () => {
      hoverCtrl?.refresh();
      tools.enhance(root);
      unread.update();
      queueMicrotask(unread.land);
      find.refresh();
    },
  });

  const tools = createMarkdownTools(scroll, copyText, effectiveTheme);
  const unread = createUnread(appState, reconciler, scroll, postToSwift);
  const find = createChatFind(appState, reconciler, scroll, postToSwift, unread.cancelLanding);
  // Opening a disclosure at the tail should leave its heading under the pointer.
  root.addEventListener("click", e => {
    const summary = (e.target as Element).closest("summary");
    if (!summary) return;
    const y = scrollY;
    requestAnimationFrame(() => { if (summary.isConnected) scroll.jumpTo(y); });
  });
  root.addEventListener("toggle", find.refresh, true);
  window.addEventListener("keydown", e => {
    if (e.isComposing || e.defaultPrevented || appState.screen !== "chat") return;
    // A held Return must not click a button again after it changes to a confirmation.
    if (e.repeat && e.key === "Enter" && e.target instanceof HTMLButtonElement &&
        e.target.closest(".pending-failed-actions, .widget-confirm-actions")) {
      e.preventDefault();
      return;
    }
    if (e.altKey || e.ctrlKey || e.shiftKey) return;
    if (e.target !== document.body && e.target !== root && e.target !== document.documentElement) return;
    if (window.getSelection()?.isCollapsed === false) return;
    const start = e.key === "Home" || (e.metaKey && e.key === "ArrowUp");
    const end = e.key === "End" || (e.metaKey && e.key === "ArrowDown");
    if (!start && !end) return;
    e.preventDefault();
    unread.cancelLanding();
    find.cancelSeek();
    if (start) scroll.jumpTo(0);
    else scroll.scrollToBottom(!reduceMotion.matches);
  });
  const gestures = createGestureController({
    copyText,
    root,
    dock,
    selectionReplyBtn,
    msgContextMenu,
    nativeHandler,
    esc,
    sym,
    postToSwift,
    getScreen: () => appState.screen,
    getPlatform: () => appState.platform,
    isNativeAnnotator: () => appState.nativeAnnotator,
    isReadOnly: () => Boolean(appState.readOnly),
    getSessionId: () => appState.sessionId,
    getLook: () => appState.look,
    getArtifact: () => appState.artifact,
    getSafeTop: scroll.getSafeTop,
    getSafeBottom: scroll.getSafeBottom,
    syncTopFade: scroll.syncTopFade,
    isAutoScrolling: scroll.isAutoScrolling,
    isReaderScroll: scroll.isReaderScroll,
    getLastBlocks: reconciler.getLastBlocks,
    metaClock,
    insertQuote: (text, opts) => scroll.composer.insertQuote(text, opts),
    dismissLiveCard: () => liveArea.dismissCard(),
  });
  const {
    hideSelectionPill, hideContextMenu, syncNativeSelectionState, resetReplyGestures,
    applyQuoteReply, pickSelectionAction, pickContextAction, trackpad,
    openLiveAvatarMenu, extractMessageText, turnOfMessage, showContextMenu,
  } = gestures;

  hoverCtrl = createHoverController({
    root,
    getPlatform: () => appState.platform,
    getScreen: () => appState.screen,
    getSafeTop: scroll.getSafeTop,
  });

  attachTranscriptEvents({
    copyText,
    root,
    pendingTray,
    appState,
    scroll,
    motion,
    liveArea,
    openFolds,
    openQuoteFolds,
    localCardReceipts,
    localCardChoices,
    dismissedQuickReplies,
    boardMessages,
    syncUserClamps: clamps.syncUserClamps,
    goToSlide,
    renderChat: reconciler.renderChat,
    resetOlderPaging: reconciler.resetOlderPaging,
    postToSwift,
    openLiveAvatarMenu,
    extractMessageText,
    getHoverUnit: hoverCtrl.getActiveUnit,
    getBlockMarkdown: (slot) => {
      const id = slot?.dataset.blockId || "";
      if (!id) return "";
      const found = reconciler.getLastBlocks().find((b) => b.id === id);
      return found?.item?.text || "";
    },
    turnOfMessage,
    applyQuoteReply,
    showContextMenu,
  });

  document.addEventListener("visibilitychange", () => {
    liveArea.setHidden(hostHidden || document.hidden);
  });

  function enterArtifactChrome(): void {
    document.documentElement.dataset.mode = "artifact";
    scroll.hideChatNav();
    if (dock) dock.hidden = true;
    if (composerMask) composerMask.hidden = true;
    if (pendingTray) pendingTray.hidden = true;
    hideSelectionPill();
    hideContextMenu();
    hoverCtrl.clear();
    tools.close();
    unread.reset();
    find.clear();
    delete window.ChatFind;
    syncNativeSelectionState(false);
    resetReplyGestures();
  }

  const renderArtifact = createArtifactRenderer({
    root,
    appState,
    rootSurface,
    enterArtifactChrome,
    syncTopFade: scroll.syncTopFade,
    resetTranscript: reconciler.resetTranscript,
    clearPendingTray,
    applyTheme,
    effectiveTheme,
    registerEmbed,
    hydrateRichContent,
  });

  // ---- Swift -> JS Message Router ------------------------------------------
  let connectionKey = "";
  function renderConnection(value: unknown): void {
    const data = value && typeof value === "object" ? value as Record<string, unknown> : null;
    const state = data?.state;
    const text = typeof value === "string" ? value : state === "offline" ? t("Offline") :
      state === "stale" ? t("Conversation out of date") :
      state === "stalled" ? t("Cannot reach Hub") : state === "authFailed" ? t("Sign in required") :
      state === "reconnecting" ? t("Reconnecting…") : "";
    appState.linkDown = Boolean(text);
    if (!connPill) return;
    const key = JSON.stringify([text, state, data?.canSwitchRoute, data?.alternateLabel]);
    if (connectionKey === key) return;
    connectionKey = key;
    const action = (label: string, action: string) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      btn.onclick = () => postToSwift({ action, sessionId: appState.sessionId });
      connPill.append(btn);
    };
    if (text) {
      connPill.replaceChildren(document.createTextNode(text));
      if (state === "stalled") {
        action(t("Retry"), "retryConnection");
        if (data?.canSwitchRoute === true) action(String(data.alternateLabel || t("Switch route")), "switchRoute");
      } else if (state === "authFailed") action(t("Settings"), "openSettings");
      else if (state === "stale") action(t("Retry"), "retryLoad");
    }
    window.SwarmMotion?.present(connPill, Boolean(text), "pill", { speed: CHAT_MOTION_SPEED });
  }

  function applySessionMeta(msg: Record<string, unknown>): void {
    if (typeof msg.title === "string") appState.title = msg.title;
    if (typeof msg.readOnly === "boolean") appState.readOnly = msg.readOnly;
    if (typeof msg.quickRepliesDisabled === "boolean") appState.quickRepliesDisabled = msg.quickRepliesDisabled;
    if (typeof msg.hasOlder === "boolean") appState.hasOlder = msg.hasOlder;
    if (typeof msg.refreshing === "boolean") appState.refreshing = msg.refreshing;
    if (typeof msg.loading === "boolean") appState.loading = msg.loading;
    if ("error" in msg) appState.error = (msg.error as string) || null;
    if ("model" in msg) appState.model = (msg.model as string) || null;
    if (Array.isArray(msg.models)) appState.models = msg.models;
    if (typeof msg.engine === "string") appState.engine = msg.engine;
    const hasMembers = Array.isArray(msg.members);
    if (hasMembers) {
      appState.members = msg.members as MemberLook[];
      const key = agents.membersKey();
      if (key !== window.SwarmMarkdown.contextKey) agents.agentLabelsMissed();
      window.SwarmMarkdown.contextKey = key;
    }
    if ("look" in msg) {
      appState.look = msg.look ? { conversation: appState.sessionId || "", ...(msg.look as MemberLook) } : null;
    }
    if (hasMembers || ("look" in msg && appState.look && appState.look.shape)) {
      const batch = appState.members.slice();
      if (appState.look && appState.look.shape) batch.push(appState.look);
      window.Badge.setMembers(batch);
      if (hasMembers) agents.refreshMemberHints();
    }
    if (Array.isArray(msg.artifacts)) appState.artifacts = msg.artifacts as ToolArtifact[];
    if ("progress" in msg) appState.progress = (msg.progress as ProgressState) || null;
    if ("liveSummary" in msg) appState.liveSummary = (msg.liveSummary as AppState["liveSummary"]) || null;
    if (Array.isArray(msg.backgroundTasks)) appState.backgroundTasks = msg.backgroundTasks;
    if ("connection" in msg) {
      renderConnection(msg.connection);
      unread.schedule();
    }

    if (typeof msg.state === "string") {
      appState.loading = msg.state === "loading";
      if (typeof msg.working !== "boolean") appState.working = msg.state === "working";
    } else if (msg.state && typeof msg.state === "object") {
      const st = msg.state as Record<string, unknown>;
      if (typeof st.working === "boolean") appState.working = st.working;
      if ("question" in st) appState.question = (st.question as QuestionState) || null;
      if (st.canSend === false) appState.readOnly = true;
      else if (st.canSend === true && typeof msg.readOnly !== "boolean") appState.readOnly = false;
    }
    if (typeof msg.working === "boolean") appState.working = msg.working;
    if ("question" in msg) appState.question = (msg.question as QuestionState) || null;
    scroll.scheduleNavSync();
  }

  function rebuildSortedItems(): void {
    appState.itemsOrder = Array.from(appState.itemsMap.values()).sort((a, b) => a.ord - b.ord);
  }

  function applyTextScale(): void {
    const scale = Number(appState.display.textScale) || 1;
    document.documentElement.style.setProperty("--text-scale", String(Math.min(1.5, Math.max(0.7, scale))));
  }

  function handleCommand(name: string, payload: unknown): void {
    switch (name) {
      case "menuPick": {
        const p = payload as { menu?: string; id?: string } | null;
        if (p && p.menu === "message" && p.id) pickContextAction(p.id);
        else if (p && p.menu === "selection" && p.id) pickSelectionAction(p.id);
        break;
      }
      case "submitQueue": {
        const target = document.activeElement;
        const card = target?.closest(".question-card, .live-decision, .widget-draft");
        if (card) {
          if (target?.matches("textarea, input")) card.querySelector<HTMLButtonElement>("[data-q-submit], [data-card-submit]")?.click();
        } else if (!target?.closest("dialog")) postToSwift({ action: "composerKey", key: "queue" });
        break;
      }
      case "continueTurn": scroll.continueTurn(); break;
      case "scrollToBottom":
        unread.cancelLanding();
        find.cancelSeek();
        scroll.setBelowUnread(false);
        scroll.scrollToBottom(!reduceMotion.matches);
        scroll.syncBackBottom();
        break;
      case "toggleProgress": liveArea.toggleCard(); break;
      case "dismissProgress": liveArea.dismissCard(); break;
      case "stop": sendTracker.requestStop(); break;
      case "stopFailed": sendTracker.markStopFailed(); break;
      case "replySelection": applyQuoteReply(typeof payload === "string" ? payload : undefined); break;
      case "clearSelection": gestures.clearSelection(); break;
      case "selectionHighlight": gestures.setSelectionHighlight(Boolean(payload)); break;
      default: break;
    }
  }

  function receive(rawMsg: string | Record<string, unknown>): void {
    const msg = (typeof rawMsg === "string" ? JSON.parse(rawMsg) : rawMsg) as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object") return;

    switch (msg.type) {
      case "init":
        editPending = msg.editPending === true;
        readTracking = msg.readTracking === true;
        appState.fillReply = msg.fillReply === true;
        if (typeof msg.draftScope === "string") draftScope = msg.draftScope;
        appState.platform = msg.platform === "mac" ? "mac" : "ios";
        document.documentElement.dataset.platform = appState.platform;
        const spoken = lang();
        setLang(msg.lang);
        sayInCss();
        document.documentElement.dataset.phone = (typeof msg.phone === "boolean" ? msg.phone : (appState.platform === "ios" && window.innerWidth < 500)) ? "1" : "0";
        if (typeof msg.screenRadius === "number" && msg.screenRadius > 0) {
          document.documentElement.style.setProperty("--screen-radius", `${msg.screenRadius}px`);
        }
        appState.hardwareKeyboard = typeof msg.hardwareKeyboard === "boolean" ? msg.hardwareKeyboard : (appState.platform === "mac");
        appState.nativeAnnotator = Boolean(msg.nativeAnnotator);
        document.documentElement.dataset.hwKeyboard = appState.hardwareKeyboard ? "1" : "0";
        if (msg.display && typeof msg.display === "object") Object.assign(appState.display, msg.display);
        if (typeof msg.theme === "string") applyTheme(msg.theme);
        if (typeof msg.windowActive === "boolean") {
          document.documentElement.classList.toggle("window-blurred", !msg.windowActive);
        }
        applyTextScale();
        scroll.syncVisualViewport();
        if (lang() !== spoken && appState.screen === "chat") reconciler.renderChat({});
        break;

      case "decisionChanged":
        window.dispatchEvent(new CustomEvent("decisionChanged", { detail: msg.id }));
        break;
      case "olderFailed":
        if (msg.sessionId === appState.sessionId) {
          find.cancelSeek();
          reconciler.olderFailed();
        }
        break;
      case "hardwareKeyboard": scroll.setHardwareKeyboard(Boolean(msg.connected)); break;
      case "setTheme": applyTheme(String(msg.theme || "auto")); break;
      case "setWindowActive":
        document.documentElement.classList.toggle("window-blurred", !Boolean(msg.active));
        unread.schedule();
        break;
      case "setHidden": {
        const nextHidden = Boolean(msg.hidden);
        if (hostHidden === nextHidden) break;
        hostHidden = nextHidden;
        document.documentElement.classList.toggle("host-hidden", hostHidden);
        liveArea.setHidden(hostHidden || document.hidden);
        unread.schedule();
        if (hostHidden) {
          hideSelectionPill();
          window.dispatchEvent(new Event("chatHidden"));
        }
        break;
      }
      case "display":
        if (msg.display && typeof msg.display === "object") Object.assign(appState.display, msg.display);
        applyTextScale();
        if (appState.screen === "chat") reconciler.renderChat({});
        break;
      case "dock": scroll.receiveDock(msg); break;
      case "composerSent": unread.sent(); scroll.markUserSending(); break;
      case "inset":
        if (typeof msg.top === "number") {
          appState.insetTop = msg.top;
          document.documentElement.style.setProperty("--inset-top", `${msg.top}px`);
        }
        if (typeof msg.bottom === "number") {
          appState.insetBottom = msg.bottom;
          document.documentElement.style.setProperty("--inset-bottom", `${msg.bottom}px`);
        }
        if (typeof msg.topFade === "boolean") {
          appState.topFade = msg.topFade;
          if (msg.topFade) delete document.documentElement.dataset.topFade;
          else document.documentElement.dataset.topFade = "off";
          scroll.syncTopFade();
        }
        broadcastInsetToEmbeds();
        scroll.composer.syncHeight();
        break;
      case "setArtifact": renderArtifact(msg); break;
      case "setFile":
        enterArtifactChrome();
        reconciler.resetTranscript();
        rootSurface.unmount();
        document.documentElement.dataset.mode = "artifact";
        appState.screen = "file";
        appState.artifactKey = "";
        root.classList.remove("artifact-kind-html");
        clearPendingTray();
        if (typeof msg.theme === "string" && msg.theme) applyTheme(msg.theme);
        if (window.SwarmFileView) window.SwarmFileView.set(msg);
        break;
      case "fileCommand":
        if (window.SwarmFileView) window.SwarmFileView.command(msg);
        break;

      case "setSession": {
        if (window.SwarmFileView) window.SwarmFileView.clear();
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : null;
        const promotedFrom = typeof msg.promotedFrom === "string" ? msg.promotedFrom : "";
        const promoted = Boolean(appState.screen === "chat" && promotedFrom && appState.sessionId === promotedFrom && sid && sid !== promotedFrom);
        const hadVisibleChat = appState.screen === "chat" && reconciler.blockNodes.size > 0 && !root.classList.contains("arriving");
        const changed = (appState.screen !== "chat" || appState.sessionId !== sid) && !promoted;
        if (changed || promoted) {
          window.dispatchEvent(new Event("chatHidden"));
          tools.close();
          unread.reset();
          find.clear();
        }
        if (changed) reloadSessionImgDims();
        if (changed || promoted) agents.agentLabelsMissed();
        delete document.documentElement.dataset.mode;
        root.classList.remove("artifact-kind-html");
        appState.artifactKey = "";
        appState.artifact = null;
        appState.screen = "chat";
        window.ChatFind = find.api;
        if (dock) dock.hidden = false;
        delete root.dataset.pane;
        appState.sessionId = sid;
        const draftId = typeof msg.draftId === "string" ? msg.draftId : undefined;
        if (changed || appState.draftId !== draftId) resetReplyGestures();
        appState.draftId = draftId;
        window.SwarmMarkdown.sessionId = sid;
        appState.question = null;
        appState.error = null;
        appState.loading = false;
        if (changed) {
          scroll.setFromPlaceholder(false);
          appState.readOnly = false;
          appState.quickRepliesDisabled = false;
          appState.refreshing = false;
          appState.closedThrough = null;
          appState.progress = null;
          appState.artifacts = [];
          appState.liveSummary = null;
          appState.backgroundTasks = [];
          if (!("look" in msg)) appState.look = null;
          if (window.Badge) window.Badge.reset();
        } else if (promoted) {
          sendTracker.promoteSession(promotedFrom, sid);
          if (appState.closedThrough && !appState.closedThrough.startsWith("sh~")) {
            appState.closedThrough = `sh~${promotedFrom}~${appState.closedThrough}`;
          }
        }
        applySessionMeta(msg);

        if (changed) {
          scroll.hideChatNav();
          scroll.flushDeferredDock();
          scroll.resetReportedContentHeight();
          scroll.setFloorTotal(0);
          scroll.setFloor(0);
          reconciler.clearSessionState();
          clearPendingTray();
          itemSeenBatch.clear();
          scroll.setStickToBottom(true);
          hideSelectionPill();
          hideContextMenu();
          hoverCtrl.clear();
          syncNativeSelectionState(false);
        }

        if (typeof msg.unreadBoundary === "number") unread.setBoundary(msg.unreadBoundary, changed || !hadVisibleChat);
        else if (readTracking || msg.readTracking === true) unread.setBoundary();
        const prevFirst = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
        patchBatch += 1;
        if (promoted && promotedFrom) {
          const histPrefix = `sh~${promotedFrom}~`;
          for (const [id, batch] of Array.from(itemSeenBatch.entries())) {
            if (!id.startsWith("sh~")) {
              const mapped = `${histPrefix}${id}`;
              if (!itemSeenBatch.has(mapped)) itemSeenBatch.set(mapped, batch);
            }
          }
        }
        appState.itemsMap.clear();
        for (const raw of (Array.isArray(msg.items) ? msg.items : [])) {
          const it = normalizeItem(raw) as ChatItem;
          appState.itemsMap.set(it.id, it);
          if (!itemSeenBatch.has(it.id)) itemSeenBatch.set(it.id, patchBatch);
        }
        for (const id of Array.from(itemSeenBatch.keys())) {
          if (!appState.itemsMap.has(id)) itemSeenBatch.delete(id);
        }
        rebuildSortedItems();
        if (!appState.working) appState.closedThrough = appState.itemsOrder.at(-1)?.id || null;
        const nextFirst = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
        const prepended = !changed && reconciler.olderAbove(prevFirst, nextFirst);

        const hadRenderedBlocks = reconciler.blockNodes.size > 0;
        const coldArrival = !changed && !hadRenderedBlocks && appState.itemsOrder.length > 0;
        const sameSessionRefresh = !changed && !prepended && hadRenderedBlocks && !scroll.isArriving();
        const nativeCover = Boolean(msg.nativeCover);
        // When swapping directly between two already-ready chats without a native snapshot cover
        // (macOS), skip adding `#root.arriving` before layout so the new transcript renders and
        // parks at bottom in one atomic frame without a blank paper white flash.
        const preferInstantSwap = changed && hadVisibleChat && !nativeCover && !appState.loading && !appState.refreshing && appState.itemsOrder.length > 0;

        if ((changed || coldArrival) && !preferInstantSwap) scroll.prepareArrive(nativeCover);
        reconciler.renderChat({
          forceScrollBottom: changed || coldArrival,
          preservePrepend: prepended,
          noAnimate: !sameSessionRefresh,
          tailEntranceOnly: sameSessionRefresh,
          promotedFrom: promoted ? promotedFrom : undefined,
          nativeCover,
        });
        if (changed || coldArrival) {
          if (preferInstantSwap && !reconciler.isFillingOlder()) {
            scroll.arriveInstant();
          } else {
            scroll.arrive(nativeCover);
          }
        }
        unread.land();
        break;
      }

      case "patch": {
        if (appState.screen !== "chat") break;
        if (msg.sessionId && msg.sessionId !== appState.sessionId) break;
        const hasRemove = Array.isArray(msg.remove) && msg.remove.length > 0;
        const hasUpsert = Array.isArray(msg.upsert) && msg.upsert.length > 0;
        const stateObj = msg.state && typeof msg.state === "object" ? (msg.state as Record<string, unknown>) : null;
        const checkQuestion = "question" in msg || Boolean(stateObj && "question" in stateObj);
        const checkProgress = "progress" in msg;
        const checkLiveSummary = "liveSummary" in msg;
        const checkLook = "look" in msg;
        const checkMembers = Array.isArray(msg.members);
        const checkArtifacts = Array.isArray(msg.artifacts);
        const prevHasOlder = appState.hasOlder;
        const prevLoading = appState.loading;
        const prevRefreshing = appState.refreshing;
        const prevError = appState.error;
        const prevWorking = appState.working;
        const prevReadOnly = appState.readOnly;
        const prevBlocked = appState.quickRepliesDisabled;
        const prevQuestion = checkQuestion ? JSON.stringify(appState.question) : "";
        const prevProgress = checkProgress ? JSON.stringify(appState.progress) : "";
        const prevLiveSummary = checkLiveSummary ? JSON.stringify(appState.liveSummary) : "";
        const prevLook = checkLook ? lookSig(appState.look) : "";
        const prevMembers = checkMembers ? agents.membersKey() : "";
        const prevArtifacts = checkArtifacts ? JSON.stringify(appState.artifacts) : "";

        applySessionMeta(msg);

        const prevFirst = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
        patchBatch += 1;
        if (hasRemove) {
          for (const id of msg.remove as string[]) {
            appState.itemsMap.delete(id);
            itemSeenBatch.delete(id);
          }
        }
        if (hasUpsert) {
          for (const raw of msg.upsert as Record<string, unknown>[]) {
            const it = normalizeItem(raw);
            appState.itemsMap.set(it.id, it);
            if (!itemSeenBatch.has(it.id)) itemSeenBatch.set(it.id, patchBatch);
          }
        }
        if (hasRemove || hasUpsert) rebuildSortedItems();
        if (prevWorking && !appState.working) appState.closedThrough = appState.itemsOrder.at(-1)?.id || null;
        const nextFirst = appState.itemsOrder[0] ? appState.itemsOrder[0].id : null;
        const prepended = reconciler.olderAbove(prevFirst, nextFirst);

        const nextLook = checkLook ? lookSig(appState.look) : "";
        if (typeof msg.unreadBoundary === "number") unread.setBoundary(msg.unreadBoundary, false);
        const transcriptDirty = hasRemove || hasUpsert || typeof msg.unreadBoundary === "number" ||
          appState.hasOlder !== prevHasOlder ||
          appState.loading !== prevLoading ||
          appState.refreshing !== prevRefreshing ||
          appState.error !== prevError ||
          appState.working !== prevWorking ||
          appState.readOnly !== prevReadOnly ||
          appState.quickRepliesDisabled !== prevBlocked ||
          (checkQuestion && JSON.stringify(appState.question) !== prevQuestion) ||
          (checkProgress && JSON.stringify(appState.progress) !== prevProgress) ||
          (checkLiveSummary && JSON.stringify(appState.liveSummary) !== prevLiveSummary) ||
          (checkLook && nextLook !== prevLook) ||
          (checkMembers && agents.membersKey() !== prevMembers) ||
          (checkArtifacts && JSON.stringify(appState.artifacts) !== prevArtifacts);
        if (transcriptDirty) reconciler.scheduleChatRender({ preservePrepend: prepended });
        break;
      }

      case "command":
        handleCommand(String(msg.name || ""), msg.payload);
        break;
      default: break;
    }
  }

  window.SwarmChat = {
    receive,
    trackpad,
    supportsConnectionActions: true,
    scrollToItem: find.scrollToItem,
    setUnreadBoundary(ts, land = true) {
      if (ts === undefined) unread.reset();
      unread.setBoundary(ts, land);
      unread.update();
      unread.land();
    },
    setArtifact: (msg: Record<string, unknown>) => receive({ type: "setArtifact", ...msg }),
    setFile: (msg: Record<string, unknown>) => receive({ type: "setFile", ...msg }),
    fileCommand: (msg: Record<string, unknown>) => receive({ type: "fileCommand", ...msg }),
    setTheme: (theme: string) => receive({ type: "setTheme", theme }),
    setWindowActive: (active: boolean) => receive({ type: "setWindowActive", active }),
    kit: { postToSwift, hydrateRichContent },
    getState: () => ({
      platform: appState.platform,
      hardwareKeyboard: appState.hardwareKeyboard,
      hasHardwareKeyboard: scroll.hasHardwareKeyboard(),
      theme: effectiveTheme(),
      screen: appState.screen,
      sessionId: appState.sessionId,
      working: appState.working,
      openFolds: Array.from(openFolds),
      stickToBottom: scroll.isStickToBottom(),
      floorEasing: scroll.isFloorEasing(),
      contentHeight: Math.round(scroll.contentHeight()),
      itemCount: appState.itemsOrder.length,
      artifactCount: appState.artifacts.length,
      embedCount: liveEmbeds.size,
      pendingCount: pendingTrayCtrl.count,
      kbOpen: scroll.isKbOpen(),
      dock: { ...scroll.dockState },
    }),
  };

  // Notify Swift or enter standalone preview mode
  const initialParams = new URLSearchParams(location.search);
  const initialMode = initialParams.get("mode");
  if (initialMode === "artifact") {
    enterArtifactChrome();
    appState.screen = "artifact";
  }

  if (nativeHandler) {
    postToSwift({ action: "ready" });
  } else {
    document.documentElement.classList.add("standalone");
    window.SwarmMarkdown.allowDemoEmbed = true;
    const platform = initialParams.get("platform") || (window.innerWidth >= 700 ? "mac" : "ios");
    const hwParam = initialParams.get("hwKeyboard");
    const theme = initialParams.get("theme");
    const lang = initialParams.get("lang");
    const initMsg: Record<string, unknown> = { type: "init", platform };
    if (theme) initMsg.theme = theme;
    if (lang) initMsg.lang = lang;
    if (hwParam === "1" || hwParam === "true") initMsg.hardwareKeyboard = true;
    else if (hwParam === "0" || hwParam === "false") initMsg.hardwareKeyboard = false;
    receive(initMsg);
    const demoName = initialParams.get("demo") || (initialMode === "artifact" ? "none" : "chat");
    if (demoName !== "none") {
      fetch(`demo/${demoName}.json`)
        .then((r) => r.json())
        .then((payload: unknown) => {
          if (Array.isArray(payload)) {
            for (const m of payload) receive(m as Record<string, unknown>);
          } else if (payload && typeof payload === "object") {
            receive(payload as Record<string, unknown>);
          }
        })
        .catch(() => {});
    }
  }
})();
