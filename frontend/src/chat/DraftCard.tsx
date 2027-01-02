import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DraftRequest, DraftView } from "@agentix/protocol";
import { draftStore } from "./draft-store";
import { FoldingCard } from "./FoldingCard";
import { localRequest } from "./local-request";
import type { WidgetRenderCtx } from "./WidgetCard";
import { t } from "../shared/i18n";

type View = DraftView & {
  canEditSubject?: boolean;
  paste_only?: boolean;
  reply_to?: { from: string; at?: string; snippet: string };
  delivery_status?: "sending" | "sent" | "failed";
};
type Edit = { body: string; subject: string; recipient: string; owner: string; channel: string };
const request = (input: DraftRequest & { subject?: string }) => localRequest<View>("drafts", input);

// Undo can restore a selection deep inside a multi-page draft. Measure the
// wrapped prefix without changing the live value, selection or undo history.
export function draftCaretY(el: HTMLTextAreaElement, box: DOMRect): number {
  const caret = el.selectionDirection === "backward" ? el.selectionStart : el.selectionEnd;
  const prefix = el.cloneNode(false) as HTMLTextAreaElement;
  prefix.style.cssText = `position: fixed; visibility: hidden; width: ${box.width}px; min-height: 0; height: 0`;
  prefix.value = el.value.slice(0, caret);
  el.after(prefix);
  const y = box.top + prefix.scrollHeight - el.scrollTop;
  prefix.remove();
  return y;
}

export function DraftCard({ id, ctx, fallback, newer }: {
  ctx: WidgetRenderCtx; id: string; fallback?: string; newer?: boolean;
}) {
  const { trackFold } = ctx;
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
      {editable ? <input aria-label={t("Subject")} value={subject} disabled={busy || scheduled} maxLength={256}
        placeholder={t("Subject")} onChange={e => change(body, e.target.value)} /> : title && <div>{title}</div>}
      <textarea ref={editor} aria-label={t("Message")} rows={scheduled || !open ? 2 : 5} disabled={!open || busy || scheduled}
        value={preview} onChange={e => change(e.target.value, subject)} />
      {open ? <>
        {!draft.paste_only && tooLong && <span role="alert">{t("Maximum 8192 UTF-8 bytes")}</span>}
        {!draft.paste_only && badSubject && <span role="alert">{t("Enter a valid subject")}</span>}
        <div className="draft-meta">{draft.paste_only ? t("Copy only") : scheduled ?
          busy ? t("Submitting to") :
            t("Submitting in {seconds}s to", { seconds }) : t("Send via")} {!draft.paste_only && owner}
          {dirty && <span className="draft-edited">{t("Edited")}</span>}
        </div>
        {newer && <div className="draft-meta">{t("Newer messages follow this draft.")}</div>}
      </> : <span role="status">{draft.status === "cancelled" ? (draft.paste_only ? t("Closed") : t("Cancelled")) :
        draft.delivery_status === "sent" ? <>{owner} {t("reported sending this message")}</> :
        draft.delivery_status === "failed" ? <>{owner} {t("reported a send failure")}</> :
        <>{t("Submitted to")} {owner}</>}</span>}
      <div className="widget-confirm-actions">
        <button className="widget-confirm-btn draft-copy" type="button" onClick={() => {
          ctx.onCopy(title ? title + "\n\n" + preview : preview || "", () => copy(true));
        }}>{copied ? t("Copied") : t("Copy")}</button>
        {draft.delivery_status === "sending" && !failed &&
          <button className="widget-confirm-btn" disabled={busy} onClick={() => retry(reload + 1)}>{t("Check status")}</button>}
        {open && (scheduled ? !busy && <>
          <button type="button" className="widget-confirm-btn" onClick={() => submit("send")}>{t("Send now")}</button>
          <button type="button" ref={undoButton} className="widget-confirm-btn primary" onClick={undo}>{t("Undo")}</button>
        </> : <>
          <button type="button" className="widget-confirm-btn" disabled={busy || failed} onClick={() => dirty && !armed ? arm(true) : submit("cancel")}>
            {armed ? t("Discard edits?") : draft.paste_only ? t("Close") : t("Cancel")}</button>
          {!draft.paste_only && <button type="button" data-card-submit="" className="widget-confirm-btn primary" disabled={!canSend} onClick={send}>{t("Send")}</button>}
        </>)}
      </div>
    </> : fallback}
    {failed && <span role="alert">{t("Could not confirm draft status.")}
      <button className="widget-confirm-btn" disabled={busy} onClick={() => retry(reload + 1)}>{t("Refresh")}</button>
    </span>}
  </FoldingCard>;
}
