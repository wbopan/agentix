// Live React 19 components for all transcript blocks (user, agent, event, source, inbox, board,
// failure, note, checklist, asked, card, outputs, quick-replies, artifact) plus user-bubble clamping.
import type { CSSProperties, ReactNode } from "react";
import {
  BOARD_DIR_GLYPH, cachedImgDims, firstLine, QUOTE_CHEVRON_SVG, resolveMediaUrl,
  singleMediaBox, sym, type AgentHelpers,
} from "./agents";
import { splitAnnotationSegments, splitLeadingAnnotations, type AnnotationSegment, type DraftAnnotation } from "./annotations";
import { DecisionStack } from "./DecisionStack";
import { AnsweredCard, ArtifactCard, AttachedOutputs, InteractiveCard, QuickReplies, type CardRenderCtx } from "./Cards";
import { WidgetBlock, type WidgetRenderCtx } from "./WidgetCard";
import {
  boardBody, boardWho, failureLabel, formatClock, formatHoverTimestamp, formatNote, L as LBase, MONTHS_EN,
  splitLeadingQuote, timeSepLabel,
} from "./format";
import { statusGlyph } from "./phases";
import type { AppState, BoardPost, ChatBlock, ChatItem, RenderCtx, ToolStep } from "./types";

export const HOVER_COPY_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
export const HOVER_CHECK_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
export const HOVER_REPLY_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>`;
export const HOVER_MORE_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="6" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18" cy="12" r="1.8"/></svg>`;

const USER_TAIL_SVG = `<svg viewBox="0 0 24 16" fill="currentColor" aria-hidden="true"><path d="M2 6 L16 4.1 C13.8 6.0 13.4 8.9 14.2 11.6 C14.8 13.3 15.7 14.2 15.5 14.7 C15.3 15.2 14.6 15.2 13.7 14.7 C10.2 13.1 6.5 10.3 2.6 8.5 Z"/></svg>`;
const AGENTIX_MARK = `<svg class="turn-source-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 10.4L18.2 5.5c.8-.3 1.5.5 1.2 1.3L13.9 19.6c-.3.8-1.4.9-1.8.1L9.4 15c-.1-.2-.3-.4-.5-.5L4.4 12.2c-.8-.4-.7-1.5.2-1.8z"/></svg>`;

