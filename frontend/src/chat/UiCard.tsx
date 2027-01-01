// Managed-style React 19 renderer for declarative `<ui-card>` AST trees.
// All typography, spacing, light/dark colors, and SVG figures are owned by Agentix's stylesheet.
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { AgentHelpers } from "./agents";
import { cardText } from "./Cards";
import type { CopyText } from "./clipboard";
import { formatClock, L, type Lang } from "./format";
import {
  normalizeUiAccent, normalizeUiTone, parseUiAction, parseUiBool, parseUiInlineText,
  parseUiNum, type UiAction, type UiNode,
} from "./ui-card-parser";
import { FoldingCard, type TrackCardFold } from "./FoldingCard";
import type { CardReceipt } from "./types";

export interface UiCardHostCallbacks {
  revealCardTarget: (el: HTMLElement) => void;
  agentTextHtml: AgentHelpers["agentTextHtml"];
  agentNames: AgentHelpers["agentNames"];
  trackFold: TrackCardFold;
  lang: Lang;
  msgId: string;
  receipt?: CardReceipt | null;
  fallbackTs?: number;
  onCopy: CopyText;
  onSendPrompt: (text: string) => void;
  onPressAction: (actionId: string, label: string, doneLabel: string, style: string) => void;
}

function initialsFrom(raw: string): string {
  const clean = raw.trim();
  if (!clean) return "";
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] || ""}${parts[parts.length - 1][0] || ""}`.toUpperCase();
}

const ICON_PATHS: Record<string, string> = {
  check: "M5 12.5l4.2 4.2L19 7",
  x: "M6 6l12 12M18 6L6 18",
  info: "M12 16v-4m0-4h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z",
  warning: "M12 9v4m0 4h.01M10.3 4.3L2.8 17.5a2 2 0 0 0 1.7 3h15a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z",
  clock: "M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
  calendar: "M7 3v3m10-3v3M4 9h16M5 6h14a1 1 0 0 1 1 1v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a1 1 0 0 1 1-1z",
  pin: "M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10zm0-8a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  star: "M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.2 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3z",
  heart: "M12 20s-7-4.5-8.5-9A5 5 0 0 1 12 6.2 5 5 0 0 1 20.5 11C19 15.5 12 20 12 20z",
  card: "M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7zm0 3h18",
  bank: "M3 10h18M5 10v8m4-8v8m6-8v8m4-8v8M3 18h18M12 4l9 6H3l9-6z",
  dollar: "M12 3v18m4-14.5c0-1.4-1.8-2.5-4-2.5s-4 1.1-4 2.5 1.8 2.2 4 2.7 4 1.3 4 2.8-1.8 2.5-4 2.5-4-1.1-4-2.5",
  home: "M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1v-8z",
  food: "M7 3v8m0 0a2 2 0 0 0 2 2h0v8M5 3v4m4-4v4m7-4v18m0-11c2 0 3-1.8 3-4.5S18 3 16 3",
  phone: "M6.5 4h3l1.3 3.8-1.8 1.4a11 11 0 0 0 5.8 5.8l1.4-1.8L20 14.5v3a2 2 0 0 1-2 2A14.5 14.5 0 0 1 4.5 6a2 2 0 0 1 2-2z",
  mail: "M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zm0 1l8 6 8-6",
  person: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 8a7 7 0 0 1 14 0",
  doc: "M6 3h8l4 4v14H6V3zm8 0v4h4M9 12h6M9 16h4",
  chart: "M4 19h16M7 16v-5m5 5V7m5 9v-8",
  tasks: "M9 6h11M9 12h11M9 18h11M4 6l1.2 1.2L7 5.2M4 12l1.2 1.2L7 11.2M4 18h2",
  cloud: "M6.5 18h10a4.5 4.5 0 0 0 .8-8.9A5.5 5.5 0 0 0 6.5 10a4 4 0 0 0 0 8z",
  rain: "M6.5 15h10a4 4 0 0 0 .7-7.9A5 5 0 0 0 6.5 8a3.5 3.5 0 0 0 0 7zM8 18l-1 3m5-3l-1 3m5-3l-1 3",
  snow: "M6.5 15h10a4 4 0 0 0 .7-7.9A5 5 0 0 0 6.5 8a3.5 3.5 0 0 0 0 7zM8 19h.01M12 20h.01M16 19h.01",
  storm: "M6.5 15h10a4 4 0 0 0 .7-7.9A5 5 0 0 0 6.5 8a3.5 3.5 0 0 0 0 7zM12 15l-2 4h3l-1 3",
  moon: "M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z",
  bell: "M6 16h12l-1.5-2.5V10a4.5 4.5 0 1 0-9 0v3.5L6 16zm4 3a2 2 0 0 0 4 0",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm0-5v2m0 14v2M3 12h2m14 0h2M5.6 5.6l1.4 1.4m10 10l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4",
  plane: "M3 13l7-2 5-7 2 1-2.5 6.5L21 12v2l-6.5.5L17 21l-2 1-5-7-7-2z",
  train: "M6 4h12a2 2 0 0 1 2 2v9a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V6a2 2 0 0 1 2-2zm0 7h12M8 15h.01M16 15h.01M8 18l-2 3m10-3l2 3",
  code: "M8 8l-4 4 4 4m8-8l4 4-4 4M14 5l-4 14",
  bolt: "M13 3L5 14h6l-1 7 9-11h-6l0-7z",
  shield: "M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zm-9-9h18M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18",
};

function UiIcon({ name, size = 16 }: { name: string; size?: number }) {
  const path = ICON_PATHS[name.toLowerCase()];
  if (!path) return null;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  );
}

function CheckReceiptIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="7" fill="currentColor" opacity=".16" />
      <path d="M5 8.2L7.1 10.3L11.2 5.8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function collectInitialSelections(
  node: UiNode,
  groups: Record<string, string>,
  checklists: Record<string, string[]>,
): void {
  if (node.tag === "ui-group" && node.attrs.name) {
    const opts = node.children.filter((c) => c.tag === "ui-option");
    const picked = opts.find((o) => parseUiBool(o.attrs.selected)) || opts[0];
    if (picked) groups[node.attrs.name] = picked.attrs.value || picked.text;
  } else if (node.tag === "ui-checklist" && node.attrs.name) {
    const opts = node.children.filter((c) => c.tag === "ui-option");
    checklists[node.attrs.name] = opts
      .filter((o) => parseUiBool(o.attrs.selected))
      .map((o) => o.attrs.value || o.text)
      .filter(Boolean);
  }
  for (const child of node.children) collectInitialSelections(child, groups, checklists);
}

function hasExplicitActionHost(node: UiNode): boolean {
  if (node.tag === "ui-actions" || node.tag === "ui-nudge") {
    return node.children.some((c) => c.tag === "ui-button");
  }
  return node.children.some((c) => hasExplicitActionHost(c));
}

function UiChart({ node, lang, names }: { node: UiNode; lang: Lang; names: AgentHelpers["agentNames"] }) {
  const [index, select] = useState<number>();
  const points = node.children.filter((c) => c.tag === "ui-point");
  if (!points.length) return null;
  const nums = points.map((p) => parseUiNum(p.attrs.value) ?? 0);
  const hasNegative = nums.some((v) => v < 0);
  const kind = hasNegative || (node.attrs.kind || "").toLowerCase() === "line" ? "line" : "bars";
  const size = ["sm", "md", "lg"].includes((node.attrs.size || "").toLowerCase()) ? node.attrs.size.toLowerCase() : "md";
  const markVal = parseUiNum(node.attrs.mark);
  const markLabel = names(node.attrs.marklabel);
  const caption = names(node.attrs.caption);
  const summary = names(node.attrs.summary);
  const point = index == null ? undefined : points[index];
  const readout = point && <span className="uic-chart-readout" role="status">
    {names(point.attrs.label)} {names(point.attrs.value)}
  </span>;
  const inspect = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const nearest = kind === "line" ? Math.round((x * 320 - 14) / 292 * (points.length - 1)) : Math.floor(x * points.length);
    select(Math.max(0, Math.min(points.length - 1, nearest)));
  };
  const interactions = {
    tabIndex: 0,
    onPointerMove: inspect, onPointerDown: inspect,
    onPointerLeave: (e: React.PointerEvent) => { if (e.pointerType !== "touch") select(undefined); },
    onPointerCancel: () => select(undefined), onBlur: () => select(undefined),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Escape") select(undefined);
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      select(e.key === "ArrowLeft" ? Math.max(0, (index ?? points.length) - 1) :
        Math.min(points.length - 1, (index ?? -1) + 1));
    },
    "aria-description": L(lang, "Use left and right arrows to inspect values", "按左右方向键查看数值"),
  };

  if (kind === "line") {
    const w = 320;
    const h = size === "sm" ? 56 : size === "lg" ? 124 : 88;
    const padX = 14;
    const padTop = 18;
    const padBot = 10;
    const minRaw = Math.min(...nums, markVal ?? Infinity);
    const maxRaw = Math.max(...nums, parseUiNum(node.attrs.max) ?? -Infinity, markVal ?? -Infinity);
    const min = Number.isFinite(minRaw) ? minRaw : 0;
    const max = Number.isFinite(maxRaw) && maxRaw > min ? maxRaw : min + 1;
    const span = max - min;
    const innerW = w - padX * 2;
    const innerH = h - padTop - padBot;
    const coords = nums.map((v, i) => {
      const x = points.length === 1 ? w / 2 : padX + (i / (points.length - 1)) * innerW;
      const y = padTop + (1 - (v - min) / span) * innerH;
      return { x, y, v, p: points[i] };
    });
    const linePath = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(h - padBot).toFixed(1)} L${coords[0].x.toFixed(1)},${(h - padBot).toFixed(1)} Z`;
    const markY = markVal !== null ? padTop + (1 - (markVal - min) / span) * innerH : null;

    return (
      <div className={`uic-chart is-line size-${size}`} {...interactions} role="group" aria-label={summary || caption || "Line chart"}>
        {readout}
        <svg className="uic-chart-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
          {markY !== null ? (
            <line x1={padX} y1={markY} x2={w - padX} y2={markY} className="uic-chart-mark-line" />
          ) : null}
          {coords.length > 1 ? <path d={areaPath} className="uic-chart-area" /> : null}
          <path d={linePath} className="uic-chart-line" />
          {coords.map((c, i) => {
            const isNow = parseUiBool(c.p.attrs.now);
            const show = names(c.p.attrs.show);
            return (
              <g key={i}>
                {isNow || show || index === i ? (
                  <circle cx={c.x} cy={c.y} r={index === i ? 5 : isNow ? 4 : 2.8} className={`uic-chart-dot${isNow || index === i ? " is-now" : ""}`} />
                ) : null}
              </g>
            );
          })}
        </svg>
        <div className="uic-chart-labels">
          {coords.map((c, i) => {
            const isNow = parseUiBool(c.p.attrs.now);
            const show = names(c.p.attrs.show);
            return (
              <div key={i} className={`uic-chart-lbl-col${isNow ? " is-now" : ""}`}>
                {show ? <span className="uic-chart-show-inline">{show}</span> : null}
                <span>{names(c.p.attrs.label)}</span>
              </div>
            );
          })}
        </div>
        {markLabel || caption ? (
          <div className="uic-chart-foot">
            {markLabel ? <span className="uic-chart-mark-lbl">{markLabel}</span> : null}
            {caption ? <span className="uic-chart-cap">{caption}</span> : null}
          </div>
        ) : null}
      </div>
    );
  }

  const maxData = Math.max(0, ...nums, parseUiNum(node.attrs.max) ?? 0, markVal ?? 0) || 1;
  const markPct = markVal !== null && markVal >= 0 ? Math.min(100, Math.max(0, (markVal / maxData) * 100)) : null;

  return (
    <div className={`uic-chart is-bars size-${size}`} {...interactions} role="group" aria-label={summary || caption || "Bar chart"}>
      {readout}
      <div className="uic-bars-plot">
        {markPct !== null ? (
          <div className="uic-bars-mark" style={{ bottom: `${markPct}%` }}>
            {markLabel ? <span className="uic-bars-mark-lbl">{markLabel}</span> : null}
          </div>
        ) : null}
        {points.map((p, i) => {
          const val = Math.max(0, nums[i]);
          const pct = Math.min(100, (val / maxData) * 100);
          const barPct = val === 0 ? 0 : Math.max(6, pct);
          const isNow = parseUiBool(p.attrs.now);
          const show = names(p.attrs.show);
          return (
            <div key={i} className={`uic-bar-col${isNow ? " is-now" : ""}${index === i ? " inspecting" : ""}`}>
              {show ? <span className="uic-bar-show" style={{ bottom: `calc(${barPct}% + 4px)` }}>{show}</span> : null}
              <div className={`uic-bar-fill${val === 0 ? " is-zero" : ""}`} style={{ height: val === 0 ? "2px" : `${barPct}%` }} />
            </div>
          );
        })}
      </div>
      <div className="uic-bars-labels">
        {points.map((p, i) => {
          const isNow = parseUiBool(p.attrs.now);
          return <span key={i} className={`uic-bar-lbl${isNow ? " is-now" : ""}`}>{names(p.attrs.label)}</span>;
        })}
      </div>
      {caption ? <div className="uic-chart-cap">{caption}</div> : null}
    </div>
  );
}

