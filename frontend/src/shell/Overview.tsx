import { useEffect, useState } from "react";
import type { OverviewTrack, SessionOverview } from "@agentix/protocol";
import { loadList } from "./data";
import { closeAgentDetail } from "./detail";
import { api } from "./hub";
import { S } from "./store";
import { t } from "../shared/i18n";

export function Overview({ session }: { session: string }) {
  const [tracks, setTracks] = useState<OverviewTrack[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const archived = S.archivedSessions.has(session);
  const path = "/v1/sessions/" + encodeURIComponent(session);
  useEffect(() => {
    let active = true;
    setError("");
    api<SessionOverview>("GET", path + "/overview").then(data => {
      if (active) setTracks(data.tracks);
    }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [path, S.archivedSessions]);

  async function toggleArchive() {
    setBusy(true);
    setError("");
    try {
      await api("POST", path + "/archive", { archived: !archived });
      await loadList();
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  const attention: OverviewTrack[] = [], working: OverviewTrack[] = [], idle: OverviewTrack[] = [], closed: OverviewTrack[] = [];
  for (const t of tracks ?? []) {
    if ((t.archived_at ?? 0) > 0) closed.push(t);
    else if (["needs_input", "ready", "failed"].includes(t.status)) attention.push(t);
    else if (t.status === "working" || t.next_wake) working.push(t);
    else idle.push(t);
  }
  const rows = (group: OverviewTrack[]) => group.map(track => (
    <button type="button" className="ad-trow ad-tbtn" key={track.name} disabled={!track.session}
      onClick={() => { if (track.session) { closeAgentDetail(); location.hash = "/chat/" + encodeURIComponent(track.session); } }}>
      <span className="ad-tmain"><b>{track.display_name || track.name}</b><span>{track.brief_title || track.summary}</span></span>
      {track.status === "failed" && <span>{t("Failed")}</span>}
    </button>
  ));
  return <div className="ad-body"><div className="ad-status-wrap">
    {error && <div role="alert">{error}</div>}
    {!tracks && !error && <span>{t("Loading…")}</span>}
    {tracks?.length === 0 && <span>{t("No delegated threads")}</span>}
    {([[t("Needs Attention"), attention], [t("Working"), working], [t("Idle"), idle]] as const).map(([title, group]) =>
      group.length ? <section className="ad-sec" key={title}>
        <div className="ad-sec-hdr">{title} · {group.length}</div>
        <div className="ad-tgroup">{rows(group === idle && !expanded ? idle.slice(0, 8) : group)}</div>
        {group === idle && idle.length > 8 && <button type="button" className="ad-tab" onClick={() => setExpanded(!expanded)}>
          {expanded ? t("Show less") : t("Show {n} more", { n: idle.length - 8 })}
        </button>}
      </section> : null)}
    {!!closed.length && <details><summary>{t("Archived")} · {closed.length}</summary><div className="ad-tgroup">{rows(closed)}</div></details>}
    {S.agents[session] && session !== S.homeID && <button type="button" className="ad-tab" disabled={busy} onClick={toggleArchive}>
      {archived ? t("Unarchive") : t("Archive")}
    </button>}
  </div></div>;
}
