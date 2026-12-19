// Readable short titles for background shell commands, as runner.py's _command_bg_title.

import { overlay } from "../overlay";
import { clipText, pyBasename as basename } from "./text";
import * as tools from "../text/tools";

const WHITESPACE = " \t\r\n";
const PUNCT = "();<>|&";
const WORDCHARS =
  "abcdfeghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_" +
  "ßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞ" +
  "~-./*?=";

/** Python's shlex.shlex(text, posix=True, punctuation_chars=True) with whitespace_split: words, quotes and
 *  escapes as a POSIX shell reads them, runs of ();<>|& as their own tokens, `#` starting a comment.
 *  Returns null on an unclosed quote or a trailing escape. */
export function shlexTokens(text: string): string[] | null {
  const chars = [...text];
  let pos = 0;
  const pushback: string[] = [];
  const next = (): string => (pushback.length ? pushback.pop()! : pos < chars.length ? chars[pos++]! : "");
  const skipLine = () => {
    while (pos < chars.length && chars[pos] !== "\n") pos++;
    if (pos < chars.length) pos++;
  };
  const out: string[] = [];
  for (;;) {
    let state: string | null = " ";
    let token = "";
    let quoted = false;
    let escapedState = " ";
    for (;;) {
      const c = next();
      if (state === null) break;
      if (state === " ") {
        if (!c) { state = null; break; }
        if (WHITESPACE.includes(c)) { if (token || quoted) break; continue; }
        if (c === "#") { skipLine(); continue; }
        if (c === "\\") { escapedState = "a"; state = c; continue; }
        if (WORDCHARS.includes(c)) { token = c; state = "a"; continue; }
        if (PUNCT.includes(c)) { token = c; state = "c"; continue; }
        if (c === "'" || c === '"') { state = c; continue; }
        token = c; state = "a"; continue;
      }
      if (state === "'" || state === '"') {
        quoted = true;
        if (!c) return null;
        if (c === state) { state = "a"; continue; }
        if (c === "\\" && state === '"') { escapedState = state; state = c; continue; }
        token += c; continue;
      }
      if (state === "\\") {
        if (!c) return null;
        if ((escapedState === "'" || escapedState === '"') && c !== state && c !== escapedState) token += state;
        token += c; state = escapedState; continue;
      }
      // "a" (a word) or "c" (punctuation)
      if (!c) { state = null; break; }
      if (WHITESPACE.includes(c)) { state = " "; if (token || quoted) break; continue; }
      if (c === "#") { skipLine(); state = " "; if (token || quoted) break; continue; }
      if (state === "c") {
        if (PUNCT.includes(c)) { token += c; continue; }
        pushback.push(c); state = " "; break;
      }
      if (c === "'" || c === '"') { state = c; continue; }
      if (c === "\\") { escapedState = "a"; state = c; continue; }
      if (!PUNCT.includes(c)) { token += c; continue; }
      pushback.push(c); state = " ";
      if (token || quoted) break;
    }
    if (!token && !quoted) {
      if (state === null) return out;
      continue;
    }
    out.push(token);
    if (state === null) return out;
  }
}

const SHELL_WRAPPERS = new Set(["nohup", "time"]);
const SKIP_SEGS = new Set(["cd", "export", "unset", "set", "source", ".", "mkdir", "true", ":"]);
const CONTROL_KW = new Set(["until", "while", "for", "if", "case", "{", "(", "[[", "["]);
const SSH_VAL_FLAGS = new Set("-b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w".split(" "));
const TIMEOUT_VAL_FLAGS = new Set(["-k", "--kill-after", "-s", "--signal"]);
const INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const MULTI_WORD_CMDS = new Set(
  "iosdev uv npm pnpm yarn npx bun cargo go git gh docker wrangler xcodebuild pytest vitest swift make redeploy".split(" "),
);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const words = (s: unknown) => String(s ?? "").split(/\s+/).filter(Boolean).join(" ");

function shortHost(target: string): string {
  const parts = String(target || "").trim().split("@");
  const h = parts[parts.length - 1]!;
  if (!h) return "";
  if ((h.match(/\./g)?.length ?? 0) >= 2 && h.length > 24) return h.split(".")[0]!;
  return h;
}

/** Split on top-level ';' / '&&' and pick the first non-boilerplate command segment. */
function firstMeaningfulSegment(tokens: string[]): string[] {
  const segs: string[][] = [];
  let cur: string[] = [];
  for (const tok of tokens) {
    if (tok === ";" || tok === "&&") {
      if (cur.length) { segs.push(cur); cur = []; }
    } else cur.push(tok);
  }
  if (cur.length) segs.push(cur);
  if (!segs.length) return [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    let j = 0;
    while (j < seg.length && ASSIGN.test(seg[j]!)) j++;
    const head = j < seg.length ? seg[j]! : "";
    if (SKIP_SEGS.has(head)) continue;
    if (head === "sleep" && i + 1 < segs.length) continue;
    return seg.slice(j);
  }
  return segs[segs.length - 1]!;
}

/** Keep the primary command before pipes, redirections, or backgrounding. */
function trimPipelineAndRedirs(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (["|", "||", "&", ">", ">>", "<", "<<", "&>", ">&"].includes(tok)) break;
    if (/^\d+$/.test(tok) && i + 1 < tokens.length && [">", ">>", "<", ">&"].includes(tokens[i + 1]!)) break;
    if (/^\d*[<>]/.test(tok)) break;
    out.push(tok);
  }
  return out;
}

