// `runner.mjs sandbox ...`, the sandbox's command line (replaces `python3 sandbox.py ...`):
//
//     sandbox exec --backend bwrap -- <argv...>   run argv in the sandbox of the current folder
//     sandbox reclaim [--dry-run]                 free disk: dependencies of idle threads, then clean and pushed
//                                                 worktrees (never a dirty one)
//     sandbox sweep                               kill what is left of runs whose supervisor died
//     sandbox status                              the configured and the usable backend

import { BACKENDS, reclaim, runSandboxed, status, sweep } from "./index";

const USAGE = "usage: runner.mjs sandbox {exec,reclaim,sweep,status} ...";

/** JSON as Python's json.dumps writes it (", " and ": " separators, or `indent`; non-ASCII escaped), so the output
 * matches `sandbox.py`. */
export function pyJson(value: unknown, indent?: number, level = 0): string {
  const ascii = (s: string) => JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return ascii(value);
  if (typeof value === "number") return Number.isInteger(value) || !Number.isFinite(value) ? String(value) : JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  const items: string[] = Array.isArray(value)
    ? value.map((v) => pyJson(v, indent, level + 1))
    : Object.entries(value as Record<string, unknown>).map(([k, v]) => `${ascii(k)}: ${pyJson(v, indent, level + 1)}`);
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  if (!items.length) return open + close;
  if (indent === undefined) return open + items.join(", ") + close;
  const pad = " ".repeat(indent * (level + 1));
  return `${open}\n${pad}${items.join(`,\n${pad}`)}\n${" ".repeat(indent * level)}${close}`;
}

function fail(message: string): number {
  process.stderr.write(`${USAGE}\nrunner.mjs sandbox: error: ${message}\n`);
  return 2;
}

/** `exec --backend X [--] argv...`: the options end at `--` or at the first word that is not one. */
function parseExec(args: string[]): { backend: string | null; argv: string[] } {
  let backend: string | null = null;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { i++; break; }
    if (a === "--backend") { backend = args[++i] ?? null; continue; }
    if (a.startsWith("--backend=")) { backend = a.slice("--backend=".length); continue; }
    break;
  }
  return { backend, argv: args.slice(i) };
}

export async function sandboxCli(args: string[]): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "exec") {
    const { backend, argv } = parseExec(rest);
    if (backend === null) return fail("the following arguments are required: --backend");
    if (!(BACKENDS as readonly string[]).includes(backend)) {
      return fail(`argument --backend: invalid choice: '${backend}' (choose from ${BACKENDS.map((b) => `'${b}'`).join(", ")})`);
    }
    if (!argv.length) return fail("exec needs a command after --");
    return runSandboxed(argv, backend);
  }
  if (cmd === "sweep" && !rest.length) {
    process.stdout.write(pyJson({ killed: await sweep() }) + "\n");
    return 0;
  }
  if (cmd === "reclaim" && rest.every((a) => a === "--dry-run")) {
    process.stdout.write(pyJson(await reclaim({ dryRun: rest.length > 0 }), 2) + "\n");
    return 0;
  }
  if (cmd === "status" && !rest.length) {
    process.stdout.write(pyJson(status()) + "\n");
    return 0;
  }
  if (cmd === "exec" || cmd === "sweep" || cmd === "reclaim" || cmd === "status") return fail(`unrecognized arguments: ${rest.join(" ")}`);
  return fail(cmd ? `argument cmd: invalid choice: '${cmd}'` : "the following arguments are required: cmd");
}
