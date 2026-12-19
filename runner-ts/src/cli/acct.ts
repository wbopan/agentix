// Unified multi-engine, multi-account CLI (`agentix-acct`, alias `agentix-headless`).
// Port of runner/acct_cli.py.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import {
  AccountError,
  accountsFor,
  loadAccounts,
  normalizeEngine,
  resolveAccount,
  scrubEngineEnv,
  type Account,
} from "../engines/accounts";
import { ensureShim } from "../engines/agy";
import { codexCliBin, syncGatewayToken } from "../engines/codex";
import { realHome } from "../env/paths";
import {
  checkAllQuotas,
  checkQuota,
  DEFAULT_TIMEOUT,
  HeadlessError,
  QUOTA_EXIT_CODE,
  QuotaGuardError,
  runHeadless,
} from "./headless";

function fmtPct(v: number | null | undefined): string {
  if (v == null) return "-";
  return `${v.toFixed(1).padStart(5)}%`;
}

function fmtReset(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function authSummary(acc: Account): string {
  const kind = acc.auth.kind || "";
  const target = acc.auth.home || acc.auth.dir || acc.auth.token_file || "(default)";
  return kind ? `${kind}:${target}` : target;
}

function extractGuardAccount(argv: string[]): [string | null, string[]] {
  const rest: string[] = [];
  let acct: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--account" && i + 1 < argv.length) {
      acct = argv[i + 1];
      i += 1;
    } else if (tok.startsWith("--account=")) {
      acct = tok.slice("--account=".length);
    } else {
      rest.push(tok);
    }
  }
  return [acct, rest];
}

function hasPrintFlag(argv: string[]): boolean {
  for (const tok of argv) {
    if (tok === "--") break;
    if (tok === "-p" || tok === "--print" || tok === "--prompt") return true;
  }
  return false;
}

function takeFlag(args: string[], names: string[]): { value: string | null; rest: string[] } {
  const rest: string[] = [];
  let value: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    let matched = false;
    for (const n of names) {
      if (a === n && i + 1 < args.length) {
        value = args[i + 1];
        i += 1;
        matched = true;
        break;
      }
      if (n.startsWith("--") && a.startsWith(`${n}=`)) {
        value = a.slice(n.length + 1);
        matched = true;
        break;
      }
    }
    if (!matched) rest.push(a);
  }
  return { value, rest };
}

function takeBool(args: string[], names: string[]): { present: boolean; rest: string[] } {
  const set = new Set(names);
  const rest: string[] = [];
  let present = false;
  for (const a of args) {
    if (set.has(a)) present = true;
    else rest.push(a);
  }
  return { present, rest };
}

function cmdList(args: string[]): number {
  let r = takeFlag(args, ["--engine", "-e"]);
  const engine = r.value;
  const jb = takeBool(r.rest, ["--json"]);
  let items = loadAccounts();
  if (engine) {
    const eng = normalizeEngine(engine);
    items = items.filter((a) => a.engine === eng);
  }
  if (jb.present) {
    console.log(JSON.stringify({ accounts: items }, null, 2));
    return 0;
  }
  console.log(
    `${"ACCOUNT".padEnd(20)} ${"SLOT".padEnd(15)} ${"ENGINE".padEnd(12)} ${"EMAIL".padEnd(26)} ${"DEFAULT".padEnd(7)} AUTH`,
  );
  for (const a of items) {
    console.log(
      `${a.id.padEnd(20)} ${a.slot.padEnd(15)} ${a.engine.padEnd(12)} ${(a.email || "-").padEnd(26)} ${(a.default ? "yes" : "no").padEnd(7)} ${authSummary(a)}`,
    );
  }
  return 0;
}

async function cmdUsage(args: string[]): Promise<number> {
  let rest = args;
  let account: string | null = null;
  let engine: string | null = null;
  ({ value: account, rest } = takeFlag(rest, ["--account", "-a"]));
  ({ value: engine, rest } = takeFlag(rest, ["--engine", "-e"]));
  const live = takeBool(rest, ["--live"]);
  const jsonFlag = takeBool(live.rest, ["--json"]);

  const rows = account
    ? [await checkQuota(resolveAccount(account, engine, { allowDefault: false }), { live: live.present })]
    : await checkAllQuotas({ engine, live: live.present });

  const checkedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  if (jsonFlag.present) {
    console.log(JSON.stringify({ checked_at: checkedAt, accounts: rows }, null, 2));
    return rows.every((r) => !r.error) ? 0 : 1;
  }
  console.log(
    `${"ACCOUNT".padEnd(20)} ${"SLOT".padEnd(15)} ${"EMAIL".padEnd(26)} ${"PLAN".padEnd(17)} ${"WEEKLY".padStart(7)} ${"5H".padStart(7)} ${"WEEKLY RESET".padEnd(17)} SOURCE`,
  );
  let hadErr = false;
  for (const r of rows) {
    if (r.error) hadErr = true;
    const src = (r.source || "-") + (r.stale ? " (stale)" : "");
    const plan = (r.plan || "-").slice(0, 17);
    if (r.error) {
      console.log(`${r.id.padEnd(20)} ${r.slot.padEnd(15)} ${(r.email || "-").padEnd(26)} ${plan.padEnd(17)} ERROR: ${r.error}`);
    } else {
      console.log(
        `${r.id.padEnd(20)} ${r.slot.padEnd(15)} ${(r.email || "-").padEnd(26)} ${plan.padEnd(17)} ${fmtPct(r.weekly_remaining_pct).padStart(7)} ${fmtPct(r.five_hour_remaining_pct).padStart(7)} ${fmtReset(r.weekly_reset_at).padEnd(17)} ${src}`,
      );
    }
  }
  return hadErr ? 1 : 0;
}

