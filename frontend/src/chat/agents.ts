// Shared HTML/glyph utilities, agent mention resolution, user text rendering, board formatting,
// and persistent image dimension caching for the chat page.
import type { Atom } from "../markdown/source";
import { boardBody, boardWho, FENCE_RE, L, mentionsIn, sameOriginFetchUrl } from "./format";
import type { AgentRef, AppState, BoardPost, MediaAttachment, MemberLook } from "./types";

export const esc = (s: unknown): string => window.SwarmMarkdown.escapeHtml(String(s ?? ""));

export const sym = (name: string, size = 18): string => {
  const icons = window.SWARM_ICONS;
  const fallback = icons && !icons.has(name) ? "build" : name;
  return `<span class="sym" style="--sym-size:${size}px" aria-hidden="true">${esc(fallback)}</span>`;
};

// Every spinner on the page rotates on one shared 800 ms clock so two that mount at different
// moments stay in phase instead of looking out of sync (DESIGN.md "Loading spinners").
const SPIN_PERIOD = 800;
export function lockSpinner(el: Element): void {
  const htmlEl = el as HTMLElement;
  if (!htmlEl || htmlEl.dataset.spinLocked) return;
  htmlEl.dataset.spinLocked = "1";
  htmlEl.style.setProperty("--spin-delay", `-${Math.round(performance.now() % SPIN_PERIOD)}ms`);
}

export function lockSpinnersIn(node: Node): void {
  if (!(node instanceof Element)) return;
  if (node.classList.contains("spinner")) lockSpinner(node);
  node.querySelectorAll(".spinner").forEach(lockSpinner);
}

export function installSpinnerObserver(root: HTMLElement): void {
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) lockSpinnersIn(n);
    }
  }).observe(root, { childList: true, subtree: true });
}

export function toolIconHtml(name: string, size: number): string {
  return sym(name, size);
}

export function resolveMediaUrl(url: string | undefined): string {
  if (!url) return "";
  if (/^(swarm:|https?:|blob:|data:|demo\/)/i.test(url)) return url;
  if (url.startsWith("/v1/")) return `swarm://api${url}`;
  return url;
}

export function renderStateGlyph(st: string, color: string): string {
  if (st === "working") {
    return `<span class="state-glyph"><span class="spinner sm" aria-label="Working"></span></span>`;
  }
  if (st === "asking") {
    return `<span class="state-glyph"><span class="state-dot" style="background:var(--warn)"></span></span>`;
  }
  if (st === "waiting") {
    return `<span class="state-glyph"><span class="state-ring" style="--glyph-color:${esc(color)}"></span></span>`;
  }
  return `<span class="state-glyph"><span class="state-ring" style="--glyph-color:var(--ink3)"></span></span>`;
}

// Single attached_outputs image box: fitted inside 380 x 300 (min 160 x 110) when dimensions
// are known before paint; otherwise CSS holds a fixed 4:3 frame so loading never shifts scroll.
const ATT_IMG_MAX_W = 380, ATT_IMG_MAX_H = 300, ATT_IMG_MIN_W = 160, ATT_IMG_MIN_H = 110;
export function attSingleBox(w: number, h: number): { w: number; h: number } | null {
  w = Number(w);
  h = Number(h);
  if (!(w > 0 && h > 0)) return null;
  const scale = Math.min(1, ATT_IMG_MAX_W / w, ATT_IMG_MAX_H / h);
  let bw = Math.round(w * scale);
  let bh = Math.round(h * scale);
  if (bw < ATT_IMG_MIN_W) {
    const up = Math.min(ATT_IMG_MIN_W / Math.max(bw, 1), ATT_IMG_MAX_H / Math.max(bh, 1));
    bw = Math.round(bw * up);
    bh = Math.round(bh * up);
  }
  if (bh < ATT_IMG_MIN_H) {
    const up = Math.min(ATT_IMG_MIN_H / Math.max(bh, 1), ATT_IMG_MAX_W / Math.max(bw, 1));
    bw = Math.round(bw * up);
    bh = Math.round(bh * up);
  }
  return {
    w: Math.max(ATT_IMG_MIN_W, Math.min(ATT_IMG_MAX_W, bw)),
    h: Math.max(ATT_IMG_MIN_H, Math.min(ATT_IMG_MAX_H, bh)),
  };
}

