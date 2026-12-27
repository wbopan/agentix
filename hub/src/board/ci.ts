import type { Board } from "./board";
import { refuse, type Row } from "./base";

export const CI_PREFIX = "[agentix] GitHub CI ";
const REPO = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
const SHA = /^[a-f0-9]{40}$/i;
const EVENTS = ["workflow_run", "check_suite", "check_run"];
const PASS = ["success", "neutral", "skipped"];
const FAIL = ["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"];
const DAY = 86_400_000;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

export function watchCI(b: Board, agent: string, args: Row): string {
  for (const k of Object.keys(args)) {
    if (!["repo", "pr", "sha", "event", "ids", "failure_only", "remove"].includes(k)) refuse(`watch_ci does not accept ${k}`);
  }
  const { repo, pr, sha, event = "workflow_run", ids, failure_only = false, remove = false } = args;
  if (typeof repo !== "string" || !REPO.test(repo)) refuse("repo must be owner/repository");
  if (pr === undefined && sha === undefined) refuse("Specify pr or sha");
  if (pr !== undefined && !positive(pr)) refuse("pr must be a positive integer");
  if (sha !== undefined && (typeof sha !== "string" || !SHA.test(sha))) refuse("sha must be a full commit SHA");
  if (!EVENTS.includes(event)) refuse("Expected workflow_run, check_suite or check_run");
  if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(positive)))
    refuse("ids must contain 1-100 positive numeric IDs");
  if (typeof remove !== "boolean" || typeof failure_only !== "boolean") refuse("remove and failure_only must be booleans");

  const key = pr ? "#" + pr : sha.toLowerCase();
  if (remove) {
    const removed = b.one("DELETE FROM ci_watches WHERE agent=? AND repo=? AND target=? RETURNING target",
      agent, repo.toLowerCase(), key);
    return removed ? "CI watch removed." : "No matching CI watch.";
  }
  if (!b.link.githubEnabled) refuse("CI wakes are disabled. Configure GITHUB_WEBHOOK_SECRET on the Hub first.");
  const expires = b.now() + DAY;
  const wanted = JSON.stringify([...new Set<number>(ids)].sort((a, b) => a - b));
  // Retrying registration after a partial completion must not re-add already delivered IDs.
  const prior = b.one(`SELECT sha, pending FROM ci_watches
    WHERE agent=? AND repo=? AND target=? AND event=? AND ids=? AND expires>?`,
    agent, repo.toLowerCase(), key, event, wanted, b.now());
  const head = sha?.toLowerCase() ?? (prior && prior.pending !== wanted ? prior.sha : "");
  const pending = prior && prior.sha === head ? prior.pending : wanted;
  b.sql.exec(`INSERT OR REPLACE INTO ci_watches (agent, repo, target, sha, event, ids, pending, failure_only, expires)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, agent, repo.toLowerCase(), key, head, event,
    wanted, pending, Number(failure_only), expires);
  b.link.alarm?.(expires);
  return `Watching ${repo} ${key} for ${event} (${pending === "[]" ? "next match" : pending}) until ${new Date(expires).toISOString()}. Check current status once now to catch completions before registration.`;
}

// Only pass validated identifiers and fixed conclusion strings into the private wake.
// Neither workflow names nor any other free-form webhook content is agent input.
export function completion(event: string, payload: Row) {
  if (!EVENTS.includes(event) || payload?.action !== "completed") return;
  const run = payload[event];
  const repo = payload.repository?.full_name;
  if (typeof repo !== "string" || !REPO.test(repo) || !positive(run?.id) ||
      typeof run.head_sha !== "string" || !SHA.test(run.head_sha) || run.status !== "completed") return;
  const failed = FAIL.includes(run.conclusion);
  if (!failed && !PASS.includes(run.conclusion)) return;
  const prs = new Set<number>();
  if (Array.isArray(run.pull_requests)) {
    for (const pr of run.pull_requests) if (positive(pr?.number)) prs.add(pr.number);
  }
  return { event, repo: repo.toLowerCase(), sha: run.head_sha.toLowerCase(), prs,
    id: run.id, conclusion: run.conclusion, failed };
}

// Called in one transaction. Commit the private inbox entry before trying any runner.
export function enqueueCI(b: Board, c: NonNullable<ReturnType<typeof completion>>, digest: string): Set<string> {
  const now = b.now();
  const wake = new Set<string>();
  if (b.one("SELECT 1 FROM ci_receipts WHERE digest=? AND expires>?", digest, now)) return wake;
  const watches = b.all("SELECT rowid, * FROM ci_watches WHERE repo=? AND event=? AND expires>?", c.repo, c.event, now);
  let matched = false;
  for (const w of watches) {
    if (w.sha && w.sha !== c.sha) continue;
    if (w.target.startsWith("#") && !c.prs.has(Number(w.target.slice(1)))) continue;
    const pending: number[] = JSON.parse(w.pending);
    if (pending.length && !pending.includes(c.id)) continue;
    if (!pending.length && w.failure_only && !c.failed) continue;
    matched = true;
    const left = pending.filter(id => id !== c.id);
    if (!c.failed && left.length) {
      b.sql.exec("UPDATE ci_watches SET pending=?, sha=? WHERE rowid=?", JSON.stringify(left), c.sha, w.rowid);
      continue;
    }
    b.sql.exec("DELETE FROM ci_watches WHERE rowid=?", w.rowid);
    if (c.failed || !w.failure_only) wake.add(w.agent);
  }
  if (matched) {
    b.sql.exec("DELETE FROM ci_receipts WHERE expires<=?", now);
    b.sql.exec("INSERT OR REPLACE INTO ci_receipts (digest, expires) VALUES (?, ?)", digest, now + DAY);
  }
  const text = `${CI_PREFIX}${c.repo} ${c.sha} ${c.event} ${c.id}: ${c.conclusion}. Verify current HEAD and all required checks before acting. Call no_reply_needed if there is no update for the user.`;
  for (const agent of wake) b.sql.exec("INSERT INTO inbox (agent, text, ts) VALUES (?, ?, ?)", agent, text, now);
  return wake;
}
