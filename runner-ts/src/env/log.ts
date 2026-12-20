// The runner's log and its flight recorder: log lines, HTTP requests and telemetry events of the last few minutes,
// in memory only. A bug report takes the seconds around it.

export type RecentKind = "log" | "http" | string;
export const RECENT: [number, RecentKind, Record<string, unknown>][] = [];
const RECENT_MAX = 4000;
export const STARTED = Date.now() / 1000;

export function remember(kind: RecentKind, data: Record<string, unknown>): void {
  RECENT.push([Date.now() / 1000, kind, data]);
  if (RECENT.length > RECENT_MAX) RECENT.splice(0, RECENT.length - RECENT_MAX);
}

const two = (n: number) => String(n).padStart(2, "0");
export function clock(d = new Date()): string {
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

function writeLog(stream: NodeJS.WritableStream, parts: unknown[]): void {
  const text = parts.map((p) => (p instanceof Error ? p.stack || p.message : typeof p === "string" ? p : String(p))).join(" ");
  remember("log", { text: text.slice(0, 2000) });
  try { stream.write(`${clock()} ${text}\n`); } catch { /* the log may be on a full disk */ }
}

export function log(...parts: unknown[]): void { writeLog(process.stdout, parts); }

/** Keep diagnostics out of command output, including JSON and streaming responses. */
export function diagnostic(...parts: unknown[]): void { writeLog(process.stderr, parts); }

/** A logger whose lines start with a module name ("shared:", "state:"). */
export const logger = (name: string) => (...parts: unknown[]) => log(`${name}:`, ...parts);

export const now = () => Date.now() / 1000;
export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});
