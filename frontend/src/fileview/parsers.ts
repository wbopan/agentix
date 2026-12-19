// Pure parsers and formatters for the document & file viewer.

export type ViewKind = "markdown" | "csv" | "json" | "jsonl" | "diff" | "code" | "directory" | "archive";
export type ViewMode = "preview" | "source";

export interface FileEntry {
  name: string;
  path: string;
  is_dir?: boolean;
  size?: number;
  modified?: string;
}

export interface FileMessage {
  name?: string;
  path?: string;
  text?: string;
  machine?: string;
  source?: string;
  size?: number;
  offset?: number;
  nextOffset?: number;
  hasPrev?: boolean;
  hasMore?: boolean;
  lineStartOffset?: number;
  lineStart?: number;
  lineEnd?: number;
  preferSource?: boolean;
  isDir?: boolean;
  archive?: boolean;
  member?: string;
  entries?: FileEntry[];
  entriesTruncated?: boolean;
}

export interface CsvData {
  headers: string[];
  rows: { idx: number; cells: string[] }[];
  numCols: Set<number>;
}

export interface JsonlRow {
  line: number;
  raw: string;
  data: unknown;
  valid: boolean;
}

export type DiffRow =
  | { kind: "hunk"; text: string }
  | { kind: "add" | "del" | "ctx"; o: number | ""; n: number | ""; sign: string; text: string };

export interface DiffFile {
  name: string;
  adds: number;
  dels: number;
  rows: DiffRow[];
}

const LANG_MAP: Record<string, string> = {
  js: "js", mjs: "js", cjs: "js", jsx: "jsx",
  ts: "ts", tsx: "tsx", py: "python", swift: "swift",
  rs: "rust", go: "go", c: "c", h: "c", cpp: "cpp", hpp: "cpp", cc: "cpp",
  java: "java", kt: "kotlin", rb: "ruby", php: "php", r: "r",
  sh: "bash", bash: "bash", zsh: "zsh", fish: "bash",
  json: "json", jsonc: "jsonc", jsonl: "jsonl", ndjson: "jsonl",
  yaml: "yaml", yml: "yaml", toml: "toml", ini: "ini", env: "bash",
  css: "css", scss: "css", less: "css",
  html: "html", htm: "html", xml: "xml", svg: "svg", plist: "xml",
  diff: "diff", patch: "diff", sql: "sql",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  csv: "csv", tsv: "tsv", txt: "text", rst: "text", log: "log",
};

export function extOf(name?: string): string {
  const base = String(name || "").split("/").pop() || "";
  const low = base.toLowerCase();
  if (low === "dockerfile" || low.startsWith("dockerfile.")) return "dockerfile";
  if (low === "makefile") return "sh";
  const dot = low.lastIndexOf(".");
  return dot > 0 ? low.slice(dot + 1) : "";
}

export function detectLang(name?: string): string {
  const ext = extOf(name);
  if (ext === "dockerfile") return "dockerfile";
  return LANG_MAP[ext] || "text";
}

export function detectViewKind(msg: FileMessage): ViewKind {
  if (msg.isDir) return "directory";
  if (msg.archive && Array.isArray(msg.entries)) return "archive";
  const ext = extOf(msg.name || msg.path);
  if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  if (ext === "csv" || ext === "tsv") return "csv";
  if (ext === "json" || ext === "jsonc") return "json";
  if (ext === "jsonl" || ext === "ndjson") return "jsonl";
  if (ext === "diff" || ext === "patch") return "diff";
  return "code";
}

export function canToggleMode(kind: ViewKind): boolean {
  return kind === "markdown" || kind === "csv" || kind === "json" || kind === "jsonl" || kind === "diff";
}

export function shortPath(p?: string): string {
  return String(p || "").replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
}

export function dirOf(p?: string): string {
  const s = String(p || "");
  const idx = s.lastIndexOf("/");
  return idx > 0 ? s.slice(0, idx) : "/";
}

