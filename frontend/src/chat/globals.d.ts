// The page's globals: the other scripts index.html loads (motion.js, trace.js, badge.js, markdown.js),
// the file viewer module bundled into app.js, the native side's message handler, and the test/demo hooks.
declare global {
  interface Window {
    webkit?: { messageHandlers?: Record<string, { postMessage(msg: unknown): void }> };
    SwarmMarkdown: any;
    SwarmMotion: any;
    SwarmTrace: any;
    SwarmFileView: any;
    SwarmChat: any;
    Badge: any;
    SWARM_ICONS?: Set<string>;
    SwarmDemoComplete?: (path: string) => unknown;
    __swarmSent?: unknown[];
    __swarmEmbedContent?: Record<string, string>;
  }
}
export {};