// A lone picture's box, from the size the runner or the composer gave it: fitted into 280 x 260
// (never enlarged), at least 80 x 60, so the conversation keeps its length while the picture loads.
const MEDIA_MAX_W = 280, MEDIA_MAX_H = 260, MEDIA_MIN_W = 80, MEDIA_MIN_H = 60;
export function singleMediaBox(m: Pick<MediaAttachment, "w" | "h">): { w: number; h: number } | null {
  const w = Number(m.w), h = Number(m.h);
  if (!(w > 0 && h > 0)) return null;
  const scale = Math.min(1, MEDIA_MAX_W / w, MEDIA_MAX_H / h);
  return {
    w: Math.round(Math.min(MEDIA_MAX_W, Math.max(MEDIA_MIN_W, w * scale))),
    h: Math.round(Math.min(MEDIA_MAX_H, Math.max(MEDIA_MIN_H, h * scale))),
  };
}

// Persistent natural image dimensions for zero-shift reloads.
const IMG_DIMS_KEY = "swarm.imgDims.v1";
const IMG_DIMS_MAX = 300;
let sessionImgDims: Record<string, [number, number]> = Object.create(null);

function readStoredImgDims(): Record<string, [number, number]> {
  try {
    const raw = window.localStorage && window.localStorage.getItem(IMG_DIMS_KEY);
    if (!raw) return Object.create(null);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return Object.create(null);
    const out: Record<string, [number, number]> = Object.create(null);
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v) && Number(v[0]) > 0 && Number(v[1]) > 0) {
        out[k] = [Number(v[0]), Number(v[1])];
      }
    }
    return out;
  } catch {
    return Object.create(null);
  }
}

export function reloadSessionImgDims(): void {
  sessionImgDims = readStoredImgDims();
}

export function cachedImgDims(url: string): { w: number; h: number } | null {
  const d = url ? sessionImgDims[url] : null;
  return d ? { w: d[0], h: d[1] } : null;
}

export function rememberImgDims(url: string, w: number, h: number): void {
  if (!url || url.startsWith("data:") || !(w > 0 && h > 0)) return;
  try {
    if (!window.localStorage) return;
    const cur = readStoredImgDims();
    const prev = cur[url];
    if (prev && prev[0] === w && prev[1] === h) return;
    delete cur[url];
    cur[url] = [Math.round(w), Math.round(h)];
    const keys = Object.keys(cur);
    if (keys.length > IMG_DIMS_MAX) {
      for (const k of keys.slice(0, keys.length - IMG_DIMS_MAX)) delete cur[k];
    }
    window.localStorage.setItem(IMG_DIMS_KEY, JSON.stringify(cur));
  } catch {
    // ignore storage quota errors
  }
}

reloadSessionImgDims();