export function fmtBytes(n?: number): string {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(num < 10 * 1024 ? 1 : 0)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function fmtDate(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

// Strip ANSI escape sequences from log files so logs stay clean and selectable.
export function stripAnsi(text: string): string {
  return String(text || "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

// RFC 4180 CSV/TSV parser supporting quoted fields, escaped quotes, and embedded newlines.
export function parseDelimited(text: string, delimiter: string): CsvData {
  const src = String(text || "").replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const n = src.length;
  for (let i = 0; i < n; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && !field) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === "") {
    rows.pop();
  }
  if (!rows.length) return { headers: [], rows: [], numCols: new Set() };
  const headers = rows[0];
  const body = rows.slice(1).map((r, idx) => ({ idx: idx + 1, cells: r }));
  const colCount = Math.max(headers.length, ...body.slice(0, 100).map((r) => r.cells.length));
  while (headers.length < colCount) headers.push(`Col ${headers.length + 1}`);
  const numCols = new Set<number>();
  for (let c = 0; c < colCount; c += 1) {
    let seen = 0;
    let numeric = 0;
    for (let i = 0; i < Math.min(body.length, 60); i += 1) {
      const raw = String(body[i].cells[c] ?? "").trim();
      if (!raw) continue;
      seen += 1;
      if (/^-?\d[\d,]*(?:\.\d+)?%?$/.test(raw)) numeric += 1;
    }
    if (seen > 0 && numeric / seen >= 0.75) numCols.add(c);
  }
  return { headers, rows: body, numCols };
}

export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  let inStr = false;
  while (i < n) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < n) { out += text[i + 1]; i += 2; continue; }
      if (ch === '"') inStr = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; i += 1; continue; }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseJsonl(text: string): JsonlRow[] {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const out: JsonlRow[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    try {
      out.push({ line: i + 1, raw, data: JSON.parse(raw), valid: true });
    } catch (_) {
      out.push({ line: i + 1, raw, data: null, valid: false });
    }
  }
  return out;
}

export function parseUnifiedDiff(text: string): DiffFile[] {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let oldLn = 0;
  let newLn = 0;

  const ensureFile = (name: string) => {
    if (!cur) {
      cur = { name: name || "patch", adds: 0, dels: 0, rows: [] };
      files.push(cur);
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      cur = { name: m ? m[2] : line.slice(11), adds: 0, dels: 0, rows: [] };
      files.push(cur);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const f = line.slice(4).replace(/^b\//, "").trim();
      if (!cur) {
        cur = { name: f || "patch", adds: 0, dels: 0, rows: [] };
        files.push(cur);
      } else if (f && f !== "/dev/null") {
        cur.name = f;
      }
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("index ") || line.startsWith("new file") || line.startsWith("deleted file")) {
      continue;
    }
    const hm = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hm) {
      ensureFile("patch");
      oldLn = Number(hm[1]);
      newLn = Number(hm[2]);
      cur!.rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (!cur) {
      if (!line.trim()) continue;
      ensureFile("patch");
    }
    if (line.startsWith("+")) {
      cur!.adds += 1;
      cur!.rows.push({ kind: "add", o: "", n: newLn++, sign: "+", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      cur!.dels += 1;
      cur!.rows.push({ kind: "del", o: oldLn++, n: "", sign: "-", text: line.slice(1) });
    } else {
      cur!.rows.push({ kind: "ctx", o: oldLn ? oldLn++ : "", n: newLn ? newLn++ : "", sign: " ", text: line.startsWith(" ") ? line.slice(1) : line });
    }
  }
  return files;
}

export function summarizeJsonlRow(data: unknown): { badge: string; badgeCls: string; title: string; metric: string } {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { badge: "", badgeCls: "", title: JSON.stringify(data), metric: "" };
  }
  const rec = data as Record<string, unknown>;
  const statusKey = ["status", "level", "severity", "state", "type", "event"].find((k) => typeof rec[k] === "string");
  const badge = statusKey ? String(rec[statusKey]) : "";
  const low = badge.toLowerCase();
  let badgeCls = "fv-st-neutral";
  if (/^(ok|pass|passed|success|done|completed|info)$/.test(low)) badgeCls = "fv-st-ok";
  else if (/^(warn|warning|pending|retry|slow)$/.test(low)) badgeCls = "fv-st-warn";
  else if (/^(err|error|fail|failed|fatal|critical)$/.test(low)) badgeCls = "fv-st-err";

  const msgKey = ["message", "msg", "note", "summary", "text", "error", "title", "tool", "name", "action"].find((k) => typeof rec[k] === "string" && rec[k]);
  const parts: string[] = [];
  if (msgKey) parts.push(String(rec[msgKey]));
  for (const [k, v] of Object.entries(rec)) {
    if (k === statusKey || k === msgKey) continue;
    if (v === null || typeof v === "object") continue;
    if (parts.length >= 3) break;
    parts.push(`${k}=${v}`);
  }
  const metricKey = ["reward", "score", "loss", "latency_ms", "duration_ms", "ms", "tokens"].find((k) => typeof rec[k] === "number");
  const metric = metricKey ? `${metricKey === "latency_ms" || metricKey === "duration_ms" ? `${rec[metricKey]}ms` : rec[metricKey]}` : "";
  return { badge, badgeCls, title: parts.join(" ") || JSON.stringify(data), metric };
}

export function fileBadgeInfo(entry: FileEntry): { cls: string; glyph: string } {
  if (entry.is_dir) return { cls: "ico-dir", glyph: "folder" };
  const ext = extOf(entry.name);
  if (ext === "md" || ext === "markdown" || ext === "mdx") return { cls: "ico-md", glyph: "description" };
  if (ext === "html" || ext === "htm" || ext === "svg") return { cls: "ico-html", glyph: "public" };
  if (ext === "csv" || ext === "tsv" || ext === "json" || ext === "jsonl") return { cls: "ico-data", glyph: "table_chart" };
  if (["png", "jpg", "jpeg", "gif", "webp", "heic", "avif"].includes(ext)) return { cls: "ico-img", glyph: "image" };
  if (["mp4", "mov", "m4v", "webm", "mp3", "m4a", "wav"].includes(ext)) return { cls: "ico-media", glyph: "play_circle" };
  if (["zip", "tar", "gz", "tgz"].includes(ext)) return { cls: "ico-arch", glyph: "folder_zip" };
  return { cls: "ico-file", glyph: "code" };
}
