// React 19 component for the composer dock's pending message tray (`#pending-tray`).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { annotationTargetPreview, singleLine, splitLeadingAnnotations } from "./annotations";
import { pendingContentKey, pendingKind, splitLeadingQuote } from "./format";
import { motionMs } from "./motion";
import type { ChatItem, MediaAttachment } from "./types";
import { t } from "../shared/i18n";

export interface PendingTrayHelpers {
  latestReply: number;
  membersKey: string;
  agentNames: (text: string) => string;
  postToSwift: (message: Record<string, unknown>) => void;
  edit?: (id: string) => void;
  sym: (name: string, size?: number) => string;
  resolveMediaUrl: (url: string) => string;
  userTextHtml: (text: string) => string;
}

interface PendingCardEntry {
  key: string;
  item: ChatItem;
  animateIn: boolean;
}

type Confirmation = { entry: PendingCardEntry; action: "retry" | "discard" };
type PendingAction = Confirmation["action"] | "edit";

function overtaken(item: ChatItem, helpers: PendingTrayHelpers) {
  return item.ts > 0 && helpers.latestReply > item.ts;
}

function PendingCard({ entry, helpers, armed, act }: {
  entry: PendingCardEntry;
  helpers: PendingTrayHelpers;
  armed?: Confirmation["action"];
  act: (action: PendingAction) => void;
}) {
  const { item, animateIn } = entry;
  const kind = pendingKind(item);
  const newer = overtaken(item, helpers);
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !animateIn) return;
    el.classList.add("pending-in");
    for (const anim of el.getAnimations()) window.SwarmMotion?.syncStart(anim);
    const t = window.setTimeout(() => el.classList.remove("pending-in"), motionMs(360));
    return () => window.clearTimeout(t);
  }, [animateIn]);

  const media: MediaAttachment[] = Array.isArray(item.media) ? item.media : [];
  const images = media.filter((m) => (m.mime || "").toLowerCase().startsWith("image/") || m.isImage);
  const nonImgMedia = media.filter((m) => !images.includes(m));
  const mediaNames = new Set(media.map((m) => m.name));
  const extraFiles: string[] = (Array.isArray(item.attachments) ? item.attachments : []).filter((n: string) => !mediaNames.has(n));
  const fileChips = [...nonImgMedia.map((m) => m.name || ""), ...extraFiles].filter(Boolean);
  const annParsed = item.text ? splitLeadingAnnotations(item.text) : { annotations: [], body: "" };
  const hasAnnotations = annParsed.annotations.length > 0;
  const parsed = !hasAnnotations && item.text ? splitLeadingQuote(item.text) : { quote: "", body: annParsed.body };
  const pendingBody = hasAnnotations
    ? [
        ...annParsed.annotations.map((ann) => singleLine(ann.note)).filter(Boolean),
        annParsed.body.trim(),
      ].filter(Boolean).join("\n")
    : parsed.body;
  const pendingQuotePreview = hasAnnotations
    ? annParsed.annotations.map((ann) => annotationTargetPreview(ann)).filter(Boolean).join(" / ")
    : parsed.quote;

  const shown = images.slice(0, 4);
  const extra = images.length - shown.length;
  const fullUrls = images.map((m) => helpers.resolveMediaUrl(m.url || m.thumbUrl || ""));

  return (
    <div ref={ref} className={`pending-card glass is-${kind}`} data-pending-id={item.id} data-pending-state={kind}>
      <div className="pending-surface">
        <div className="pending-main">
          {kind === "queued" ? <span className="pending-badge">{t("Queued")}</span> : null}
          <div className="pending-content">
            {pendingQuotePreview ? (
              <div className="pending-quote">
                <span className="pending-quote-bar" />
                <span className="pending-quote-icon" dangerouslySetInnerHTML={{ __html: helpers.sym("reply", 12) }} />
                <span className="pending-quote-text">{helpers.agentNames(pendingQuotePreview)}</span>
              </div>
            ) : null}
            {images.length > 0 ? (
              <div className="pending-media" data-media-urls={JSON.stringify(fullUrls)}>
                {shown.map((m, idx) => {
                  const thumb = helpers.resolveMediaUrl(m.thumbUrl || m.url || "");
                  return (
                    <button key={idx} className="pending-media-tile" type="button" data-media-idx={idx} aria-label={m.name || t("Image")}>
                      <img src={thumb} alt={m.name || t("Image")} loading="lazy" />
                    </button>
                  );
                })}
                {extra > 0 ? <span className="pending-media-more">+{extra}</span> : null}
              </div>
            ) : null}
            {fileChips.length > 0 ? (
              <div className="pending-files">
                {fileChips.map((name, idx) => (
                  <span key={`${name}:${idx}`} className="pending-file-chip">
                    <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: helpers.sym("attach_file", 13) }} />
                    <span>{name}</span>
                  </span>
                ))}
              </div>
            ) : null}
            {pendingBody ? (
              <div className="pending-text" dangerouslySetInnerHTML={{ __html: helpers.userTextHtml(pendingBody) }} />
            ) : null}
          </div>
        </div>
        {kind === "failed" ? (
          <>
            {newer && <span className="draft-meta" role="status">{t("New replies arrived after this message.")}</span>}
            <div className="pending-failed-bar">
              <span className="pending-failed-label">
                <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: helpers.sym("error", 14) }} />
                <span>{t("Not sent")}</span>
              </span>
              {helpers.edit && <button type="button" className="pending-edit" onClick={() => act("edit")}>{t("Edit")}</button>}
              <div className="pending-failed-actions">
                <span data-reserve={newer ? t("Send anyway") : t("Retry")}>
                  <button className="pending-retry" type="button" data-retry={newer && armed !== "retry" ? undefined : item.id}
                    onClick={() => act("retry")}>{armed === "retry" ? t("Send anyway") : t("Retry")}</button>
                </span>
                <span data-reserve={t("Delete")}>
                  <button className={armed === "discard" ? "pending-discard armed" : "pending-discard"} type="button"
                    data-discard={item.id} data-armed={armed === "discard" ? "1" : undefined}
                    aria-label={armed === "discard" ? t("Confirm delete") : t("Delete")} onClick={() => act("discard")}>
                    {armed === "discard" ? t("Delete") : <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: helpers.sym("close", 15) }} />}
                  </button>
                </span>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

