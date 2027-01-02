// Agent Detail's trajectory and spend band: context use over time (cut at each recycle), the calls by
// kind as dots, and spend per slot with the peak labeled; recycles (R) and compactions (C) as lines.
import { useLayoutEffect, useRef } from "react";
import { CAT_COLOR, CATS, classify, clockOf, detail, shortMoney, shortSpan } from "./detail";
import { changed, type ContextUsage, type ShellItem, type Timeline72h } from "./store";
import { t } from "../shared/i18n";

function TimelineSvg({ t72, ctxMax, liveItems }: { t72: Timeline72h; ctxMax: number; liveItems: ShellItem[] }) {
  const d = detail();
  const use5m = d.granSec === 300 && Array.isArray(t72.spend5m) && t72.spend5m.length;
  const use15m = (d.granSec === 900 || d.granSec === 300) && !use5m && Array.isArray(t72.spend15m) && t72.spend15m.length;
  const spend: number[] = use5m ? t72.spend5m! : use15m ? t72.spend15m! : Array.isArray(t72.hourlySpend) ? t72.hourlySpend : [];
  const bucketSec = use5m ? 300 : use15m ? Number(t72.fineBucketSeconds) || 900 : 3600;
  const start = use5m ? Number(t72.spend5mStart) : use15m ? Number(t72.fineStart) : Number(t72.start);
  const end = Math.max(start + bucketSec * 4, Number(t72.end) || Date.now() / 1000);
  const visSec = Math.min(d.windowHrs * 3600, Math.max(bucketSec * 4, end - start));
  const baseViewW = 1140;
  const pxPerSec = baseViewW / Math.max(1, visSec);
  const svgW = Math.max(baseViewW, Math.ceil((end - start) * pxPerSec));
  const H = 182, ctxTop = 16, ctxBot = 50, ctxH = ctxBot - ctxTop;
  const dotTop = 58, dotBot = 102, spBot = 164, spH = spBot - 118;
  const xOfTs = (ts: number) => Math.max(0, Math.min(svgW, (ts - start) * pxPerSec));
  const slotW = bucketSec * pxPerSec;

  const pts: [number, number][] = (Array.isArray(t72.contextSeries) ? t72.contextSeries : [])
    .filter((p): p is [number, number] => Array.isArray(p) && p.length >= 2 && p[1] > 0)
    .sort((a, b) => a[0] - b[0]);
  const ceiling = Math.max(Number(ctxMax) || 0, ...pts.map((p) => p[1]), 1);
  const allRecs: number[] = (Array.isArray(t72.recycles) ? t72.recycles : []).slice().sort((a: number, b: number) => a - b);
  const recs: number[] = allRecs.filter((ts) => ts >= start && ts <= end);
  const comps: number[] = (Array.isArray(t72.compactions) ? t72.compactions : [])
    .filter((ts) => ts >= start && ts <= end)
    .slice()
    .sort((a: number, b: number) => a - b);

  // The context line, broken at each recycle.
  const chunks: [number, number][][] = [];
  let cur: [number, number][] = [];
  for (const p of pts) {
    if (cur.length && allRecs.some((r) => cur[cur.length - 1][0] < r && p[0] >= r)) { chunks.push(cur); cur = []; }
    cur.push(p);
  }
  if (cur.length) chunks.push(cur);
  const lines = chunks.filter((ch) => ch.length >= 2).map((ch) => ch.map((p, i) => {
    const x = xOfTs(p[0]).toFixed(1);
    const y = (ctxBot - Math.max(0.03, Math.min(1, p[1] / ceiling)) * ctxH).toFixed(1);
    return `${i === 0 ? "M" : " L"} ${x} ${y}`;
  }).join(""));

  // The calls by kind: one row each, binned 5 px apart (server callDots and the chat's own items).
  const rowY: Record<string, number> = { user: dotTop + 4, wake: dotTop + 4, error: dotTop + 4, message: dotTop + 11.5, shell: dotTop + 19, file: dotTop + 26.5, board: dotTop + 34, thought: dotTop + 40.5 };
  const bins = new Map<string, number>();
  const pushDot = (ts: number, cat: string, n?: number) => {
    if (!ts || ts < start || ts > end || !(cat in rowY)) return;
    const key = `${Math.round(xOfTs(ts) / 5) * 5}-${cat}`;
    bins.set(key, (bins.get(key) || 0) + (n || 1));
  };
  for (const dot of Array.isArray(t72.callDots) ? t72.callDots : []) pushDot(dot.ts, dot.cat, dot.n);
  for (const it of liveItems) if (it.ts) pushDot(it.ts, classify(it), 1);
  const dots = [...bins.entries()].map(([key, cnt]) => {
    const [bx, cat] = key.split("-");
    const r = cat === "thought" ? 1.6 : cat === "error" ? 3.5 : cat === "user" ? 3.1 : Math.min(3.1, 1.7 + Math.log2(cnt + 1) * 0.45);
    const op = cat === "thought" ? "0.42" : cat === "user" || cat === "error" ? "0.95" : "0.84";
    return <circle key={key} cx={Number(bx).toFixed(1)} cy={rowY[cat].toFixed(1)} r={r.toFixed(1)} fill={CAT_COLOR[cat] || "#8E8E93"} fillOpacity={op} />;
  });

  // Spend per slot; the peak of the slots in view is labeled with its share.
  const visSlots = Math.min(spend.length, Math.max(1, Math.round(visSec / bucketSec)));
  const sliceStart = Math.max(0, spend.length - visSlots);
  const visSlice = spend.slice(sliceStart);
  const maxVis = Math.max(...visSlice, 0);
  const sumVis = visSlice.reduce((a, b) => a + b, 0);
  const peakIdx = maxVis > 0 ? sliceStart + visSlice.indexOf(maxVis) : -1;
  const peakPct = sumVis > 0 && maxVis > 0 ? Math.round((maxVis / sumVis) * 100) : 0;
  const maxAll = Math.max(...spend, 0.05);
  const gap = slotW > 7 ? 1.8 : 1.0;
  const bw = Math.max(2.2, slotW - gap);
  const bars = spend.map((raw, i) => {
    const v = Number(raw) || 0;
    const bx = i * slotW + gap / 2;
    if (v <= 0.0005) return <rect key={i} x={bx.toFixed(1)} y={(spBot - 1.5).toFixed(1)} width={bw.toFixed(1)} height="1.5" rx="0.75" fill="currentColor" fillOpacity="0.06" />;
    const bh = Math.max(3, (v / maxAll) * (spH - 2));
    const isPeak = i === peakIdx;
    const bar = <rect x={bx.toFixed(1)} y={(spBot - bh).toFixed(1)} width={bw.toFixed(1)} height={bh.toFixed(1)} rx="1.8" fill="currentColor" fillOpacity={isPeak ? "0.92" : "0.24"} />;
    if (!isPeak) return <g key={i}>{bar}</g>;
    const t0 = start + i * bucketSec, t1 = Math.min(end, t0 + bucketSec);
    const nearRight = svgW - bx < 130;
    const lx = nearRight ? Math.max(4, bx - 4) : Math.min(svgW - 4, bx + bw + 5);
    return (
      <g key={i}>{bar}
        <text x={lx.toFixed(1)} y={Math.max(dotBot + 11, spBot - bh + 7).toFixed(1)} textAnchor={nearRight ? "end" : "start"} fontSize="9.5" fontWeight="600" fill="currentColor">
          {`${shortMoney(v)}${peakPct ? ` (${peakPct}%)` : ""} ${clockOf(t0)}–${clockOf(t1)}`}
        </text>
      </g>
    );
  });

  const badgeBoxes: [number, number][] = [];
  const placeBadge = (x: number): number | null => {
    const left = Math.max(1, Math.min(svgW - 11, x - 5));
    const right = left + 10;
    if (badgeBoxes.some(([l, r]) => left < r + 2 && right + 2 > l)) return null;
    badgeBoxes.push([left, right]);
    return left + 5;
  };
  const cut = (ts: number, i: number, color: string, label: string, dash?: string) => {
    const nx = xOfTs(ts);
    const x = nx.toFixed(1);
    const badgeX = placeBadge(nx);
    return (
      <g key={`${label}${i}`}>
        <line x1={x} y1={ctxTop - 2} x2={x} y2={spBot} stroke={color} strokeWidth={dash ? "1.15" : "1.3"} strokeDasharray={dash} />
        {badgeX !== null ? <text x={badgeX.toFixed(1)} y="11" textAnchor="middle" fontSize="8.5" fontWeight="700" fill={color}>{label}</text> : null}
      </g>
    );
  };

  const stepSec = d.windowHrs <= 6 ? 3600 : d.windowHrs <= 24 ? 3 * 3600 : 6 * 3600;
  const tzOff = -new Date().getTimezoneOffset() * 60;
  const ticks: number[] = [];
  for (let ts = Math.ceil((start + tzOff) / stepSec) * stepSec - tzOff; ts < end - 900; ts += stepSec) ticks.push(ts);

  return (
    <svg width={svgW} height={H} viewBox={`0 0 ${svgW} ${H}`} style={{ display: "block" }}>
      <line x1="0" y1={ctxBot} x2={svgW} y2={ctxBot} stroke="currentColor" strokeOpacity="0.09" />
      <line x1="0" y1={dotBot + 3} x2={svgW} y2={dotBot + 3} stroke="currentColor" strokeOpacity="0.09" />
      <line x1="0" y1={spBot} x2={svgW} y2={spBot} stroke="currentColor" strokeOpacity="0.09" />
      {lines.map((p, i) => <path key={i} d={p} fill="none" stroke="currentColor" strokeOpacity="0.78" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />)}
      {dots}
      {bars}
      {recs.map((r, i) => cut(r, i, "#00A3A3", "R"))}
      {comps.map((c, i) => cut(c, i, "#E07A00", "C", "2.5 2.2"))}
      {ticks.map((ts) => <text key={ts} x={xOfTs(ts).toFixed(1)} y={H - 3} textAnchor="middle" fontSize="9.5" fill="currentColor" fillOpacity="0.45">{clockOf(ts)}</text>)}
      <text x={svgW - 2} y={H - 3} textAnchor="end" fontSize="9.5" fontWeight="600" fill="currentColor" fillOpacity="0.68">{t("Now")}</text>
    </svg>
  );
}

