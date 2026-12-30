// Session artifacts, controlled brain file resolution, approvals, and feedback.
// Port of runner/runner.py artifacts section.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { artifactKind, isoUtc, legacyDurableToArtifacts, parseArtifactMetadata } from "../api/local-files";
import { readJson, writeJsonAtomic } from "../env/fsx";
import { AGY_CLI, ARTIFACTS, expandHome, HOME, STATE } from "../env/paths";
import { r2State } from "../sync/state";
import { type Session } from "../transcript/session";
import { type Item } from "../transcript/shape";
import { validSid, withinDir } from "../transcript/text";
import { BodyTooLargeError, ForbiddenError, NotFoundError, ReadOnlyError } from "./errors";
import { inSlices } from "./history";

export const BRAIN_MAX_BYTES = 16 * 1024 * 1024;
export const ARTIFACTS_MAX_FILES = 300;
export const ARTIFACTS_SCAN_INTERVAL_SEC = 15.0;

export const BRAIN_ALLOWED_EXT: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".json": "application/json; charset=utf-8",
};
export const BRAIN_TEXT_EXT = new Set([".md", ".txt", ".csv", ".html", ".json", ".svg"]);

const TRANSCRIPT_LINK_RE =
  /\[[^\]]*\]\(file:\/\/([^)\s]+)\)|(?<![A-Za-z0-9_./-])(~\/artifacts\/[A-Za-z0-9._/\-]+)|(?<![A-Za-z0-9_./-])(\/(?:home|Users)\/[^/\s"'`<>)]+\/artifacts\/[A-Za-z0-9._/\-]+)/g;
const EXCLUDED_SEGS = new Set([".git", "node_modules", "scratch", ".system_generated"]);

function quotePath(s: string): string {
  return s.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

function fileStamp(p: string): string | null {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch { return null; }
}

export interface ArtifactsHost {
  now(): number;
  readonly agyDir: string;
  readonly sessions: Map<string, Session>;
  readonly boardNames: Map<string, string>;
  readonly hasRequest: (rid: string) => boolean;
  getSession(sid: string): Session;
  dropQuestion(s: Session, answer?: Record<string, unknown> | null): boolean;
  send(s: Session, text: string): Item | null;
  emit(type: string, data: Record<string, unknown>): void;
}

export class ArtifactsManager {
  readonly statePath: string;
  readonly artifactsDir: string;
  approvals: Record<string, Record<string, { approvedAt: number; mtime: number }>> = {};
  bySession = new Map<string, Item[]>();
  private sentSnap = new Map<string, string>();
  private sentObj = new Map<string, Item[]>();
  private scanStamps = new Map<string, string>();
  private lastScanAllAt = -Infinity;
  private boardBySidCache: { ref: Map<string, string>; size: number; bySid: Map<string, string> } | null = null;
  private transcriptCache = new WeakMap<Session, { items: Item[]; brainDir: string | null; toolMeta: Record<string, Item>; rawCands: Array<[string, number]> }>();

  constructor(private readonly host: ArtifactsHost, stateDir = STATE, artifactsDir = ARTIFACTS) {
    this.statePath = join(stateDir, "artifacts.json");
    this.artifactsDir = artifactsDir;
    this.loadApprovals();
  }

  private loadApprovals(): void {
    const data = readJson<{ approvals?: Record<string, Record<string, { mtime: number; approvedAt: number }>> } | null>(this.statePath, null);
    this.approvals = data && typeof data.approvals === "object" && data.approvals ? data.approvals : {};
  }

  private saveApprovals(): void {
    const clean: typeof this.approvals = {};
    for (const [sid, m] of Object.entries(this.approvals)) {
      if (m && typeof m === "object" && Object.keys(m).length) clean[sid] = m;
    }
    this.approvals = clean;
    try { writeJsonAtomic(this.statePath, { approvals: clean }, 1); } catch { /* ignore */ }
  }

  private boardBySid(): Map<string, string> {
    const names = this.host.boardNames;
    if (this.boardBySidCache && this.boardBySidCache.ref === names && this.boardBySidCache.size === names.size) {
      return this.boardBySidCache.bySid;
    }
    const bySid = new Map<string, string>();
    for (const [name, val] of names) {
      if (validSid(name) && !bySid.has(val)) bySid.set(val, name);
    }
    this.boardBySidCache = { ref: names, size: names.size, bySid };
    return bySid;
  }

  artifactKeyFor(sid: string): string {
    if (!validSid(sid)) throw new NotFoundError(sid);
    return this.boardBySid().get(sid) ?? sid;
  }

  artifactsDirFor(sid: string): string {
    return join(this.artifactsDir, this.artifactKeyFor(sid));
  }

  private brainDirFor(sid: string): [string | null, string] {
    if (!validSid(sid)) throw new NotFoundError(sid);
    const root = this.host.agyDir || AGY_CLI;
    const s = this.host.sessions.get(sid);
    if (s) return [s.source, join(root, "brain", sid)];
    const bdir = join(root, "brain", sid);
    if (existsSync(bdir)) return ["cli", bdir];
    throw new NotFoundError(sid);
  }

  private validateRelParts(relParts: string[]): string[] {
    if (!relParts.length) throw new ForbiddenError("empty path");
    const cleaned: string[] = [];
    for (const seg of relParts) {
      // Router already percent-decoded URL segments; never double-decode.
      if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
        throw new ForbiddenError("invalid path segment");
      }
      cleaned.push(seg);
    }
    return cleaned;
  }

  private artifactFile(sid: string, segs: string[]): string | null {
    if (segs.some((seg) => seg.startsWith("."))) return null;
    const root = this.artifactsDirFor(sid);
    const safe = withinDir(root, join(root, ...segs));
    if (safe && existsSync(safe) && statSync(safe).isFile() && extname(safe).toLowerCase() in BRAIN_ALLOWED_EXT) return safe;
    return null;
  }

  resolveBrainFile(sid: string, relParts: string[]): { source: string | null; safePath: string; st: Stats; contentType: string; relStr: string } {
    const segs = this.validateRelParts(relParts);
    const relStr = segs.join("/");
    const own = this.artifactFile(sid, segs);
    if (own) {
      const st = statSync(own);
      if (st.size > BRAIN_MAX_BYTES) throw new BodyTooLargeError("file exceeds 16 MB limit");
      const s = this.host.sessions.get(sid);
      return { source: s?.source ?? null, safePath: own, st, contentType: BRAIN_ALLOWED_EXT[extname(own).toLowerCase()], relStr };
    }
    const [source, brainDir] = this.brainDirFor(sid);
    const safe = withinDir(brainDir, join(brainDir, ...segs));
    if (!safe) throw new ForbiddenError("path escapes brain directory");
    if (segs[0] === ".system_generated") throw new ForbiddenError("access to .system_generated is forbidden");
    if (segs[0].startsWith(".")) throw new ForbiddenError("hidden path is forbidden");
    const contentType = BRAIN_ALLOWED_EXT[extname(safe).toLowerCase()];
    if (!contentType) throw new ForbiddenError("unsupported file extension");
    let st: Stats;
    try { st = statSync(safe); } catch { throw new NotFoundError(relStr); }
    if (!st.isFile()) throw new NotFoundError(relStr);
    if (st.size > BRAIN_MAX_BYTES) throw new BodyTooLargeError("file exceeds 16 MB limit");
    return { source, safePath: safe, st, contentType, relStr };
  }

  private transcriptCandidates(s: Session, brainDir: string | null): [Record<string, Item>, Array<[string, number]>] {
    const cached = this.transcriptCache.get(s);
    if (cached && cached.items === s.dbItems && cached.brainDir === brainDir) {
      return [cached.toolMeta, cached.rawCands];
    }
    const toolMeta: Record<string, Item> = {};
    const rawCands: Array<[string, number]> = [];
    for (const it of s.dbItems) {
      const ts = Number(it.ts) || 0;
      if (it.kind === "tool") {
        const tool = it.tool ?? {};
        if (tool.artifact && typeof tool.artifact === "object" && tool.artifact.relPath) {
          toolMeta[tool.artifact.relPath] = tool.artifact;
          if (brainDir) rawCands.push([join(brainDir, ...String(tool.artifact.relPath).split("/")), ts]);
        }
        const tname = String(tool.name || "").split("/").pop() || "";
        if (["write_file", "edit_file", "Write", "Edit", "replace_file_content", "multi_replace_file_content"].includes(tname)) {
          if (typeof tool.path === "string") rawCands.push([tool.path, ts]);
          let argsObj = tool.args;
          if (typeof argsObj === "string" && argsObj.trim().startsWith("{")) {
            try { argsObj = JSON.parse(argsObj); } catch { argsObj = null; }
          }
          if (argsObj && typeof argsObj === "object") {
            for (const k of ["Path", "path", "file_path", "TargetFile"]) {
              if (typeof argsObj[k] === "string") rawCands.push([argsObj[k], ts]);
            }
          }
        }
      } else if (it.kind === "agent" && typeof it.text === "string" && it.text) {
        for (const m of it.text.matchAll(TRANSCRIPT_LINK_RE)) {
          const raw = m[1] || m[2] || m[3];
          if (raw) rawCands.push([raw, ts]);
        }
      }
    }
    this.transcriptCache.set(s, { items: s.dbItems, brainDir, toolMeta, rawCands });
    return [toolMeta, rawCands];
  }

  private ownArtifacts(sid: string): Map<string, string> {
    const root = this.artifactsDirFor(sid);
    const out = new Map<string, string>();
    if (!existsSync(root)) return out;
    const walk = (dir: string) => {
      if (out.size >= ARTIFACTS_MAX_FILES) return;
      let entries: string[];
      try { entries = readdirSync(dir).sort(); } catch { return; }
      for (const name of entries) {
        if (out.size >= ARTIFACTS_MAX_FILES) return;
        if (name.startsWith(".")) continue;
        const full = join(dir, name);
        let st;
        try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) { walk(full); continue; }
        if (!st.isFile() || name.endsWith(".metadata.json") || !(extname(name).toLowerCase() in BRAIN_ALLOWED_EXT)) continue;
        const safe = withinDir(root, full);
        if (safe) out.set(relative(root, full).split(sep).join("/"), safe);
      }
    };
    walk(root);
    return out;
  }

  private extractTranscriptArtifacts(sid: string, brainDir: string | null): Array<[string, number]> {
    const s = this.host.sessions.get(sid);
    if (!s) return [];
    if (!s.dbItems.length && s.dbStamp === null) {
      try { s.readDb(); } catch { /* ignore */ }
    }
    const [, rawCands] = this.transcriptCandidates(s, brainDir);
    if (!rawCands.length) return [];
    const baseCwd = s.effectiveCwd || s.cwd || HOME;
    const found = new Map<string, number>();

    for (const [rawPath, ts] of rawCands) {
      let p = rawPath.trim();
      if (!p) continue;
      if (p.toLowerCase().startsWith("file://")) {
        try { p = decodeURIComponent(new URL(p).pathname); } catch { p = p.slice(7); }
      }
      p = p.split("#", 1)[0].split("?", 1)[0].trim();
      if (!p) continue;
      p = expandHome(p);
      if (!isAbsolute(p)) p = join(expandHome(baseCwd), p);
      if (!existsSync(p) || !statSync(p).isFile()) {
        const mapped = legacyDurableToArtifacts(p);
        if (mapped && existsSync(mapped) && statSync(mapped).isFile()) p = mapped;
        else continue;
      }
      let real: string;
      try { real = realpathSync(p); } catch { continue; }
      const name = basename(real);
      if (!name || name.startsWith(".") || name.endsWith(".metadata.json") || !(extname(name).toLowerCase() in BRAIN_ALLOWED_EXT)) continue;
      const parts = real.replace(/\\/g, "/").split("/");
      if (parts.some((seg) => EXCLUDED_SEGS.has(seg))) continue;
      const inBrain = Boolean(brainDir && withinDir(brainDir, real));
      if (inBrain && brainDir) {
        const relBrain = relative(realpathSync(brainDir), real).split(sep);
        if (relBrain.some((seg) => seg.startsWith(".") || EXCLUDED_SEGS.has(seg))) continue;
      } else {
        const relHome = withinDir(HOME, real) ? relative(realpathSync(HOME), real).split(sep) : parts;
        if (relHome.some((seg) => seg.startsWith("."))) continue;
      }
      if (ts >= (found.get(real) ?? 0)) found.set(real, ts);
    }
    return [...found.entries()];
  }

  scanSession(sid: string, source?: string | null, readOnly = false): Item[] {
    if (!validSid(sid)) return [];
    const ownDir = this.artifactsDirFor(sid);
    const own = this.ownArtifacts(sid);
    let brainDir: string | null = null;
    try {
      const res = this.brainDirFor(sid);
      brainDir = res[1];
      if (!source) source = res[0];
    } catch { brainDir = null; }
    const s = this.host.sessions.get(sid);
    const baseCwd = s?.effectiveCwd || s?.cwd || HOME;
    const toolMeta = s && brainDir ? this.transcriptCandidates(s, brainDir)[0] : {};
    const transcriptRefs = this.extractTranscriptArtifacts(sid, brainDir);

    const entries = new Map<string, { rel: string; url: string; seenTs: number; brainRel: string | null }>();
    const relAndUrl = (safe: string): [string, string, string | null] => {
      if (existsSync(ownDir) && withinDir(ownDir, safe)) {
        const rel = relative(realpathSync(ownDir), safe).split(sep).join("/");
        return [rel, `/v1/sessions/${encodeURIComponent(sid)}/brain/${quotePath(rel)}`, rel];
      }
      if (brainDir && existsSync(brainDir) && withinDir(brainDir, safe)) {
        const rel = relative(realpathSync(brainDir), safe).split(sep).join("/");
        return [rel, `/v1/sessions/${encodeURIComponent(sid)}/brain/${quotePath(rel)}`, rel];
      }
      const rel =
        baseCwd && existsSync(baseCwd) && withinDir(baseCwd, safe)
          ? relative(realpathSync(baseCwd), safe).split(sep).join("/")
          : withinDir(HOME, safe)
            ? `~/${relative(realpathSync(HOME), safe).split(sep).join("/")}`
            : safe;
      return [rel, `/v1/fs${quotePath(safe)}`, null];
    };

    for (const [rel, safe] of own) {
      const real = realpathSync(safe);
      entries.set(real, { rel, url: `/v1/sessions/${encodeURIComponent(sid)}/brain/${quotePath(rel)}`, seenTs: 0, brainRel: rel });
    }
    for (const [real, seenTs] of transcriptRefs) {
      const prev = entries.get(real);
      if (prev) prev.seenTs = Math.max(prev.seenTs, seenTs);
      else {
        const [rel, url, brainRel] = relAndUrl(real);
        entries.set(real, { rel, url, seenTs, brainRel });
      }
    }

    if (!entries.size) {
      if (!readOnly && this.bySession.get(sid)?.length) this.bySession.set(sid, []);
      return [];
    }

    let approvalsChanged = false;
    const sessApprovals = { ...(this.approvals[sid] ?? {}) };
    const out: Array<[number, Item]> = [];

    for (const [safe, info] of entries) {
      let st: Stats;
      try { st = statSync(safe); } catch { continue; }
      if (st.size > BRAIN_MAX_BYTES) continue;
      const mtime = st.mtimeMs / 1000;
      const rel = info.rel;
      let fileMeta: { summary?: string; updatedAt?: string; userFacing?: boolean; requestFeedback?: boolean } = {};
      const metaPath = `${safe}.metadata.json`;
      if (existsSync(metaPath)) {
        const parsed = parseArtifactMetadata(readJson(metaPath, null));
        if (parsed) fileMeta = parsed;
      }
      const tmeta = toolMeta[info.brainRel || rel] ?? {};
      const summary = fileMeta.summary || tmeta.summary || "";
      const updatedAt = fileMeta.updatedAt || isoUtc(mtime);
      const userFacing = "userFacing" in fileMeta ? Boolean(fileMeta.userFacing) : "userFacing" in tmeta ? Boolean(tmeta.userFacing) : true;
      const requestFeedback = Boolean(tmeta.requestFeedback || fileMeta.requestFeedback);
      const rec = sessApprovals[rel];
      let approved = false;
      let approvedAt: number | null = null;
      if (rec && rec.approvedAt !== undefined) {
        if (Math.abs((rec.mtime || 0) - mtime) < 1e-4) {
          approved = true;
          approvedAt = rec.approvedAt;
        } else {
          delete sessApprovals[rel];
          approvalsChanged = true;
        }
      }
      const sortTs = Math.max(info.seenTs || 0, mtime);
      out.push([
        sortTs,
        {
          id: rel,
          name: basename(safe),
          relPath: rel,
          path: safe,
          kind: artifactKind(safe),
          summary,
          updatedAt,
          mtime,
          size: st.size,
          userFacing,
          requestFeedback,
          approved,
          approvedAt,
          url: info.url,
        },
      ]);
    }
    out.sort((a, b) => b[0] - a[0] || String(a[1].relPath).localeCompare(String(b[1].relPath)));
    const final = out.slice(0, 50).map(([, item]) => item);
    if (readOnly) return final;
    const prev = this.bySession.get(sid);
    if (JSON.stringify(prev) !== JSON.stringify(final)) this.bySession.set(sid, final);
    if (approvalsChanged) {
      if (Object.keys(sessApprovals).length) this.approvals[sid] = sessApprovals;
      else delete this.approvals[sid];
      this.saveApprovals();
    }
    return this.bySession.get(sid) ?? final;
  }

  sessionArtifacts(sid: string, refresh = true): Item[] {
    if (refresh) return this.scanSession(sid);
    return [...(this.bySession.get(sid) ?? [])];
  }

  emitArtifacts(quiet = false): void {
    for (const [sid, arts] of this.bySession) {
      if (arts === this.sentObj.get(sid)) continue;
      const snap = JSON.stringify(arts);
      const prev = this.sentSnap.get(sid);
      this.sentObj.set(sid, arts);
      if (snap === prev) continue;
      this.sentSnap.set(sid, snap);
      if (quiet || (prev === undefined && !arts.length)) continue;
      this.host.emit("artifacts", { session: sid, artifacts: arts });
      try { r2State.syncArtifacts(this.artifactKeyFor(sid)); } catch { /* ignore */ }
    }
  }

  detail(sid: string, relParts: string[]): Record<string, unknown> {
    const { source, safePath, st, contentType, relStr } = this.resolveBrainFile(sid, relParts);
    const arts = this.scanSession(sid, source);
    const summary =
      arts.find((a) => a.relPath === relStr) ?? {
        id: relStr,
        name: basename(relStr),
        relPath: relStr,
        kind: artifactKind(relStr),
        summary: "",
        updatedAt: isoUtc(st.mtimeMs / 1000),
        mtime: st.mtimeMs / 1000,
        size: st.size,
        userFacing: true,
        requestFeedback: false,
        approved: false,
        approvedAt: null,
        url: `/v1/sessions/${encodeURIComponent(sid)}/brain/${quotePath(relStr)}`,
      };
    const content = BRAIN_TEXT_EXT.has(extname(safePath).toLowerCase()) ? readFileSync(safePath, "utf8") : null;
    return { artifact: summary, content, mime: contentType };
  }

  feedback(sid: string, relParts: string[], rawAction: unknown, rawText: unknown = ""): Record<string, unknown> {
    const action = String(rawAction || "").trim().toLowerCase();
    const text = String(rawText || "").trim();
    if (action !== "proceed" && action !== "comment") throw new Error("action must be 'proceed' or 'comment'");
    if (action === "comment" && !text) throw new Error("comment text is required");
    const { source, st, relStr } = this.resolveBrainFile(sid, relParts);
    const s = this.host.getSession(sid);
    if (s.source !== "cli") throw new ReadOnlyError();

    let mode = "message";
    let sentItem: Item | null = null;
    let answeredAcp = false;
    const q = s.question;
    if (q && q.id && this.host.hasRequest(q.id)) {
      const options = Array.isArray(q.options) ? q.options : [];
      const questions = Array.isArray(q.questions) ? q.questions : [];
      if (action === "proceed") {
        if (options.length) {
          const pick = options.find((o: Item) => /proceed|approve|allow|accept|yes/i.test(String(o.name || o.id || ""))) ?? options[0];
          if (pick?.id) answeredAcp = this.host.dropQuestion(s, { option: pick.id });
        } else if (questions.length) {
          const first = questions[0];
          const val = text || "Proceed";
          answeredAcp = this.host.dropQuestion(s, { answers: { [first.other || first.key]: val } });
        }
      } else if (action === "comment" && questions.length) {
        const first = questions[0];
        answeredAcp = this.host.dropQuestion(s, { answers: { [first.other || first.key]: text } });
      }
    }

    if (answeredAcp) {
      mode = "acp";
    } else {
      const msg = action === "proceed" ? (text ? `Proceed\n\n${text}` : "Proceed") : `Feedback on ${relStr}:\n${text}`;
      sentItem = this.host.send(s, msg);
    }

    if (action === "proceed") {
      this.approvals[sid] = this.approvals[sid] ?? {};
      this.approvals[sid][relStr] = { approvedAt: this.host.now(), mtime: st.mtimeMs / 1000 };
      this.saveApprovals();
    }

    const arts = this.scanSession(sid, source);
    this.emitArtifacts(false);
    const updated = arts.find((a) => a.relPath === relStr) ?? null;
    const out: Record<string, unknown> = { ok: true, mode, artifact: updated };
    if (sentItem) out.item = sentItem;
    return out;
  }

  async maybeScanAll(nowSec: number, force = false): Promise<void> {
    if (!force && nowSec - this.lastScanAllAt < ARTIFACTS_SCAN_INTERVAL_SEC) return;
    this.lastScanAllAt = nowSec;
    await this.scanAll();
  }

  async scanAll(): Promise<void> {
    const brainRoot = join(this.host.agyDir || AGY_CLI, "brain");
    let convs: string[];
    try { convs = readdirSync(brainRoot); } catch { return; }
    let existingArtKeys: Set<string> | null = null;
    try {
      existingArtKeys = new Set(readdirSync(this.artifactsDir));
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") existingArtKeys = new Set();
    }
    await inSlices(convs, conv => {
      if (!validSid(conv)) return;
      const s = this.host.sessions.get(conv);
      const artKey = this.artifactKeyFor(conv);
      const artStamp = existingArtKeys === null || existingArtKeys.has(artKey)
        ? fileStamp(join(this.artifactsDir, artKey))
        : null;
      const stamp = `${artKey}:${s?.dbItems.length ?? 0}:${artStamp}:${fileStamp(join(brainRoot, conv))}:${Object.keys(this.approvals[conv] ?? {}).length}`;
      if (this.scanStamps.get(conv) === stamp) return;
      this.scanSession(conv, "cli");
      this.scanStamps.set(conv, stamp);
    });
  }
}