function UiMeter({ node, names }: { node: UiNode; names: AgentHelpers["agentNames"] }) {
  const kind = (node.attrs.kind || "bar").toLowerCase() === "ring" ? "ring" : "bar";
  const size = ["sm", "md", "lg"].includes((node.attrs.size || "").toLowerCase()) ? node.attrs.size.toLowerCase() : "md";
  const segs = node.children.filter((c) => c.tag === "ui-seg");
  const label = names(node.attrs.label);
  const caption = names(node.attrs.caption);
  const tone = normalizeUiTone(node.attrs.tone) || "accent";

  if (kind === "ring") {
    const val = Math.max(0, parseUiNum(node.attrs.value) ?? 0);
    const max = Math.max(1, parseUiNum(node.attrs.max) ?? 100);
    const pct = Math.min(100, Math.max(0, (val / max) * 100));
    const dim = size === "sm" ? 48 : size === "lg" ? 84 : 64;
    const stroke = size === "sm" ? 5 : size === "lg" ? 7 : 6;
    const r = (dim - stroke) / 2;
    const circ = 2 * Math.PI * r;
    const dash = (pct / 100) * circ;
    const center = names(node.attrs.center) || `${Math.round(pct)}%`;
    return (
      <div className={`uic-ring-wrap size-${size}`} role="img" aria-label={label || `${center}`}>
        <div className="uic-ring-box" style={{ width: dim, height: dim }}>
          <svg width={dim} height={dim} viewBox={`0 0 ${dim} ${dim}`}>
            <circle cx={dim / 2} cy={dim / 2} r={r} fill="none" strokeWidth={stroke} className="uic-ring-track" />
            <circle cx={dim / 2} cy={dim / 2} r={r} fill="none" strokeWidth={stroke}
              strokeDasharray={`${dash.toFixed(1)} ${circ.toFixed(1)}`}
              strokeLinecap="round" transform={`rotate(-90 ${dim / 2} ${dim / 2})`}
              className={`uic-ring-fill tone-${tone}`} />
          </svg>
          <span className="uic-ring-center">{center}</span>
        </div>
        {caption ? <span className="uic-ring-cap">{caption}</span> : null}
      </div>
    );
  }

  if (segs.length) {
    const total = segs.reduce((acc, s) => acc + Math.max(0, parseUiNum(s.attrs.value) ?? 0), 0) || 1;
    return (
      <div className={`uic-meter-bar size-${size}`} role="img" aria-label={label || "Breakdown"}>
        <div className="uic-seg-track">
          {segs.map((s, i) => {
            const v = Math.max(0, parseUiNum(s.attrs.value) ?? 0);
            const off = parseUiBool(s.attrs.off);
            const sTone = off ? "faint" : (normalizeUiTone(s.attrs.tone) || "accent");
            const widthPct = (v / total) * 100;
            return (
              <div key={i} className={`uic-seg tone-${sTone}`} style={{ width: `${widthPct}%` }}
                title={names(s.attrs.label) || undefined} />
            );
          })}
        </div>
        {caption ? <div className="uic-chart-cap">{caption}</div> : null}
      </div>
    );
  }

  const val = Math.max(0, parseUiNum(node.attrs.value) ?? 0);
  const max = Math.max(1, parseUiNum(node.attrs.max) ?? 100);
  const pct = Math.min(100, (val / max) * 100);
  const markVal = parseUiNum(node.attrs.mark);
  const markPct = markVal !== null ? Math.min(100, Math.max(0, (markVal / max) * 100)) : null;
  return (
    <div className={`uic-meter-bar size-${size}`} role="img" aria-label={label || `${Math.round(pct)}%`}>
      <div className="uic-progress-track">
        <div className={`uic-progress-fill tone-${tone}`} style={{ width: `${pct}%` }} />
        {markPct !== null ? <span className="uic-mark-tick" style={{ left: `${markPct}%` }} /> : null}
      </div>
      {caption ? <div className="uic-chart-cap">{caption}</div> : null}
    </div>
  );
}

