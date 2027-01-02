// React 19 renderer for `post_widget` transcript blocks (`ui-card` declarative cards and
// sandboxed `visualize` HTML/SVG widgets with user-confirmed `sendPrompt` bridging).
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentHelpers } from "./agents";
import type { CopyText } from "./clipboard";
import { L, type Lang } from "./format";
import { parseUiCard } from "./ui-card-parser";
import { DraftCard } from "./DraftCard";
import { UiCard } from "./UiCard";
import { buildWidgetSandboxedHtml } from "./widget-sandbox";
import type { ChatBlock } from "./types";
import type { TrackCardFold } from "./FoldingCard";

export interface WidgetRenderCtx {
  revealCardTarget: (el: HTMLElement) => void;
  trackFold: TrackCardFold;
  draftScope: string;
  sessionId: string;
  ownerHtml: (id: string) => string;
  agentTextHtml: AgentHelpers["agentTextHtml"];
  agentNames: AgentHelpers["agentNames"];
  lang: Lang;
  platform: string;
  effectiveTheme: () => "light" | "dark";
  registerWidgetFrame: (
    iframe: HTMLIFrameElement,
    callbacks: { onPrompt: (text: string) => void; onOpenLink: (url: string) => void },
  ) => string;
  unregisterWidgetFrame: (embedId: string) => void;
  onCopy: CopyText;
  onSendPrompt: (text: string) => void;
  onPressAction: (msgId: string, actionId: string, label: string, doneLabel: string, style: string) => void;
}

function VisualizeWidget({
  code,
  title,
  msgId,
  ctx,
}: {
  code: string;
  title: string;
  msgId: string;
  ctx: WidgetRenderCtx;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [pendingPrompt, setPendingPrompt] = useState("");
  const [pendingLink, setPendingLink] = useState("");
  const [sentNotice, setSentNotice] = useState(false);
  const confirm = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (confirm.current) ctx.revealCardTarget(confirm.current);
  }, [pendingPrompt, pendingLink]);

  useEffect(() => {
    if (!sentNotice) return;
    const t = window.setTimeout(() => setSentNotice(false), 1600);
    return () => window.clearTimeout(t);
  }, [sentNotice]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const embedId = ctx.registerWidgetFrame(frame, {
      onPrompt: (text) => {
        setSentNotice(false);
        setPendingLink("");
        setPendingPrompt(text);
      },
      onOpenLink: (url) => {
        if (!/^(?:https?:|mailto:|tel:)/i.test(url)) return;
        setSentNotice(false);
        setPendingPrompt("");
        setPendingLink(url);
      },
    });
    frame.srcdoc = buildWidgetSandboxedHtml(code, {
      theme: ctx.effectiveTheme(),
      platform: ctx.platform,
      embedId,
    });
    return () => {
      ctx.unregisterWidgetFrame(embedId);
    };
  }, [code, ctx.platform]);

  return (
    <div className="widget-vis" data-widget-msg={msgId}>
      <iframe
        ref={frameRef}
        className="widget-vis-frame"
        sandbox="allow-scripts"
        scrolling="no"
        title={title || L(ctx.lang, "Interactive widget", "交互组件")}
      />
      {pendingPrompt ? (
        <div ref={confirm} className="widget-confirm" role="region" aria-label={L(ctx.lang, "Confirm message", "确认发送消息")}>
          <div key={pendingPrompt} className="widget-confirm-text" tabIndex={0}>{pendingPrompt}</div>
          <div className="widget-confirm-actions">
            <button type="button" className="widget-confirm-btn" data-widget-confirm-cancel="1"
              onClick={() => setPendingPrompt("")}>
              {L(ctx.lang, "Cancel", "取消")}
            </button>
            <button type="button" className="widget-confirm-btn primary" data-widget-confirm-send="1"
              onClick={() => {
                const text = pendingPrompt;
                setPendingPrompt("");
                setSentNotice(true);
                ctx.onSendPrompt(text);
              }}>
              {L(ctx.lang, "Send", "发送")}
            </button>
          </div>
        </div>
      ) : pendingLink ? (
        <div ref={confirm} className="widget-confirm" role="region" aria-label={L(ctx.lang, "Confirm link", "确认打开链接")}>
          <div key={pendingLink} className="widget-confirm-text" tabIndex={0} data-widget-link-url="1">{pendingLink}</div>
          <div className="widget-confirm-actions">
            <button type="button" className="widget-confirm-btn" data-widget-link-cancel="1"
              onClick={() => setPendingLink("")}>
              {L(ctx.lang, "Cancel", "取消")}
            </button>
            <a className="widget-confirm-btn primary" href={pendingLink}
              target={/^https?:/i.test(pendingLink) ? "_blank" : undefined}
              rel={/^https?:/i.test(pendingLink) ? "noopener noreferrer" : undefined}
              data-widget-link-open="1"
              onClick={() => { setTimeout(() => setPendingLink(""), 0); }}>
              {L(ctx.lang, "Open", "打开")}
            </a>
          </div>
        </div>
      ) : sentNotice ? (
        <div className="widget-sent-note" role="status">{L(ctx.lang, "Sent", "已发送")}</div>
      ) : null}
    </div>
  );
}

export function WidgetBlock({ block, ctx, daySep }: { block: ChatBlock; ctx: WidgetRenderCtx; daySep?: string }) {
  const widget = block.widget;
  const code = String(widget?.widget_code || "").trim();
  const msgId = block.msgId || block.id;

  const parsedUiCard = useMemo(() => {
    if (!widget || widget.type !== "ui-card") return null;
    return parseUiCard(code);
  }, [widget?.type, code]);

  if (widget?.type === "draft") return <>
    {daySep ? <div className="time-sep">{daySep}</div> : null}
    <DraftCard ctx={ctx} key={msgId} id={msgId} newer={block.newerMessages} fallback={block.widgetFallback} />
  </>;
  if (!widget || !code) return null;

  if (widget.type === "ui-card") {
    if (!parsedUiCard?.root || parsedUiCard.root.children.length === 0) {
      const fallback = block.widgetFallback || parsedUiCard?.root?.attrs.fallback || "";
      if (!fallback) return null;
      return (
        <>
          {daySep ? <div className="time-sep">{daySep}</div> : null}
          <div className="agent-bubble">
            <div className="agent-body md" dangerouslySetInnerHTML={{ __html: window.SwarmMarkdown.renderBubble(fallback) }} />
          </div>
        </>
      );
    }
    return (
      <>
        {daySep ? <div className="time-sep">{daySep}</div> : null}
        <UiCard
          root={parsedUiCard.root}
          host={{
            lang: ctx.lang,
            revealCardTarget: ctx.revealCardTarget,
            agentTextHtml: ctx.agentTextHtml,
            agentNames: ctx.agentNames,
            trackFold: ctx.trackFold,
            msgId,
            receipt: block.receipt,
            fallbackTs: block.item?.ts,
            onCopy: ctx.onCopy,
            onSendPrompt: ctx.onSendPrompt,
            onPressAction: (actionId, label, doneLabel, style) => ctx.onPressAction(msgId, actionId, label, doneLabel, style),
          }}
        />
      </>
    );
  }

  if (widget.type === "visualize") {
    return (
      <>
        {daySep ? <div className="time-sep">{daySep}</div> : null}
        <VisualizeWidget code={code} title={widget.title || block.widgetFallback || ""} msgId={msgId} ctx={ctx} />
      </>
    );
  }

  return null;
}
