import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DraftRequest, DraftView } from "@agentix/protocol";
import { draftStore } from "./draft-store";
import { FoldingCard } from "./FoldingCard";
import { L } from "./format";
import { localRequest } from "./local-request";
import type { WidgetRenderCtx } from "./WidgetCard";

type View = DraftView & {
  canEditSubject?: boolean;
  paste_only?: boolean;
  reply_to?: { from: string; at?: string; snippet: string };
  delivery_status?: "sending" | "sent" | "failed";
};
type Edit = { body: string; subject: string; recipient: string; owner: string; channel: string };
const request = (input: DraftRequest & { subject?: string }) => localRequest<View>("drafts", input);

export function DraftCard({ id, ctx, fallback, newer }: {
  ctx: WidgetRenderCtx; id: string; fallback?: string; newer?: boolean;
}) {
  const { lang, trackFold } = ctx;
  const store = draftStore<Edit>(ctx.draftScope, ctx.sessionId, "draft", id);
  const [draft, show] = useState<View>();
  const [body, edit] = useState("");
  const [subject, rename] = useState("");
  const [busy, pending] = useState(true);
  const [failed, fail] = useState(false);
  const [reload, retry] = useState(0);
  const [armed, arm] = useState(false);
  const [copied, copy] = useState(false);
  const [scheduled, schedule] = useState(false);
  const [seconds, remaining] = useState(3);
  const timer = useRef(0);
  const undoButton = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const returnTo = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const submitting = useRef(false);
  const undo = () => {
    if (submitting.current) return;
    clearTimeout(timer.current);
    schedule(false);
    requestAnimationFrame(() => {
      const field = returnTo.current?.isConnected ? returnTo.current : editor.current;
      if (!field) return;
      field.focus({ preventScroll: true });
      ctx.revealCardTarget(field);
    });
  };
  useLayoutEffect(() => () => clearTimeout(timer.current), [id]);
  useLayoutEffect(() => {
    if (!scheduled) return;
    undoButton.current?.focus({ preventScroll: true });
    // A keyboard shortcut can start the countdown with its actions out of
    // view. Wait for the folding card to take its initial reading anchor.
    const reveal = requestAnimationFrame(() => {
      const button = undoButton.current;
      if (button && button === document.activeElement) ctx.revealCardTarget(button);
    });
    // Background tabs can resume with expired timers. Cancel while
    // the Undo control is inaccessible and leave the edit in place.
    const pause = () => {
      if (submitting.current) return;
      clearTimeout(timer.current);
      schedule(false);
    };
    const visibility = () => { if (document.hidden) pause(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pause);
    window.addEventListener("chatHidden", pause);
    const t = setInterval(() => remaining(n => Math.max(1, n - 1)), 1000);
    return () => {
      cancelAnimationFrame(reveal);
      clearInterval(t);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("chatHidden", pause);
    };
  }, [scheduled]);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => arm(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => copy(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  useEffect(() => {
    if (draft?.delivery_status !== "sending" || busy) return;
    const refresh = () => retry(value => value + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [draft?.delivery_status, busy]);
  useEffect(() => {
    let current = true;
    pending(true);
    fail(false);
    request({ id, action: "read" }).then(view => {
      if (!current) return;
      const saved = store.read();
      const restore = view.status === "open" && saved && saved.recipient === view.recipient &&
        saved.owner === view.owner && saved.channel === view.channel &&
        typeof saved.body === "string" && typeof saved.subject === "string";
      show(view);
      edit(restore ? saved.body : view.body);
      rename(restore && view.canEditSubject ? saved.subject : view.subject || "");
      if (view.status !== "open") store.write();
    }).catch(() => current && fail(true)).finally(() => current && pending(false));
    return () => { current = false; };
  }, [id, reload]);

  function change(body: string, subject: string) {
    if (!draft) return;
    arm(false);
    edit(body);
    rename(subject);
    const { recipient, owner, channel } = draft;
    store.write(body === draft.body && subject === (draft.subject || "") ? undefined :
      { body, subject, recipient, owner, channel });
  }

  const submit = async (action: "send" | "cancel") => {
    if (submitting.current || !editor.current?.isConnected || failed || (action === "send" && draft?.paste_only)) return;
    if (document.hidden || document.documentElement.classList.contains("host-hidden")) {
      schedule(false);
      return;
    }
    submitting.current = true;
    clearTimeout(timer.current);
    pending(true);
    fail(false);
    try {
      const changed = draft?.canEditSubject && subject !== (draft.subject || "");
      const view = await request(action === "send" ? { id, action, body, ...(changed && { subject }) } : { id, action });
      if (view.status === "open") throw new Error("Unconfirmed draft");
      show(view);
      store.write();
    } catch {
      // Never resubmit automatically when the response might have been lost.
      const latest = await request({ id, action: "read" }).catch(() => undefined);
      if (latest && latest.status !== "open") {
        show(latest);
        store.write();
      } else fail(true);
    } finally {
      submitting.current = false;
      schedule(false);
      pending(false);
    }
  };
  const open = draft?.status === "open";
  const dirty = open && (body !== draft.body || subject !== (draft.subject || ""));
  const tooLong = new TextEncoder().encode(body).length > 8192;
  const editable = open && draft.canEditSubject && (draft.subject != null || /e-?mail/i.test(draft.channel));
  const badSubject = editable && subject !== "" && subject !== (draft.subject || "") &&
    (!subject.trim() || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(subject));
  const canSend = open && !draft.paste_only && !busy && !failed && !scheduled && !tooLong && !badSubject && Boolean(body.trim());
  function send() {
    if (!canSend) return;
    const field = document.activeElement;
    returnTo.current = field instanceof HTMLInputElement && field.closest(".widget-draft")?.contains(editor.current)
      ? field : editor.current;
    arm(false);
    remaining(3);
    schedule(true);
    timer.current = window.setTimeout(() => void submit("send"), 3000);
  }
  const owner = draft && <span dangerouslySetInnerHTML={{ __html: ctx.ownerHtml(draft.owner) }} />;
  const preview = open ? body : draft?.body;
  const title = open ? subject : draft?.subject;
  const reply = draft?.reply_to;
  return <FoldingCard open={open && !scheduled} trackFold={trackFold} className="widget-vis widget-draft" data-widget-msg={id}
    data-read-pending={draft ? undefined : ""}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.repeat) return;
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && canSend &&
          (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault();
        e.stopPropagation();
        send();
      }
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        e.stopPropagation();
        if (scheduled) undo();
        else { arm(false); (e.target as HTMLElement).blur(); }
      }
    }}>
    {draft ? <>
      <strong>{draft.channel} / {draft.recipient}</strong>
      {reply && <blockquote className="draft-reply">
        <div>{reply.from}{reply.at && <time>{reply.at}</time>}</div>
        {reply.snippet}
      </blockquote>}
      {editable ? <input aria-label={L(lang, "Subject", "主题")} value={subject} disabled={busy || scheduled} maxLength={256}
        placeholder={L(lang, "Subject", "主题")} onChange={e => change(body, e.target.value)} /> : title && <div>{title}</div>}
      <textarea ref={editor} aria-label={L(lang, "Message", "正文")} rows={scheduled || !open ? 2 : 5} disabled={!open || busy || scheduled}
        value={preview} onChange={e => change(e.target.value, subject)} />
      {open ? <>
        {!draft.paste_only && tooLong && <span role="alert">{L(lang, "Maximum 8192 UTF-8 bytes", "正文不能超过 8192 字节")}</span>}
        {!draft.paste_only && badSubject && <span role="alert">{L(lang, "Enter a valid subject", "请填写有效的主题")}</span>}
        <div className="draft-meta">{draft.paste_only ? L(lang, "Copy only", "仅供复制") : scheduled ?
          busy ? L(lang, "Submitting to", "正在提交给") :
            L(lang, `Submitting in ${seconds}s to`, `${seconds} 秒后提交给`) : L(lang, "Send via", "交给以下助手发送")} {!draft.paste_only && owner}
          {dirty && <span className="draft-edited">{L(lang, "Edited", "已编辑")}</span>}
        </div>
        {newer && <div className="draft-meta">{L(lang, "Newer messages follow this draft.", "草稿之后有新消息。")}</div>}
      </> : <span role="status">{draft.status === "cancelled" ? (draft.paste_only ? L(lang, "Closed", "已关闭") : L(lang, "Cancelled", "已取消")) :
        draft.delivery_status === "sent" ? <>{owner} {L(lang, "reported sending this message", "报告已发送")}</> :
        draft.delivery_status === "failed" ? <>{owner} {L(lang, "reported a send failure", "报告发送失败")}</> :
        <>{L(lang, "Submitted to", "已交给")} {owner}</>}</span>}
      <div className="widget-confirm-actions">
        <button className="widget-confirm-btn draft-copy" type="button" onClick={() => {
          ctx.onCopy(title ? title + "\n\n" + preview : preview || "", () => copy(true));
        }}>{copied ? L(lang, "Copied", "已复制") : L(lang, "Copy", "复制")}</button>
        {draft.delivery_status === "sending" && !failed &&
          <button className="widget-confirm-btn" disabled={busy} onClick={() => retry(reload + 1)}>{L(lang, "Check status", "查看状态")}</button>}
        {open && (scheduled ? !busy && <>
          <button type="button" className="widget-confirm-btn" onClick={() => submit("send")}>{L(lang, "Send now", "立即发送")}</button>
          <button type="button" ref={undoButton} className="widget-confirm-btn primary" onClick={undo}>{L(lang, "Undo", "撤销")}</button>
        </> : <>
          <button type="button" className="widget-confirm-btn" disabled={busy || failed} onClick={() => dirty && !armed ? arm(true) : submit("cancel")}>
            {armed ? L(lang, "Discard edits?", "放弃修改？") : draft.paste_only ? L(lang, "Close", "关闭") : L(lang, "Cancel", "取消")}</button>
          {!draft.paste_only && <button type="button" data-card-submit="" className="widget-confirm-btn primary" disabled={!canSend} onClick={send}>{L(lang, "Send", "发送")}</button>}
        </>)}
      </div>
    </> : fallback}
    {failed && <span role="alert">{L(lang, "Could not confirm draft status.", "未能确认草稿状态。")}
      <button className="widget-confirm-btn" disabled={busy} onClick={() => retry(reload + 1)}>{L(lang, "Refresh", "刷新")}</button>
    </span>}
  </FoldingCard>;
}
