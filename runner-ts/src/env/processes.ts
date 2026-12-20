// Runtime > Processes: what runs on this machine and what it holds (background processes and backend memory usage).

import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, statfsSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { HOME, STATE, isMac } from "./paths";

const execFileAsync = promisify(execFile);
const SERVICES_DIR = join(STATE, "services");
const SAMPLE_MS = 1000;

export interface RawProcess {
  ppid: number;
  cmd: string;
  rss: number;
  cpu: number;
  age: number;
  cwd: string;
  ticks?: number;
  start?: number;
}

export interface MemoryInfo {
  total: number;
  available: number;
  swap_total: number;
  swap_free: number;
}

export interface ProcessItem {
  name: string;
  detail: string;
  count: number;
  rss: number;
  cpu: number;
  age: number;
}

export interface ProcessGroup {
  kind: string;
  count: number;
  rss: number;
  cpu: number;
  items: ProcessItem[];
}

export interface ProcessSnapshot {
  machine: string;
  cpus: number;
  load: number[] | null;
  memory: MemoryInfo;
  disk: { total: number; used: number } | null;
  groups: ProcessGroup[];
  at: number;
}

function pluginName(cmd: string): string {
  const m = /\/plugins\/(?:cache\/[^/\s]+\/)?([^/\s]+)\//.exec(cmd) || /([A-Za-z0-9_.]+)-mcp\b/.exec(cmd);
  if (!m) return "MCP server";
  const s = m[1];
  return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : "MCP server";
}

export function engineOf(cmd: string): string | null {
  if (cmd.includes("runner/runner.py") || /\b(?:runner-ts\/dist\/runner\.mjs|agentix-runner)\b/.test(cmd)) return "runner";
  if (/\/agy acp|language_server/.test(cmd)) return "antigravity";
  if (/\/claude (?:-|--)|\/bin\/claude$|claude-agent-acp/.test(cmd)) return "claude";
  if (/codex (?:app-server|exec)|codex-acp/.test(cmd)) return "codex";
  return null;
}

function shortPath(p: string): string {
  return p && p.startsWith(HOME) ? "~" + p.slice(HOME.length) : p || "";
}

function baseToken(token: string): string {
  return basename(token.replace(/\/+$/, ""));
}

function taskName(cmd: string): string {
  let words = cmd.split(/\s+/).filter((w) => w && !w.startsWith("-"));
  if (!words.length) return cmd.slice(0, 40);
  if (/^(?:python[\d.]*|node|bash|sh|uv|npx|npm)$/.test(baseToken(words[0])) && words.length > 1) {
    words = words.slice(1);
  }
  return words.slice(0, 2).map(baseToken).join(" ").slice(0, 60);
}

function readServices(servicesDir = SERVICES_DIR): Map<number, string> {
  const out = new Map<number, string>();
  let names: string[];
  try { names = readdirSync(servicesDir); } catch { return out; }
  for (const f of names) {
    if (!f.endsWith(".pid")) continue;
    try {
      const rec = JSON.parse(readFileSync(join(servicesDir, f), "utf8"));
      if (rec && Number.isFinite(Number(rec.pid))) out.set(Number(rec.pid), f.slice(0, -4));
    } catch { /* ignore */ }
  }
  return out;
}

function readLinuxProcs(): Map<number, RawProcess> {
  const out = new Map<number, RawProcess>();
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { return out; }
  for (const pidStr of entries) {
    if (!/^\d+$/.test(pidStr)) continue;
    try {
      const statRaw = readFileSync(`/proc/${pidStr}/stat`, "utf8");
      const rparen = statRaw.lastIndexOf(")");
      if (rparen < 0) continue;
      const fields = statRaw.slice(rparen + 1).trim().split(/\s+/);
      const cmdRaw = readFileSync(`/proc/${pidStr}/cmdline`);
      const cmd = cmdRaw.toString("utf8").replace(/\0/g, " ").trim();
      let rss = 0;
      const statusRaw = readFileSync(`/proc/${pidStr}/status`, "utf8");
      for (const line of statusRaw.split("\n")) {
        if (line.startsWith("VmRSS:")) {
          rss = (parseInt(line.split(/\s+/)[1] || "0", 10) || 0) * 1024;
          break;
        }
      }
      let cwd = "";
      try { cwd = readlinkSync(`/proc/${pidStr}/cwd`); } catch { cwd = ""; }
      out.set(Number(pidStr), {
        ppid: Number(fields[1]),
        cmd,
        rss,
        ticks: Number(fields[11]) + Number(fields[12]),
        start: Number(fields[19]),
        cwd,
        cpu: 0,
        age: 0,
      });
    } catch { /* process vanished */ }
  }
  return out;
}