export function installImageArrivalListener(root: HTMLElement, isArriving?: () => boolean): void {
  const shownPictures = new Set<string>();
  root.addEventListener("error", e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.matches(".agent-body .md-img-frame > img[data-md-img]") || img.closest("a")) return;
    const src = img.getAttribute("src");
    if (!src) return;
    const frame = img.parentElement!;
    const lang = document.documentElement.dataset.lang === "zh" ? "zh" : "en";
    const retry = frame.querySelector<HTMLButtonElement>(".md-img-retry") || document.createElement("button");
    retry.type = "button";
    retry.className = "md-img-retry";
    retry.dataset.description = img.alt || L(lang, "Image unavailable", "图片加载失败");
    retry.ariaLabel = L(lang, "Try again", "重试");
    retry.disabled = false;
    retry.onclick = () => {
      retry.disabled = true;
      retry.ariaLabel = L(lang, "Loading…", "加载中…");
      // WebKit ignores a repeated assignment of the failed URL.
      img.removeAttribute("src");
      img.setAttribute("src", src);
    };
    if (!retry.parentElement) frame.append(retry);
  }, true);
  document.addEventListener("load", (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    if (img.matches("[data-md-img]")) img.parentElement?.querySelector(".md-img-retry")?.remove();
    const attrSrc = img.getAttribute("src") || "";
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      rememberImgDims(attrSrc, img.naturalWidth, img.naturalHeight);
    }
    const src = img.currentSrc || img.src;
    if (!src || src.startsWith("data:") || shownPictures.has(src)) return;
    shownPictures.add(src);
    if (img.width < 48 || img.height < 48 || root.classList.contains("arriving") || isArriving?.()) return;
    img.classList.add("arrive");
  }, true);
}

