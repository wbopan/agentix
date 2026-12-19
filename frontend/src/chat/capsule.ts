// Collapsed Capsule Phrase (domain-agnostic 3-rule engine).
// 1. Model-written natural summaries pass through intact (fluid capsule + CSS ellipsis).
// 2. Structured tools format by universal data shapes (file, N/M, @agent, #channel, URL).
// 3. Raw shell/code uses standard POSIX prefix unwrapping + common Unix/dev primitives.
import { stepParts, thoughtSections } from "./format";
import type { ChatItem, PhaseEntry } from "./types";

type CapsuleInput =
  | Partial<ChatItem>
  | Partial<PhaseEntry>;

const POSIX_GIT_SUB = "(?:status|diff|log|fetch|pull|push|commit|checkout|switch|rebase|merge|branch|show|stash|add|worktree|clone|reset|cherry-pick|-C)";
const POSIX_START = new RegExp(
  `^(?:(?:git\\s+${POSIX_GIT_SUB}\\b)|(?:cd|export|set|unset|source|mkdir|rm|cp|mv|ls|cat|head|tail|sed|awk|rg|grep|ag|find|fd|python[\\d.]*|node|npm|npx|pnpm|yarn|uv|pip[\\d.]*|bash|sh|zsh|curl|wget|docker|kubectl|gh|sqlite3|swift|xcodebuild|ps|top|uptime|free|df|du|wc|sort|uniq|tr|cut|xargs|ssh|scp|rsync|tar|unzip|chmod|chown|kill|pkill|pgrep|sudo|env|nohup|time|timeout|systemctl|launchctl|echo|printf|date|test|\\[)(?:\\s|$))`,
);
const RAW_CODE_START = /^(?:const\s+|let\s+|var\s+|async\s+|await\s+|function\s+|return\s+|import\s+|def\s+|class\s+|store\(|text\(|tools\.|for\s+\w+\s+in\b|while\s+|if\s+\[|\(|[A-Z_][A-Z0-9_]*=|\w+=\$\{)/;
const POSIX_SKIP = /^(?:echo|printf|true|false|sleep|date|for|cd|mkdir|set|export|unset|umask|ulimit|source)$/;
const POSIX_SUBCMD = new Set("npm pnpm yarn docker kubectl gh swift xcodebuild cargo go brew systemctl launchctl wrangler".split(" "));

export function isRawShellText(line: unknown): boolean {
  const s = String(line || "").trim();
  if (!s) return false;
  if (RAW_CODE_START.test(s) || POSIX_START.test(s)) return true;
  if (/^which\s+[\w.-]+(?:\s+[\w.-]+)?\s*(?:$|;|&&|\||2>&1)/.test(s)) return true;
  if (/(?:&&|\|\||2>&1|<<['"]?\w+|;\s*\w|\$\(|\|\s*[a-z])/.test(s)) return true;
  return false;
}

export function unwrapPosixShell(raw: unknown): string {
  let s = String(raw || "").split("\n")[0].trim().replace(/^[({]+\s*/, "");
  for (let i = 0; i < 8; i++) {
    const prev = s;
    s = s.replace(/^(?:[A-Za-z_]\w*=(?:\$\([^)]*\)|\$\{[^}]*\}|"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)?\s*)+/, "");
    s = s.replace(/^set\s+(?:-[a-zA-Z]*o\s+\S+|-[a-zA-Z]+)(?:\s*(?:&&|;|\s)\s*)/, "");
    s = s.replace(/^for\s+\w+\s+in\s+[^;]+;\s*do\s+/, "");
    s = s.replace(/^(?:echo|printf)\s+(?:"[^"]*"|'[^']*'|"[^"]*$|'[^']*$|\S+)(?:\s*(?:&&|;|\s)\s*)?/, "");
    s = s.replace(/^date(?:\s+(?:-[a-zA-Z]+|'[^']*'|"[^"]*"|\+\S+))*\s*(?:&&|;)\s*/, "");
    s = s.replace(/^(?:cd(?:\s+\S+)?|mkdir(?:\s+-\w+)*\s+\S+|export\s+[^;&|]+|unset\s+[^;&|]+|umask\s+\S+|ulimit\s+\S+)\s*(?:&&|;)\s*/, "");
    s = s.replace(/^(?:command\s+-v\s+[^;&|]+|test\s+[^;&|]+|\[[^\]]+\])\s*(?:&&|\|\|)\s*/, "");
    s = s.replace(/^(?:sudo|env|nohup|time|timeout(?:\s+-k\s+\S+)?\s+\S+)\s+/, "");
    s = s.replace(/^[({]+\s*/, "");
    if (s === prev) break;
  }
  return s.trim();
}

export function cleanCapsuleFileName(tok: unknown): string {
  const clean = String(tok || "").replace(/[…;,:'")]+$/, "");
  const m = /(?:^|\/)([\w.-]+\.[A-Za-z]\w{0,5})$/.exec(clean);
  if (!m) return "";
  let name = m[1];
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.\w+$/i.test(name)) return "";
  if (/^[a-z]?[0-9a-f]{10,}\.\w+$/i.test(name)) return "";
  name = name.replace(/(?:_\d+)?_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.\w+)$/i, "$1");
  return name;
}

export function summarizeShellCapsule(raw: unknown, host: string): string {
  const onHost = host ? ` on ${host}` : "";
  const full = String(raw || "").trim();
  if (/^(?:store\(|text\(|const\s+|let\s+|var\s+|async\s+|await\s+)/.test(full)) {
    const inner = /exec_command\s*\(\s*\{\s*cmd\s*:\s*["'`]([^"'`\n]+)/.exec(full) || /`([^`$\n]{3,120})/.exec(full);
    if (inner) {
      const code = inner[1].trim();
      if (/^(?:def |import |class |from )/.test(code)) return `Run Python${onHost}`;
      if (!/^(?:let |const |\()/.test(code)) return summarizeShellCapsule(code, host);
    }
    const mt = /tools\.mcp__[a-z0-9_-]+__([a-z0-9_-]+)/i.exec(full);
    if (mt) return `Call ${mt[1].replace(/_/g, " ")}${onHost}`;
    return `Run script${onHost}`;
  }
  if (/\b(pytest|unittest|vitest|jest)\b/.test(full) || /\b(?:npm|pnpm|yarn|cargo|go)\s+test\b/.test(full)) {
    const tf = /\b(test_[\w.-]+\.py|[\w.-]+\.test\.\w+)\b/.exec(full);
    return tf ? `Run ${tf[1]}${onHost}` : `Run tests${onHost}`;
  }
  const catWrite = /\bcat\s+>{1,2}\s*(\S+)/.exec(full);
  if (catWrite) {
    const f = cleanCapsuleFileName(catWrite[1]);
    return f ? `Write ${f}${onHost}` : `Write file${onHost}`;
  }
  const s = unwrapPosixShell(full);
  if (!s) return `Run command${onHost}`;
  const segs = s.split(/\s*(?:&&|\|\||;|\|)\s*/).map(unwrapPosixShell).filter(Boolean);
  const seg = segs.find((x) => !POSIX_SKIP.test(String(x.split(/\s+/)[0] || "").split("/").pop()!.replace(/…+$/, ""))) || segs[0] || s;
  const parts = seg.split(/\s+/);
  const prog = String(parts[0] || "").split("/").pop()!.replace(/…+$/, "");
  const sub = String(parts[1] || "").replace(/…+$/, "");
  if (prog === "git") {
    const sub2 = sub === "-C" ? String(parts[3] || "").replace(/…+$/, "") : sub;
    return (/^[a-z][\w-]*$/.test(sub2) ? `Run git ${sub2}` : "Run git") + onHost;
  }
  if (/^(?:python[\d.]*|node|bash|sh|zsh|ruby|deno|tsx|uv)$/.test(prog)) {
    const script = /(?:^|\s|["'/])([\w.-]+\.(?:py|js|mjs|cjs|ts|sh|rb))\b/.exec(seg);
    if (script) return `Run ${script[1]}${onHost}`;
    if (prog.startsWith("python")) return `Run Python${onHost}`;
    if (prog === "node") return `Run Node${onHost}`;
    if (prog === "uv" && sub === "run" && parts[2]) return `Run ${parts[2].split("/").pop()}${onHost}`;
    return `Run script${onHost}`;
  }
  if (/^(?:rg|grep|ag|egrep|fgrep)$/.test(prog)) return `Search files${onHost}`;
  if (/^(?:find|fd)$/.test(prog)) return `Find files${onHost}`;
  if (/^(?:ls|tree)$/.test(prog)) return `List files${onHost}`;
  if (prog === "sed" && /\s-i\b/.test(seg)) {
    const f = cleanCapsuleFileName(parts.slice(1).find((x) => !x.startsWith("-") && x.includes(".")));
    return f ? `Edit ${f}${onHost}` : `Edit file${onHost}`;
  }
  if (/^(?:cat|head|tail|sed|less|bat|awk)$/.test(prog)) {
    const f = cleanCapsuleFileName(parts.slice(1).find((x) => !x.startsWith("-") && x.includes(".")));
    return f ? `Read ${f}${onHost}` : `Read file${onHost}`;
  }
  if (/^(?:curl|wget)$/.test(prog)) {
    const u = /https?:\/\/([^/\s"']+)/.exec(seg);
    return u ? `Fetch ${u[1]}${onHost}` : `Fetch URL${onHost}`;
  }
  if (/^(?:ps|pgrep|pkill)$/.test(prog)) return `Check processes${onHost}`;
  if (/^(?:uptime|free|df|du)$/.test(prog)) return `Check system${onHost}`;
  if (/^(?:which|command)$/.test(prog)) return parts[1] && !parts[1].startsWith("-") ? `Check ${parts[1]}${onHost}` : `Check tools${onHost}`;
  if (POSIX_SUBCMD.has(prog) && /^[a-z][\w-]*$/.test(sub)) return `Run ${prog} ${sub}${onHost}`;
  if (/^[A-Za-z][\w.-]*$/.test(prog) && !POSIX_SKIP.test(prog) && !/^(?:while|if|then|do|fi|done)$/.test(prog)) {
    return `Run ${prog}${onHost}`;
  }
  return `Run command${onHost}`;
}

export function capsuleThoughtPhrase(item: CapsuleInput | null | undefined): string {
  const secs = thoughtSections(item && item.text);
  const latest = secs.length ? secs[secs.length - 1] : String((item && item.text) || "");
  const first = latest.split("\n")[0].trim();
  const m = /^\*\*([^*\n]{2,46})\*\*$/.exec(first);
  if (m) {
    const h = m[1].trim();
    if (!/[.!?？。=]$/.test(h) && !/^(?:\d+(?:\.\d+)+|\d+\.|[A-Z]\.)\s/.test(h) && !/[?？=]/.test(h) && h.split(/\s+/).length <= 6) {
      return h;
    }
  }
  return "Thinking";
}

export function capsulePhrase(item: CapsuleInput | null | undefined, running: boolean): string {
  if (!item) return "Working";
  if (item.kind === "thought") return capsuleThoughtPhrase(item);
  if (item.kind === "phase") return String(item.act || item.text || "Working");
  const [act0, rawDetail] = stepParts(item, running);
  const rawAct = String(act0 || "").trim();
  const cleanAct = rawAct.replace(/\b(?:the|a|an)\b\s*/g, "").replace(/\s+/g, " ").trim();
  const detail = String(rawDetail || "").split("\n")[0].replace(/(?:^|,\s*)\+\d+\s*$/, "").trim();
  const unquoted = detail.replace(/^["'“”‘’「」`]+|["'“”‘’「」`]+$/g, "").trim();

  if (rawAct === "Message user") return "Send reply";
  if (rawAct === "Stay silent") return "Finish quietly";
  if (/^Post to (?:[#@]\S+|the board|board)$/.test(rawAct)) return cleanAct;
  if (/^Send to /.test(rawAct)) return rawAct;
  if (rawAct === "Call a tool") return "Call MCP tool";

  const remote = /^Run on (\S+)$/.exec(rawAct);
  if (remote) return summarizeShellCapsule(detail, remote[1]);
  if (rawAct === "Run a command" || ((rawAct === "Run" || rawAct === "Check") && isRawShellText(detail))) {
    return summarizeShellCapsule(detail, "");
  }

  if (/^(?:Read|Edit|Write|Rewrite|Create|Append to)$/.test(rawAct)) {
    const rawFile = /^(?:\S*\/)?([\w.-]+\.[A-Za-z]\w{0,5})(?=$|[\s,:)])/.exec(unquoted);
    if (rawFile) {
      const f = cleanCapsuleFileName(rawFile[1]);
      if (f) return `${rawAct} ${f}`;
      const ext = rawFile[1].split(".").pop()!.toLowerCase();
      if (/^(?:wav|mp3|m4a|aac|ogg)$/.test(ext)) return `${rawAct} audio`;
      if (/^(?:png|jpg|jpeg|webp|gif|heic)$/.test(ext)) return `${rawAct} image`;
      return `${rawAct} file`;
    }
  }
  const prog = /^(\d+) of (\d+) done\b/.exec(unquoted);
  if (prog) return `${cleanAct} ${prog[1]}/${prog[2]}`;

  if (rawAct === "Read tool docs" && unquoted) return `Read ${unquoted.split("/").pop()} docs`;
  if (rawAct === "Read the board" || rawAct === "Read board") {
    return unquoted && /^#?[\w.-]+$/.test(unquoted) ? `Read #${unquoted.replace(/^#/, "")}` : "Read board";
  }
  if (rawAct === "Read conversation") {
    const who = unquoted.split(/\s+/)[0];
    return who && !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(who) ? `Read ${who}` : "Read conversation";
  }
  if (/^@[\w.-]+/.test(unquoted)) return `${cleanAct} ${unquoted.split(/[\s,]+/)[0]}`;

  const urlM = /^(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:\/|,|\s|$)/i.exec(unquoted);
  if (urlM && !/\s/.test(unquoted.split(",")[0])) return `${cleanAct} ${urlM[1]}`;

  if (!unquoted || /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(unquoted) || /^p\d+:\d+$/.test(unquoted)) {
    if (rawAct === "Run") return "Run command";
    if (rawAct === "Check") return "Check status";
    if (rawAct === "Click") return "Click element";
    return cleanAct || "Working";
  }
  if (/\b(?:newer_than:|older_than:|after:|before:|in:)|\bOR\b|\.\*\(|\|/.test(unquoted)) {
    return cleanAct;
  }

  const [head, ...restAct] = rawAct.split(" ");
  if (/^[\u3400-\u9fff]/.test(unquoted) && /^(?:run|check|use)$/i.test(head) && !restAct.length) {
    return unquoted.replace(/[，。；！？].*$/, "").trim() || unquoted;
  }
  let body = unquoted.replace(/["'“”]/g, "");
  if (!restAct.length && body.split(/\s+/)[0].toLowerCase() === head.toLowerCase()) {
    body = body.slice(head.length).trim();
  }
  if (restAct.length) {
    const primary = body.split(/,\s+(?:from |since |on |last |[A-Z][a-z]{2}\s+\d)/)[0].trim();
    if (!primary || cleanAct.toLowerCase().includes(primary.toLowerCase())) return cleanAct;
    if (/^[a-z0-9_-]+:\s*/i.test(primary)) return `${cleanAct} (${primary.split(":")[0]})`;
    return `${cleanAct}: ${primary}`;
  }
  return `${rawAct} ${body}`.trim();
}
