// Loaded once by the Node Hub. Keep the engine host bundle beside this module so the
// ACP launchers and the independent headless CLI resolve the same installation.
import { Readable } from "node:stream";
import { type LocalEngine, type RunnerMessage } from "@agentix/protocol";
import { machineName } from "./env/identity";
import { log } from "./env/log";
import { searchWiki } from "./home/wiki-search";
import { Link } from "./link/index";
import { KEEP_HEADERS } from "./link/tunnel";
import { startRunner } from "./runner";
import type { Store } from "./store/index";
import { dropMidTurnNoReply, type Item } from "./transcript/shape";
import { sensitiveFile } from "./transcript/tool-io";
import { withinDir } from "./transcript/text";

// Expose only existing, non-sensitive paths inside the workspace. Read tools
// may keep the path in their detail-only arguments instead of tool.path.
function overviewItem(item: Item, cwd: string | null): Item {
  const tool = item.tool;
  const slim = { kind: item.kind, ts: item.ts, tool: { name: tool?.name } };
  if (!cwd) return slim;
  try {
    let raw = tool?.path;
    if (!raw && ["Read", "read_file"].includes(tool?.name)) {
      const args = typeof tool.args === "string" ? JSON.parse(tool.args) : tool.args;
      raw = args?.file_path ?? args?.Path ?? args?.path;
    }
    if (typeof raw !== "string" || !raw.startsWith("/") || sensitiveFile.test(raw)) return slim;
    const path = withinDir(cwd, raw);
    if (path && !sensitiveFile.test(path)) return { ...slim, tool: { name: tool.name, path } };
  } catch { /* A truncated arguments preview is not a path. */ }
  return slim;
}

export function waitForSessionDirectory(store: Store): Promise<void> {
  if (!store.booting) return Promise.resolve();
  // Large histories and busy engine databases can delay the initial scan for minutes.
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("Session directory did not become ready"));
    }, 900_000);
    const stop = store.events.on(() => {
      if (!store.booting) {
        clearTimeout(timer);
        stop();
        resolve();
      }
    });
  });
}

export async function open(runnerLockFd?: number): Promise<LocalEngine> {
  const machine = machineName();
  if (!machine) throw new Error("Missing local machine identity");
  if (process.env.AGENTIX_STATE === "r2" || process.env.RUNNER_NO_AGY) {
    throw new Error("Local Hub requires writable local state without R2 sync");
  }
  const runtime = await startRunner({ machine, runnerLockFd, disableLink: true, disableShared: true, disableR2: true });
  const { store, router } = runtime;
  // Discovery also creates directory placeholders for missing files. A successful
  // read (including an empty transcript) or a live turn supersedes imported data.
  function hasTranscript(id: string): boolean {
    const s = store.sessions.get(id);
    return Boolean(s && (s.dbStamp !== null || s.dbItems.length || s.pending.length || s.turn || s.working));
  }
  store.notifications.pushViaSwarmd = false;
  const link = new Link(store, router, { machine, enableR2: false, enableMirror: false });
  let unsubscribe: (() => void) | undefined;
  let maintenance: NodeJS.Timeout | undefined;
  function guarded(type: string, work: () => void) {
    if (link.halted) return;
    try { work(); }
    catch (error) { log("local callback failed", type, error); }
  }
  try {
    await waitForSessionDirectory(store);
    const pending: RunnerMessage[] = [];
    let deliver = (msg: RunnerMessage) => { pending.push(msg); };
    const hello = await link.prepareLocal(msg => deliver(msg));
    return {
      machine,
      hello: { ...hello, default: true, on_demand: false },
      hasTranscript,
      searchWiki,
      *searchVersions() {
        for (const [id, s] of store.sessions) {
          if (!hasTranscript(id)) continue;
          yield [id, JSON.stringify([s.dbStamp, s.dbItems.length, s.updated, s.title,
            store.boardExplicit.has(id), store.boardExplicitOrigin.has(id)])];
        }
      },
      messages(id) {
        const s = store.sessions.get(id);
        if (!s || !hasTranscript(id)) return;
        // Apply the same explicit-message cutoff and commentary rules as chat.
        // Walk committed items in order without touching live queues.
        const rows = s.chatItems(dropMidTurnNoReply(s.dbItems));
        return (function* () {
          for (const row of rows) if (!row.live) yield row;
        })();
      },
      artifacts(id) {
        return store.artifacts.scanSession(id, null, true);
      },
      summary(id) {
        return hasTranscript(id) ? store.sessions.get(id)?.summary() : undefined;
      },
      items(id, workspace) {
        const s = store.sessions.get(id);
        if (!s || !hasTranscript(id)) return;
        // Use the same visibility rules as chat pages without pruning queues or touching live tails.
        const items = s.chatItems(dropMidTurnNoReply(s.dbItems)).filter(it => !it.live)
          .sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
        if (!workspace) return items;
        const cwd = s.effectiveCwd;
        return items.filter(it => it.kind === "tool").map(it => overviewItem(it, cwd));
      },
      activate({ receive, change, push }) {
        store.notifications.localPush = push;
        store.notifications.pushViaSwarmd = true;
        change({ type: "reset", boot: store.events.boot, seq: store.events.seq });
        unsubscribe = store.events.on(event => guarded(event.type, () => change(event)));
        // An adopted turn may have reported steps before the board saw the startup snapshot.
        deliver = msg => queueMicrotask(() => guarded(msg.type, () => receive(msg)));
        for (const msg of pending.splice(0)) deliver(msg);
        link.activateLocal();
        // Account files and learned models can change independently of board activity.
        maintenance = setInterval(() => {
          guarded("engines", () => link.refreshEngines());
          if (store.boardSavePending) guarded("board cache", () => store.saveBoardSessions());
          if (store.lookSavePending) guarded("look cache", () => {
            store.saveOrg();
            store.lookSavePending = false;
          });
        }, 20_000);
        maintenance.unref();
      },
      dispatch(message) {
        if (link.halted) throw new Error("Local engine is stopping");
        queueMicrotask(() => guarded(message.type, () => {
          try { link.handleHubMessage(message); }
          catch (error) {
            if (message.type === "send") deliver({ type: "turn_end", agent: message.agent,
              turn: message.turn, stop: "error", error: "Local dispatch failed", undelivered: true });
            throw error;
          }
        }));
      },
      async request(method, url, headers, bytes, controller) {
        const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const result = await router.handle({ viaHub: true, method, url, headers, body, signal: controller.signal });
        controller.signal.throwIfAborted();
        const filtered = Object.fromEntries(Object.entries(result.headers).filter(([k]) => KEEP_HEADERS.has(k.toLowerCase())));
        const init = { status: result.status, headers: filtered };
        if (result.status === 204 || result.status === 304) return new Response(null, init);
        if (Buffer.isBuffer(result.body)) {
          if (method === "POST" && url === "/v1/sessions" && result.status === 200 && JSON.parse(body.toString()).recycle_from) {
            const sid = JSON.parse(result.body.toString()).session?.id;
            if (sid) link.ensureOwnTurn(sid);
          }
          return new Response(result.body, init);
        }
        const stream = Readable.from(result.body, { objectMode: false });
        stream.once("close", () => controller.abort());
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, init);
      },
      async shutdown(reason, full) {
        clearInterval(maintenance);
        unsubscribe?.();
        link.halt();
        await runtime.shutdown(reason, full);
      },
    };
  } catch (error) {
    link.halt();
    await runtime.shutdown("startup failed", false);
    throw error;
  }
}
