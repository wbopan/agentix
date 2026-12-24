// React 19 component for the composer dock's pending message tray (`#pending-tray`).
import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { pendingContentKey, pendingKind, splitLeadingQuote } from "./format";
import { motionMs } from "./motion";
import type { ChatItem, MediaAttachment } from "./types";

export interface PendingTrayHelpers {
  sym: (name: string, size?: number) => string;
  resolveMediaUrl: (url: string) => string;
  userTextHtml: (text: string) => string;
}

interface PendingCardEntry {
  key: string;
  item: ChatItem;
  animateIn: boolean;
}

function PendingCard({ entry, helpers }: { entry: PendingCardEntry; helpers: PendingTrayHelpers }) {
  const { item, animateIn } = entry;
  const kind = pendingKind(item);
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
  const parsed = item.text ? splitLeadingQuote(item.text) : { quote: "", body: "" };

  const shown = images.slice(0, 4);
  const extra = images.length - shown.length;
  const fullUrls = images.map((m) => helpers.resolveMediaUrl(m.url || m.thumbUrl || ""));

  return (
    <div ref={ref} className={`pending-card glass is-${kind}`} data-pending-id={item.id} data-pending-state={kind}>
      <div className="pending-surface">
        <div className="pending-main">
          {kind === "queued" ? <span className="pending-badge">Queued</span> : null}
          <div className="pending-content">
            {parsed.quote ? (
              <div className="pending-quote">
                <span className="pending-quote-bar" />
                <span className="pending-quote-icon" dangerouslySetInnerHTML={{ __html: helpers.sym("reply", 12) }} />
                <span className="pending-quote-text">{parsed.quote}</span>
              </div>
            ) : null}
            {images.length > 0 ? (
              <div className="pending-media" data-media-urls={JSON.stringify(fullUrls)}>
                {shown.map((m, idx) => {
                  const thumb = helpers.resolveMediaUrl(m.thumbUrl || m.url || "");
                  return (
                    <button key={idx} className="pending-media-tile" type="button" data-media-idx={idx} aria-label={m.name || "Image"}>
                      <img src={thumb} alt={m.name || "Image"} loading="lazy" />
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
            {parsed.body ? (
              <div className="pending-text" dangerouslySetInnerHTML={{ __html: helpers.userTextHtml(parsed.body) }} />
            ) : null}
          </div>
        </div>
        {kind === "failed" ? (
          <div className="pending-failed-bar">
            <span className="pending-failed-label">
              <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: helpers.sym("error", 14) }} />
              <span>Not sent</span>
            </span>
            <div className="pending-failed-actions">
              <button className="pending-retry" type="button" data-retry={item.id}>Retry</button>
              <button className="pending-discard" type="button" data-discard={item.id} aria-label="Delete"
                dangerouslySetInnerHTML={{ __html: helpers.sym("close", 15) }} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function PendingList({ entries, helpers, scrollToEnd }: { entries: PendingCardEntry[]; helpers: PendingTrayHelpers; scrollToEnd: boolean }) {
  const listRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const prevTop = el.scrollTop;
    el.classList.remove("scrollable");
    if (el.scrollHeight > el.clientHeight + 1) {
      el.classList.add("scrollable");
      el.scrollTop = scrollToEnd ? el.scrollHeight : prevTop;
    }
  });

  return (
    <div className="pending-list" ref={listRef}>
      {entries.map((entry) => (
        <PendingCard key={entry.key} entry={entry} helpers={helpers} />
      ))}
    </div>
  );
}

export class PendingTrayController {
  private reactRoot: Root | null = null;
  private stableKeyById = new Map<string, string>();
  private keySeq = 0;
  private lastSig = "";
  public count = 0;

  constructor(private readonly trayEl: HTMLElement | null) {}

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

  clear(): boolean {
    const wasVisible = Boolean(this.trayEl && !this.trayEl.hidden);
    const hadItems = this.stableKeyById.size > 0 || this.count > 0;
    if (!wasVisible && !hadItems) return false;
    this.stableKeyById.clear();
    this.count = 0;
    this.lastSig = "";
    if (this.reactRoot) {
      flushSync(() => this.reactRoot!.render(null));
    }
    if (this.trayEl) this.trayEl.hidden = true;
    return true;
  }

  render(items: ChatItem[], animate: boolean, helpers: PendingTrayHelpers, reduceMotion: boolean): boolean {
    if (!this.trayEl) return false;
    if (!items.length) return this.clear();

    const sig = items.map((it) => {
      const k = pendingKind(it);
      return `${it.id}|${k}|${it.text || ""}|${JSON.stringify(it.media || [])}|${JSON.stringify(it.attachments || [])}`;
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

    this.stableKeyById = nextMap;
    this.count = items.length;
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
      }
    }
    return true;
  }
}
