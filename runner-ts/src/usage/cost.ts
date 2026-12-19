// What model calls would cost on the metered API (runner.py `PRICES`, `price_key`, `Cost`, `_call_unit_cost`).
//
// Every engine runs on a subscription (Claude Max, Google AI Ultra, ChatGPT), so nothing here is a bill: it is what
// the same tokens would have cost at the vendors' public list prices, which lets the three engines add up.

/** USD per million tokens: [input, 5-minute cache write, 1-hour cache write, cache read, output]. */
export type Rates = readonly [number, number, number, number, number];

/** Codex's models (codex_engine.py `CODEX_PRICES`). */
export const CODEX_PRICES: Record<string, Rates> = {
  "gpt-6-3-astra": [2.5, 2.5, 2.5, 0.25, 15.0],
  "gpt-6-2-sol": [2.0, 2.0, 2.0, 0.20, 10.0],
  "gpt-6-2-astra": [2.0, 2.0, 2.0, 0.20, 10.0],
  "gpt-6-1-sol": [1.5, 1.5, 1.5, 0.15, 7.5],
  "gpt-6-1-terra": [1.0, 1.0, 1.0, 0.10, 5.0],
  "gpt-6-luna": [0.15, 0.15, 0.15, 0.015, 0.60],
};
export const CODEX_PRICE_NAMES: Record<string, string> = {
  "gpt-6-3-astra": "GPT-6.3 Astra",
  "gpt-6-2-sol": "GPT-6.2 Sol",
  "gpt-6-2-astra": "GPT-6.2 Astra",
  "gpt-6-1-sol": "GPT-6.1 Sol",
  "gpt-6-1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
};

// Checked 2026-12-04 against the vendors' pricing pages. Gemini 4 caches implicitly and is not charged for the write,
// so its write prices are its input price.
export const PRICES: Record<string, Rates> = {
  "claude-opus-5-5": [4.0, 5.0, 8.0, 0.20, 20.0],
  "claude-opus-5": [5.0, 6.25, 10.0, 0.50, 25.0],
  "claude-sonnet-5-5": [2.0, 2.50, 4.0, 0.10, 10.0],
  "claude-haiku-5-5": [0.10, 0.125, 0.20, 0.01, 0.50],
  "claude-fable-5-2": [8.0, 10.0, 16.0, 0.20, 40.0],
  "gemini-4-neon": [3.0, 3.0, 3.0, 0.15, 15.0],
  "gemini-4-carbon": [4.0, 4.0, 4.0, 0.20, 20.0],
  "gemini-4-hydrogen": [1.5, 1.5, 1.5, 0.075, 7.5],
  "gemini-4-argon": [4.0, 4.0, 4.0, 0.20, 20.0],
  ...CODEX_PRICES,
};

/** Claude Haiku 5.5 is priced by prompt length: a call whose whole prompt (new input, cache writes and cache reads
 * together) passes 100K tokens pays five times as much, for that call only. */
export const HAIKU_LONG: Rates = [0.50, 0.625, 1.0, 0.05, 2.50];
export const HAIKU_LONG_FROM = 100_000;
/** Fast mode (Claude Code's /fast) is twice the standard price on every model that offers it. */
export const FAST_FACTOR = 2.0;

/** What a model calls itself, to the family that is priced. */
export const PRICE_ALIASES: Record<string, string> = {
  sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5", haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2", "claude-sonnet": "claude-sonnet-5-5", "claude-opus": "claude-opus-5-5",
  "claude-haiku": "claude-haiku-5-5", "claude-fable": "claude-fable-5-2",
  "gemini-pro-orchestrator": "gemini-4-carbon",
  "gemini-pro-orchestrator-neon": "gemini-4-neon",
  "gemini-pro-orchestrator-argon": "gemini-4-argon",
};
export const PRICE_NAMES: Record<string, string> = {
  "claude-opus-5-5": "Claude Opus 5.5", "claude-opus-5": "Claude Opus 5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5", "claude-haiku-5-5": "Claude Haiku 5.5",
  "claude-fable-5-2": "Claude Fable 5.2", "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-carbon": "Gemini 4 Carbon", "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "gemini-4-argon": "Gemini 4 Argon",
  ...CODEX_PRICE_NAMES,
};
export const COST_NAMES = { input: "New Input", cache_write: "Cache Write", cache_read: "Cache Read", output: "Output" } as const;
export type CostKind = keyof typeof COST_NAMES;

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const round = (x: number, digits: number) => { const f = 10 ** digits; return Math.round(x * f) / f; };