const CHAT_EVENT_ICONS: Record<string, string> = {
  compacted: `<svg class="ev-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.2v3.6M5.8 4L8 6.1 10.2 4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 8h10" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" opacity=".55"/><path d="M8 13.8v-3.6M5.8 12L8 9.9 10.2 12" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  recycled: `<svg class="ev-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M12.6 6.2A5 5 0 0 0 3.7 5.1M3.4 9.8a5 5 0 0 0 8.9 1.1" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/><path d="M12.9 3.6v2.7h-2.7M3.1 12.4V9.7h2.7" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  moved: `<svg class="ev-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 5.5h9.5M10 3l2.5 2.5L10 8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 10.5H3.5M6 8l-2.5 2.5L6 13" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  card_action: `<svg class="ev-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.35" opacity=".72"/><path d="M5.5 8.1l1.7 1.7 3.4-3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};
const BOUNDARY_EVENTS = new Set(["compacted", "recycled", "moved"]);
const CHECK_GLYPHS: Record<string, string> = {
  pending: "pending",
  in_progress: "working",
  done: "completed",
  skipped: "cancelled",
  failed: "failed",
};
const BOARD_PANEL_ROWS = 5;

export interface BlockRenderEnv {
  appState: AppState;
  agents: AgentHelpers;
  openFolds: Set<string>;
  openQuoteFolds: Set<string>;
  boardMessages: Map<string, BoardPost>;
  cardCtx: () => CardRenderCtx;
  widgetCtx: () => WidgetRenderCtx;
}

function UserBlock({ item, since, id, env }: { item: ChatItem; since: number | null; id: string; env: BlockRenderEnv }) {
  const { appState, agents, openFolds, openQuoteFolds } = env;
  const media = Array.isArray(item.media) ? item.media : [];
  const allImages = media.filter((m) => (m.mime || "").toLowerCase().startsWith("image/") || m.isImage);
  const nonImgMedia = media.filter((m) => !allImages.includes(m));
  const mediaNames = new Set(media.map((m) => m.name));
  const extraFiles = (Array.isArray(item.attachments) ? item.attachments : []).filter((n) => !mediaNames.has(n));
  const fileChips = [...nonImgMedia.map((m) => m.name || ""), ...extraFiles].filter(Boolean);

  const citedText = typeof item.cite === "string" ? item.cite.trim() : "";
  const relayNote = citedText ? String(item.text || "").trim() : "";
  let citedSegments: AnnotationSegment[] = [];
  let sentAnnotations: DraftAnnotation[] = [];
  let annGeneralBody = "";
  let hasDetachedQuote = false;
  let quoteFoldKey = "";
  let quoteIsOpen = false;
  let quoteHtml = "";
  let textHtml = "";
  let hasBubbleBody = false;

  if (citedText) {
    const segs = splitAnnotationSegments(citedText);
    if (segs.some((s) => s.kind === "annotations")) {
      citedSegments = segs;
      for (const seg of segs) {
        if (seg.kind === "annotations") sentAnnotations.push(...seg.annotations);
      }
    } else {
      hasBubbleBody = true;
      const parsed = splitLeadingQuote(citedText);
      if (parsed.quote && parsed.body.trim()) {
        hasDetachedQuote = true;
        quoteFoldKey = `${id || "u"}:lead`;
        quoteIsOpen = openQuoteFolds.has(quoteFoldKey);
        quoteHtml = agents.renderUserSegment(parsed.quote, false, false);
        textHtml = `<div class="user-cited">${agents.userTextHtml(parsed.body, false, id ? `${id}:cite` : "")}</div>` +
          (relayNote ? `<div class="user-relay-note">${agents.userTextHtml(relayNote, true, id ? `${id}:note` : "")}</div>` : "");
      } else {
        textHtml = `<div class="user-cited">${agents.userTextHtml(citedText, false, id ? `${id}:cite` : "")}</div>` +
          (relayNote ? `<div class="user-relay-note">${agents.userTextHtml(relayNote, true, id ? `${id}:note` : "")}</div>` : "");
      }
    }
  } else if (item.text) {
    const annParsed = splitLeadingAnnotations(item.text);
    if (annParsed.annotations.length) {
      sentAnnotations = annParsed.annotations;
      annGeneralBody = annParsed.body.trim();
    } else {
      hasBubbleBody = true;
      const parsed = splitLeadingQuote(item.text);
      if (parsed.quote && parsed.body.trim()) {
        hasDetachedQuote = true;
        quoteFoldKey = `${id || "u"}:lead`;
        quoteIsOpen = openQuoteFolds.has(quoteFoldKey);
        quoteHtml = agents.renderUserSegment(parsed.quote, false, false);
        textHtml = agents.userTextHtml(parsed.body, false, id);
      } else {
        textHtml = agents.userTextHtml(item.text, false, id);
      }
    }
  }

  // Link region annotations by attachmentName to their uploaded spotlight image,
  // avoiding duplicate tiles in the standalone photo grid while keeping lightbox click-to-preview.
  // When an engine persists ACP image blocks under synthetic names (`image-1.jpg`), fall back to
  // matching remaining region annotations against the tail of unclaimed synthetic images (matching
  // `submit()`, which appends region crops after regular composer attachments).
  const annImageMap = new Map<string, { thumb: string; full: string }>();
  const claimedImages = new Set<number>();
  if (sentAnnotations.length && allImages.length) {
    const unmatched: DraftAnnotation[] = [];
    for (const ann of sentAnnotations) {
      if (!ann.attachmentName) continue;
      const idx = allImages.findIndex((m, i) => !claimedImages.has(i) && m.name === ann.attachmentName);
      if (idx >= 0) {
        claimedImages.add(idx);
        const m = allImages[idx];
        annImageMap.set(ann.id, {
          thumb: resolveMediaUrl(m.thumbUrl || m.url),
          full: resolveMediaUrl(m.url || m.thumbUrl),
        });
      } else {
        unmatched.push(ann);
      }
    }
    if (unmatched.length) {
      const syntheticIndices: number[] = [];
      allImages.forEach((m, i) => {
        if (!claimedImages.has(i) && /^(?:image|img)-\d+\.[a-z0-9]+$/i.test(m.name || "")) {
          syntheticIndices.push(i);
        }
      });
      if (syntheticIndices.length) {
        const count = Math.min(unmatched.length, syntheticIndices.length);
        const tailImgs = syntheticIndices.slice(-count);
        const tailAnns = unmatched.slice(-count);
        for (let j = 0; j < count; j++) {
          const imgIdx = tailImgs[j];
          claimedImages.add(imgIdx);
          const m = allImages[imgIdx];
          annImageMap.set(tailAnns[j].id, {
            thumb: resolveMediaUrl(m.thumbUrl || m.url),
            full: resolveMediaUrl(m.url || m.thumbUrl),
          });
        }
      }
    }
  }
  const images = allImages.filter((_, i) => !claimedImages.has(i));

  const sep = timeSepLabel(item.ts, since, appState.lang);
  const clock = formatClock(item.ts);
  const hoverTs = formatHoverTimestamp(item.ts, appState.lang);
  let headerWhoHtml = "";
  if (citedText && item.sender) {
    const ref = agents.agentRef(boardWho(item.sender));
    headerWhoHtml = ref ? agents.agentChipHtml(ref) : "";
  }
  const hasHeader = Boolean(citedText && item.sender && (headerWhoHtml || clock));
  const cls = `block-user${id && openFolds.has(id) ? " open" : ""}${sep || hasHeader ? " with-time" : ""}${hasDetachedQuote || sentAnnotations.length ? " has-quote" : ""}`;
  const fullUrls = images.map((m) => resolveMediaUrl(m.url || m.thumbUrl));

  interface ReplyGroup {
    key: string;
    annotation?: DraftAnnotation;
    regionImage?: { thumb: string; full: string };
    bodyText?: string;
    relayNote?: string;
  }
  const replyGroups: ReplyGroup[] = [];
  if (citedSegments.length) {
    let lastAnnStart = -1;
    for (let sIdx = 0; sIdx < citedSegments.length; sIdx += 1) {
      const seg = citedSegments[sIdx];
      if (seg.kind === "annotations") {
        lastAnnStart = replyGroups.length;
        for (const ann of seg.annotations) {
          const noteText = ann.note.trim();
          replyGroups.push({
            key: `${id || "u"}:ann:${ann.id}`,
            annotation: ann,
            regionImage: annImageMap.get(ann.id),
            bodyText: noteText || undefined,
          });
        }
        continue;
      }
      const textSeg = seg.text.trim();
      if (!textSeg) continue;
      const parsedQuote = splitLeadingQuote(textSeg);
      const hasLeadQuote = Boolean(parsedQuote.quote && parsedQuote.body.trim());
      if (lastAnnStart >= 0 && !hasLeadQuote) {
        const batchLen = replyGroups.length - lastAnnStart;
        const lastGroup = replyGroups[replyGroups.length - 1];
        if (batchLen === 1 && !lastGroup.bodyText) {
          lastGroup.bodyText = textSeg;
          lastAnnStart = -1;
          continue;
        }
        if (
          batchLen > 1 &&
          !lastGroup.bodyText &&
          replyGroups.slice(lastAnnStart, -1).some((g) => Boolean(g.bodyText))
        ) {
          lastGroup.bodyText = textSeg;
          lastAnnStart = -1;
          continue;
        }
      }
      lastAnnStart = -1;
      if (hasLeadQuote) {
        replyGroups.push({
          key: `${id || "u"}:seg:${sIdx}`,
          annotation: {
            id: `lead-${sIdx}`,
            kind: "text",
            source: { kind: "chat", label: "Chat" },
            excerpt: parsedQuote.quote,
            note: "",
          },
          bodyText: parsedQuote.body.trim(),
        });
      } else {
        replyGroups.push({
          key: `${id || "u"}:seg:${sIdx}`,
          bodyText: textSeg,
        });
      }
    }
    if (relayNote && replyGroups.length) {
      replyGroups[replyGroups.length - 1].relayNote = relayNote;
    }
  } else if (sentAnnotations.length) {
    for (const ann of sentAnnotations) {
      const noteText = ann.note.trim();
      replyGroups.push({
        key: `${id || "u"}:ann:${ann.id}`,
        annotation: ann,
        regionImage: annImageMap.get(ann.id),
        bodyText: noteText || undefined,
      });
    }
    if (annGeneralBody) {
      if (replyGroups.length === 1 && !replyGroups[0].bodyText) {
        replyGroups[0].bodyText = annGeneralBody;
      } else if (
        replyGroups.length > 1 &&
        !replyGroups[replyGroups.length - 1].bodyText &&
        replyGroups.slice(0, -1).some((g) => Boolean(g.bodyText))
      ) {
        replyGroups[replyGroups.length - 1].bodyText = annGeneralBody;
      } else {
        replyGroups.push({
          key: `${id || "u"}:body`,
          bodyText: annGeneralBody,
        });
      }
    }
  }

  return (
    <>
      {sep ? <div className="time-sep">{sep}</div> : null}
      <div className={cls} data-message-ref={item.messageId ?? item.message_id}>
        {hasHeader ? (
          <div className="user-from">
            {headerWhoHtml ? <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: headerWhoHtml }} /> : null}
            {clock ? <span className="turn-source-time">{clock}</span> : null}
          </div>
        ) : null}
        {images.length ? (
          <div className={`user-media-grid ${images.length === 1 ? "count-1" : images.length === 2 ? "count-2" : "count-many"}`}
            data-media-urls={JSON.stringify(fullUrls)}>
            {images.map((m, idx) => {
              const thumb = resolveMediaUrl(m.thumbUrl || m.url);
              const dims = Number(m.w) > 0 && Number(m.h) > 0 ? m : cachedImgDims(thumb);
              const box = images.length === 1 && dims ? singleMediaBox(dims) : null;
              const style: CSSProperties | undefined = box ? { width: `${box.w}px`, height: `${box.h}px` } : undefined;
              return (
                <button key={idx} className={`user-media-tile${box ? " sized" : ""}`} type="button"
                  data-media-idx={idx} aria-label={m.name || "Image"} style={style}>
                  <img src={thumb} alt={m.name || "Image"} loading="lazy" />
                </button>
              );
            })}
          </div>
        ) : null}
        {fileChips.length ? (
          <div className="user-files">
            {fileChips.map((name, idx) => (
              <span key={idx} className="user-file-chip">
                <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: sym("attach_file", 15) }} />
                <span>{name}</span>
              </span>
            ))}
          </div>
        ) : null}
        {replyGroups.length ? (
          <div className="user-reply-pairs">
            {replyGroups.map((group, gIdx) => {
              const ann = group.annotation;
              const bubbleKey = id ? `${id}:g${gIdx}` : "";
              const bubbleOpen = Boolean(bubbleKey && openFolds.has(bubbleKey));
              const foldKey = ann ? group.key : "";
              const isOpen = foldKey ? openQuoteFolds.has(foldKey) : false;
              const showSource = Boolean(ann && ann.source.kind !== "chat" && ann.source.label);
              const sourceText = ann
                ? (ann.source.kind === "pdf" && ann.source.page && !ann.source.label.includes("p.")
                  ? `${ann.source.label} p.${ann.source.page}`
                  : ann.source.label)
                : "";
              const hasTextQuote = Boolean(ann && ann.kind === "text" && ann.excerpt);
              const annQuoteHtml = hasTextQuote && ann ? agents.renderUserSegment(ann.excerpt, false, false) : "";
              const bodyPart = group.bodyText
                ? (citedText
                  ? `<div class="user-cited">${agents.userTextHtml(group.bodyText, false, bubbleKey)}</div>`
                  : agents.userTextHtml(group.bodyText, false, bubbleKey))
                : "";
              const relayPart = group.relayNote
                ? `<div class="user-relay-note">${agents.userTextHtml(group.relayNote, true, id ? `${id}:note` : "")}</div>`
                : "";
              const bubbleHtml = bodyPart + relayPart;
              return (
                <div key={group.key} className={ann ? "user-reply-pair" : "user-reply-trailing"}>
                  {ann && ann.kind === "region" ? (
                    <div className="user-quote-media-wrap">
                      {group.regionImage ? (
                        <button
                          type="button"
                          className="user-quote-media"
                          data-ann-img={group.regionImage.full}
                          aria-label={`Preview ${sourceText || "Region"}`}
                        >
                          <img src={group.regionImage.thumb} alt={sourceText || "Region"} loading="lazy" />
                          {sourceText ? <span className="user-quote-media-label">{sourceText}</span> : null}
                        </button>
                      ) : (
                        <div className="user-quote-pill">
                          <span className="user-quote-source">{sourceText || ann.attachmentName || "Region"}</span>
                        </div>
                      )}
                    </div>
                  ) : null}
                  {ann && ann.kind === "text" && (hasTextQuote || showSource) ? (
                    <div className={`user-quote-pill user-quote-fold${isOpen ? " open" : ""}`} data-quote-fold={foldKey}>
                      {showSource ? <span className="user-quote-source">{sourceText}</span> : null}
                      {hasTextQuote ? <span className="user-quote-body" dangerouslySetInnerHTML={{ __html: annQuoteHtml }} /> : null}
                      {hasTextQuote ? (
                        <span className="user-quote-toggle" role="button" tabIndex={0} aria-label="Toggle quote"
                          aria-expanded={isOpen ? "true" : "false"} dangerouslySetInnerHTML={{ __html: QUOTE_CHEVRON_SVG }} />
                      ) : null}
                    </div>
                  ) : null}
                  {bubbleHtml ? (
                    <div className={`user-bubble${bubbleOpen ? " open" : ""}`}>
                      <div className="user-card">
                        <div className={`user-text${citedText ? " has-cite" : ""}`} dangerouslySetInnerHTML={{ __html: bubbleHtml }} />
                        {bubbleKey ? (
                          <button className="user-more" type="button" data-user-more={bubbleKey}>
                            <span className="more">Show More</span>
                            <span className="less">Show Less</span>
                          </button>
                        ) : null}
                      </div>
                      <span className="user-tail" aria-hidden="true" dangerouslySetInnerHTML={{ __html: USER_TAIL_SVG }} />
                      <div className="msg-hover-bar user-hover-bar" role="toolbar" aria-label="Message actions">
                        <div className="msg-hover-pill glass">
                          {!appState.readOnly ? (
                            <button className="msg-hover-btn" type="button" data-hover-action="reply" aria-label="Reply to message" title="Reply to message"
                              dangerouslySetInnerHTML={{ __html: HOVER_REPLY_SVG }} />
                          ) : null}
                          <button className="msg-hover-btn" type="button" data-hover-action="copy" aria-label="Copy" title="Copy"
                            dangerouslySetInnerHTML={{ __html: HOVER_COPY_SVG }} />
                        </div>
                      </div>
                      {hoverTs ? <div className="msg-hover-ts" data-ts-label={hoverTs} data-ts-outside="1" aria-hidden="true" /> : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {hasBubbleBody ? (
          <div className={`user-bubble${id && openFolds.has(id) ? " open" : ""}`}>
            {hasDetachedQuote ? (
              <div className={`user-quote-pill user-quote-fold${quoteIsOpen ? " open" : ""}`} data-quote-fold={quoteFoldKey}>
                <span className="user-quote-body" dangerouslySetInnerHTML={{ __html: quoteHtml }} />
                <span className="user-quote-toggle" role="button" tabIndex={0} aria-label="Toggle quote"
                  aria-expanded={quoteIsOpen ? "true" : "false"} dangerouslySetInnerHTML={{ __html: QUOTE_CHEVRON_SVG }} />
              </div>
            ) : null}
            <div className="user-card">
              <div className={`user-text${citedText ? " has-cite" : ""}`} dangerouslySetInnerHTML={{ __html: textHtml }} />
              {id ? (
                <button className="user-more" type="button" data-user-more={id}>
                  <span className="more">Show More</span>
                  <span className="less">Show Less</span>
                </button>
              ) : null}
            </div>
            <span className="user-tail" aria-hidden="true" dangerouslySetInnerHTML={{ __html: USER_TAIL_SVG }} />
            <div className="msg-hover-bar user-hover-bar" role="toolbar" aria-label="Message actions">
              <div className="msg-hover-pill glass">
                {!appState.readOnly ? (
                  <button className="msg-hover-btn" type="button" data-hover-action="reply" aria-label="Reply to message" title="Reply to message"
                    dangerouslySetInnerHTML={{ __html: HOVER_REPLY_SVG }} />
                ) : null}
                <button className="msg-hover-btn" type="button" data-hover-action="copy" aria-label="Copy" title="Copy"
                  dangerouslySetInnerHTML={{ __html: HOVER_COPY_SVG }} />
              </div>
            </div>
            {hoverTs ? <div className="msg-hover-ts" data-ts-label={hoverTs} data-ts-outside="1" aria-hidden="true" /> : null}
          </div>
        ) : null}
      </div>
    </>
  );
}

function AgentBlock({ block, ctx, env }: { block: ChatBlock; ctx: RenderCtx; env: BlockRenderEnv }) {
  const item = block.item!;
  const day = ctx.afterSource ? "" : timeSepLabel(item.ts, ctx.since, env.appState.lang);
  const hoverTs = formatHoverTimestamp(item.ts, env.appState.lang);
  const html = window.SwarmMarkdown.renderBubble(item.text || "");
  return (
    <>
      {day ? <div className="time-sep">{day}</div> : null}
      <div className="agent-bubble" data-bubble-count={block.bubbleCount || 1}>
        <div className="agent-body md" dangerouslySetInnerHTML={{ __html: html }} />
        {html && hoverTs ? <div className="msg-hover-ts" data-ts-label={hoverTs} aria-hidden="true" /> : null}
        {html ? (
          <div className="msg-hover-bar" role="toolbar" aria-label="Message actions">
            <div className="msg-hover-pill glass">
              {!env.appState.readOnly ? (
                <button className="msg-hover-btn" type="button" data-hover-action="reply" aria-label="Reply to message" title="Reply to message"
                  dangerouslySetInnerHTML={{ __html: HOVER_REPLY_SVG }} />
              ) : null}
              <button className="msg-hover-btn" type="button" data-hover-action="copy" aria-label="Copy" title="Copy"
                dangerouslySetInnerHTML={{ __html: HOVER_COPY_SVG }} />
              <button className="msg-hover-btn" type="button" data-hover-action="more" aria-label="More" title="More"
                dangerouslySetInnerHTML={{ __html: HOVER_MORE_SVG }} />
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}

function EventBlock({ block, ctx, env }: { block: ChatBlock; ctx: RenderCtx; env: BlockRenderEnv }) {
  const lang = env.appState.lang;
  const isZh = lang === "zh";
  const L = (en: string, zh: string) => LBase(lang, en, zh);
  const ev = String(block.event || "notice");
  const safeEv = /^[a-z0-9_-]+$/i.test(ev) ? ev : "notice";
  const meta = (block.meta && typeof block.meta === "object") ? block.meta : null;
  const raw = String(block.text || (block.item && block.item.text) || "").trim();

  let label = raw;
  if (ev === "compacted") {
    label = (!raw || raw === "Context compacted" || raw === "上下文已压缩") ? L("Context compacted", "上下文已压缩") : raw;
  } else if (ev === "recycled") {
    label = (!raw || raw === "Context recycled" || raw === "上下文已回收") ? L("Context recycled", "上下文已回收") : raw;
  } else if (ev === "moved") {
    const target = meta && (meta.to_model || meta.to_engine);
    if (!raw || /^Moved from /i.test(raw) || /^Switched to /i.test(raw) || raw === "Switched session engine" || /^已切换/.test(raw)) {
      label = target ? L(`Switched to ${String(target)}`, `已切换至 ${String(target)}`) : L("Switched session engine", "已切换会话引擎");
    }
  } else if (ev === "card_action") {
    label = meta && meta.label ? L(`Selected "${String(meta.label)}"`, `已选择「${String(meta.label)}」`) : (raw || L("Option selected", "已选择卡片选项"));
  }

  const sep = block.item ? timeSepLabel(block.item.ts, ctx.since, lang) : "";
  if (!label) return sep ? <div className="time-sep">{sep}</div> : null;

  const tipParts: string[] = [];
  const trigger = (ev === "compacted" || ev === "recycled") &&
    (meta?.trigger === "manual" || meta?.trigger === "auto") ? meta.trigger : null;
  if (ev === "compacted" && meta && trigger) {
    tipParts.push(meta.trigger === "manual" ? L("Manual compact", "手动压缩") : L("Auto compact", "自动压缩"));
  } else if (ev === "recycled" && meta && trigger) {
    tipParts.push(meta.trigger === "manual" ? L("Manual recycle", "手动回收") : L("Auto recycle", "自动回收"));
  }
  const ts = block.item && block.item.ts;
  if (typeof ts === "number" && ts > 0) {
    const d = new Date(ts * 1000);
    const clock = formatClock(ts);
    tipParts.push(isZh ? `${d.getMonth() + 1}月${d.getDate()}日 ${clock}` : `${MONTHS_EN[d.getMonth()]} ${d.getDate()} ${clock}`);
  }
  const tip = tipParts.join(isZh ? "，" : ", ") || undefined;
  const icon = CHAT_EVENT_ICONS[safeEv] || "";
  const isBoundary = BOUNDARY_EVENTS.has(safeEv);
  const core = (
    <span className="ev-core">
      {icon ? <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: icon }} /> : null}
      <span className="ev-label">{label}</span>
      {trigger && <span className="ev-trigger">{trigger === "manual" ? L("Manual", "手动") : L("Auto", "自动")}</span>}
    </span>
  );

  return (
    <>
      {sep ? <div className="time-sep">{sep}</div> : null}
      <div className={`chat-event ev-${safeEv}${isBoundary ? " is-boundary" : ""}`} data-event-kind={safeEv} title={tip}>
        {isBoundary ? <span className="ev-rule" aria-hidden="true" /> : null}
        {isBoundary ? <button type="button" className="boundary-details" data-inspect-steps={block.item?.id}>{core}</button> : core}
        {isBoundary ? <span className="ev-rule" aria-hidden="true" /> : null}
      </div>
    </>
  );
}

function SourceBlock({ block, since, env }: { block: ChatBlock; since: number | null; env: BlockRenderEnv }) {
  const { appState, agents } = env;
  const day = timeSepLabel(block.item?.ts, since, appState.lang);
  const clock = formatClock(block.item?.ts);

  if (Array.isArray(block.refs) && block.refs.length) {
    const seenRef = new Set<string>();
    const chips: string[] = [];
    for (const rawId of block.refs.slice(0, 3)) {
      const who = boardWho(rawId);
      if (!who || seenRef.has(who)) continue;
      seenRef.add(who);
      const ref = agents.agentRef(who);
      if (!ref || !ref.known) continue;
      chips.push(`<span class="turn-source-who">${agents.agentChipHtml(ref, null, "", "quiet")}</span>`);
    }
    if (!chips.length) return day ? <div className="time-sep">{day}</div> : null;
    return (
      <>
        {day ? <div className="time-sep">{day}</div> : null}
        <div className="turn-source">
          <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: chips.join("") }} />
          {clock ? <span className="turn-source-time">{clock}</span> : null}
        </div>
      </>
    );
  }

  const seen = new Set<string>();
  const parts: string[] = [];
  for (const it of block.items || []) {
    const glyph = it.kind === "wake" ? (it.source === "task" ? "terminal" : "alarm") : it.source === "wake" ? "alarm"
      : it.sender === "agentix" ? "system" : "";
    const who = boardWho(it.sender || "");
    const id = glyph ? `g:${glyph}` : `a:${who}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (glyph === "system") {
      parts.push(`<span class="turn-source-glyph">${AGENTIX_MARK}</span><span class="turn-source-system">System</span>`);
    } else if (glyph) {
      parts.push(`<span class="turn-source-glyph">${sym(glyph, 15)}</span>`);
    } else {
      const ref = agents.agentRef(who);
      if (!ref || (!ref.known && !it.subagent)) continue;
      const member = ref.known && appState.members.some((m) => m.name === ref.id);
      const clone = it.subagent && !member ? agents.cloneHtml(18) : "";
      const chip = agents.agentChipHtml(ref, null, clone ? `<span class="member-ref-icon">${clone}</span>` : "", "quiet");
      parts.push(`<span class="turn-source-who">${chip}</span>`);
    }
  }
  return (
    <>
      {day ? <div className="time-sep">{day}</div> : null}
      <div className="turn-source">
        <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: parts.join("") }} />
        <span className="turn-source-time">{clock}</span>
      </div>
    </>
  );
}

function BoardRow({ post, rowKey, isInbox, env }: { post: BoardPost; rowKey: string; isInbox?: boolean; env: BlockRenderEnv }) {
  const { agents, boardMessages } = env;
  const { line, more } = post.title ? { line: post.title, more: false } : firstLine(boardBody(post));
  boardMessages.set(rowKey, post);
  return (
    <div className={`bpanel-row msg-row dir-${post.dir}`} role="button" data-open-board-msg={rowKey}>
      <span className="msg-dir" dangerouslySetInnerHTML={{ __html: sym(BOARD_DIR_GLYPH[post.dir] || "forum", 15) }} />
      <div className={`bpanel-text${isInbox ? " inbox-body" : ""}`}>
        <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: agents.boardWhoHtml(post) }} />
        {line ? (
          <span className="bpanel-line" dangerouslySetInnerHTML={{ __html: `${agents.agentTextHtml(line)}${more ? "…" : ""}` }} />
        ) : null}
      </div>
    </div>
  );
}

function InboxBlock({ block, since, env }: { block: ChatBlock; since: number | null; env: BlockRenderEnv }) {
  const it = block.item!;
  const post: BoardPost = {
    id: it.id, dir: "in", agent: String(it.sender || "").replace(/^@/, ""),
    text: it.text || "", ts: it.ts, subagent: Boolean(it.subagent),
  };
  const day = timeSepLabel(it.ts, since, env.appState.lang);
  return (
    <>
      {day ? <div className="time-sep">{day}</div> : null}
      <div className="bpanel inbox-card">
        <BoardRow post={post} rowKey={`${block.id}:0`} isInbox env={env} />
      </div>
    </>
  );
}

function BoardBlock({ block, env }: { block: ChatBlock; env: BlockRenderEnv }) {
  const posts = block.posts || [];
  const rows = block.rows || posts.map((p) => ({ post: p }));
  const shown = rows.length > BOARD_PANEL_ROWS ? rows.slice(rows.length - BOARD_PANEL_ROWS) : rows;
  const hidden = rows.length - shown.length;
  return (
    <div className="bpanel">
      {hidden > 0 ? <div className="bpanel-row bpanel-more">{hidden} earlier</div> : null}
      {shown.map((r, i) => <BoardRow key={`${block.id}:${hidden + i}`} post={r.post} rowKey={`${block.id}:${hidden + i}`} env={env} />)}
    </div>
  );
}

function AskedBlock({ item, agents }: { item: ChatItem; agents: AgentHelpers }) {
  let questions: { question?: string }[] = [];
  try {
    const parsed = JSON.parse(item.tool?.args || "{}") as { questions?: { question?: string }[] };
    questions = parsed.questions || [];
  } catch { questions = []; }
  const answers: Record<number, string> = {};
  for (const line of String(item.tool?.output || "").split("\n")) {
    const m = /^A(\d+):\s?(.*)$/.exec(line);
    if (m) answers[Number(m[1])] = m[2];
  }
  const rows = questions.length
    ? questions.map((q, i) => ({ title: q.question || "", answer: answers[i + 1] || "" }))
    : [{ title: "", answer: item.tool?.output || "" }];
  return (
    <AnsweredCard agents={agents}
      rows={rows.map((r) => ({ title: r.title, answer: String(r.answer || "").replace(/\(recommended\)\s*/gi, "").trim() }))}
    />
  );
}

function ChecklistBlock({ block, agents }: { block: ChatBlock; agents: AgentHelpers }) {
  const steps = Array.isArray(block.steps) ? (block.steps as ToolStep[]) : [];
  return (
    <button className={`checklist${block.joined ? " joined" : ""}`} type="button" data-open-reasoning={block.turn || ""}>
      {steps.map((st, i) => {
        const status = CHECK_GLYPHS[st.status] ? st.status : "pending";
        const moving = status === "in_progress" && Boolean(block.live);
        return (
          <div key={i} className={`check-row ${status}`}>
            <span className="live-icon" dangerouslySetInnerHTML={{ __html: statusGlyph(CHECK_GLYPHS[status], null) }} />
            <span className={`check-title${moving ? " shimmer" : ""}`}>{agents.agentNames(st.title)}</span>
          </div>
        );
      })}
    </button>
  );
}

export function renderTranscriptBlock(block: ChatBlock, ctx: RenderCtx, env: BlockRenderEnv): ReactNode {
  const { appState } = env;
  const connText = () => LBase(appState.lang, "Cannot reach model service", "连不上模型服务");

  switch (block.type) {
    case "user":
      return block.item ? <UserBlock item={block.item} since={ctx.since} id={block.id} env={env} /> : null;
    case "inbox":
      return block.item ? <InboxBlock block={block} since={ctx.since} env={env} /> : null;
    case "source":
    case "ref-source":
      return <SourceBlock block={block} since={ctx.since} env={env} />;
    case "agent":
      return block.item ? <AgentBlock block={block} ctx={ctx} env={env} /> : null;
    case "card": {
      const day = !ctx.afterSource && block.item ? timeSepLabel(block.item.ts, ctx.since, appState.lang) : "";
      if (block.decisionIds) return <DecisionStack key={block.msgId} block={block} ctx={env.cardCtx()} daySep={day} />;
      return <InteractiveCard block={block} ctx={env.cardCtx()} daySep={day} />;
    }
    case "widget": {
      const day = !ctx.afterSource && block.item ? timeSepLabel(block.item.ts, ctx.since, appState.lang) : "";
      return <WidgetBlock block={block} ctx={env.widgetCtx()} daySep={day} />;
    }
    case "outputs": {
      const day = !ctx.afterSource && block.item ? timeSepLabel(block.item.ts, ctx.since, appState.lang) : "";
      return <>
        {day ? <div className="time-sep">{day}</div> : null}
        <AttachedOutputs block={block} ctx={env.cardCtx()} />
      </>;
    }
    case "quick-replies":
      return <QuickReplies block={block} state={appState} agents={env.agents} />;
    case "board":
      return <BoardBlock block={block} env={env} />;
    case "event":
      return <EventBlock block={block} ctx={ctx} env={env} />;
    case "note":
      return <div className="block-note">{formatNote(block.item?.text)}</div>;
    case "failure": {
      const count = (block.items && block.items.length) || 1;
      const conn = Boolean(block.item?.conn);
      const text = block.item?.text || "";
      const long = !conn && (text.length > 180 || text.includes("\n"));
      return (
        <div className={`block-failure${conn ? " conn" : ""}`}>
          <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: sym(conn ? "cloud_off" : "error", 16) }} />
          <div className="block-failure-text">
            {conn ? connText() : long ? <details><summary>{failureLabel(text, appState.lang) || text.slice(0, 160).split("\n")[0] + "…"}</summary>
              <div className="failure-body">{text}</div></details> : text}
            {count > 1 ? <> <span className="block-failure-count">×{count}</span></> : null}
          </div>
          {(long || conn) && <button type="button" className="failure-details" data-inspect-steps={block.item?.id}>
            {LBase(appState.lang, "Details", "详情")}
          </button>}
        </div>
      );
    }
    case "asked":
      return block.item ? <AskedBlock item={block.item} agents={env.agents} /> : null;
    case "artifact":
      return <ArtifactCard block={block} sessionId={appState.sessionId || ""} sym={sym} />;
    case "checklist":
      return <ChecklistBlock block={block} agents={env.agents} />;
    case "meta":
    case "live":
    default:
      return null;
  }
}

// ---- User-bubble height clamping & independent quote-fold measurement -----
const USER_CLAMP_RATIO = 0.32;
const USER_CLAMP_SLACK = 44;
const USER_CLAMP_HYSTERESIS = 16;
const USER_QUOTE_LINES = 3;
const USER_QUOTE_SLACK_LINES = 0.75;
const USER_QUOTE_HYSTERESIS = 4;

export function createUserClampController() {
  let userClampHeight = 0;
  const userClampSeen = new WeakSet<HTMLElement>();
  const clampedEls = new WeakSet<HTMLElement>();
  const userClampObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver((entries) => syncUserClamps(entries.map((e) => e.target as HTMLElement)))
    : null;

  function syncUserClamps(textEls: HTMLElement[]): void {
    const connected = textEls.filter((el) => el && el.isConnected);
    if (!connected.length) return;
    const seenFolds = new Set<HTMLElement>();
    const quoteJobs: [HTMLElement, boolean][] = [];
    for (const el of connected) {
      const scope = el.closest<HTMLElement>(".block-user") || el;
      const folds = scope.querySelectorAll<HTMLElement>(".user-quote-fold");
      if (!folds.length) continue;
      folds.forEach((fold) => {
        if (seenFolds.has(fold)) return;
        seenFolds.add(fold);
        const body = fold.querySelector<HTMLElement>(".user-quote-body");
        if (!body) { quoteJobs.push([fold, false]); return; }
        const lineH = parseFloat(getComputedStyle(body).lineHeight) || parseFloat(getComputedStyle(el).lineHeight) || 20;
        const limit = Math.round(lineH * (USER_QUOTE_LINES + USER_QUOTE_SLACK_LINES));
        const wasClamped = fold.classList.contains("clamp") || clampedEls.has(fold);
        const cutoff = wasClamped ? (limit - USER_QUOTE_HYSTERESIS) : limit;
        quoteJobs.push([fold, body.scrollHeight > cutoff]);
      });
    }
    for (const [fold, isLong] of quoteJobs) {
      if (isLong) clampedEls.add(fold);
      else clampedEls.delete(fold);
      if (fold.classList.contains("clamp") !== isLong) fold.classList.toggle("clamp", isLong);
    }
    if (!userClampHeight) return;
    const threshold = userClampHeight + USER_CLAMP_SLACK;
    const bubbleJobs: [HTMLElement, boolean][] = [];
    const touchedBlocks = new Set<HTMLElement>();
    for (const el of connected) {
      if (!el.classList.contains("user-text")) continue;
      const bubble = el.closest<HTMLElement>(".user-bubble");
      if (!bubble) continue;
      const wasClamped = bubble.classList.contains("clamp") || clampedEls.has(bubble);
      if (!wasClamped && el.querySelector(".user-quote-fold.open")) continue;
      const cs = getComputedStyle(el);
      const padTop = parseFloat(cs.paddingTop) || 0;
      const padBottom = parseFloat(cs.paddingBottom) || 0;
      const measuredH = el.scrollHeight - padBottom + padTop;
      const shouldClamp = wasClamped ? measuredH > threshold - USER_CLAMP_HYSTERESIS : measuredH > threshold;
      bubbleJobs.push([bubble, shouldClamp]);
      const block = bubble.closest<HTMLElement>(".block-user");
      if (block) touchedBlocks.add(block);
    }
    for (const [bubble, shouldClamp] of bubbleJobs) {
      if (shouldClamp) clampedEls.add(bubble);
      else clampedEls.delete(bubble);
      if (bubble.classList.contains("clamp") !== shouldClamp) {
        bubble.classList.toggle("clamp", shouldClamp);
      }
    }
    for (const block of touchedBlocks) {
      const anyClamped = Boolean(block.querySelector(".user-bubble.clamp"));
      if (block.classList.contains("clamp") !== anyClamped) {
        block.classList.toggle("clamp", anyClamped);
      }
    }
  }

  function setUserClampHeight(viewHeight: number): void {
    const h = Math.round(viewHeight * USER_CLAMP_RATIO);
    if (!h || h === userClampHeight) return;
    userClampHeight = h;
    document.documentElement.style.setProperty("--user-clamp-h", `${h}px`);
    syncUserClamps(Array.from(document.querySelectorAll<HTMLElement>(".block-user .user-text, .block-user .user-quote-fold")));
  }

  function watchUserClamp(blockEl: HTMLElement, pending: HTMLElement[], forceMeasure = false): void {
    const targets = Array.from(blockEl.querySelectorAll<HTMLElement>(".block-user .user-text, .block-user .user-quote-fold"));
    for (const el of targets) {
      if (!userClampSeen.has(el)) {
        userClampSeen.add(el);
        pending.push(el);
        if (userClampObserver) userClampObserver.observe(el);
      } else if (forceMeasure) {
        pending.push(el);
      }
    }
  }

  return { setUserClampHeight, syncUserClamps, watchUserClamp };
}