function PendingList({ entries, helpers, scrollToEnd }: { entries: PendingCardEntry[]; helpers: PendingTrayHelpers; scrollToEnd: boolean }) {
  const listRef = useRef<HTMLDivElement>(null);
  const [confirmation, confirm] = useState<Confirmation>();
  // A React key can survive a local-to-server ID change. Only confirm the
  // exact entry the reader acted on, and only one action across the tray.
  const armed = (entry: PendingCardEntry) => confirmation?.entry === entry ? confirmation.action : undefined;
  function act(entry: PendingCardEntry, action: PendingAction) {
    const { item } = entry;
    if (action === "edit") {
      confirm(undefined);
      return helpers.edit?.(item.id);
    }
    if (armed(entry) !== action && (action === "discard" || overtaken(item, helpers))) {
      confirm({ entry, action });
      if (action === "discard") helpers.postToSwift({ action: "haptic", style: "warning" });
      return;
    }
    confirm(undefined);
    if (action === "discard") helpers.postToSwift({ action: "haptic", style: "interrupt" });
    helpers.postToSwift({ action, itemId: item.id });
  }

  useEffect(() => {
    if (!confirmation) return;
    const cancel = () => confirm(undefined);
    const timer = setTimeout(cancel, confirmation.action === "discard" ? 3000 : 4000);
    window.addEventListener("chatHidden", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("chatHidden", cancel);
      document.removeEventListener("visibilitychange", cancel);
    };
  }, [confirmation]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const prevTop = el.scrollTop;
    el.classList.remove("scrollable");
    if (el.scrollHeight > el.clientHeight + 1) {
      el.classList.add("scrollable");
      el.scrollTop = scrollToEnd ? el.scrollHeight : prevTop;
    }
  }, [entries, scrollToEnd]);

  return (
    <div className="pending-list" ref={listRef} onKeyDown={event => {
      if (event.key === "Escape" && confirmation && entries.includes(confirmation.entry)) {
        event.stopPropagation();
        confirm(undefined);
      }
    }}>
      {entries.map((entry) => (
        <PendingCard key={entry.key} entry={entry} helpers={helpers} armed={armed(entry)} act={action => act(entry, action)} />
      ))}
    </div>
  );
}