/** Readable short label for a background shell command when the tool call omitted a description. */
export function commandBgTitle(command: unknown): string {
  const raw = words(command);
  if (!raw) return "background task";
  let host = "";
  let cur = raw;
  for (let round = 0; round < 6; round++) {
    const tokens = shlexTokens(cur);
    if (!tokens || !tokens.length) break;
    let seg = trimPipelineAndRedirs(firstMeaningfulSegment(tokens));
    if (!seg.length) break;
    let i = 0;
    let unwrapped = false;
    while (i < seg.length) {
      const tok = seg[i]!;
      if (ASSIGN.test(tok)) { i++; continue; }
      const base = basename(tok);
      if (SHELL_WRAPPERS.has(base)) { i++; continue; }
      if (base === "env") {
        i++;
        while (i < seg.length) {
          if (["-u", "-C", "-S"].includes(seg[i]!) && i + 1 < seg.length) i += 2;
          else if (seg[i]!.startsWith("-") || ASSIGN.test(seg[i]!)) i++;
          else break;
        }
        continue;
      }
      if (base === "timeout" || base === "gtimeout") {
        i++;
        while (i < seg.length && seg[i]!.startsWith("-")) i += TIMEOUT_VAL_FLAGS.has(seg[i]!) && i + 1 < seg.length ? 2 : 1;
        if (i < seg.length && /^\d+(?:\.\d+)?[smhd]?$/.test(seg[i]!)) i++;
        continue;
      }
      if (["nice", "caffeinate", "sudo", "stdbuf", "arch"].includes(base)) {
        i++;
        while (i < seg.length && seg[i]!.startsWith("-"))
          i += ["-n", "-t", "-u", "-o", "-e", "-i"].includes(seg[i]!) && i + 1 < seg.length ? 2 : 1;
        continue;
      }
      if (base === "ssh") {
        i++;
        while (i < seg.length && seg[i]!.startsWith("-")) i += SSH_VAL_FLAGS.has(seg[i]!) && i + 1 < seg.length ? 2 : 1;
        if (i < seg.length) { host = host || shortHost(seg[i]!); i++; }
        if (i < seg.length) {
          cur = seg.length - i > 1 ? seg.slice(i).join(" ") : seg[i]!;
          unwrapped = true;
        } else {
          return host ? clipText("ssh " + host, 60) : "ssh";
        }
        break;
      }
      if (SHELLS.has(base) && i + 2 < seg.length && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(seg[i + 1]!)) {
        cur = seg[i + 2]!;
        unwrapped = true;
        break;
      }
      break;
    }
    if (unwrapped) continue;
    seg = seg.slice(i);
    if (!seg.length) break;
    const head = seg[0]!;
    if (CONTROL_KW.has(head)) return host ? clipText("command on " + host, 60) : "background command";
    const base = basename(head);
    const rest = seg.slice(1);
    let label = overlay.commandTitle?.(base, rest) ?? "";
    if (label) {
      // a deployment's own command
    } else if (INTERPRETERS.has(base) || /^python3(?:\.\d+)?$/.test(base)) {
      const prog = base.startsWith("python3") ? "python3" : base;
      if (rest.includes("-c") || rest.includes("-e")) label = prog + " script";
      else {
        for (let j = 0; j < rest.length; j++) {
          if (rest[j] === "-m" && j + 1 < rest.length) {
            const mod = rest[j + 1]!;
            const t = rest.slice(j + 2).find((x) => !x.startsWith("-"));
            const target = t ? basename(t).split(".")[0]! : "";
            label = mod === "unittest" || mod === "pytest" ? mod + (target ? " " + target : "") : `${prog} -m ${mod}`;
            break;
          }
        }
        if (!label) {
          const script = rest.find((x) => !x.startsWith("-")) ?? "";
          label = script ? `${prog} ${basename(script)}` : prog;
        }
      }
    } else if (SHELLS.has(base)) {
      const script = rest.find((x) => !x.startsWith("-")) ?? "";
      label = script ? basename(script) : base;
    } else if (MULTI_WORD_CMDS.has(base)) {
      const picked = [base];
      let skipNext = false;
      for (const a of rest) {
        if (skipNext) { skipNext = false; continue; }
        if (a.startsWith("-")) {
          if (["-C", "-f", "-o", "--ref", "--device", "--scheme", "--destination", "-p"].includes(a)) skipNext = true;
          continue;
        }
        if (a.includes("$") || [...a].length > 36) continue;
        picked.push(a.includes("/") ? basename(a) : a);
        if (picked.length >= 3) break;
      }
      label = picked.join(" ");
    } else {
      let arg = rest.find((x) => !x.startsWith("-") && !x.includes("$") && [...x].length <= 32) ?? "";
      if (arg && arg.includes("/")) arg = basename(arg);
      label = arg ? `${base} ${arg}`.trim() : base;
    }
    if (host && !label.includes(host)) label = `${label} on ${host}`;
    return clipText(label, 60);
  }
  return host ? clipText("command on " + host, 60) : tools.cmd(raw, 60) || "background command";
}

/** Short human-readable label for a background task, preferring its tool description. */
export function toolBgTitle(tool: unknown): string {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return "background task";
  const t = tool as Record<string, unknown>;
  const desc = words(t.desc);
  if (desc) return clipText(desc, 60);
  if (t.command) return commandBgTitle(t.command);
  for (const key of ["summary", "done", "doing"]) {
    const val = words(t[key]);
    if (val) return clipText(val, 60);
  }
  return "background task";
}

