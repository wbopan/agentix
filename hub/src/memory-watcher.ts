import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Hub } from "./hub";
import type { Row, ToolResult } from "./board/base";

const target = "memory-maintainer";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Old daemons checkpoint before posting. A retry advances through and ages
// entries out of seen, but preserves pending and the last acknowledged post.
function legacyBatch(board: Hub["board"]): string | undefined {
  try {
    const raw = readFileSync(path.join(homedir(), ".local/state", target, "watch.json"));
    const state = JSON.parse(raw.toString());
    if (state.sending || !Object.keys(state.pending).length) return;
    const prefix = "legacy:" + digest([state.posted, state.pending]) + ":";
    // Equal counts and timestamps are possible for consecutive batches. Use
    // the newest message IDs while present. They expire together after overlap.
    const latest = Math.max(...Object.keys(state.pending).map(name => state.pending[name].last));
    const ids = Object.keys(state.seen ?? {}).filter(key => state.seen[key] === latest);
    if (ids.length) return prefix + digest(ids.sort());
    return board.one("SELECT id FROM memory_receipts WHERE id GLOB ? LIMIT 1", prefix + "*")?.id ?? prefix;
  } catch {
    return undefined;
  }
}

/** The local Hub schedules one bounded scan at a time. Python owns the cursor and
 * the cross-version lock, including during migration from a standalone service. */
export class MemoryWatcher {
  private timer?: NodeJS.Timeout;
  private child?: ChildProcess;
  private session?: string;
  private generation = 0;
  private batch?: string;
  private result: "starting" | "active" | "legacy" | "error" = "starting";

  constructor(private hub: Hub) {}

  private maintainer() {
    const agent = this.hub.board.agent(target);
    return agent && !agent.archived_at && agent.machine === this.hub.local?.machine && agent.channel === target
      ? agent.session_id as string | undefined : undefined;
  }

  // Kill/archival clears scheduled posts and disables routines. Only the
  // maintainer's own recurring Dream counts, never a label or a peer timer.
  get dreamRoutine() {
    return !!this.hub.board.one(`SELECT 1 FROM routines WHERE agent=? AND enabled=1
      AND cron IS NOT NULL AND text='Daily Dream' AND next_run_at>?`, target, this.hub.board.now());
  }

  private armed() {
    return this.dreamRoutine || !!this.hub.board.upcomingWakes().get(target)?.selfPost;
  }

  get available() {
    return !!this.maintainer() && this.hub.board.policies.memoryWatcherEnabled;
  }

  // A single scanner owns watch.lock. Retire its predecessor's outstanding
  // request and check the receipt in the same synchronous step, before scanning.
  metadata(args: Row) {
    const info = { available: this.available, dream_routine: this.dreamRoutine };
    if (!info.available) return info;
    const board = this.hub.board;
    if (args.memory_scan !== true) {
      // Old watchers only announce themselves at their pre-post status lookup.
      if (args.channel === target && args.all === true && args.memory_batch_id === undefined) {
        this.batch = legacyBatch(board);
      }
      return info;
    }
    this.batch = randomBytes(16).toString("hex");
    const previous = args.memory_previous;
    const id = previous === "legacy" ? legacyBatch(board) : previous;
    const delivered = typeof id === "string" && !!board.one("SELECT 1 FROM memory_receipts WHERE id=?", id);
    return { ...info, batch_id: this.batch, delivered };
  }

  // No await between eligibility and the write. A scan may have started before
  // a policy change, archive or kill. A lost reply must not cause another wake.
  post(me: Row, args: Row, status?: string): ToolResult {
    const board = this.hub.board;
    const batch = args.memory_batch_id;
    const deferred = { text: "Memory batch deferred.", isError: false };
    if (batch !== undefined && (typeof batch !== "string" || !/^[0-9a-f]{32}$/.test(batch))) return deferred;
    if (args.channel !== target || !Array.isArray(args.to) || args.to.length !== 1 ||
        args.to[0] !== target || args.at) return deferred;
    const id = batch ?? (this.batch?.startsWith("legacy:") ? this.batch : undefined);
    if (!id) return deferred;
    return board.atomic(() => {
      const saved = board.one("SELECT receipt FROM memory_receipts WHERE id=?", id);
      if (saved) return { text: String(saved.receipt), isError: false };
      if (id !== this.batch) return deferred;
      if (!this.available || !this.armed() || board.agent(target)?.working ||
          (status !== "idle" && status !== "ready")) return deferred;
      const result = board.call(me, "post", args);
      if (!result.isError) board.sql.exec("INSERT INTO memory_receipts(id, receipt) VALUES (?, ?)", id, result.text);
      return result;
    });
  }

  get state() {
    if (!this.maintainer()) return "unavailable";
    if (!this.hub.board.policies.memoryWatcherEnabled) return "disabled";
    if (this.result === "active" && !this.armed()) return "waiting";
    return this.result;
  }

  // Called after directory and policy dispatch. Run on the next tick so the
  // embedded engine has written both snapshots before Python opens them.
  reconcile() {
    const session = this.hub.board.policies.memoryWatcherEnabled ? this.maintainer() : undefined;
    if (this.session === session) return;
    this.session = session;
    this.batch = undefined;
    this.generation++;
    this.result = "starting";
    clearTimeout(this.timer);
    this.child?.kill();
    if (session && !this.child) this.schedule(0);
  }

  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      const generation = this.generation;
      const file = path.resolve(__dirname, "../../runtime/watch_memory.py");
      // Exit 75 means another scanner owns watch.lock. Retry on the next normal tick.
      this.child = execFile("python3", [file, "--once"], { timeout: 180_000 }, (error, stdout, stderr) => {
        this.child = undefined;
        if (!this.session) return;
        if (this.generation !== generation) return this.schedule(0);
        if (error && error.code !== 75 && this.result !== "error") {
          console.error("Memory scan failed", error.code, stderr.trim());
        }
        if (error) this.result = error.code === 75 ? "legacy" : "error";
        else this.result = stdout.trim() === "skipped" ? "starting" : "active";
        this.schedule(60_000);
      });
    }, delay);
  }

  close() {
    clearTimeout(this.timer);
    this.session = undefined;
    this.child?.kill();
  }
}
