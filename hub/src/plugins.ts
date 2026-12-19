// The Tools page's numbers for every machine at once. Each runner counts the MCP tool calls of the conversations on
// its own machine (runner/pluginstats.py, plugins.db) and checks the plugins itself; swarmd asks every online runner
// and puts the answers together, so a plugin's calls are those of all machines (2026-12-03, nomain-telemetry: the
// page used to show the main machine's alone). The plugins themselves are the same everywhere (shared config).

type Check = { ts: number; ok: boolean } & Record<string, unknown>;
export type Plugin = Record<string, any> & { name: string; calls?: number; fails?: number; check?: Check | null };

const newer = (a: Check | null | undefined, b: Check | null | undefined) => ((b?.ts ?? 0) > (a?.ts ?? 0) ? b : a);

/** The overview rows of each machine as one list: calls and failures added, the newest check (and that machine's
 *  check strip) kept. The first machine's list sets the plugins and their order. */
export function mergeOverview(answers: [string, Plugin[]][]): Plugin[] {
  if (!answers.length) return [];
  const out: Plugin[] = answers[0][1].map((p) => ({ ...p, machines: { [answers[0][0]]: p.calls ?? 0 } }));
  const byName = new Map(out.map((p) => [p.name, p]));
  for (const [machine, plugins] of answers.slice(1)) {
    for (const p of plugins) {
      const mine = byName.get(p.name);
      if (!mine) continue;
      mine.calls = (mine.calls ?? 0) + (p.calls ?? 0);
      mine.fails = (mine.fails ?? 0) + (p.fails ?? 0);
      mine.machines[machine] = p.calls ?? 0;
      mine.tools_count = Math.max(mine.tools_count ?? 0, p.tools_count ?? 0);
      if (newer(mine.check, p.check) !== mine.check) {
        mine.check = p.check;
        mine.recent = p.recent;
      }
    }
  }
  return out;
}

type Tool = Record<string, any> & { name: string; calls: number; fails: number };

/** One plugin's detail from each machine as one: per tool the calls, failures and token averages put together; the
 *  latency of the machine with the most calls of that tool for p50, the highest p95. */
export function mergeDetail(answers: [string, Plugin][]): Plugin | null {
  if (!answers.length) return null;
  const [first, ...rest] = answers.map(([, p]) => p);
  const out: Plugin = { ...first, calls: 0, fails: 0 };
  const tools = new Map<string, { tool: Tool; most: number; tokenSum: number; tokenN: number }>();
  for (const p of [first, ...rest]) {
    out.calls = (out.calls ?? 0) + (p.calls ?? 0);
    out.fails = (out.fails ?? 0) + (p.fails ?? 0);
    if (newer(out.check, p.check) !== out.check) {
      out.check = p.check;
      out.checks = p.checks;
    }
    for (const t of (p.tools ?? []) as Tool[]) {
      const okCalls = t.calls - t.fails;
      const g = tools.get(t.name);
      if (!g) {
        tools.set(t.name, { tool: { ...t }, most: t.calls, tokenSum: (t.tokens ?? 0) * okCalls, tokenN: t.tokens === null || t.tokens === undefined ? 0 : okCalls });
        continue;
      }
      const m = g.tool;
      m.calls += t.calls;
      m.fails += t.fails;
      if (t.calls > g.most) { g.most = t.calls; m.p50 = t.p50; }
      if ((t.p95 ?? -1) > (m.p95 ?? -1)) m.p95 = t.p95;
      if (t.tokens !== null && t.tokens !== undefined) { g.tokenSum += t.tokens * okCalls; g.tokenN += okCalls; }
      if ((t.max_tokens ?? -1) > (m.max_tokens ?? -1)) m.max_tokens = t.max_tokens;
      if ((t.last ?? 0) > (m.last ?? 0)) m.last = t.last;
      m.offered = Boolean(m.offered || t.offered);
      m.description ||= t.description;
    }
  }
  out.tools = [...tools.values()].map(({ tool, tokenSum, tokenN }) => ({ ...tool, tokens: tokenN ? Math.floor(tokenSum / tokenN) : tool.tokens ?? null }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  return out;
}

/** The machines that stay on first, each kind in the order given (by conversations, most first). */
export function keepersFirst<T>(machines: T[], alwaysOn: (m: T) => boolean): T[] {
  return [...machines.filter(alwaysOn), ...machines.filter((m) => !alwaysOn(m))];
}