export class PendingTrayController {
  private reactRoot: Root | null = null;
  private stableKeyById = new Map<string, string>();
  private keySeq = 0;
  private lastSig = "";
  private exitGhost: HTMLElement | null = null;
  public count = 0;

  constructor(private readonly trayEl: HTMLElement | null) {}

  private clearExitGhost(): void {
    if (this.exitGhost) {
      this.exitGhost.remove();
      this.exitGhost = null;
    }
  }

  private spawnExitGhost(trayEl: HTMLElement): void {
    this.clearExitGhost();
    const rect = trayEl.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const ghost = trayEl.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("id");
    ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    ghost.setAttribute("aria-hidden", "true");
    ghost.dataset.motionGhost = "1";
    ghost.inert = true;
    ghost.style.position = "fixed";
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.margin = "0";
    ghost.style.pointerEvents = "none";
    ghost.style.zIndex = "30";
    document.body.appendChild(ghost);
    this.exitGhost = ghost;
    const dur = motionMs(160);
    const anim = ghost.animate(
      [
        { opacity: 1, translate: "0 0", scale: "1" },
        { opacity: 0, translate: "0 6px", scale: "0.96" },
      ],
      { duration: dur, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" },
    );
    window.SwarmMotion?.syncStart(anim);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (this.exitGhost === ghost) this.exitGhost = null;
      ghost.remove();
    };
    anim.addEventListener("finish", cleanup, { once: true });
    anim.addEventListener("cancel", cleanup, { once: true });
    window.setTimeout(cleanup, dur + 90);
  }

  syncScrollable() {
    if (!this.trayEl || this.trayEl.hidden) return;
    const listEl = this.trayEl.querySelector<HTMLElement>(".pending-list");
    if (!listEl) return;
    const prevTop = listEl.scrollTop;
    listEl.classList.remove("scrollable");
    if (listEl.scrollHeight > listEl.clientHeight + 1) {
      listEl.classList.add("scrollable");
      if (prevTop > 0) listEl.scrollTop = prevTop;
    }
  }

  clear(animate = false, reduceMotion = false): boolean {
    const wasVisible = Boolean(this.trayEl && !this.trayEl.hidden);
    const hadItems = this.stableKeyById.size > 0 || this.count > 0;
    if (!wasVisible && !hadItems) return false;
    this.stableKeyById.clear();
    this.count = 0;
    this.lastSig = "";
    if (this.trayEl) {
      if (animate && !reduceMotion && !document.hidden && wasVisible) {
        // Spawn a fixed-position non-interactive exit ghost before unmounting React so the final
        // card eases out without shifting `.composer-dock` or delaying `trayEl.hidden = true`.
        this.spawnExitGhost(this.trayEl);
      } else {
        this.clearExitGhost();
      }
      this.trayEl.hidden = true;
    }
    if (this.reactRoot) {
      flushSync(() => this.reactRoot!.render(null));
    }
    return true;
  }

