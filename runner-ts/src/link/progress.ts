// One tracker per in-flight follow. The hub authorizes user turns and confirms
// successful sends, including MCP calls nested inside a Codex exec cell.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { HubMessage } from "@agentix/protocol";
import type { Store } from "../store/index";
import type { Session } from "../transcript/session";
import { DONE } from "../transcript/shape";
import { readObject, writeJsonAtomic } from "../env/fsx";
import { log } from "../env/log";

const MINUTES = { off: [], active: [2, 5, 10, 15], standard: [3, 6, 12, 20], relaxed: [5, 15, 25] };
type Preset = keyof typeof MINUTES;

function readPreset(root: string): Preset {
  const value = readObject(join(root, "policies.json")).progressNudge;
  return value === "off" || value === "active" || value === "relaxed" ? value : "standard";
}

const MAX_NUDGES = 3;
const MIN_TOOLS = 3;
type Event = Extract<HubMessage, { type: "progress" }>["event"];

function prompt(stage: number, minutes: number): string {
  const request = stage === 0
    ? "Tell the user what you have checked or found so far and what you are doing next."
    : "Report your concrete progress, findings or blockers so far. Use notify=true only for a decision the user needs to make.";
  return `[agentix] <agentix-nudge>The user has not heard from you for at least ${minutes} minutes. `
    + "Call send_message(last_message=false, notify=false) now with one or two brief factual sentences. "
    + request + " Keep working afterward. Do not rush to finish or end the turn early.</agentix-nudge>";
}

function remove(path: string): void {
  try { unlinkSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log("progress cleanup failed", e);
  }
}

/** Called only by the new lock owner, before it starts following turns. */
export function clearOrphanedNudges(root: string): void {
  const dir = join(root, "nudge");
  try {
    if (!lstatSync(dir).isDirectory()) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[\w-]+\.json(?:\.sent)?$/.test(entry.name)) continue;
      const path = join(dir, entry.name);
      const token = readObject(path);
      if (typeof token.text === "string" && token.text.startsWith("[agentix] <agentix-nudge>")) remove(path);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log("progress startup cleanup failed", e);
  }
}

// Count completed top-level calls, never nested MCP renderings or status updates.
// A tool already running at injection (including the hook's own tool) is excluded.
function toolsSince(s: Session, since: number): number {
  let count = 0;
  for (const i of s.stepsMeta()[1]) {
    const step = s.steps.get(i)!;
    const ts = step.items[0]?.ts ?? s.stepTimes.get(i);
    if (ts && ts * 1000 <= since) break;
    if (ts && step.kind === 132 && DONE.has(step.status) && ++count >= MIN_TOOLS) break;
  }
  return count;
}

export class Progress {
  private preset: Preset = "standard";
  private refreshAt = 0;
  private since = 0;
  private stage = 0;
  private count = 0;
  private held = false;
  private waiting = false;
  private closed = false;
  private steering = false;
  private token = "";
  private pending?: { id: string; at: number; stage: number };

  constructor(private store: Store, private s: Session, private root: string, person = false) {
    if (person) this.event("person");
  }

  event(event: Event): void {
    if (this.closed) return;
    if (event === "person") {
      this.held = false;
      this.since ||= Date.now();
      return;
    }
    if (event === "resume") { this.held = false; return; }
    this.consume(true);
    if (event === "held") { this.held = this.waiting = true; return; }
    this.outcome(event === "interim" || event === "answered");
    if (event === "interim") {
      this.stage = Math.max(1, this.stage);
      if (this.since) this.since = Date.now();
      this.held = false;
    } else this.closed = true;
  }

  close(): void {
    this.event("no_reply");
  }

  private record(kind: string, data: Record<string, unknown>): void {
    const engine = this.s.source === "cli" ? "antigravity" : this.s.source;
    this.store.telemetry.record(kind, { session: this.s.id, engine, ...data });
  }

  private injected(at: number): void {
    this.outcome(false);
    this.pending = { id: randomUUID(), at, stage: this.stage };
    this.record("progress_nudge_sent", { ...this.pending, preset: this.preset, minutes: MINUTES[this.preset][this.stage] });
    this.count++;
    this.stage++;
    this.since = at;
  }

  private outcome(sent: boolean): void {
    if (!this.pending) return;
    const { id, stage, at } = this.pending;
    const steps = toolsSince(this.s, at);
    this.record("progress_nudge_outcome", { id, stage, ms: Date.now() - at,
      compliant: sent && steps < 2, step: sent ? steps + 1 : null });
    this.pending = undefined;
  }

  // Atomic rename by the hook is the receipt. Cancel races the same rename
  // via unlink, so an unclaimed file never counts as an injection.
  private consume(cancel: boolean): void {
    if (!this.token) return;
    if (cancel) remove(this.token);
    const receipt = this.token + ".sent";
    if (existsSync(receipt)) {
      try {
        this.injected(statSync(receipt).ctimeMs);
      } catch (e) { log("progress receipt failed", e); }
      remove(receipt);
      this.token = "";
    } else if (cancel) this.token = "";
  }

  tick(): void {
    if (this.closed || !this.since) return;
    const s = this.s;
    // After an interim reply, ACP can be the only source of question state.
    // Start a fresh interval once both sources have released the question.
    const waiting = this.held || Boolean(s.question);
    if (this.waiting && !waiting) this.since = Date.now();
    this.waiting = waiting;
    const blocked = waiting || s.compacting || s.subagentOf || !s.inflight || s.stoppedAt * 1000 >= this.since;
    this.consume(Boolean(blocked));
    if (this.pending && toolsSince(s, this.pending.at) >= 2) this.outcome(false);
    if (blocked || this.steering || this.count >= MAX_NUDGES) return;
    const now = Date.now();
    if (now - this.since < MINUTES.active[0] * 60_000) return;
    // No disk access on short turns. Refresh at most once a second during long silence.
    if (now >= this.refreshAt) {
      const preset = readPreset(this.root);
      this.refreshAt = now + 1000;
      if (preset !== this.preset) this.consume(true);
      this.preset = preset;
    }
    const minutes = MINUTES[this.preset][this.stage];
    if (!minutes || this.token || now - this.since < minutes * 60_000 ||
        (this.stage && toolsSince(s, this.since) < MIN_TOOLS)) return;
    const text = prompt(this.stage, minutes);
    if (s.source === "codex") {
      void this.steer(text);
    } else if ((s.source === "cli" || s.source === "claude") && /^[\w-]+$/.test(s.id)) {
      const dir = join(this.root, "nudge");
      const path = join(dir, s.id + ".json");
      try {
        remove(path + ".sent");
        writeJsonAtomic(path, { text, source: s.source, pid: process.pid }, 0, 0o600);
        this.token = path;
      } catch (e) {
        this.closed = true;
        log("progress hook unavailable", e);
      }
    }
  }

  private async steer(text: string): Promise<void> {
    this.steering = true;
    try {
      const acp = this.store.hostAcpSync(this.s);
      const result = await acp?.call("_session/steering", {
        sessionId: this.s.id, prompt: [{ type: "text", text }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      }, { ready: false, timeoutMs: 30_000 });
      if (result?.outcome !== "injected") throw new Error(String(result?.outcome || "unavailable"));
      this.injected(Date.now());
      if (this.closed) this.outcome(false);
    } catch (e) {
      // Never queue, retry an ambiguous timeout, or start a fresh prompt.
      this.closed = true;
      this.record("progress_nudge_failed", { stage: this.stage, error: String(e) });
    } finally { this.steering = false; }
  }
}