export function TimelineBand({ t72, ctx, items }: { t72: Timeline72h | null | undefined; ctx: ContextUsage | null | undefined; items: ShellItem[] }) {
  const d = detail();
  const scroller = useRef<HTMLDivElement>(null);
  // The latest slot in view.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  });
  if (!t72) return null;
  const setWindow = (h: number) => {
    d.windowHrs = h;
    if (h !== 6 && d.granSec === 300) d.granSec = 900;
    changed();
  };
  const setGrain = (sec: number) => {
    d.granSec = sec;
    if (sec === 300) d.windowHrs = 6;
    changed();
  };
  return (
    <div className="ad-tl-band">
      <div className="ad-tl-bar">
        <div className="ad-tl-left">
          <span className="ad-tl-title">{t("Trajectory & Spend")}</span>
          <div className="ad-segs">
            {[6, 24, 72].map((h) => <button key={h} type="button" className={`ad-seg${d.windowHrs === h ? " active" : ""}`} onClick={() => setWindow(h)}>{h}h</button>)}
          </div>
          <div className="ad-segs">
            {([[300, "5m"], [900, "15m"], [3600, "1h"]] as const).map(([sec, lbl]) => <button key={sec} type="button" className={`ad-seg${d.granSec === sec ? " active" : ""}`} onClick={() => setGrain(sec)}>{lbl}</button>)}
          </div>
          <div className="ad-dot-key">
            {CATS.map(([k, lbl, col]) => <span key={k} className="ad-dk"><i style={{ background: col }} />{t(lbl)}</span>)}
          </div>
        </div>
        <span className="ad-tl-meta">{t("{time} active", { time: shortSpan(t72.workingSeconds24h || 0) })}</span>
      </div>
      <div className="ad-chart-scroll" ref={scroller}><TimelineSvg t72={t72} ctxMax={(ctx && ctx.max) || 0} liveItems={items} /></div>
    </div>
  );
}