async function cmdRun(args: string[]): Promise<number> {
  let rest = args;
  let account: string | null = null;
  let engine: string | null = null;
  let model: string | null = null;
  let effort: string | null = null;
  let cwd: string | null = null;
  let timeoutStr: string | null = null;
  let outputFormat: string | null = null;
  let minWeeklyStr: string | null = null;
  let min5hStr: string | null = null;
  let mcpConfig: string | null = null;
  let promptFlag: string | null = null;
  let promptFile: string | null = null;

  ({ value: account, rest } = takeFlag(rest, ["--account", "-a"]));
  ({ value: engine, rest } = takeFlag(rest, ["--engine", "-e"]));
  ({ value: model, rest } = takeFlag(rest, ["--model", "-m"]));
  ({ value: effort, rest } = takeFlag(rest, ["--effort"]));
  ({ value: cwd, rest } = takeFlag(rest, ["--cwd"]));
  ({ value: timeoutStr, rest } = takeFlag(rest, ["--timeout"]));
  ({ value: outputFormat, rest } = takeFlag(rest, ["--output-format"]));
  ({ value: minWeeklyStr, rest } = takeFlag(rest, ["--min-weekly"]));
  ({ value: min5hStr, rest } = takeFlag(rest, ["--min-5h"]));
  ({ value: mcpConfig, rest } = takeFlag(rest, ["--mcp-config"]));
  ({ value: promptFlag, rest } = takeFlag(rest, ["--prompt", "-p"]));
  ({ value: promptFile, rest } = takeFlag(rest, ["--prompt-file", "-f"]));

  let quotaLive = false;
  let withSkills = false;
  let includeDotfiles = false;
  let noDotenv = false;
  let keepHome = false;
  let quiet = false;
  ({ present: quotaLive, rest } = takeBool(rest, ["--quota-live"]));
  ({ present: withSkills, rest } = takeBool(rest, ["--with-skills"]));
  ({ present: includeDotfiles, rest } = takeBool(rest, ["--include-dotfiles"]));
  ({ present: noDotenv, rest } = takeBool(rest, ["--no-dotenv"]));
  ({ present: keepHome, rest } = takeBool(rest, ["--keep-home"]));
  ({ present: quiet, rest } = takeBool(rest, ["--quiet", "-q"]));

  if (!account) {
    process.stderr.write("error: --account is required\n");
    return 2;
  }

  let prompt: string;
  if (promptFile) {
    prompt = readFileSync(promptFile, "utf8");
  } else if (promptFlag != null) {
    prompt = promptFlag;
  } else if (rest.length) {
    prompt = rest.join(" ");
  } else if (!process.stdin.isTTY) {
    prompt = readFileSync(0, "utf8");
  } else {
    process.stderr.write("error: prompt is required (pass --prompt, --prompt-file, positional text, or stdin)\n");
    return 2;
  }

  const fmt = (outputFormat === "json" || outputFormat === "stream-json" ? outputFormat : "text") as
    | "text"
    | "json"
    | "stream-json";

  const parseNum = (raw: string | null, flag: string, integer = false): number | null => {
    if (raw == null) return null;
    const v = integer ? Number.parseInt(raw, 10) : Number.parseFloat(raw);
    if (!Number.isFinite(v) || (integer && !/^\s*-?\d+\s*$/.test(raw))) {
      throw new HeadlessError(`invalid numeric value for ${flag}: ${raw}`);
    }
    return v;
  };

  try {
    const timeout = parseNum(timeoutStr, "--timeout", true) ?? DEFAULT_TIMEOUT;
    const minWeekly = parseNum(minWeeklyStr, "--min-weekly");
    const min5h = parseNum(min5hStr, "--min-5h");
    const res = await runHeadless({
      account,
      prompt,
      engine,
      model,
      effort,
      cwd,
      timeout,
      outputFormat: fmt,
      minWeekly,
      min5h,
      quotaLive,
      mcpConfig,
      withSkills,
      includeDotfiles,
      includeDotenv: !noDotenv,
      keepHome,
      quietBanner: quiet,
    });
    if (fmt === "json") {
      console.log(JSON.stringify(res.json));
    } else if (fmt === "stream-json") {
      process.stdout.write(res.raw);
    } else {
      process.stdout.write(res.text);
      if (res.text && !res.text.endsWith("\n")) process.stdout.write("\n");
    }
    if (res.returncode !== 0 && res.stderr) process.stderr.write(res.stderr);
    return res.returncode;
  } catch (e) {
    if (e instanceof QuotaGuardError) {
      process.stderr.write(`error: ${e.message}\n`);
      return QUOTA_EXIT_CODE;
    }
    if (e instanceof AccountError || e instanceof HeadlessError) {
      process.stderr.write(`error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
}

async function cmdExec(args: string[]): Promise<number> {
  const dashIdx = args.indexOf("--");
  const head = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
  const cmdArgs = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];
  let rest = head;
  let account: string | null = null;
  let engine: string | null = null;
  ({ value: account, rest } = takeFlag(rest, ["--account", "-a"]));
  ({ value: engine, rest } = takeFlag(rest, ["--engine", "-e"]));
  const finalArgs = dashIdx >= 0 ? cmdArgs : rest;
  if (!account) {
    process.stderr.write("error: --account is required\n");
    return 2;
  }

  const acc = resolveAccount(account, engine, { allowDefault: false });
  const rh = realHome();
  const env = scrubEngineEnv(process.env);
  env.AGENTIX_ALLOW_RAW_EXEC = "1";

  let binary: string;
  if (acc.engine === "antigravity") {
    binary = join(rh, ".local", "bin", "agy");
    if (acc.auth.home) {
      ensureShim(acc, rh);
      env.HOME = acc.auth.home;
    } else {
      env.HOME = rh;
    }
  } else if (acc.engine === "codex") {
    if (acc.auth.kind === "codex-gateway-token") {
      try { await syncGatewayToken(acc, false); } catch { /* ignore */ }
    }
    binary = codexCliBin();
    for (const k of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_CONFIG", "CODEX_THREAD_ID"]) {
      delete env[k];
    }
    if (acc.auth.dir) env.CODEX_HOME = acc.auth.dir;
  } else {
    binary = join(rh, ".local", "bin", "claude");
    if (acc.auth.dir) env.CLAUDE_SECURESTORAGE_CONFIG_DIR = acc.auth.dir;
    if (acc.auth.token_file) env.CLAUDE_CODE_OAUTH_TOKEN = readFileSync(acc.auth.token_file, "utf8").trim();
  }
  const r = spawnSync(binary, finalArgs, { env, stdio: "inherit" });
  if (r.status !== null) return r.status;
  if (r.signal) return 128 + ((osConstants.signals as Record<string, number>)[r.signal] ?? 0);
  return 1;
}

async function cmdGuard(engineName: string, rawArgs: string[]): Promise<number> {
  const rh = realHome();
  const eng = normalizeEngine(engineName) || engineName;
  const realBin =
    eng === "codex"
      ? codexCliBin()
      : join(rh, ".local", "bin", eng === "antigravity" ? "agy" : "claude");
  const allowRaw = process.env.AGENTIX_ALLOW_RAW_EXEC === "1";
  const [acct, rest] = extractGuardAccount(rawArgs);

  if (eng === "antigravity" && rest[0] === "usage" && !rest.includes("-h") && !rest.includes("--help") && !allowRaw) {
    const usageArgs = ["--engine", "antigravity"];
    if (acct) usageArgs.push("--account", acct);
    if (rest.includes("--json") || (rest.includes("--output-format") && rest.includes("json"))) usageArgs.push("--json");
    if (rest.includes("--live")) usageArgs.push("--live");
    return acctCli(["usage", ...usageArgs]);
  }

  const isBareHeadless =
    (eng === "codex" && Boolean(rest[0]) && (rest[0] === "exec" || rest[0] === "e") && !rest.includes("-h") && !rest.includes("--help")) ||
    (eng !== "codex" && hasPrintFlag(rest));

  if (!allowRaw && isBareHeadless) {
    const choices = accountsFor(eng).map((a) => `${a.id} (${a.slot})`).join(", ") || "(none)";
    const cmdLabel = eng === "codex" ? "codex exec" : `${eng === "antigravity" ? "agy" : "claude"} -p/--print`;
    process.stderr.write(
      `error: running bare \`${cmdLabel}\` directly is disabled (risks cross-account mixups, sidebar noise, or memory leaks).\n` +
      `Use the unified headless entrypoint instead: agentix-headless --account <id> ...\n` +
      `Available ${eng} accounts: ${choices}\n` +
      `(To explicitly bypass, set AGENTIX_ALLOW_RAW_EXEC=1 or use agentix-acct exec --account <id> -- ...)\n`,
    );
    return 2;
  }

  if (acct) {
    return acctCli(["exec", "--engine", eng, "--account", acct, "--", ...rest]);
  }

  const r = spawnSync(realBin, rest, { stdio: "inherit" });
  return r.status ?? 1;
}

export async function acctCli(argv: string[]): Promise<number> {
  if (argv[0] === "guard" && argv.length >= 2) {
    return cmdGuard(argv[1], argv.slice(2));
  }
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "list": return cmdList(rest);
      case "usage": return await cmdUsage(rest);
      case "run": return await cmdRun(rest);
      case "exec": return await cmdExec(rest);
      default:
        process.stderr.write("usage: agentix-acct <list|usage|run|exec|guard> [options]\n");
        return 2;
    }
  } catch (e) {
    if (e instanceof AccountError) {
      process.stderr.write(`error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
}