// Same expression as `markdown/render.ts` and `AppModel.agentIDPattern` (checked by design-lint.js).
const AGENT_ID_RE = /(^|[^A-Za-z0-9_@./&#-])(`?)@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)\2/g;

export const BOARD_DIR_GLYPH: Record<string, string> = {
  in: "south_west",
  out: "north_east",
  spawn: "person_add",
};

export function leadingMentions(text: string | undefined): string[] {
  const m = String(text || "").match(/^\s*(?:@[\w.#-]+[ \t,，]*)+/);
  return m ? mentionsIn(m[0]) : [];
}

export function plainMarkdown(text: string | undefined): string {
  return String(text || "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/(\*\*|__|`|~~)/g, "")
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$)/g, "$1$2");
}

export function firstLine(body: string | undefined): { line: string; more: boolean } {
  const text = plainMarkdown(body).trim();
  if (!text) return { line: "", more: false };
  const cut = text.indexOf("\n");
  const line = (cut < 0 ? text : text.slice(0, cut)).replace(/\s+/g, " ").trim();
  const more = cut >= 0 && text.slice(cut).trim().length > 0;
  return { line: more ? line.replace(/[\s.,;:!?。，、；：！？…]+$/u, "") : line, more };
}

export function boardMessagePayload(p: BoardPost) {
  const out = p.dir === "out";
  const who = out
    ? (leadingMentions(p.text).length ? leadingMentions(p.text) : (p.to || [])).map(boardWho)
    : [boardWho(p.agent || "")];
  return {
    dir: p.dir || "in",
    who: who.filter(Boolean).map((w) => (w === "all" ? "All" : w)),
    seq: typeof p.seq === "number" ? p.seq : -1,
    done: Boolean(p.done),
    ts: typeof p.ts === "number" ? p.ts : 0,
    title: p.title || "",
    text: boardBody(p),
  };
}

export const QUOTE_CHEVRON_SVG = `<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.25L6 7.75l3.5-3.5"/></svg>`;

export interface AgentHelpers {
  cloneHtml: (size: number) => string;
  memberMarkHtml: (member: MemberLook, size?: number) => string;
  agentRef: (token: string | undefined, byLabel?: boolean) => AgentRef | null;
  agentChipHtml: (ref: AgentRef, labelHtml?: string | null, markHtml?: string, extraClass?: string) => string;
  agentTextHtml: (text: string, opts?: { interactive?: boolean }) => string;
  agentNames: (text?: string) => string;
  membersKey: () => string;
  refreshMemberHints: () => void;
  relevantMembersKey: (text: string | undefined, requireBacktick: boolean) => string;
  memberChipHtml: (name: string, extraClass?: string, subagent?: boolean) => string;
  boardWhoHtml: (post: BoardPost) => string;
  renderUserSegment: (src: string, atom: Atom | false, allowSlash: boolean) => string;
  userTextHtml: (text: string | undefined, brief?: boolean, id?: string) => string;
  loadAgentLabels: (tries?: number) => void;
  agentLabelsMissed: () => void;
}

interface LabelsResponse {
  labels?: Record<string, string>;
  looks?: Record<string, MemberLook>;
  pending?: boolean;
}

export function createAgentHelpers(deps: {
  appState: AppState;
  openQuoteFolds: Set<string>;
  onLooksChanged: () => void;
}): AgentHelpers {
  const { appState, openQuoteFolds, onLooksChanged } = deps;

  // A state-only patch updates badge corners without replacing the selected
  // Markdown or the enclosing React portal. Keep any visible hint in sync.
  function refreshHint(chip: HTMLElement) {
    const ref = agentRef(chip.dataset.openMember, false);
    if (!ref?.known) return;
    const lang = appState.lang;
    const phase = ref.look.state;
    chip.toggleAttribute("data-peer-failed", phase === "failed");
    const status = phase === "asking" ? L(lang, "Needs input", "等待回复") :
      phase === "working" ? L(lang, "Working", "处理中") :
      phase === "failed" ? L(lang, "Failed", "失败") :
      phase === "offline" ? L(lang, "Offline", "已离线") :
      phase === "waiting" ? L(lang, "Waiting", "等待中") :
      phase === "idle" || phase === "still" ? L(lang, "Idle", "空闲") : "";
    chip.title = ["@" + ref.id, status, ref.look.unread ? L(lang, "Unread", "未读") : ""].filter(Boolean).join("\n");
  }
  const chipSelector = ".member-ref[data-open-member]";
  function refreshMemberHints() {
    for (const el of document.querySelectorAll<HTMLElement>(`.turn-source-who ${chipSelector}, ${chipSelector}:is(:focus, :hover)`)) refreshHint(el);
  }
  document.addEventListener("pointerover", e => {
    if (e.pointerType === "touch" || !(e.target instanceof Element)) return;
    const chip = e.target.closest<HTMLElement>(chipSelector);
    if (chip && !document.documentElement.matches(".hover-suspended,.has-selection,.is-selecting")) refreshHint(chip);
  });
  document.addEventListener("focusin", e => {
    if (e.target instanceof HTMLElement && e.target.matches(chipSelector)) refreshHint(e.target);
  });

  function cloneHtml(size: number): string {
    const look = appState.look;
    return look && look.shape ? window.Badge.svg({ shape: look.shape, color: look.color, hollow: true }, size) : "";
  }

  function memberMarkHtml(member: MemberLook, size?: number): string {
    const look = {
      conversation: member.conversation,
      id: member.id,
      name: member.name,
      shape: member.shape,
      color: member.color,
      hollow: !!member.hollow,
    };
    return `<span class="member-ref-icon">${window.Badge.svg(look, size || 18)}</span>`;
  }

  let agentLabelsAt = 0;

  function appJSON(path: string): Promise<LabelsResponse | null> {
    if (window.location && window.location.protocol === "swarm:") {
      return fetch(sameOriginFetchUrl(path)).then((r) => (r.ok ? (r.json() as Promise<LabelsResponse>) : null));
    }
    return Promise.resolve((window.SwarmDemoComplete ? window.SwarmDemoComplete(path) : null) as LabelsResponse | null);
  }

  function membersKey(): string {
    return (appState.agentLooksKey || "") + "|" + appState.members
      .map((m) => `${m.name}:${m.label || ""}:${m.conversation || m.id || ""}:${m.color || ""}:${m.shape || ""}`)
      .join(",");
  }

  function loadAgentLabels(tries?: number): void {
    agentLabelsAt = Date.now();
    appJSON("/v1/agent-labels").then((res) => {
      if (!res) throw new Error("no labels");
      if (res.labels) appState.agentLabels = res.labels;
      if (res.looks) {
        const json = JSON.stringify(res.looks);
        let h = 5381;
        for (let i = 0; i < json.length; i += 1) h = ((h * 33) ^ json.charCodeAt(i)) >>> 0;
        const key = Object.keys(res.looks).length + ":" + h.toString(36);
        if (key !== appState.agentLooksKey) {
          appState.agentLooks = res.looks;
          appState.agentLooksKey = key;
          window.SwarmMarkdown.contextKey = membersKey();
          onLooksChanged();
          window.dispatchEvent(new Event("agentlooks"));
        }
      }
      if (res.pending && (tries || 0) < 6) setTimeout(() => loadAgentLabels((tries || 0) + 1), 2000);
    }).catch(() => {
      if ((tries || 0) < 5) setTimeout(() => loadAgentLabels((tries || 0) + 1), 1500);
    });
  }

  function agentLabelsMissed(): void {
    if (Date.now() - agentLabelsAt <= 20000) return;
    agentLabelsAt = Date.now();
    setTimeout(() => loadAgentLabels(4), 0);
  }

  function agentRef(token: string | undefined, byLabel = true): AgentRef | null {
    const id = String(token || "").trim().replace(/^@/, "");
    if (!id) return null;
    const member = appState.members.find((m) => m.name === id || (m.conversation || m.id) === id) ||
      (byLabel ? appState.members.find((m) => m.label && m.label === id) : null);
    if (member && member.name) {
      return { id: member.name, conv: member.conversation || member.id || "", label: member.label || member.name, look: member, known: true };
    }
    const looks = appState.agentLooks || {};
    const agent = looks[id] || (byLabel ? Object.values(looks).find((a) => a.label === id) : null);
    if (agent) {
      return { id: agent.name || id, conv: agent.conversation || "", label: agent.label || agent.name || id, look: agent, known: true };
    }
    agentLabelsMissed();
    return { id, conv: "", label: id, look: {}, known: false };
  }

  function agentChipHtml(ref: AgentRef, labelHtml?: string | null, markHtml?: string, extraClass?: string): string {
    const name = labelHtml != null ? labelHtml : esc(ref.label);
    const failure = ref.look.state === "failed" ? " data-peer-failed" : "";
    const open = ref.conv ? ` role="link" tabindex="0" data-open-member="${esc(ref.conv)}"${failure}` : "";
    return `<span class="member-ref${ref.known ? "" : " unknown"}${extraClass ? ` ${extraClass}` : ""}"${open} title="@${esc(ref.id)}">` +
      `${markHtml || memberMarkHtml(ref.look)}<span class="member-ref-name">${name}</span></span>`;
  }

  function formatMentions(src: string, text: (s: string) => string, mention: (ref: AgentRef) => string): string {
    if (!src.includes("@")) return text(src);
    let out = "";
    let last = 0;
    AGENT_ID_RE.lastIndex = 0;
    for (let m: RegExpExecArray | null; (m = AGENT_ID_RE.exec(src));) {
      const ref = agentRef(m[3], false);
      if (!ref?.known) continue;
      const at = m.index + m[1].length;
      out += text(src.slice(last, at)) + mention(ref);
      last = m.index + m[0].length;
    }
    return out + text(src.slice(last));
  }

  function agentTextHtml(text: string, { interactive = true } = {}): string {
    return formatMentions(String(text || ""), esc, ref => agentChipHtml(interactive ? ref : { ...ref, conv: "" }));
  }

  // Plain text for accessible names and compact figure labels.
  function agentNames(text = ""): string {
    return formatMentions(text, s => s, ref => ref.label);
  }

  window.SwarmMarkdown.mention = (id: string) => {
    const ref = agentRef(id, false);
    return ref && ref.known ? agentChipHtml(ref) : null;
  };
  window.SwarmMarkdown.conversationLink = (conv: string, labelHtml: string) => {
    const ref = agentRef(conv)!;
    if (ref.known) return agentChipHtml({ ...ref, conv: ref.conv || conv });
    return agentChipHtml({ ...ref, conv, known: true }, labelHtml);
  };

  function relevantMembersKey(text: string | undefined, requireBacktick: boolean): string {
    if (!text || (!appState.members.length && !appState.agentLooksKey)) return "";
    const hasAt = text.includes("@");
    const hasConv = text.includes("conversation://");
    if (requireBacktick && !hasAt && !hasConv) return "";
    const tokens = new Set<string>();
    if (hasAt) {
      AGENT_ID_RE.lastIndex = 0;
      for (let m: RegExpExecArray | null; (m = AGENT_ID_RE.exec(text));) {
        if (m[3]) tokens.add(m[3]);
      }
    }
    if (hasConv) {
      const convRe = /conversation:\/\/([A-Za-z0-9_-]+)/g;
      for (let m: RegExpExecArray | null; (m = convRe.exec(text));) {
        if (m[1]) tokens.add(m[1]);
      }
    }
    if (!tokens.size) {
      if (requireBacktick) return "";
      let out = "";
      for (const m of appState.members) {
        const conv = m.conversation || m.id || "";
        if ((m.name && text.includes(m.name)) || (conv && text.includes(conv))) {
          out += `${m.name}:${m.label || ""}:${m.conversation || m.id || ""}:${m.color || ""}:${m.shape || ""},`;
        }
      }
      return out;
    }
    const looks = appState.agentLooks || {};
    let out = "";
    for (const token of tokens) {
      const member = appState.members.find((m) => m.name === token || (m.conversation || m.id) === token);
      if (member && member.name) {
        out += `${token}=m:${member.name}:${member.label || ""}:${member.conversation || member.id || ""}:${member.color || ""}:${member.shape || ""};`;
        continue;
      }
      const agent = looks[token] || (hasConv ? Object.values(looks).find((a) => a.conversation === token) : undefined);
      if (agent) {
        out += `${token}=l:${agent.name || token}:${agent.label || ""}:${agent.conversation || ""}:${agent.color || ""}:${agent.shape || ""};`;
      } else {
        out += `${token}=?;`;
      }
    }
    return out;
  }

  function memberChipHtml(name: string, extraClass?: string, subagent?: boolean): string {
    const ref = agentRef(boardWho(name)) || { id: "", conv: "", label: "", look: {}, known: false };
    const isMember = ref.known && appState.members.some((m) => m.name === ref.id);
    const clone = !isMember && subagent ? cloneHtml(18) : "";
    const mark = clone ? `<span class="member-ref-icon">${clone}</span>` : "";
    return agentChipHtml(ref, null, mark, `board-who${extraClass ? ` ${extraClass}` : ""}`);
  }

  function boardWhoHtml(post: BoardPost): string {
    if (post.dir !== "out") {
      const who = boardWho(post.agent || "");
      if (!who) return "";
      const done = post.done ? `<span class="msg-done" aria-label="Done">${sym("check", 14)}</span>` : "";
      return memberChipHtml(who, "lead", post.subagent) + done;
    }
    const to = (leadingMentions(post.text).length ? leadingMentions(post.text) : (post.to || [])).map(boardWho);
    if (!to.length) return `<span class="board-who lead plain">Board</span>`;
    return to.map((w) => (w === "all" || w.startsWith("#")
      ? `<span class="board-who lead plain">${esc(w === "all" ? "All" : w)}</span>`
      : memberChipHtml(w, "lead"))).join("");
  }

  const MENTION_ATOM = Object.assign(/@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)/y, {
    html(m: RegExpExecArray): string {
      const member = appState.members.find((x) => x.name === m[1]);
      const label = (member && member.label) || appState.agentLabels[m[1]];
      return label && label !== m[1]
        ? `<span class="mention-chip" title="${esc(m[1])}">@${esc(label)}</span>`
        : esc(m[0]);
    },
  });

  const BRIEF_AGENT_ATOM: Atom = Object.assign(/@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)|\[([^\]\n]+)\]\(conversation:\/\/([A-Za-z0-9_-]+)\/?\)/y, {
    html(m: RegExpExecArray): string {
      if (m[3]) return window.SwarmMarkdown.conversationLink?.(m[3], esc(m[2])) || esc(m[0]);
      return window.SwarmMarkdown.mention?.(m[1]) || MENTION_ATOM.html(m);
    },
  });

  function renderUserSegment(src: string, atom: Atom | false, allowSlash: boolean): string {
    const html = window.SwarmMarkdown.renderSource(src, atom || undefined);
    return allowSlash ? html.replace(/^\/([A-Za-z0-9][\w:.-]*)/, (all: string) => `<span class="slash-chip">${all}</span>`) : html;
  }

  function userTextHtml(text: string | undefined, brief?: boolean, id?: string): string {
    const raw = String(text || "").replace(/\r\n?/g, "\n");
    const atom = brief ? BRIEF_AGENT_ATOM : MENTION_ATOM;
    if (!id || !/^\s*>/m.test(raw)) {
      return renderUserSegment(raw, atom, true);
    }
    const lines = raw.split("\n");
    const segs: { kind: "quote" | "text"; lines: string[] }[] = [];
    let fence = "";
    let buf: string[] = [];
    let kind: "quote" | "text" | "" = "";
    const flush = () => {
      if (!buf.length || !kind) return;
      segs.push({ kind, lines: buf });
      buf = [];
    };
    for (const line of lines) {
      const fm = FENCE_RE.exec(line);
      if (fm) {
        if (!fence) fence = fm[1][0].repeat(fm[1].length);
        else if (line.trimStart().startsWith(fence) && !line.trimStart().slice(fence.length).trim()) fence = "";
        if (kind !== "text") { flush(); kind = "text"; }
        buf.push(line);
        continue;
      }
      const nextKind: "quote" | "text" = !fence && /^\s*(?:>\s?)+/.test(line) ? "quote" : "text";
      if (nextKind !== kind) { flush(); kind = nextKind; }
      buf.push(line);
    }
    flush();
    if (!segs.some((s) => s.kind === "quote")) return renderUserSegment(raw, atom, true);

    let quoteIdx = 0;
    const out: string[] = [];
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      const sep = i > 0 ? ((segs[i - 1].kind === "quote" || seg.kind === "quote") ? `<span class="user-quote-nl">\n</span>` : "\n") : "";
      if (seg.kind === "quote") {
        const foldKey = `${id}:${quoteIdx++}`;
        const isOpen = openQuoteFolds.has(foldKey);
        const qHtml = window.SwarmMarkdown.renderSource(seg.lines.join("\n"), atom);
        out.push(sep +
          `<span class="user-quote-fold${isOpen ? " open" : ""}" data-quote-fold="${esc(foldKey)}">` +
            `<span class="user-quote-body">${qHtml}</span>` +
            `<span class="user-quote-toggle" role="button" tabindex="0" aria-label="Toggle quote" aria-expanded="${isOpen ? "true" : "false"}">${QUOTE_CHEVRON_SVG}</span>` +
          `</span>`);
      } else {
        let leadBlank = 0;
        if (i > 0 && segs[i - 1].kind === "quote") {
          while (leadBlank < seg.lines.length && seg.lines[leadBlank].trim() === "") leadBlank += 1;
        }
        if (leadBlank > 0 && leadBlank < seg.lines.length) {
          out.push(sep + `<span class="user-quote-gap">${"\n".repeat(leadBlank)}</span>` +
            renderUserSegment(seg.lines.slice(leadBlank).join("\n"), atom, false));
        } else {
          out.push(sep + renderUserSegment(seg.lines.join("\n"), atom, i === 0));
        }
      }
    }
    return out.join("");
  }

  loadAgentLabels();

  return {
    cloneHtml, memberMarkHtml, agentRef, agentChipHtml, agentTextHtml, agentNames,
    membersKey, refreshMemberHints, relevantMembersKey, memberChipHtml, boardWhoHtml,
    renderUserSegment, userTextHtml, loadAgentLabels, agentLabelsMissed,
  };
}