async function clockTicks(): Promise<number> {
  try {
    const { stdout } = await execFileAsync("getconf", ["CLK_TCK"], { timeout: 2000 });
    const parsed = parseInt(stdout.trim(), 10);
    if (parsed > 0) return parsed;
  } catch { /* use the usual Linux rate */ }
  return 100;
}

async function sampleLinux(sampleMs = SAMPLE_MS): Promise<{ procs: Map<number, RawProcess>; memory: MemoryInfo }> {
  // Start sampling without waiting for the child process to exit. A busy
  // event loop may also delay the second read, so use the actual interval.
  const rate = clockTicks();
  const first = readLinuxProcs();
  const start = performance.now();
  await new Promise((r) => setTimeout(r, sampleMs));
  const sampleSec = (performance.now() - start) / 1000;
  const procs = readLinuxProcs();
  const hz = await rate;
  let up = 0;
  try { up = parseFloat(readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]) || 0; } catch { up = 0; }
  for (const [pid, p] of procs) {
    const before = first.get(pid);
    if (before && before.start === p.start && before.ticks !== undefined && p.ticks !== undefined) {
      p.cpu = ((p.ticks - before.ticks) / hz / sampleSec) * 100;
    } else {
      p.cpu = 0;
    }
    p.age = p.start !== undefined ? Math.max(0, up - p.start / hz) : 0;
  }
  const mem: Record<string, number> = {};
  try {
    for (const line of readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const k = line.slice(0, idx);
      const v = line.slice(idx + 1).trim();
      if (v) mem[k] = (parseInt(v.split(/\s+/)[0], 10) || 0) * 1024;
    }
  } catch { /* ignore */ }
  return {
    procs,
    memory: {
      total: mem.MemTotal || 0,
      available: mem.MemAvailable || 0,
      swap_total: mem.SwapTotal || 0,
      swap_free: mem.SwapFree || 0,
    },
  };
}

export function parseEtime(text: string): number {
  const s = text.trim();
  const dash = s.lastIndexOf("-");
  const days = dash >= 0 ? parseInt(s.slice(0, dash), 10) || 0 : 0;
  const rest = dash >= 0 ? s.slice(dash + 1) : s;
  const parts = rest.split(":").map((x) => parseInt(x, 10) || 0);
  while (parts.length < 3) parts.unshift(0);
  return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

async function sampleMac(): Promise<{ procs: Map<number, RawProcess>; memory: MemoryInfo }> {
  const procs = new Map<number, RawProcess>();
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss=,%cpu=,etime=,command="], { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 });
    for (const line of stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) continue;
      procs.set(Number(m[1]), {
        ppid: Number(m[2]),
        rss: Number(m[3]) * 1024,
        cpu: parseFloat(m[4]) || 0,
        age: parseEtime(m[5]),
        cmd: m[6],
        cwd: "",
      });
    }
  } catch { /* ignore */ }

  const sysctl = async (name: string) => {
    try { return (await execFileAsync("sysctl", ["-n", name], { timeout: 5000 })).stdout.trim(); } catch { return ""; }
  };
  const total = parseInt(await sysctl("hw.memsize"), 10) || 0;
  const page = parseInt(await sysctl("hw.pagesize"), 10) || 4096;
  let free = 0;
  try {
    const { stdout } = await execFileAsync("vm_stat", [], { timeout: 5000 });
    const pages: Record<string, number> = {};
    for (const line of stdout.split("\n").slice(1)) {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const val = line.slice(idx + 1).trim().replace(/\.$/, "");
      if (/^\d+$/.test(val)) pages[line.slice(0, idx).trim()] = parseInt(val, 10);
    }
    free = ((pages["Pages free"] || 0) + (pages["Pages inactive"] || 0) + (pages["Pages speculative"] || 0) + (pages["Pages purgeable"] || 0)) * page;
  } catch { /* ignore */ }
  const sw: Record<string, number> = {};
  const swapOut = await sysctl("vm.swapusage");
  for (const m of swapOut.matchAll(/(total|free) = ([\d.]+)M/g)) {
    sw[m[1]] = Math.trunc(parseFloat(m[2]) * 1024 * 1024);
  }
  return {
    procs,
    memory: { total, available: free, swap_total: sw.total || 0, swap_free: sw.free || 0 },
  };
}

