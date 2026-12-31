import { useEffect, useState } from "react";
import type { DraftRequest, DraftView } from "@agentix/protocol";
import { FoldingCard, type TrackCardFold } from "./FoldingCard";
import { L, type Lang } from "./format";
import { localRequest } from "./local-request";

const request = (input: DraftRequest) => localRequest<DraftView>("drafts", input);

export function DraftCard({ id, lang, fallback, trackFold }: { trackFold: TrackCardFold; id: string; lang: Lang; fallback?: string }) {
  const [draft, show] = useState<DraftView>();
  const [body, edit] = useState("");
  const [busy, pending] = useState(true);
  const [failed, fail] = useState(false);
  const [reload, retry] = useState(0);
  useEffect(() => {
    let current = true;
    pending(true);
    fail(false);
    request({ id, action: "read" }).then(view => {
      if (!current) return;
      show(view);
      edit(view.body);
    }).catch(() => current && fail(true)).finally(() => current && pending(false));
    return () => { current = false; };
  }, [id, reload]);

  const submit = async (action: "send" | "cancel") => {
    pending(true);
    fail(false);
    try {
      show(await request(action === "send" ? { id, action, body } : { id, action }));
    } catch {
      // A second device may have acted, or the acknowledgement may have been lost.
      const latest = await request({ id, action: "read" }).catch(() => undefined);
      if (latest && latest.status !== "open") show(latest);
      else fail(true);
    } finally {
      pending(false);
    }
  };
  const open = draft?.status === "open";
  const tooLong = new TextEncoder().encode(body).length > 8192;
  return <FoldingCard open={open} trackFold={trackFold} className="widget-vis widget-draft" data-widget-msg={id}>
    {draft ? <>
      <strong>{draft.channel} · {draft.recipient}</strong>
      {draft.subject && <div>{draft.subject}</div>}
      <textarea aria-label={L(lang, "Message", "正文")} rows={5} disabled={!open || busy}
        value={open ? body : draft.body} onChange={e => edit(e.target.value)} />
      {open ? <>
        {tooLong && <span role="alert">{L(lang, "Maximum 8192 UTF-8 bytes", "正文不能超过 8192 字节")}</span>}
        <div>{L(lang, "Send via", "交给以下助手发送")} @{draft.owner}</div>
        <div className="widget-confirm-actions">
          <button className="widget-confirm-btn" disabled={busy} onClick={() => submit("cancel")}>{L(lang, "Cancel", "取消")}</button>
          <button className="widget-confirm-btn primary" disabled={busy || tooLong || !body.trim()} onClick={() => submit("send")}>{L(lang, "Send", "发送")}</button>
        </div>
      </> : <span role="status">{draft.status === "cancelled" ? L(lang, "Cancelled", "已取消") :
        L(lang, "Submitted to", "已交给") + " @" + draft.owner}</span>}
    </> : fallback}
    {failed && <span role="alert">{L(lang, "Could not confirm draft status.", "未能确认草稿状态。")}
      {!draft && <button className="widget-confirm-btn" onClick={() => retry(reload + 1)}>{L(lang, "Retry", "重试")}</button>}
    </span>}
  </FoldingCard>;
}