export function UiCard({ root, host }: { root: UiNode; host: UiCardHostCallbacks }) {
  const accent = normalizeUiAccent(root.attrs.accent);
  const initialState = useMemo(() => {
    const groups: Record<string, string> = {};
    const checklists: Record<string, string[]> = {};
    collectInitialSelections(root, groups, checklists);
    return { groups, checklists, hasActionHost: hasExplicitActionHost(root) };
  }, [root]);
  const [groupPicks, setGroupPicks] = useState<Record<string, string>>(initialState.groups);
  const [checklistPicks, setChecklistPicks] = useState<Record<string, string[]>>(initialState.checklists);
  const [copiedKey, setCopiedKey] = useState<string>("");
  const [pendingPrompt, setPendingPrompt] = useState<{ text: string; trigger: HTMLButtonElement }>();
  const confirm = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pendingPrompt || !confirm.current) return;
    confirm.current.focus({ preventScroll: true });
    host.revealCardTarget(confirm.current);
  }, [pendingPrompt]);
  const cancelPrompt = () => {
    const trigger = pendingPrompt?.trigger;
    setPendingPrompt(undefined);
    if (trigger?.isConnected) {
      trigger.focus({ preventScroll: true });
      host.revealCardTarget(trigger);
    }
  };

  const selectionMap = useMemo(() => {
    const out: Record<string, string> = { ...groupPicks };
    for (const [k, list] of Object.entries(checklistPicks)) out[k] = list.join(", ");
    return out;
  }, [groupPicks, checklistPicks]);

  useEffect(() => {
    setGroupPicks(initialState.groups);
    setChecklistPicks(initialState.checklists);
    setPendingPrompt(undefined);
  }, [initialState]);

  useEffect(() => {
    if (!copiedKey) return;
    const t = window.setTimeout(() => setCopiedKey(""), 1500);
    return () => window.clearTimeout(t);
  }, [copiedKey]);

  const runAction = (trigger: HTMLButtonElement, action: UiAction | null, key: string, label: string, style: string) => {
    if (!action) return;
    if (action.kind === "copy") {
      host.onCopy(action.value, () => setCopiedKey(key));
      return;
    }
    if (action.kind === "prompt") {
      setPendingPrompt({ text: action.value, trigger });
      return;
    }
    if (action.kind === "press") {
      host.onPressAction(action.value, label, label, style);
    }
  };

  const names = host.agentNames;
  const memberText = cardText(host);
  const inline = (text: string, interactive = true) => parseUiInlineText(text).map((seg, i) => {
    if (seg.kind === "br") return <br key={i} />;
    const content = memberText(seg.text, interactive);
    return seg.kind === "bold" ? <strong key={i}>{content}</strong> : <Fragment key={i}>{content}</Fragment>;
  });

  const renderNode = (node: UiNode, key: string): ReactNode => {
    const a = node.attrs;
    switch (node.tag) {
      case "ui-header": {
        const tone = normalizeUiTone(a.tone) || "neutral";
        const iconEl = a.icon ? <span className="uic-header-ico"><UiIcon name={a.icon} size={16} /></span> : null;
        const initEl = !iconEl && a.initials ? <span className="uic-avatar">{initialsFrom(names(a.initials))}</span> : null;
        return (
          <div key={key} className="uic-header">
            {iconEl || initEl}
            <div className="uic-header-text">
              {a.title ? <div className="uic-title">{inline(a.title)}</div> : null}
              {a.sub ? <div className="uic-sub">{inline(a.sub)}</div> : null}
            </div>
            {a.badge ? <span className={`uic-badge tone-${tone}`}>{memberText(a.badge)}</span> : null}
          </div>
        );
      }
      case "ui-date":
        return (
          <div key={key} className="uic-date">
            <div className="uic-date-leaf">
              <span className="uic-date-top">{names(a.top)}</span>
              <span className="uic-date-n">{names(a.n)}</span>
            </div>
            <div className="uic-header-text">
              {a.title ? <div className="uic-title">{inline(a.title)}</div> : null}
              {a.sub ? <div className="uic-sub">{inline(a.sub)}</div> : null}
            </div>
          </div>
        );
      case "ui-topline": {
        const tone = normalizeUiTone(a.tone);
        const tint = normalizeUiTone(a.tint);
        return (
          <div key={key} className={`uic-topline${tint ? ` has-tint tint-${tint}` : ""}`}>
            {a.over ? <div className="uic-topline-over">{inline(a.over)}</div> : null}
            {a.value ? <div className="uic-topline-val">{memberText(a.value)}</div> : null}
            {a.label ? <div className="uic-topline-lbl">{inline(a.label)}</div> : null}
            {a.delta ? <div className={`uic-topline-delta${tone ? ` tone-${tone}` : ""}`}>{inline(a.delta)}</div> : null}
          </div>
        );
      }
      case "ui-text": {
        const role = ["jumbo", "display", "title", "heading", "body", "label", "caption", "micro"].includes((a.role || "").toLowerCase())
          ? a.role.toLowerCase()
          : "body";
        const tone = normalizeUiTone(a.tone);
        const content = node.text || "";
        if (!content) return null;
        return <div key={key} className={`uic-text role-${role}${tone ? ` tone-${tone}` : ""}`}>{inline(content)}</div>;
      }
      case "ui-badge": {
        const tone = normalizeUiTone(a.tone) || "neutral";
        return node.text ? <span key={key} className={`uic-badge tone-${tone}`}>{memberText(node.text)}</span> : null;
      }
      case "ui-context": {
        const content = a.text || node.text || "";
        return content ? <div key={key} className="uic-context">{inline(content)}</div> : null;
      }
      case "ui-divider":
        return <div key={key} className="uic-divider" />;
      case "ui-tear":
        return <div key={key} className="uic-tear" aria-hidden="true" />;
      case "ui-panel":
        return (
          <div key={key} className="uic-panel">
            {node.children.length
              ? node.children.map((c, i) => renderNode(c, `${key}.${i}`))
              : (node.text ? <div className="uic-text role-body">{inline(node.text)}</div> : null)}
          </div>
        );
      case "ui-section":
        return (
          <div key={key} className="uic-section">
            {a.title ? <div className="uic-section-title">{memberText(a.title)}</div> : null}
            {node.children.map((c, i) => renderNode(c, `${key}.${i}`))}
          </div>
        );
      case "ui-list": {
        const noDiv = (a.divider || "").toLowerCase() === "none";
        return (
          <div key={key} className={`uic-list${noDiv ? " no-divider" : ""}`}>
            {node.children.map((c, i) => renderNode(c, `${key}.${i}`))}
          </div>
        );
      }
      case "ui-grid": {
        const cols = a.cols === "3" ? 3 : 2;
        return (
          <div key={key} className={`uic-grid cols-${cols}`}>
            {node.children.map((c, i) => renderNode(c, `${key}.${i}`))}
          </div>
        );
      }
      case "ui-columns": {
        const facts = node.children.filter((c) => c.tag === "ui-fact").slice(0, 3);
        if (!facts.length) return null;
        return (
          <div key={key} className={`uic-columns cols-${Math.max(2, facts.length)}`}>
            {facts.map((f, i) => renderNode(f, `${key}.${i}`))}
          </div>
        );
      }
      case "ui-fact": {
        const tone = normalizeUiTone(a.tone);
        return (
          <div key={key} className="uic-fact">
            {a.label ? <span className="uic-fact-lbl">{memberText(a.label)}</span> : null}
            {a.value ? <span className={`uic-fact-val${tone ? ` tone-${tone}` : ""}`}>{memberText(a.value)}</span> : null}
          </div>
        );
      }
      case "ui-kv": {
        const tone = normalizeUiTone(a.tone);
        return (
          <div key={key} className="uic-kv">
            <span className="uic-kv-k">{inline(a.label || "")}</span>
            <span className={`uic-kv-v${tone ? ` tone-${tone}` : ""}`}>{memberText(a.value)}</span>
          </div>
        );
      }
      case "ui-total": {
        const tone = normalizeUiTone(a.tone);
        return (
          <div key={key} className="uic-total">
            <span className="uic-total-k">{memberText(a.label)}</span>
            <span className={`uic-total-v${tone ? ` tone-${tone}` : ""}`}>{memberText(a.value)}</span>
          </div>
        );
      }
      case "ui-item": {
        const tone = normalizeUiTone(a.tone);
        const action = parseUiAction(a.action, selectionMap);
        const isCopied = copiedKey === key;
        const lead = a.n
          ? <span className={`uic-rank${a.n === "1" ? " is-first" : ""}`}>{names(a.n)}</span>
          : a.initials
            ? <span className="uic-avatar sm">{initialsFrom(names(a.initials))}</span>
            : a.icon
              ? <span className="uic-item-ico"><UiIcon name={a.icon} size={15} /></span>
              : null;
        const inner = (
          <>
            {lead}
            <div className="uic-item-body">
              {a.title ? <div className="uic-item-title">{inline(a.title, !action)}</div> : null}
              {a.sub ? <div className="uic-item-sub">{inline(a.sub, !action)}</div> : null}
            </div>
            {isCopied ? (
              <span className="uic-badge tone-positive">{L(host.lang, "Copied", "已复制")}</span>
            ) : a.value ? (
              <span className={`uic-item-val${tone ? ` tone-${tone}` : ""}`}>{memberText(a.value, !action)}</span>
            ) : null}
          </>
        );
        if (action) {
          return (
            <button key={key} type="button" className="uic-item is-action"
              disabled={Boolean(host.receipt)}
              onClick={e => runAction(e.currentTarget, action, key, a.title || action.value, "default")}>
              {inner}
            </button>
          );
        }
        return <div key={key} className="uic-item">{inner}</div>;
      }
      case "ui-legend": {
        const tone = normalizeUiTone(a.tone) || "accent";
        return (
          <div key={key} className="uic-legend">
            <span className={`uic-legend-dot tone-${tone}`} />
            <span className="uic-legend-lbl">{inline(a.label || "")}</span>
            <span className="uic-legend-val">{memberText(a.value || a.share)}</span>
          </div>
        );
      }
      case "ui-track": {
        const isNow = parseUiBool(a.now);
        return (
          <div key={key} className={`uic-track${isNow ? " is-now" : ""}`}>
            {a.n ? <span className="uic-track-n">{names(a.n)}</span> : null}
            <div className="uic-item-body">
              <div className="uic-item-title">{memberText(a.title || "")}</div>
              {a.by ? <div className="uic-item-sub">{memberText(a.by)}</div> : null}
            </div>
            {a.length ? <span className="uic-track-len">{names(a.length)}</span> : null}
          </div>
        );
      }
      case "ui-faces": {
        const faces = node.children.filter((c) => c.tag === "ui-face");
        return (
          <div key={key} className="uic-faces">
            <div className="uic-face-stack">
              {faces.map((f, i) => {
                const fTone = normalizeUiAccent(f.attrs.tone);
                const name = names(f.attrs.name);
                return (
                  <span key={i} className={`uic-face-chip face-${fTone}`} title={name || undefined}>
                    {initialsFrom(name || "?")}
                  </span>
                );
              })}
            </div>
            {a.names ? <span className="uic-faces-names">{memberText(a.names)}</span> : null}
          </div>
        );
      }
      case "ui-chart":
        return <UiChart key={key} node={node} lang={host.lang} names={names} />;
      case "ui-meter":
        return <UiMeter key={key} node={node} names={names} />;
      case "ui-bar": {
        const amount = Math.max(0, parseUiNum(a.amount) ?? 0);
        const max = Math.max(1, parseUiNum(a.max) ?? 100);
        const pct = Math.min(100, (amount / max) * 100);
        const markVal = parseUiNum(a.mark);
        const markPct = markVal !== null ? Math.min(100, Math.max(0, (markVal / max) * 100)) : null;
        const tone = normalizeUiTone(a.tone);
        return (
          <div key={key} className="uic-level-bar">
            <div className="uic-level-head">
              <span className="uic-level-lbl">{memberText(a.label)}</span>
              <span className={`uic-level-val${tone ? ` tone-${tone}` : ""}`}>{memberText(a.value) || `${Math.round(pct)}%`}</span>
            </div>
            <div className="uic-progress-track">
              <div className="uic-progress-fill tone-accent" style={{ width: `${pct}%` }} />
              {markPct !== null ? <span className="uic-mark-tick" style={{ left: `${markPct}%` }} /> : null}
            </div>
          </div>
        );
      }
      case "ui-score": {
        const val = Math.max(0, parseUiNum(a.value) ?? 0);
        const max = Math.max(1, parseUiNum(a.max) ?? 100);
        const pct = Math.min(100, (val / max) * 100);
        const tone = normalizeUiTone(a.tone) || "accent";
        const dim = 68;
        const stroke = 6;
        const r = (dim - stroke) / 2;
        const circ = 2 * Math.PI * r;
        const dash = (pct / 100) * circ;
        return (
          <div key={key} className="uic-score">
            <div className="uic-ring-box" style={{ width: dim, height: dim }}>
              <svg width={dim} height={dim} viewBox={`0 0 ${dim} ${dim}`}>
                <circle cx={dim / 2} cy={dim / 2} r={r} fill="none" strokeWidth={stroke} className="uic-ring-track" />
                <circle cx={dim / 2} cy={dim / 2} r={r} fill="none" strokeWidth={stroke}
                  strokeDasharray={`${dash.toFixed(1)} ${circ.toFixed(1)}`}
                  strokeLinecap="round" transform={`rotate(-90 ${dim / 2} ${dim / 2})`}
                  className={`uic-ring-fill tone-${tone}`} />
              </svg>
              <span className="uic-ring-center lg">{names(a.value) || "0"}</span>
            </div>
            <div className="uic-score-meta">
              <div className="uic-score-val">{names(a.value) || "0"}<span className="uic-score-max"> / {names(a.max) || "100"}</span></div>
              {a.caption ? <div className="uic-score-cap">{memberText(a.caption)}</div> : null}
            </div>
          </div>
        );
      }
      case "ui-goal": {
        const amount = Math.max(0, parseUiNum(a.amount) ?? 0);
        const max = Math.max(1, parseUiNum(a.max) ?? 100);
        const pct = Math.min(100, (amount / max) * 100);
        const markVal = parseUiNum(a.mark);
        const markPct = markVal !== null ? Math.min(100, Math.max(0, (markVal / max) * 100)) : null;
        const tone = normalizeUiTone(a.tone) || "accent";
        return (
          <div key={key} className="uic-goal">
            {a.value ? <div className="uic-goal-val">{memberText(a.value)}</div> : null}
            <div className="uic-progress-track lg">
              <div className={`uic-progress-fill tone-${tone}`} style={{ width: `${pct}%` }} />
              {markPct !== null ? <span className="uic-mark-tick" style={{ left: `${markPct}%` }} /> : null}
            </div>
            {a.sub ? <div className="uic-goal-sub">{inline(a.sub)}</div> : null}
          </div>
        );
      }
      case "ui-timeline": {
        const events = node.children.filter((c) => c.tag === "ui-event");
        if (!events.length) return null;
        const hasAt = events.some((e) => Boolean(e.attrs.at));
        return (
          <div key={key} className={`uic-timeline${hasAt ? " has-at" : ""}`}>
            {events.map((ev, i) => {
              const ea = ev.attrs;
              const st = ["done", "now", "next", "plan"].includes((ea.state || "").toLowerCase()) ? ea.state.toLowerCase() : "next";
              return (
                <div key={i} className={`uic-event state-${st}`}>
                  {hasAt ? <span className="uic-event-at">{names(ea.at)}</span> : null}
                  <div className="uic-event-rail">
                    {ea.n ? <span className="uic-event-num">{names(ea.n)}</span> : <span className="uic-event-dot" />}
                    {i < events.length - 1 ? <span className="uic-event-line" /> : null}
                  </div>
                  <div className="uic-event-body">
                    <div className="uic-event-head">
                      <span className="uic-event-title">{inline(ea.title || "")}</span>
                      {ea.time ? <span className="uic-event-time">{names(ea.time)}</span> : null}
                    </div>
                    {ea.sub ? <div className="uic-event-sub">{inline(ea.sub)}</div> : null}
                  </div>
                </div>
              );
            })}
          </div>
        );
      }
      case "ui-days": {
        const days = node.children.filter((c) => c.tag === "ui-day").slice(0, 7);
        if (!days.length) return null;
        return (
          <div key={key} className="uic-days" style={{ "--uic-days-cols": days.length } as CSSProperties}>
            {days.map((d, i) => {
              const da = d.attrs;
              const isNow = parseUiBool(da.now);
              const dot = ["fill", "outline", "off"].includes((da.dot || "").toLowerCase()) ? da.dot.toLowerCase() : "";
              return (
                <div key={i} className={`uic-day${isNow ? " is-now" : ""}`}>
                  <span className="uic-day-lbl">{names(da.label)}</span>
                  {da.icon ? (
                    <span className="uic-day-ico"><UiIcon name={da.icon} size={16} /></span>
                  ) : dot ? (
                    <span className={`uic-day-dot dot-${dot}`} />
                  ) : null}
                  {da.value ? <span className="uic-day-val">{names(da.value)}</span> : null}
                  {da.sub ? <span className="uic-day-sub">{names(da.sub)}</span> : null}
                </div>
              );
            })}
          </div>
        );
      }
      case "ui-daybar": {
        const segs = node.children.filter((c) => c.tag === "ui-seg");
        const total = segs.reduce((acc, s) => acc + Math.max(0, parseUiNum(s.attrs.value) ?? 0), 0) || 1;
        return (
          <div key={key} className="uic-daybar">
            {a.label ? <div className="uic-daybar-lbl">{memberText(a.label)}</div> : null}
            <div className="uic-seg-track lg">
              {segs.map((s, i) => {
                const v = Math.max(0, parseUiNum(s.attrs.value) ?? 0);
                const off = parseUiBool(s.attrs.off);
                const sTone = off ? "faint" : (normalizeUiTone(s.attrs.tone) || "accent");
                return <div key={i} className={`uic-seg tone-${sTone}`} style={{ width: `${(v / total) * 100}%` }} title={names(s.attrs.label) || undefined} />;
              })}
            </div>
            {a.from || a.mid || a.to ? (
              <div className="uic-daybar-ticks">
                <span>{names(a.from)}</span>
                <span>{names(a.mid)}</span>
                <span>{names(a.to)}</span>
              </div>
            ) : null}
          </div>
        );
      }
      case "ui-route": {
        const isNames = parseUiBool(a.names);
        return (
          <div key={key} className={`uic-route${isNames ? " is-names" : ""}`}>
            <div className="uic-route-end">
              <div className="uic-route-code">{names(a.from)}</div>
              {a.fromsub ? <div className="uic-route-sub">{names(a.fromsub)}</div> : null}
            </div>
            <div className="uic-route-mid">
              <div className="uic-route-rail">
                <span className="uic-route-dot" />
                <span className="uic-route-dash" />
                {a.icon ? <span className="uic-route-ico"><UiIcon name={a.icon} size={14} /></span> : null}
                <span className="uic-route-dash" />
                <span className="uic-route-dot" />
              </div>
              {a.note ? <div className="uic-route-note">{names(a.note)}</div> : null}
            </div>
            <div className="uic-route-end right">
              <div className="uic-route-code">{names(a.to)}</div>
              {a.tosub ? <div className="uic-route-sub">{names(a.tosub)}</div> : null}
            </div>
          </div>
        );
      }
      case "ui-versus": {
        const homeTone = normalizeUiTone(a.hometone);
        const awayTone = normalizeUiTone(a.awaytone);
        return (
          <div key={key} className="uic-versus">
            <div className="uic-vs-side">
              <div className={`uic-vs-name${homeTone ? ` tone-${homeTone}` : ""}`}>{names(a.home)}</div>
              {a.homesub ? <div className="uic-vs-sub">{names(a.homesub)}</div> : null}
            </div>
            <div className="uic-vs-center">
              {a.score ? <div className="uic-vs-score">{names(a.score)}</div> : null}
              {a.note ? <div className="uic-vs-note">{names(a.note)}</div> : null}
            </div>
            <div className="uic-vs-side right">
              <div className={`uic-vs-name${awayTone ? ` tone-${awayTone}` : ""}`}>{names(a.away)}</div>
              {a.awaysub ? <div className="uic-vs-sub">{names(a.awaysub)}</div> : null}
            </div>
          </div>
        );
      }
      case "ui-group": {
        const name = a.name || key;
        const opts = node.children.filter((c) => c.tag === "ui-option");
        if (!opts.length) return null;
        const current = Object.prototype.hasOwnProperty.call(groupPicks, name) ? groupPicks[name] : "";
        return (
          <div key={key} className="uic-group">
            {a.label ? <div className="uic-group-lbl">{memberText(a.label)}</div> : null}
            <div className="uic-chips" role="radiogroup" aria-label={names(a.label || name)}>
              {opts.map((opt, i) => {
                const val = opt.attrs.value || opt.text;
                const active = current === val;
                const disabled = parseUiBool(opt.attrs.disabled) || Boolean(host.receipt);
                return (
                  <button key={i} type="button" role="radio" aria-checked={active ? "true" : "false"}
                    disabled={disabled} className={`uic-chip${active ? " is-active" : ""}`}
                    onClick={e => {
                      const nextGroups = { ...groupPicks, [name]: val };
                      setGroupPicks(nextGroups);
                      if (a.action) {
                        const nextMap = { ...selectionMap, [name]: val };
                        const act = parseUiAction(a.action, nextMap);
                        runAction(e.currentTarget, act, `${key}:${i}`, opt.text || val, "default");
                      }
                    }}>
                    {memberText(opt.text || val, false)}
                  </button>
                );
              })}
            </div>
          </div>
        );
      }
      case "ui-checklist": {
        const name = a.name || key;
        const opts = node.children.filter((c) => c.tag === "ui-option");
        if (!opts.length) return null;
        const checkedList = Object.prototype.hasOwnProperty.call(checklistPicks, name) ? checklistPicks[name] : [];
        const checkedSet = new Set(checkedList);
        return (
          <div key={key} className="uic-checklist">
            {a.title ? <div className="uic-group-lbl">{memberText(a.title)}</div> : null}
            {opts.map((opt, i) => {
              const val = opt.attrs.value || opt.text;
              const on = checkedSet.has(val);
              const disabled = parseUiBool(opt.attrs.disabled) || Boolean(host.receipt);
              return (
                <button key={i} type="button" role="checkbox" aria-checked={on ? "true" : "false"}
                  disabled={disabled} className={`uic-check-row${on ? " is-done" : ""}`}
                  onClick={e => {
                    const nextList = on ? checkedList.filter((item) => item !== val) : [...checkedList, val];
                    setChecklistPicks((prev) => ({ ...prev, [name]: nextList }));
                    if (a.action) {
                      const nextMap = { ...selectionMap, [name]: nextList.join(", ") };
                      const act = parseUiAction(a.action, nextMap);
                      runAction(e.currentTarget, act, `${key}:${i}`, opt.text || val, "default");
                    }
                  }}>
                  <span className={`uic-check-box${on ? " is-on" : ""}`}>
                    {on ? <UiIcon name="check" size={12} /> : null}
                  </span>
                  <span className="uic-check-lbl">{memberText(opt.text || val, false)}</span>
                </button>
              );
            })}
          </div>
        );
      }
      case "ui-nudge": {
        const btns = node.children.filter((c) => c.tag === "ui-button");
        return (
          <div key={key} className="uic-nudge">
            <div className="uic-nudge-top">
              {a.icon ? <span className="uic-header-ico"><UiIcon name={a.icon} size={16} /></span> : null}
              <div className="uic-header-text">
                {a.title ? <div className="uic-title">{inline(a.title)}</div> : null}
                {a.sub ? <div className="uic-sub">{inline(a.sub)}</div> : null}
              </div>
            </div>
            {btns.length ? renderButtons(btns, `${key}:acts`) : null}
          </div>
        );
      }
      case "ui-actions": {
        const btns = node.children.filter((c) => c.tag === "ui-button").slice(0, 3);
        if (!btns.length) return null;
        return renderButtons(btns, key);
      }
      default:
        return null;
    }
  };

  const renderReceipt = (key: string) => {
    if (!host.receipt) return null;
    const toneCls = host.receipt.style === "primary" ? " tone-primary" : host.receipt.style === "danger" ? " tone-danger" : "";
    const clock = formatClock(host.receipt.ts || host.fallbackTs);
    return (
      <div key={key} className={`icard-receipt${toneCls}`}>
        <span className="icard-receipt-left"><CheckReceiptIcon /><span>{memberText(host.receipt.doneLabel || host.receipt.label)}</span></span>
        {clock ? <span className="icard-receipt-time">{clock}</span> : null}
      </div>
    );
  };

  const renderButtons = (btns: UiNode[], key: string) => {
    if (host.receipt) return renderReceipt(key);
    return (
      <div key={key} className="uic-actions">
        {btns.map((b, i) => {
          const bKey = `${key}:${i}`;
          const kind = ["primary", "secondary", "plain", "danger"].includes((b.attrs.kind || "").toLowerCase())
            ? b.attrs.kind.toLowerCase()
            : "secondary";
          const size = (b.attrs.size || "").toLowerCase() === "sm" ? "sm" : "md";
          const action = parseUiAction(b.attrs.action, selectionMap);
          const label = b.text || "";
          const isCopied = copiedKey === bKey;
          const mappedStyle = kind === "primary" ? "primary" : kind === "danger" ? "danger" : "default";
          return (
            <button key={bKey} type="button" className={`uic-btn kind-${kind} size-${size}${isCopied ? " is-copied" : ""}`}
              disabled={!action}
              onClick={e => runAction(e.currentTarget, action, bKey, label, mappedStyle)}>
              {isCopied ? <UiIcon name="check" size={14} /> : null}
              <span>{isCopied ? L(host.lang, "Copied", "已复制") : memberText(label, false)}</span>
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <FoldingCard open={!host.receipt} trackFold={host.trackFold} className="uic-card" data-accent={accent} data-widget-msg={host.msgId}>
      {root.children.map((child, idx) => renderNode(child, `r.${idx}`))}
      {host.receipt && !initialState.hasActionHost ? renderReceipt("r.receipt") : null}
      {pendingPrompt ? (
        <div className="widget-confirm" role="region" tabIndex={-1}
          ref={confirm}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.repeat) return;
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              cancelPrompt();
            } else if (e.key === "Enter" && e.target === e.currentTarget) {
              e.preventDefault();
              e.currentTarget.querySelector<HTMLButtonElement>(".primary")?.click();
            }
          }} aria-label={L(host.lang, "Confirm message", "确认发送消息")}>
          <div key={pendingPrompt.text} className="widget-confirm-text" tabIndex={0}>{pendingPrompt.text}</div>
          <div className="widget-confirm-actions">
            <button type="button" className="widget-confirm-btn" onClick={cancelPrompt}>
              {L(host.lang, "Cancel", "取消")}
            </button>
            <button type="button" className="widget-confirm-btn primary" onClick={() => {
              setPendingPrompt(undefined);
              host.onSendPrompt(pendingPrompt.text);
            }}>
              {L(host.lang, "Send", "发送")}
            </button>
          </div>
        </div>
      ) : null}
    </FoldingCard>
  );
}