export function classify(
  procs: Map<number, RawProcess>,
  services: Map<number, string>,
  me?: number | null,
): Map<number, [string, string, string]> {
  const kinds = new Map<number, string | null>();
  for (const [pid, p] of procs) kinds.set(pid, engineOf(p.cmd));
  const out = new Map<number, [string, string, string]>();

  for (const [pid, p] of procs) {
    const cmd = p.cmd;
    const own = kinds.get(pid);
    if (pid === me || own === "runner") {
      out.set(pid, ["runner", "Agentix runner", ""]);
      continue;
    }
    if (own === "antigravity") {
      const acct = /agy-accounts\/([^/\s]+)/.exec(cmd);
      const detail = [acct ? acct[1] : "", shortPath(p.cwd)].filter(Boolean).join(" ");
      out.set(pid, ["antigravity", "agy acp", detail]);
      continue;
    }
    if (own === "claude") {
      out.set(pid, ["claude", cmd.includes("claude-agent-acp") ? "claude-agent-acp" : "claude", shortPath(p.cwd)]);
      continue;
    }
    if (own === "codex") {
      const what = cmd.includes("app-server") ? "app-server" : cmd.includes(" exec") ? "exec" : "acp";
      out.set(pid, ["codex", `codex ${what}`, shortPath(p.cwd)]);
      continue;
    }

    let q = p.ppid;
    let seen = 0;
    let up: [string, string | null] | null = null;
    while (procs.has(q) && q > 1 && seen < 64) {
      if (services.has(q)) { up = ["service", services.get(q)!]; break; }
      const k = kinds.get(q);
      if (k && k !== "runner") { up = ["engine", k]; break; }
      if (k === "runner" || q === me) { up = ["runner", null]; break; }
      q = procs.get(q)!.ppid;
      seen++;
    }

    if (services.has(pid)) {
      out.set(pid, ["service", services.get(pid)!, ""]);
    } else if (up && up[0] === "service") {
      out.set(pid, ["service", up[1]!, ""]);
    } else if (up && up[0] === "engine") {
      if (/mcp|npm exec|uvx|\/plugins\//i.test(cmd)) {
        out.set(pid, ["mcp", pluginName(cmd), ""]);
      } else {
        out.set(pid, ["task", taskName(cmd), shortPath(p.cwd)]);
      }
    } else if (cmd.includes("rclone")) {
      out.set(pid, ["drive", "rclone mount", ""]);
    } else if (up && up[0] === "runner") {
      out.set(pid, ["runner", "Agentix runner", ""]);
    } else {
      const app = /.*\/([^/]+)\.app\//.exec(cmd);
      const words = cmd.split(/\s+/).filter(Boolean);
      const name = cmd.includes(".simruntime/") ? "Simulator" : app ? app[1] : words.length ? baseToken(words[0]) : "?";
      out.set(pid, ["other", name, ""]);
    }
  }
  return out;
}

export async function snapshot(machine = "", me: number = process.pid, sampleMs = SAMPLE_MS): Promise<ProcessSnapshot> {
  const { procs, memory } = isMac ? await sampleMac() : await sampleLinux(sampleMs);
  const labels = classify(procs, readServices(), me);
  const groups = new Map<string, { kind: string; count: number; rss: number; cpu: number; items: Map<string, ProcessItem> }>();

  for (const [pid, p] of procs) {
    const [kind, name, detail] = labels.get(pid) || ["other", "?", ""];
    let g = groups.get(kind);
    if (!g) {
      g = { kind, count: 0, rss: 0, cpu: 0, items: new Map() };
      groups.set(kind, g);
    }
    g.count += 1;
    g.rss += p.rss;
    g.cpu += p.cpu;
    const itemDetail = kind === "mcp" ? "" : detail;
    const key = `${name}\0${itemDetail}`;
    let it = g.items.get(key);
    if (!it) {
      it = { name, detail: itemDetail, count: 0, rss: 0, cpu: 0, age: 0 };
      g.items.set(key, it);
    }
    it.count += 1;
    it.rss += p.rss;
    it.cpu += p.cpu;
    it.age = Math.max(it.age, Math.trunc(p.age || 0));
  }

  const out: ProcessGroup[] = [];
  for (const g of groups.values()) {
    const items = [...g.items.values()].sort((a, b) => b.rss - a.rss).map((i) => ({ ...i, cpu: Math.round(i.cpu * 10) / 10 }));
    out.push({ kind: g.kind, count: g.count, rss: g.rss, cpu: Math.round(g.cpu * 10) / 10, items });
  }
  out.sort((a, b) => b.rss - a.rss);

  let disk: { total: number; used: number } | null = null;
  try {
    const st = statfsSync(HOME);
    const total = st.blocks * st.bsize;
    const free = st.bfree * st.bsize;
    disk = { total, used: Math.max(0, total - free) };
  } catch { disk = null; }

  let load: number[] | null = null;
  try { load = loadavg().map((x) => Math.round(x * 100) / 100); } catch { load = null; }

  return {
    machine,
    cpus: cpus().length,
    load,
    memory,
    disk,
    groups: out,
    at: Date.now() / 1000,
  };
}
