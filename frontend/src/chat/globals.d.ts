// The page's globals: the other scripts index.html loads (motion.js, trace.js, badge.js, markdown.js),
// the file viewer module bundled into app.js, the native side's message handler, and the test/demo hooks.
import type { bridge } from "@agentix/protocol";
import type { SwarmMarkdownApi } from "../markdown/index";
import type { Badge } from "../shared/badge";
import type { I18nGlobal } from "../shared/i18n";

export interface SwarmMotionGlobal {
  swap(el: Element | null): void;
  reveal(el: Element | null, fromHeight?: number, opts?: { duration?: number; fade?: boolean; gap?: number; delay?: number; easing?: string }): void;
  present(el: Element | null, show: boolean, kind?: string, opts?: { animate?: boolean; remove?: boolean; speed?: number }): void;
  morphFrom(el: Element, beforeRect: DOMRect | { width: number; height: number }, beforeRadius?: string, opts?: Record<string, unknown>): Animation | null;
  cancelMorph(el: Element): void;
  syncStart(anim: Animation): void;
}

export interface MermaidGlobal {
  initialize(cfg: Record<string, unknown>): void;
  render(id: string, src: string): Promise<{ svg: string }>;
}

export interface PageGlobal {
  reply(id: number, status: number, text: string): void;
  init(o: Record<string, unknown>): void;
  setTheme(theme: string): void;
  setLang(tag: string): void;
  setWindowActive?(active: boolean): void;
  setTop?(px: number): void;
  select?(channel: string): void;
  pinch?(phase: string, scale: number, cx: number, cy: number): void;
  command?(name: string): void;
}

export interface BadgeDataGlobal {
  palette: { name?: string; tint: string; fill: string; ink: string }[];
  glyphs: Record<string, { label?: string; fill: string; stroke: string }>;
  groups?: Record<string, string[]>;
  rules?: [string, string, number][];
}

export interface SwarmTraceGlobal {
  log?(event: string, data?: Record<string, unknown>): void;
  spacer?(giving: boolean, easing: boolean, height: () => number): void;
}

export interface SwarmFileViewGlobal {
  set(msg: Record<string, unknown>): void;
  command(msg: Record<string, unknown>): void;
  clear(): void;
  getState(): Record<string, unknown>;
}

export interface SwarmChatGlobal {
  receive(msg: bridge.ChatMessage | Record<string, unknown>): void;
  supportsConnectionActions?: boolean;
  setUnreadBoundary?(ts?: number, land?: boolean): void;
  scrollToItem?(id: string, highlight?: boolean): boolean;
  trackpad?(state: string): void;
  setArtifact?(msg: Record<string, unknown>): void;
  setFile?(msg: Record<string, unknown>): void;
  fileCommand?(msg: Record<string, unknown>): void;
  setTheme?(theme: string): void;
  setWindowActive?(active: boolean): void;
  kit?: {
    postToSwift: (msg: Record<string, unknown>) => void;
    hydrateRichContent: (container: Element | null) => void;
  };
  getState?(): Record<string, unknown>;
}

declare global {
  interface Window {
    AgentixI18n: I18nGlobal;
    webkit?: { messageHandlers?: Record<string, { postMessage(msg: unknown): void }> };
    SwarmMarkdown: SwarmMarkdownApi;
    SwarmMotion?: SwarmMotionGlobal;
    SwarmTrace?: SwarmTraceGlobal;
    SwarmFileView?: SwarmFileViewGlobal;
    SwarmChat?: SwarmChatGlobal;
    ChatFind?: ReturnType<typeof import("./find").createChatFind>["api"];
    Badge: typeof Badge;
    BADGE_DATA?: BadgeDataGlobal;
    AGENTIX_API?: string;
    AGENTIX_SHELL?: boolean;
    Page?: PageGlobal;
    AgentixHost?: {
      post(handler: string, msg: unknown, win: Window): void;
      receive?(handler: string, msg: unknown, win: Window): void;
      boot?(): void;
      send?(win: Window, msg: unknown): void;
      [key: string]: unknown;
    };
    mermaid?: MermaidGlobal;
    katex?: { renderToString(tex: string, opts?: Record<string, unknown>): string };
    WikiCM?: Record<string, unknown>;
    SWARM_ICONS?: Set<string>;
    SwarmDemoComplete?: (path: string) => unknown;
    __swarmSent?: unknown[];
    __swarmEmbedContent?: Record<string, string>;
  }
}
export {};