/** The priced family a model id or display name belongs to: lowercased and hyphenated, without the engine prefix
 * ("antigravity/"), the effort suffix ("-high", "@low") or the [1m] context marker, so "Gemini 4 Neon (High)",
 * "gemini-4-neon-high" and "antigravity/gemini-4-neon-xhigh" are one key. */
export function priceKey(model: unknown): string {
  let s = String(model ?? "").toLowerCase().replaceAll("[1m]", "");
  s = s.split("/").at(-1)!.split("@")[0]!;
  s = s.replace(/[^a-z0-9.]+/g, "-").replaceAll(".", "-");
  s = s.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  s = s.replace(/-(low|medium|high|xhigh|max)$/, "");
  return has(PRICE_ALIASES, s) ? PRICE_ALIASES[s]! : s;
}

export interface CallTokens {
  input?: number;
  /** The 5-minute cache. */
  cacheWrite?: number;
  cacheWrite1h?: number;
  cacheRead?: number;
  output?: number;
  fast?: boolean;
}

export interface CostResult {
  total: number;
  estimated: boolean;
  models: { name: string; amount: number; estimated: boolean }[];
  groups: { key: CostKind; name: string; amount: number }[];
}

/** What a conversation's tokens would cost on the metered API, added up call by call. A session that changed model
 * midway is priced per call, so each family pays its own rates. A model that is not in the table is priced at
 * `fallback` (its engine's default model) and the whole figure is marked estimated, so an unknown id reads as about
 * right rather than silently costing nothing. */
export class Cost {
  byModel = new Map<string, { name: string; amount: number; estimated: boolean }>();
  byKind: Record<CostKind, number> = { input: 0, cache_write: 0, cache_read: 0, output: 0 };
  estimated = false;
  calls = 0;

  constructor(public fallback: string) {}

  add(model: unknown, t: CallTokens = {}): void {
    const input = t.input ?? 0, cacheWrite = t.cacheWrite ?? 0, cacheWrite1h = t.cacheWrite1h ?? 0;
    const cacheRead = t.cacheRead ?? 0, output = t.output ?? 0;
    let key = priceKey(model);
    const known = has(PRICES, key);
    // An unknown id keeps its own row, under the name the engine gave it, so it is visible.
    const name = known ? (PRICE_NAMES[key] ?? key) : (String(model ?? "").trim() || "Unknown model");
    if (!known) {
      this.estimated = true;
      key = this.fallback;
    }
    let rates: readonly number[] = PRICES[key] ?? [0, 0, 0, 0, 0];
    if (key === "claude-haiku-5-5" && input + cacheWrite + cacheWrite1h + cacheRead > HAIKU_LONG_FROM) rates = HAIKU_LONG;
    if (t.fast) rates = rates.map((r) => r * FAST_FACTOR);
    const [rIn, r5m, r1h, rRead, rOut] = rates as Rates;
    const parts: Record<CostKind, number> = {
      input: input * rIn,
      cache_write: cacheWrite * r5m + cacheWrite1h * r1h,
      cache_read: cacheRead * rRead,
      output: output * rOut,
    };
    const spent = (parts.input + parts.cache_write + parts.cache_read + parts.output) / 1_000_000;
    if (spent <= 0) return;
    this.calls += 1;
    let row = this.byModel.get(name);
    if (!row) this.byModel.set(name, (row = { name, amount: 0, estimated: !known }));
    row.amount += spent;
    for (const k of Object.keys(parts) as CostKind[]) this.byKind[k] += parts[k] / 1_000_000;
  }

  totalRaw(): number {
    let s = 0;
    for (const m of this.byModel.values()) s += m.amount;
    return s;
  }

  /** null when nothing was priced, so the app shows a dash instead of a confident $0.00. */
  result(): CostResult | null {
    if (!this.calls) return null;
    const models = [...this.byModel.values()].sort((a, b) => b.amount - a.amount);
    return {
      total: round(models.reduce((s, m) => s + m.amount, 0), 6),
      estimated: this.estimated,
      models: models.filter((m) => m.amount > 0).map((m) => ({ name: m.name, amount: round(m.amount, 6), estimated: m.estimated })),
      groups: (Object.keys(COST_NAMES) as CostKind[]).filter((k) => this.byKind[k] > 0)
        .map((k) => ({ key: k, name: COST_NAMES[k], amount: round(this.byKind[k], 6) })),
    };
  }
}

/** One call's metered price in USD (runner.py `_call_unit_cost`), the shape agentuse.ts prices each call with. */
export type UnitCost = (model: unknown, fallback: string, tokens: CallTokens) => number;

export const unitCost: UnitCost = (model, fallback, tokens) => {
  const c = new Cost(fallback);
  c.add(model, tokens);
  const r = c.result();
  return r ? round(r.total, 5) : 0;
};