  render(items: ChatItem[], animate: boolean, helpers: PendingTrayHelpers, reduceMotion: boolean): boolean {
    if (!this.trayEl) return false;
    if (!items.length) return this.clear(animate, reduceMotion);

    const sig = `${helpers.latestReply}|${!!helpers.edit}|${helpers.membersKey}|` + items.map((it) => {
      const k = pendingKind(it);
      return `${it.id}|${it.ts}|${k}|${it.text || ""}|${JSON.stringify(it.media || [])}|${JSON.stringify(it.attachments || [])}`;
    }).join("\u0001");
    const wasHidden = this.trayEl.hidden;
    if (!wasHidden && sig === this.lastSig) return false;
    this.lastSig = sig;

    const nextIds = new Set(items.map((it) => it.id));
    // Reuse React keys across local->server id swaps so pending cards do not re-animate.
    const orphanByContent = new Map<string, string>();
    for (const [id, sk] of this.stableKeyById.entries()) {
      if (nextIds.has(id)) continue;
      const contentKey = sk.split("\u0002")[1] || "";
      if (contentKey && !orphanByContent.has(contentKey)) orphanByContent.set(contentKey, sk);
    }

    const nextMap = new Map<string, string>();
    const entries: PendingCardEntry[] = [];
    let addedAny = false;
    const allowEnter = animate && !reduceMotion && !document.hidden;

    for (const item of items) {
      const ck = pendingContentKey(item);
      let sk = this.stableKeyById.get(item.id);
      let isNew = false;
      if (!sk && orphanByContent.has(ck)) {
        sk = orphanByContent.get(ck)!;
        orphanByContent.delete(ck);
      }
      if (!sk) {
        sk = `${++this.keySeq}\u0002${ck}`;
        isNew = true;
        addedAny = true;
      }
      nextMap.set(item.id, sk);
      entries.push({ key: sk, item, animateIn: isNew && allowEnter });
    }
    const prevList = !wasHidden ? this.trayEl.querySelector<HTMLElement>(".pending-list") : null;
    const beforeRect = prevList && allowEnter ? prevList.getBoundingClientRect() : null;
    const beforeRadius = prevList && beforeRect ? getComputedStyle(prevList).borderRadius : "";
    const beforeCards = new Map<string, { state: string; rect: DOMRect; radius: string }>();
    if (prevList && allowEnter) {
      for (const card of prevList.querySelectorAll<HTMLElement>(".pending-card[data-pending-id]")) {
        const id = card.dataset.pendingId || "";
        if (!id) continue;
        beforeCards.set(id, {
          state: card.dataset.pendingState || "",
          rect: card.getBoundingClientRect(),
          radius: getComputedStyle(card).borderRadius,
        });
      }
    }

    this.stableKeyById = nextMap;
    this.count = items.length;
    this.clearExitGhost();
    this.trayEl.hidden = false;

    if (!this.reactRoot) this.reactRoot = createRoot(this.trayEl);
    flushSync(() => {
      this.reactRoot!.render(<PendingList entries={entries} helpers={helpers} scrollToEnd={addedAny} />);
    });
    if (allowEnter) {
      const nextList = this.trayEl.querySelector<HTMLElement>(".pending-list");
      if (nextList) {
        if (beforeRect && beforeRect.height > 0) {
          window.SwarmMotion?.morphFrom(nextList, beforeRect, beforeRadius, { duration: motionMs(240), morphWidth: false });
        } else if (wasHidden) {
          window.SwarmMotion?.reveal(nextList, 0, { duration: motionMs(240), fade: false });
        }
        for (const card of nextList.querySelectorAll<HTMLElement>(".pending-card[data-pending-id]")) {
          const id = card.dataset.pendingId || "";
          const prev = beforeCards.get(id);
          const nextState = card.dataset.pendingState || "";
          if (prev && prev.state !== nextState) {
            window.SwarmMotion?.morphFrom(card, prev.rect, prev.radius, { duration: motionMs(240), morphWidth: false });
            const bar = card.querySelector<HTMLElement>(".pending-failed-bar");
            if (bar) {
              bar.classList.add("morph-in");
              for (const anim of bar.getAnimations()) window.SwarmMotion?.syncStart(anim);
            }
          }
        }
      }
    }
    return true;
  }
}
