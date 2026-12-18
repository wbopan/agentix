// Self-contained GFM Markdown renderer & syntax highlighter for Swarm, with TeX math through the
// KaTeX bundled in katex/ (offline, no CDN). Strict HTML escaping.
"use strict";

(function () {
  // Where the hub's files load from: the app's own scheme, or the site itself when the web client hosts the page.
  const API = window.AGENTIX_API || "swarm://api";

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[ch]);
  }

  function unescapeHtml(value) {
    return String(value ?? "").replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ({
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      "#39": "'",
    })[name]);
  }

  function parseBrainPath(raw) {
    let s = String(raw ?? "").trim();
    if (!s) return null;
    let fragment = "";
    const hashIdx = s.indexOf("#");
    if (hashIdx >= 0) {
      fragment = s.slice(hashIdx + 1);
      s = s.slice(0, hashIdx);
    }
    let query = "";
    const qIdx = s.indexOf("?");
    if (qIdx >= 0) {
      query = s.slice(qIdx + 1);
      s = s.slice(0, qIdx);
    }
    if (s.startsWith(`${API}/v1/sessions/`)) {
      const m = s.slice(API.length).match(/^\/v1\/sessions\/([^/]+)\/brain\/(.+)$/i);
      if (!m) return null;
      return validateBrainParts(m[1], m[2], fragment, query);
    }
    if (/^file:\/\//i.test(s)) {
      s = s.replace(/^file:\/\//i, "");
    }
    const m = s.match(/(?:^|\/)brain\/([^/]+)\/(.+)$/);
    if (!m) return null;
    return validateBrainParts(m[1], m[2], fragment, query);
  }

  function validateBrainParts(rawConv, rawRel, fragment, query) {
    let convId = rawConv;
    let relPath = rawRel;
    try { convId = decodeURIComponent(rawConv); } catch (_) {}
    try { relPath = decodeURIComponent(rawRel); } catch (_) {}
    if (!convId || !/^[A-Za-z0-9._-]+$/.test(convId)) return null;
    const segs = relPath.split("/");
    if (!segs.length || segs.some((seg) => !seg || seg === "." || seg === "..")) return null;
    if (segs[0] === ".system_generated") return null;
    return { convId, relPath: segs.join("/"), fragment, query };
  }

  function brainMediaUrl(convId, relPath) {
    const encodedRel = relPath.split("/").map(encodeURIComponent).join("/");
    return `${API}/v1/sessions/${encodeURIComponent(convId)}/brain/${encodedRel}`;
  }

  function parseFileLink(raw) {
    const trimmed = String(raw ?? "").trim();
    if (!/^file:\/\//i.test(trimmed)) return null;
    let rest = trimmed.slice(7);
    let lineStart = null;
    let lineEnd = null;
    const hashIdx = rest.indexOf("#");
    if (hashIdx >= 0) {
      const frag = rest.slice(hashIdx + 1);
      rest = rest.slice(0, hashIdx);
      const lm = frag.match(/^L(\d+)(?:-L?(\d+))?$/i);
      if (lm) {
        lineStart = Number(lm[1]);
        lineEnd = lm[2] ? Number(lm[2]) : null;
      }
    }
    const qIdx = rest.indexOf("?");
    if (qIdx >= 0) rest = rest.slice(0, qIdx);
    // file://worker-vm/home/… names the machine the file is on; it reaches the app as worker-vm:/home/….
    let machine = "";
    if (!rest.startsWith("/")) {
      const slash = rest.indexOf("/");
      if (slash <= 0) return null;
      machine = rest.slice(0, slash);
      rest = rest.slice(slash);
      if (machine.toLowerCase() === "localhost") machine = "";
    }
    let path = rest;
    try { path = decodeURIComponent(rest); } catch (_) {}
    if (!path) return null;
    if (machine) path = `${machine}:${path}`;
    return { path, lineStart, lineEnd, href: trimmed };
  }

  function parseSwarmSidecar(raw) {
    const trimmed = String(raw ?? "").trim();
    if (!/^sidecar:\/\/swarm(?:\/|$|\?|#)/i.test(trimmed)) return null;
    let target = "board";
    let seq = null;
    let channel = null;
    const lower = trimmed.toLowerCase();
    if (lower.includes("/graph")) target = "graph";
    else if (lower.includes("/reel") || lower.includes("/frames")) target = "reel";
    else if (lower.includes("/overview")) target = "overview";
    const hashMatch = trimmed.match(/#(\d+)$/);
    if (hashMatch) seq = Number(hashMatch[1]);
    const qIdx = trimmed.indexOf("?");
    if (qIdx >= 0) {
      const qStr = trimmed.slice(qIdx + 1).split("#")[0];
      const params = new URLSearchParams(qStr);
      if (!seq && params.get("seq") && /^\d+$/.test(params.get("seq"))) seq = Number(params.get("seq"));
      if (params.get("channel")) channel = params.get("channel");
    }
    if (!seq) {
      const pathPart = trimmed.split("?")[0].split("#")[0];
      const tail = pathPart.match(/\/(\d+)$/);
      if (tail) seq = Number(tail[1]);
    }
    return { target, seq, channel, href: trimmed };
  }

  function resolveEmbedSource(rawSrc) {
    const trimmed = String(rawSrc ?? "").trim();
    if (!trimmed) return null;
    const brain = parseBrainPath(trimmed);
    if (brain) {
      if (!/\.(html?)$/i.test(brain.relPath)) return null;
      if (api.sessionId && brain.convId !== api.sessionId) return null;
      return {
        convId: brain.convId,
        relPath: brain.relPath,
        url: brainMediaUrl(brain.convId, brain.relPath),
      };
    }
    if (api.allowDemoEmbed && /^demo\/[A-Za-z0-9._/-]+\.html?$/i.test(trimmed) && !trimmed.includes("..")) {
      const relPath = trimmed.slice(5);
      return {
        convId: api.sessionId || "demo",
        relPath,
        url: trimmed,
      };
    }
    return null;
  }

  function renderAgentEmbedHtml(attrs) {
    const srcMatch = String(attrs || "").match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    if (!srcMatch) return null;
    const rawSrc = unescapeHtml(srcMatch[1] || srcMatch[2] || srcMatch[3] || "");
    const resolved = resolveEmbedSource(rawSrc);
    if (!resolved) return null;
    const fileName = resolved.relPath.split("/").pop() || "widget.html";
    return `<div class="agent-embed" data-embed-conv="${escapeHtml(resolved.convId)}" data-embed-path="${escapeHtml(resolved.relPath)}" data-embed-url="${escapeHtml(resolved.url)}">` +
      `<button class="embed-expand-btn glass" type="button" data-open-artifact-conv="${escapeHtml(resolved.convId)}" data-open-artifact-path="${escapeHtml(resolved.relPath)}" data-open-artifact-url="${escapeHtml(resolved.url)}" aria-label="Open full screen">` +
      `<span class="sym" style="--sym-size:15px" aria-hidden="true">open_in_full</span>` +
      `</button>` +
      `<div class="agent-embed-stage">` +
      `<iframe class="agent-embed-frame" sandbox="allow-scripts" scrolling="no" title="${escapeHtml(fileName)}"></iframe>` +
      `</div></div>`;
  }

  function normalizePosixPath(baseDir, rel) {
    const combined = rel.startsWith("/") ? rel : `${String(baseDir || "").replace(/\/+$/, "")}/${rel}`;
    const out = [];
    for (const seg of combined.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (out.length) out.pop();
      } else {
        out.push(seg);
      }
    }
    return "/" + out.join("/");
  }

  function localFsUrl(absPath, machine) {
    const encoded = absPath.split("/").map((s, i) => (i === 0 ? "" : encodeURIComponent(s))).join("/");
    const q = machine ? `?machine=${encodeURIComponent(machine)}` : "";
    return `${API}/v1/fs${encoded}${q}`;
  }

  function safeUrl(raw, kind) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) return "";
    if (kind === "img") {
      const brain = parseBrainPath(trimmed);
      if (brain) return brainMediaUrl(brain.convId, brain.relPath);
      if (/^(https?:|swarm:|blob:|data:image\/)/i.test(trimmed)) return trimmed;
      if (/^file:\/\//i.test(trimmed)) {
        const file = parseFileLink(trimmed);
        if (file) {
          const m = file.path.match(/^([A-Za-z0-9][\w.-]*):(\/.*)$/);
          return localFsUrl(m ? m[2] : file.path, m ? m[1] : (api.fileMachine || ""));
        }
      }
      if (api.fileBaseDir && !/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !trimmed.startsWith("//")) {
        const clean = trimmed.split("#")[0].split("?")[0];
        if (clean) return localFsUrl(normalizePosixPath(api.fileBaseDir, clean), api.fileMachine || "");
      }
      if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
      return "";
    }
    // Links (<a>): disallow swarm:, data:, blob:, javascript:, and relative / paths.
    if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
    if (trimmed.startsWith("#")) return trimmed;
    return "";
  }

  // agy names a conversation (a worker, usually) as [name](conversation://<id>).
  function parseConversationLink(raw) {
    const m = String(raw ?? "").trim().match(/^conversation:\/\/([A-Za-z0-9_-]+)\/?$/i);
    return m ? m[1] : null;
  }

  function linkIconKind(url, label, skipIcon) {
    if (skipIcon || /<img\b/i.test(String(label || ""))) return "";
    const raw = String(url || "").trim();
    if (!raw || raw.startsWith("#") || /^mailto:/i.test(raw)) return "";
    const fileExtKind = (pathStr, allowFolder) => {
      const clean = String(pathStr || "").split("#")[0].split("?")[0];
      if (!clean) return "";
      if (allowFolder && clean.endsWith("/")) return "folder";
      const base = clean.split("/").pop() || "";
      const dot = base.lastIndexOf(".");
      if (dot <= 0) return "";
      const ext = base.slice(dot + 1).toLowerCase();
      if (/^(swift|ts|tsx|js|jsx|mjs|cjs|py|rs|go|c|cc|cpp|h|hpp|java|kt|rb|sh|zsh|bash|css|scss|html|htm|xml|json|yaml|yml|toml|sql|diff|patch)$/.test(ext)) return "code";
      if (/^(md|mdx|txt|pdf|doc|docx|rtf|csv|xlsx|ppt|pptx|log)$/.test(ext)) return "doc";
      if (/^(png|jpg|jpeg|gif|webp|svg|heic|avif)$/.test(ext)) return "image";
      return "";
    };
    if (/^https?:\/\//i.test(raw)) {
      let host = "";
      let pathname = "";
      try {
        const u = new URL(raw);
        host = u.hostname.toLowerCase();
        pathname = u.pathname || "";
      } catch (_) {
        const m = raw.match(/^https?:\/\/([^/?#]+)(\/[^?#]*)?/i);
        host = m ? m[1].toLowerCase() : "";
        pathname = m && m[2] ? m[2] : "";
      }
      if (/(^|\.)(github\.com|githubusercontent\.com|gist\.github\.com)$/.test(host)) return "github";
      if (/(^|\.)arxiv\.org$/.test(host)) return "arxiv";
      if (/(^|\.)wikipedia\.org$/.test(host)) return "wiki";
      if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return "video";
      if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) return "x";
      return fileExtKind(pathname, false) || "web";
    }
    const ext = fileExtKind(raw, true);
    if (ext) return ext;
    if (/^file:\/\//i.test(raw) || /^[a-z0-9][\w.-]*:\//i.test(raw)) {
      const clean = raw.split("#")[0].split("?")[0];
      const base = clean.split("/").pop() || "";
      return !base || !base.includes(".") ? "folder" : "doc";
    }
    return "";
  }

  function linkIconAttr(url, label, skipIcon) {
    const k = linkIconKind(url, label, skipIcon);
    return k ? ` data-link-ico="${k}"` : "";
  }

  function renderLinkHtml(label, rawUrl, skipIcon) {
    const unescaped = unescapeHtml(rawUrl);
    const conv = parseConversationLink(unescaped);
    if (conv) {
      const special = api.conversationLink && api.conversationLink(conv, label);
      return special || `<span class="member-ref" role="link" data-open-member="${escapeHtml(conv)}"><span class="member-ref-name">${label}</span></span>`;
    }
    const sidecar = parseSwarmSidecar(unescaped);
    if (sidecar) {
      const seqAttr = sidecar.seq ? ` data-open-swarm-seq="${sidecar.seq}"` : "";
      const chAttr = sidecar.channel ? ` data-open-swarm-channel="${escapeHtml(sidecar.channel)}"` : "";
      return `<a class="md-link-swarm" href="${escapeHtml(sidecar.href)}" data-open-swarm-target="${escapeHtml(sidecar.target)}"${seqAttr}${chAttr}>${label}</a>`;
    }
    // worker-vm:/home/ada/x.png: a file on a named machine, opened like file://worker-vm/home/ada/x.png.
    const onMachine = /^([a-z0-9][\w.-]*):(\/(?!\/).*)$/i.exec(unescaped);
    if (onMachine && !/^(https?|file|mailto|tel|data|javascript|about|blob|conversation|swarm)$/i.test(onMachine[1])) {
      const file = parseFileLink(`file://${onMachine[1]}${onMachine[2]}`);
      if (file) {
        const ls = file.lineStart ? ` data-line-start="${file.lineStart}"` : "";
        const le = file.lineEnd ? ` data-line-end="${file.lineEnd}"` : "";
        return `<a class="md-link-file" href="${escapeHtml(unescaped)}" data-open-file-path="${escapeHtml(file.path)}"${ls}${le}${linkIconAttr(unescaped, label, skipIcon)}>${label}</a>`;
      }
    }
    if (/^file:\/\//i.test(unescaped)) {
      const brain = parseBrainPath(unescaped);
      if (brain) {
        const url = brainMediaUrl(brain.convId, brain.relPath);
        return `<a class="md-link-artifact" href="${escapeHtml(unescaped)}" data-open-artifact-conv="${escapeHtml(brain.convId)}" data-open-artifact-path="${escapeHtml(brain.relPath)}" data-open-artifact-url="${escapeHtml(url)}"${linkIconAttr(unescaped, label, skipIcon)}>${label}</a>`;
      }
      const file = parseFileLink(unescaped);
      if (file) {
        const ls = file.lineStart ? ` data-line-start="${file.lineStart}"` : "";
        const le = file.lineEnd ? ` data-line-end="${file.lineEnd}"` : "";
        return `<a class="md-link-file" href="${escapeHtml(file.href)}" data-open-file-path="${escapeHtml(file.path)}"${ls}${le}${linkIconAttr(file.href, label, skipIcon)}>${label}</a>`;
      }
      return label;
    }
    // Relative file links inside a local Markdown document (e.g. [Appendix](./appendix.md#L10-L20))
    if (api.fileBaseDir && !/^[a-z][a-z0-9+.-]*:/i.test(unescaped) && !unescaped.startsWith("#") && !unescaped.startsWith("//")) {
      let rest = unescaped;
      let lineStart = null;
      let lineEnd = null;
      const hashIdx = rest.indexOf("#");
      if (hashIdx >= 0) {
        const frag = rest.slice(hashIdx + 1);
        rest = rest.slice(0, hashIdx);
        const lm = frag.match(/^L(\d+)(?:-L?(\d+))?$/i);
        if (lm) {
          lineStart = Number(lm[1]);
          lineEnd = lm[2] ? Number(lm[2]) : null;
        }
      }
      const qIdx = rest.indexOf("?");
      if (qIdx >= 0) rest = rest.slice(0, qIdx);
      let decoded = rest;
      try { decoded = decodeURIComponent(rest); } catch (_) {}
      if (decoded) {
        const abs = normalizePosixPath(api.fileBaseDir, decoded);
        const pathAttr = api.fileMachine ? `${api.fileMachine}:${abs}` : abs;
        const ls = lineStart ? ` data-line-start="${lineStart}"` : "";
        const le = lineEnd ? ` data-line-end="${lineEnd}"` : "";
        return `<a class="md-link-file" href="file://${escapeHtml(abs)}" data-open-file-path="${escapeHtml(pathAttr)}"${ls}${le}${linkIconAttr(`file://${abs}`, label, skipIcon)}>${label}</a>`;
      }
    }
    const safe = safeUrl(unescaped, "link");
    if (!safe) return label;
    return `<a href="${escapeHtml(safe)}" rel="noopener noreferrer"${linkIconAttr(safe, label, skipIcon)}>${label}</a>`;
  }

  // ---- Lightweight syntax highlighter ---------------------------------------

  const KW_COMMON = new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "default", "def", "defer", "del", "do", "elif", "else", "enum", "export",
    "extends", "extension", "false", "fileprivate", "finally", "fn", "for",
    "from", "func", "guard", "if", "impl", "import", "in", "init", "interface",
    "internal", "is", "lambda", "let", "match", "mut", "new", "nil", "none",
    "None", "not", "null", "open", "or", "override", "package", "pass",
    "private", "protocol", "pub", "public", "raise", "return", "self", "Self",
    "static", "struct", "super", "switch", "this", "throw", "throws", "trait",
    "true", "True", "False", "try", "type", "typeof", "undefined", "use",
    "var", "void", "where", "while", "with", "yield", "final", "actor", "some",
    "any", "nonisolated", "MainActor",
  ]);

  const KW_SH = new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while",
    "case", "esac", "function", "export", "local", "return", "exit", "set",
    "echo", "cd", "git", "sudo", "bash", "sh", "zsh",
  ]);

  function inferLangFromFilePath(path) {
    const clean = String(path || "").trim().replace(/^["']|["']$/g, "");
    if (!clean || clean === "/dev/null") return "";
    const base = clean.split("/").pop() || "";
    const dot = base.lastIndexOf(".");
    if (dot < 0) return "";
    const ext = base.slice(dot + 1).toLowerCase();
    const map = {
      swift: "swift", ts: "ts", tsx: "ts", js: "js", jsx: "js", mjs: "js", cjs: "js",
      py: "py", rs: "rust", go: "go", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp",
      java: "java", kt: "kotlin", rb: "ruby", sh: "sh", bash: "bash", zsh: "zsh",
      css: "css", scss: "css", html: "html", htm: "html", xml: "xml", svg: "xml",
      json: "json", yaml: "yaml", yml: "yaml", toml: "toml", sql: "sql",
      md: "md", mdx: "md",
    };
    return map[ext] || "";
  }

  function highlightDiffBlock(code, hintLang) {
    const lines = String(code ?? "").split("\n");
    let curLang = hintLang || "";
    return lines.map((line, idx) => {
      const nl = idx < lines.length - 1 ? '<span class="md-diff-nl" aria-hidden="true">\n</span>' : "";
      if (/^(diff --git|index |--- |\+\+\+ )/.test(line)) {
        const gitM = line.match(/^diff --git\s+a\/.+?\s+b\/(.+)$/);
        const hdrM = !gitM && line.match(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)/);
        const inferred = inferLangFromFilePath(gitM ? gitM[1] : (hdrM ? hdrM[1] : ""));
        if (inferred) curLang = inferred;
        return `<span class="md-diff-line is-meta">${escapeHtml(line)}</span>${nl}`;
      }
      if (line.startsWith("@@")) {
        return `<span class="md-diff-line is-hunk">${escapeHtml(line)}</span>${nl}`;
      }
      if (line.startsWith("+") || line.startsWith("-")) {
        const sign = line[0];
        const body = line.slice(1);
        const bodyHtml = curLang ? highlight(body, curLang) : escapeHtml(body);
        const cls = sign === "+" ? "is-add" : "is-del";
        return `<span class="md-diff-line ${cls}"><span class="md-diff-sign">${sign}</span>${bodyHtml}</span>${nl}`;
      }
      if (curLang && line.startsWith(" ")) {
        const bodyHtml = highlight(line.slice(1), curLang);
        return `<span class="md-diff-line"><span class="md-diff-sign"> </span>${bodyHtml}</span>${nl}`;
      }
      return `<span class="md-diff-line">${curLang ? highlight(line, curLang) : escapeHtml(line)}</span>${nl}`;
    }).join("");
  }

  const HIGHLIGHT_CACHE_MAX = 256;
  const HIGHLIGHT_MAX_LEN = 50000;
  const highlightCache = new Map();

  function lruGet(map, key) {
    const val = map.get(key);
    if (val === undefined) return undefined;
    map.delete(key);
    map.set(key, val);
    return val;
  }

  function lruSet(map, key, val, max) {
    if (map.size >= max) map.delete(map.keys().next().value);
    map.set(key, val);
  }

  const KW_SQL = new Set([
    "select", "from", "where", "join", "left", "right", "inner", "outer", "full", "on", "as",
    "group", "by", "order", "having", "limit", "offset", "insert", "into", "values", "update",
    "set", "delete", "create", "table", "index", "view", "drop", "alter", "add", "column",
    "primary", "key", "foreign", "references", "not", "null", "and", "or", "in", "is", "like",
    "between", "case", "when", "then", "else", "end", "distinct", "union", "all", "with", "exists",
    "count", "sum", "avg", "min", "max", "asc", "desc", "without", "rowid", "if",
  ]);

  function tokenizeCode(code, lang) {
    const l = String(lang || "").toLowerCase().trim();
    const tokens = [];
    const push = (cls, text) => { if (text) tokens.push(cls ? { cls, text } : { cls: "", text }); };

    if (l === "diff" || l === "patch") {
      const lines = code.split("\n");
      lines.forEach((line, idx) => {
        if (line.startsWith("+") && !line.startsWith("+++")) push("tok-add", line);
        else if (line.startsWith("-") && !line.startsWith("---")) push("tok-del", line);
        else if (line.startsWith("@@")) push("tok-type", line);
        else if (/^(diff --git|index |--- |\+\+\+ )/.test(line)) push("tok-com", line);
        else push("", line);
        if (idx < lines.length - 1) push("", "\n");
      });
      return tokens;
    }

    if (l === "text" || l === "txt" || l === "plain" || l === "log") {
      push("", code);
      return tokens;
    }

    if (l === "md" || l === "markdown" || l === "mdx") {
      const lines = code.split("\n");
      let inFence = false;
      lines.forEach((line, idx) => {
        if (/^\s*(`{3,}|~{3,})/.test(line)) {
          inFence = !inFence;
          push("tok-kw", line);
        } else if (inFence) {
          push("tok-str", line);
        } else if (/^\s*#{1,6}\s/.test(line)) {
          const m = line.match(/^(\s*#{1,6}\s)(.*)$/);
          push("tok-com", m[1]);
          push("tok-type", m[2]);
        } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
          push("tok-com", line);
        } else if (/^\s*>/.test(line)) {
          push("tok-com", line);
        } else {
          let i = 0;
          const n = line.length;
          while (i < n) {
            if (line[i] === "`") {
              let j = line.indexOf("`", i + 1);
              j = j === -1 ? n : j + 1;
              push("tok-str", line.slice(i, j));
              i = j;
              continue;
            }
            if (line.slice(i, i + 2) === "**") {
              const end = line.indexOf("**", i + 2);
              if (end > i + 2) {
                push("tok-com", "**");
                push("tok-kw", line.slice(i + 2, end));
                push("tok-com", "**");
                i = end + 2;
                continue;
              }
            }
            let next = line.length;
            const b = line.indexOf("`", i + 1);
            const s = line.indexOf("**", i + 1);
            if (b > i && b < next) next = b;
            if (s > i && s < next) next = s;
            push("", line.slice(i, next));
            i = next;
          }
        }
        if (idx < lines.length - 1) push("", "\n");
      });
      return tokens;
    }

    if (l === "html" || l === "htm" || l === "xml" || l === "svg") {
      let i = 0;
      const n = code.length;
      while (i < n) {
        if (code.startsWith("<!--", i)) {
          let j = code.indexOf("-->", i + 4);
          j = j === -1 ? n : j + 3;
          push("tok-com", code.slice(i, j));
          i = j;
          continue;
        }
        if (code[i] === "<") {
          let j = i + 1;
          push("", "<");
          if (code[j] === "/" || code[j] === "!" || code[j] === "?") {
            push("tok-com", code[j]);
            j += 1;
          }
          const tagStart = j;
          while (j < n && /[A-Za-z0-9:_-]/.test(code[j])) j += 1;
          if (j > tagStart) push("tok-kw", code.slice(tagStart, j));
          while (j < n && code[j] !== ">") {
            if (/\s/.test(code[j])) {
              const ws = j;
              while (j < n && /\s/.test(code[j])) j += 1;
              push("", code.slice(ws, j));
              continue;
            }
            if (code[j] === '"' || code[j] === "'") {
              const q = code[j];
              let k = j + 1;
              while (k < n && code[k] !== q) k += 1;
              k = Math.min(k + 1, n);
              push("tok-str", code.slice(j, k));
              j = k;
              continue;
            }
            if (/[A-Za-z_:.-]/.test(code[j])) {
              const a = j;
              while (j < n && /[A-Za-z0-9_:.-]/.test(code[j])) j += 1;
              push("tok-prop", code.slice(a, j));
              continue;
            }
            push("", code[j]);
            j += 1;
          }
          if (j < n && code[j] === ">") {
            push("", ">");
            j += 1;
          }
          i = j;
          continue;
        }
        let next = code.indexOf("<", i + 1);
        if (next === -1) next = n;
        push("", code.slice(i, next));
        i = next;
      }
      return tokens;
    }

    if (l === "yaml" || l === "yml" || l === "toml" || l === "ini") {
      const lines = code.split("\n");
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("#")) {
          push("tok-com", line);
        } else if ((l === "toml" || l === "ini") && /^\[.*\]$/.test(trimmed)) {
          push("tok-type", line);
        } else {
          const kv = line.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*[:=])(.*)$/);
          if (kv) {
            push("", kv[1]);
            push("tok-prop", kv[2]);
            push("", kv[3]);
            const rest = kv[4];
            const hashAt = rest.search(/\s+#/);
            const valPart = hashAt >= 0 ? rest.slice(0, hashAt) : rest;
            const comPart = hashAt >= 0 ? rest.slice(hashAt) : "";
            const vt = valPart.trim();
            if (/^(true|false|null|~|yes|no)$/i.test(vt)) push("tok-kw", valPart);
            else if (/^-?\d+(\.\d+)?$/.test(vt)) push("tok-num", valPart);
            else if (/^["'].*["']$/.test(vt)) push("tok-str", valPart);
            else push("", valPart);
            if (comPart) push("tok-com", comPart);
          } else {
            push("", line);
          }
        }
        if (idx < lines.length - 1) push("", "\n");
      });
      return tokens;
    }

    const isShell = l === "sh" || l === "bash" || l === "zsh" || l === "shell";
    const isPy = l === "py" || l === "python";
    const isJson = l === "json" || l === "jsonc" || l === "jsonl" || l === "ndjson";
    const isSql = l === "sql";
    const isCss = l === "css" || l === "scss";
    const kws = isShell ? KW_SH : KW_COMMON;

    let i = 0;
    const n = code.length;

    while (i < n) {
      const ch = code[i];
      const next = code[i + 1];

      // Line comments
      if ((!isJson && ch === "/" && next === "/") ||
          (isSql && ch === "-" && next === "-") ||
          ((isPy || isShell || l === "ruby" || l === "rb" || l === "r" || l === "dockerfile") && ch === "#")) {
        let j = code.indexOf("\n", i);
        if (j === -1) j = n;
        push("tok-com", code.slice(i, j));
        i = j;
        continue;
      }

      // Block comments
      if ((l !== "json" && l !== "jsonl" && l !== "ndjson") && ch === "/" && next === "*") {
        let j = code.indexOf("*/", i + 2);
        j = j === -1 ? n : j + 2;
        push("tok-com", code.slice(i, j));
        i = j;
        continue;
      }

      // Triple-quoted strings (Python / Swift)
      if ((ch === '"' || ch === "'") && code[i + 1] === ch && code[i + 2] === ch) {
        const delim = ch + ch + ch;
        let j = code.indexOf(delim, i + 3);
        j = j === -1 ? n : j + 3;
        push("tok-str", code.slice(i, j));
        i = j;
        continue;
      }

      // Single / double / template strings
      if (ch === '"' || ch === "'" || ch === "`") {
        let j = i + 1;
        while (j < n) {
          if (code[j] === "\\") { j += 2; continue; }
          if (code[j] === ch) { j += 1; break; }
          if (ch !== "`" && code[j] === "\n") break;
          j += 1;
        }
        const raw = code.slice(i, j);
        if (isJson && ch === '"') {
          let k = j;
          while (k < n && (code[k] === " " || code[k] === "\t")) k += 1;
          if (code[k] === ":") {
            push("tok-prop", raw);
            i = j;
            continue;
          }
        }
        push("tok-str", raw);
        i = j;
        continue;
      }

      // CSS custom properties / property names
      if (isCss && ch === "-" && next === "-") {
        let j = i + 2;
        while (j < n && /[A-Za-z0-9_-]/.test(code[j])) j += 1;
        push("tok-prop", code.slice(i, j));
        i = j;
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]))) {
        let j = i;
        if (ch === "0" && (next === "x" || next === "X")) {
          j += 2;
          while (j < n && /[0-9a-fA-F_]/.test(code[j])) j += 1;
        } else {
          while (j < n && /[0-9._eE+-]/.test(code[j])) {
            if ((code[j] === "+" || code[j] === "-") && code[j - 1] !== "e" && code[j - 1] !== "E") break;
            j += 1;
          }
        }
        if (isCss) {
          while (j < n && /[a-zA-Z%]/.test(code[j])) j += 1;
        }
        push("tok-num", code.slice(i, j));
        i = j;
        continue;
      }

      // Decorators / Swift attributes / CSS @rules
      if (ch === "@" && /[A-Za-z_-]/.test(next || "")) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_-]/.test(code[j])) j += 1;
        push("tok-kw", code.slice(i, j));
        i = j;
        continue;
      }

      // Identifiers & keywords
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_$-]/.test(code[j])) {
          if (code[j] === "-" && !isCss) break;
          j += 1;
        }
        const word = code.slice(i, j);
        if (isSql && KW_SQL.has(word.toLowerCase())) {
          push("tok-kw", word);
        } else if (isCss && code[j] === ":") {
          push("tok-prop", word);
        } else if (kws.has(word)) {
          push("tok-kw", word);
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
          push("tok-type", word);
        } else if (code[j] === "(") {
          push("tok-fn", word);
        } else {
          push("", word);
        }
        i = j;
        continue;
      }

      push("", ch);
      i += 1;
    }
    return tokens;
  }

  function highlight(code, lang) {
    const l = String(lang || "").toLowerCase().trim();
    const canCache = code.length <= HIGHLIGHT_MAX_LEN;
    const cacheKey = canCache ? `${l}\u0000${code}` : "";
    if (canCache) {
      const hit = lruGet(highlightCache, cacheKey);
      if (hit !== undefined) return hit;
    }
    const tokens = tokenizeCode(code, l);
    const result = tokens.map((t) => (t.cls ? `<span class="${t.cls}">${escapeHtml(t.text)}</span>` : escapeHtml(t.text))).join("");
    if (canCache) lruSet(highlightCache, cacheKey, result, HIGHLIGHT_CACHE_MAX);
    return result;
  }

  /** Highlights full document once (preserving multi-line comments/strings) and splits into per-line HTML strings. */
  function highlightLines(code, lang) {
    const tokens = tokenizeCode(String(code ?? ""), lang);
    const lines = [[]];
    for (const tok of tokens) {
      const parts = tok.text.split("\n");
      for (let i = 0; i < parts.length; i += 1) {
        if (i > 0) lines.push([]);
        const p = parts[i];
        if (!p) continue;
        lines[lines.length - 1].push(tok.cls ? `<span class="${tok.cls}">${escapeHtml(p)}</span>` : escapeHtml(p));
      }
    }
    return lines.map((parts) => parts.join(""));
  }

  // ---- Math -----------------------------------------------------------------
  // $...$ and \(...\) inline, $$...$$ and \[...\] displayed. A $ opens math only before a
  // non-space and closes only after one, and not before a digit, so "$5 and $6" stays text.

  const INLINE_MATH = /\$\$(.+?)\$\$|\\\[(.+?)\\\]|\\\((.+?)\\\)|\$(?=\S)((?:\\.|[^$\\])*?[^\s\\])\$(?!\d)/g;
  const mathCache = new Map();

  function renderMath(tex, display) {
    const key = `${display ? "D" : "I"}${tex}`;
    let html = mathCache.get(key);
    if (html === undefined) {
      try {
        html = window.katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: "ignore", maxExpand: 500 });
      } catch (_) {
        html = `<code>${escapeHtml(tex)}</code>`;
      }
      if (mathCache.size > 800) mathCache.clear();
      mathCache.set(key, html);
    }
    return html;
  }

  // A line that opens a displayed formula: $$ or \[ at its start.
  const MATH_OPEN = /^(\$\$|\\\[)/;

  // The TeX of a displayed formula starting at lines[i], and the line after it; null when it never closes.
  function mathBlock(lines, i) {
    const first = lines[i].trim();
    const close = first.startsWith("$$") ? "$$" : "\\]";
    const rest = first.slice(2);
    if (rest.trimEnd().endsWith(close)) {
      return { tex: rest.trimEnd().slice(0, -close.length), next: i + 1 };
    }
    if (rest.includes(close)) return null;
    const body = [rest];
    for (let j = i + 1; j < lines.length; j += 1) {
      const t = lines[j].trimEnd();
      if (t.endsWith(close)) {
        body.push(t.slice(0, -close.length));
        return { tex: body.join("\n"), next: j + 1 };
      }
      body.push(lines[j]);
    }
    return null;
  }

  // Replaces each rendered formula in a (cloned) tree with its TeX, so copied and quoted text reads
  // as the source rather than KaTeX's glyphs.
  function mathToTex(root) {
    for (const el of root.querySelectorAll(".katex")) {
      const tex = el.querySelector('annotation[encoding="application/x-tex"]');
      if (!tex) continue;
      const box = el.parentElement && el.parentElement.classList.contains("katex-display") ? el.parentElement : null;
      (box || el).replaceWith(box ? `$$${tex.textContent}$$` : `$${tex.textContent}$`);
    }
    return root;
  }

  // ---- Inline Markdown ------------------------------------------------------

  // Characters a bare URL never runs into: whitespace, < (escaped as &lt;), CJK ideographs, kana,
  // hangul, CJK / full-width punctuation (，。：）】「」) and Chinese typographic quotes/dashes (“”‘’—…).
  const URL_STOP = "\\s<\\u00B7\\u2014\\u2018-\\u201F\\u2026\\u2E80-\\u303F\\u3040-\\u9FFF\\uAC00-\\uD7AF\\uF900-\\uFAFF\\uFE30-\\uFE4F\\uFF00-\\uFFEF";
  const BARE_URL = new RegExp(
    `(^|[^A-Za-z0-9/@.:=&;-]|&(?:gt|quot|#39);)(https?:\\/\\/(?:(?!&(?:lt|gt|quot|#39);)[^${URL_STOP}])+)`, "g");

  function renderInline(src) {
    const tokens = [];
    const hold = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return `\u0000T${idx}\u0000`;
    };

    // 1. Protect inline code spans first. A span that is nothing but an agent's @id shows as that
    // agent, like a bare @id (agents put mentions in backticks); any other code stays literal.
    let s = String(src ?? "").replace(/(`+)([^`]+?)\1/g, (_, _ticks, inner) => {
      const at = api.mention && inner.trim().match(/^@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)$/);
      const special = at && api.mention(at[1]);
      return hold(special || `<code>${escapeHtml(inner)}</code>`);
    });

    // 1b. Math, before anything reads its _ * [ ] as Markdown; \$ is a literal dollar.
    s = s.replace(/\\\$/g, () => hold("$"));
    s = s.replace(INLINE_MATH, (m, dd, bracket, paren, single) => {
      const display = dd !== undefined || bracket !== undefined;
      const tex = dd ?? bracket ?? paren ?? single;
      if (!tex.trim()) return m;
      return hold(display ? `<span class="md-math">${renderMath(tex, true)}</span>` : renderMath(tex, false));
    });

    // 1c. <agent-embed src="file:///.../brain/<conv>/*.html">...</agent-embed> BEFORE HTML escaping.
    s = s.replace(/<agent-embed\b([^>]*?)(?:\/>|>([\s\S]*?)<\/agent-embed>)/gi, (m, attrs) => {
      const embedHtml = renderAgentEmbedHtml(attrs);
      return embedHtml ? hold(embedHtml) : m;
    });

    // 1d. Backslash escapes (\* \_ \[...) stay literal. After math, which owns \( \[ and \$.
    s = s.replace(/\\([\\`*_{}\[\]()#+\-.!~|<>])/g, (_, ch) => hold(escapeHtml(ch)));

    // 2. Escape remaining raw HTML
    s = escapeHtml(s);

    // 3. Images ![alt](url)
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
      const safe = safeUrl(unescapeHtml(url), "img");
      if (!safe) return alt;
      return hold(`<img src="${escapeHtml(safe)}" alt="${alt}" loading="lazy" data-md-img="1">`);
    });

    // 4. Links [label](url)
    // A URL may hold one level of balanced parentheses: [x](https://en.wikipedia.org/wiki/Foo_(bar)).
    s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_, label, url) => {
      const resolved = label.replace(/\u0000T(\d+)\u0000/g, (__, idx) => tokens[Number(idx)] || "");
      return hold(renderLinkHtml(label, url, /<img\b/i.test(resolved)));
    });

    // 5. Bare URLs, as agents write them: next to CJK text and full-width punctuation, inside
    // **bold**, in <angle brackets>. A URL stops at whitespace, CJK characters and full-width
    // punctuation; trailing ASCII punctuation, emphasis markers and an unbalanced ) stay outside.
    s = s.replace(/&lt;(https?:\/\/[^\s<>]+?)&gt;/g, (m, url) => {
      const safe = safeUrl(unescapeHtml(url), "link");
      return safe ? hold(`<a href="${escapeHtml(safe)}" rel="noopener noreferrer"${linkIconAttr(safe, safe)}>${escapeHtml(safe)}</a>`) : m;
    });
    s = s.replace(BARE_URL, (m, pre, url) => {
      let trailing = "";
      for (;;) {
        if (/[.,!?:;\]*_~'"]$/.test(url) && !/&amp;$/.test(url)) {
          trailing = url.slice(-1) + trailing;
          url = url.slice(0, -1);
        } else if (/&(?:quot|#39);$/.test(url)) {
          const ent = url.match(/&(?:quot|#39);$/)[0];
          trailing = ent + trailing;
          url = url.slice(0, -ent.length);
        } else if (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
          trailing = ")" + trailing;
          url = url.slice(0, -1);
        } else break;
      }
      const safe = safeUrl(unescapeHtml(url), "link");
      if (!safe) return m;
      const escaped = escapeHtml(safe);
      return pre + hold(`<a href="${escaped}" rel="noopener noreferrer"${linkIconAttr(safe, escaped)}>${escaped}</a>`) + trailing;
    });

    // 5b. @id naming an agent shows as that agent (its mark and name), when the app knows it.
    if (api.mention) {
      s = s.replace(/(^|[^A-Za-z0-9_@./&#-])@([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)/g, (m, pre, id) => {
        const html = api.mention(id);
        return html ? pre + hold(html) : m;
      });
    }

    // 6. Bold / Italic / Strikethrough
    // Unlike CommonMark, the punctuation or CJK text around a marker never matters (agents write
    // **标题（注）**：…); only the inside must not start or end with a space, so 2 * 3 * 4 stays text.
    s = s.replace(/\*\*(?=\S)([^*]*?[^*\s])\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__(?=\S)([^_]*?[^_\s])__/g, "<strong>$1</strong>");
    s = s.replace(/~~(?=\S)([^~]*?[^~\s])~~/g, "<del>$1</del>");
    s = s.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?[^*\s])\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^\w_])_(?=\S)([^_\n]*?[^_\s])_(?!\w)/g, "$1<em>$2</em>");

    // Restore placeholders
    s = s.replace(/\u0000T(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || "");
    return s;
  }

  // ---- Block Markdown -------------------------------------------------------

  function parseTableRow(line) {
    let body = line.trim();
    if (body.startsWith("|")) body = body.slice(1);
    if (body.endsWith("|")) body = body.slice(0, -1);
    return body.split("|").map((cell) => cell.trim());
  }

  function isTableDivider(line) {
    const cells = parseTableRow(line);
    return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  const ALERT_META = {
    note: { icon: "info", label: "Note" },
    tip: { icon: "lightbulb", label: "Tip" },
    important: { icon: "priority_high", label: "Important" },
    warning: { icon: "warning", label: "Warning" },
    caution: { icon: "report", label: "Caution" },
  };

  function renderAlert(kind, bodyLines) {
    const meta = ALERT_META[kind] || ALERT_META.note;
    const bodyMd = bodyLines.join("\n").trim();
    const bodyHtml = bodyMd ? render(bodyMd) : "";
    return `<div class="md-alert md-alert-${kind}" role="note">` +
      `<div class="md-alert-title"><span class="sym" style="--sym-size:15px" aria-hidden="true">${meta.icon}</span><span>${meta.label}</span></div>` +
      `${bodyHtml ? `<div class="md-alert-body">${bodyHtml}</div>` : ""}` +
      `</div>`;
  }

  function splitCarouselSlides(codeLines) {
    const slides = [];
    let cur = [];
    let fenceChar = null;
    let fenceLen = 0;
    for (const line of codeLines) {
      const t = line.trim();
      const fm = t.match(/^(`{3,}|~{3,})/);
      if (fm) {
        if (!fenceChar) {
          fenceChar = fm[1][0];
          fenceLen = fm[1].length;
        } else if (fm[1][0] === fenceChar && fm[1].length >= fenceLen && t.replace(new RegExp(`\\${fenceChar}`, "g"), "").trim() === "") {
          fenceChar = null;
          fenceLen = 0;
        }
        cur.push(line);
        continue;
      }
      if (!fenceChar && /^<!--\s*slide\s*-->$/i.test(t)) {
        slides.push(cur.join("\n").trim());
        cur = [];
        continue;
      }
      cur.push(line);
    }
    slides.push(cur.join("\n").trim());
    return slides.filter((s) => s.length > 0);
  }

  function renderCarousel(codeLines) {
    const slides = splitCarouselSlides(codeLines);
    if (!slides.length) return "";
    const slideHtml = slides.map((slideMd, idx) =>
      `<div class="md-carousel-slide" data-slide-idx="${idx}">${render(slideMd)}</div>`
    ).join("");
    const navHtml = slides.length > 1
      ? `<div class="md-carousel-nav">` +
        `<button class="md-carousel-btn" type="button" data-carousel-dir="-1" aria-label="Previous slide" disabled>` +
        `<span class="sym" style="--sym-size:18px" aria-hidden="true">chevron_left</span></button>` +
        `<div class="md-carousel-dots" role="tablist">${slides.map((_, idx) =>
          `<button class="md-carousel-dot${idx === 0 ? " active" : ""}" type="button" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" aria-label="Slide ${idx + 1}" data-carousel-to="${idx}"></button>`
        ).join("")}</div>` +
        `<button class="md-carousel-btn" type="button" data-carousel-dir="1" aria-label="Next slide">` +
        `<span class="sym" style="--sym-size:18px" aria-hidden="true">chevron_right</span></button>` +
        `</div>`
      : "";
    return `<div class="md-carousel" data-carousel-count="${slides.length}">` +
      `<div class="md-carousel-track">${slideHtml}</div>${navHtml}</div>`;
  }

  function renderCodeBlock(code, lang) {
    const cleanLang = String(lang || "").trim().split(/\s+/)[0] || "";
    const low = cleanLang.toLowerCase();
    if (low === "mermaid") {
      return `<div class="md-mermaid" data-mermaid-src="${escapeHtml(code)}">` +
        `<pre class="md-mermaid-fallback"><code>${escapeHtml(code)}</code></pre></div>`;
    }
    const diffMatch = low.match(/^(?:diff|patch)(?:[-:](.+))?$/);
    const highlighted = diffMatch ? highlightDiffBlock(code, diffMatch[1] || "") : highlight(code, cleanLang);
    return `<div class="md-code">` +
      `<div class="md-code-head">` +
      `<span class="md-code-lang">${escapeHtml(cleanLang || "code")}</span>` +
      `<button class="md-copy-btn" type="button" data-copy-code="1">` +
      `<span class="sym" style="--sym-size:13px" aria-hidden="true">content_copy</span>` +
      `<span>Copy</span></button></div>` +
      `<pre><code>${highlighted}</code></pre></div>`;
  }

  const LIST_ITEM = /^(\s*)([-*+•]|\d+[.)])\s+(.+)$/;

  // Removes the indentation the non-blank lines share.
  function dedent(lines) {
    const widths = lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length);
    if (!widths.length) return "";
    const cut = Math.min(...widths);
    return lines.map((l) => l.slice(Math.min(cut, l.match(/^\s*/)[0].length))).join("\n");
  }

  const BLOCK_CACHE_MAX = 512;
  const BLOCK_MAX_LEN = 64000;
  const blockCache = new Map();
  let nextFnId = 1;
  const fnIds = new WeakMap();
  function fnId(fn) {
    if (!fn) return 0;
    let id = fnIds.get(fn);
    if (!id) { id = nextFnId++; fnIds.set(fn, id); }
    return id;
  }
  function blockCtxKey() {
    return `${api.sessionId || ""}\u0001${api.allowDemoEmbed ? 1 : 0}\u0001${api.contextKey || ""}\u0001${fnId(api.conversationLink)}:${fnId(api.mention)}`;
  }
  function cachedBlock(ctx, kind, raw, compute) {
    if (raw.length > BLOCK_MAX_LEN) return compute();
    const key = `${ctx}\u0000${kind}\u0000${raw}`;
    const hit = lruGet(blockCache, key);
    if (hit !== undefined) return hit;
    const html = compute();
    lruSet(blockCache, key, html, BLOCK_CACHE_MAX);
    return html;
  }

  function render(markdown) {
    return renderBlocks(markdown).join("");
  }

  // The top-level blocks one by one, so a streaming message can replace only the block that changed.
  function renderBlocks(markdown) {
    const text = String(markdown ?? "").replace(/\r\n?/g, "\n").trim();
    if (!text) return [];

    const ctx = blockCtxKey();
    const lines = text.split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const raw = lines[i];
      const trimmed = raw.trim();

      if (!trimmed) { i += 1; continue; }

      // Fenced code block (``` or ~~~) or ````carousel
      const fence = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
      if (fence) {
        const marker = fence[1][0];
        const len = fence[1].length;
        const lang = fence[2].trim();
        const codeLines = [];
        i += 1;
        while (i < lines.length) {
          const close = lines[i].trim();
          if (close.startsWith(marker.repeat(len)) && close.replace(new RegExp(`\\${marker}`, "g"), "").trim() === "") {
            i += 1;
            break;
          }
          codeLines.push(lines[i]);
          i += 1;
        }
        const cleanLang = lang.split(/\s+/)[0].toLowerCase();
        const rawCode = codeLines.join("\n");
        if (cleanLang === "carousel") {
          const cHtml = cachedBlock(ctx, "C", rawCode, () => renderCarousel(codeLines));
          if (cHtml) out.push(cHtml);
        } else {
          out.push(cachedBlock("", `F:${lang}`, rawCode, () => renderCodeBlock(rawCode, lang)));
        }
        continue;
      }

      // Block-level <agent-embed src="..."></agent-embed>
      if (/^<agent-embed\b/i.test(trimmed)) {
        const embedLines = [raw];
        let j = i;
        while (j < lines.length && !/(\/>|<\/agent-embed>)\s*$/i.test(lines[j].trim())) {
          j += 1;
          if (j < lines.length) embedLines.push(lines[j]);
        }
        const joined = embedLines.join("\n").trim();
        const em = joined.match(/^<agent-embed\b([^>]*?)(?:\/>|>([\s\S]*?)<\/agent-embed>)$/i);
        if (em) {
          const embedHtml = renderAgentEmbedHtml(em[1]);
          if (embedHtml) {
            out.push(embedHtml);
            i = j + 1;
            continue;
          }
        }
      }

      // Displayed math: $$... $$ or \[... \], on one line or several.
      if (MATH_OPEN.test(trimmed)) {
        const block = mathBlock(lines, i);
        if (block && block.tex.trim()) {
          out.push(`<div class="md-math">${renderMath(block.tex.trim(), true)}</div>`);
          i = block.next;
          continue;
        }
      }

      // Heading
      const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (heading) {
        const level = heading[1].length;
        const hText = heading[2].trim();
        out.push(cachedBlock(ctx, `H${level}`, hText, () => `<h${level}>${renderInline(hText)}</h${level}>`));
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^([-*_])\1{2,}$/.test(trimmed.replace(/\s+/g, ""))) {
        out.push("<hr>");
        i += 1;
        continue;
      }

      // GFM Table
      if (trimmed.includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
        const startI = i;
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i].trim();
          if (!rowLine || !rowLine.includes("|")) break;
          i += 1;
        }
        const endI = i;
        const rawTable = lines.slice(startI, endI).join("\n");
        out.push(cachedBlock(ctx, "T", rawTable, () => {
          const header = parseTableRow(lines[startI]);
          const aligns = parseTableRow(lines[startI + 1]).map((c) => {
            if (c.startsWith(":") && c.endsWith(":")) return "center";
            if (c.endsWith(":")) return "right";
            return "left";
          });
          const bodyRows = [];
          for (let r = startI + 2; r < endI; r += 1) bodyRows.push(parseTableRow(lines[r].trim()));
          const heads = header.map((cell) => renderInline(cell));
          const ths = heads.map((h, idx) => `<th style="text-align:${aligns[idx] || "left"}">${h}</th>`).join("");
          const trs = bodyRows.map((row) =>
            `<tr>${header.map((_, idx) => `<td style="text-align:${aligns[idx] || "left"}">${renderInline(row[idx] ?? "")}</td>`).join("")}</tr>`
          ).join("");
          const cols = Math.min(Math.max(header.length, 1), 8);
          return `<div class="md-table-wrap md-cols-${cols}"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`;
        }));
        continue;
      }

      // Blockquote or GitHub Alert (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION])
      if (trimmed.startsWith(">")) {
        const qLines = [];
        while (i < lines.length && lines[i].trim().startsWith(">")) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ""));
          i += 1;
        }
        const rawQ = qLines.join("\n");
        out.push(cachedBlock(ctx, "Q", rawQ, () => {
          const alertMatch = qLines.length && qLines[0].trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i);
          if (alertMatch) {
            const kind = alertMatch[1].toLowerCase();
            const rest = alertMatch[2] ? [alertMatch[2], ...qLines.slice(1)] : qLines.slice(1);
            return renderAlert(kind, rest);
          }
          return `<blockquote>${render(rawQ)}</blockquote>`;
        }));
        continue;
      }

      // Lists (unordered / ordered / task list). Lines indented under an item (wrapped
      // text, code blocks, nested lists) belong to it, and blank lines between items keep
      // one list, so numbering runs on across code blocks.
      const listStart = raw.match(LIST_ITEM);
      if (listStart) {
        const startI = i;
        const indent = listStart[1].length;
        const ordered = /^\d/.test(listStart[2]);
        const tag = ordered ? "ol" : "ul";
        const first = ordered ? parseInt(listStart[2], 10) : 1;
        const specs = [];
        while (i < lines.length) {
          const m = lines[i].match(LIST_ITEM);
          if (!m || m[1].length > indent + 1 || /^\d/.test(m[2]) !== ordered) break;
          i += 1;
          const body = [];
          while (i < lines.length) {
            const line = lines[i];
            if (line.trim() && line.match(/^\s*/)[0].length <= indent + 1) break;
            body.push(line);
            i += 1;
          }
          while (body.length && !body[body.length - 1].trim()) body.pop();
          // Lines right under the item that start no block of their own continue its text.
          const textLines = [m[3]];
          while (body.length && body[0].trim() && !/^(`{3,}|~{3,}|#{1,6}\s|>|\$\$|\\\[)/.test(body[0].trim()) && !LIST_ITEM.test(body[0])) {
            textLines.push(body.shift().trim());
          }
          specs.push({ head: m[3], textLines, rest: dedent(body) });
          // A blank line continues the list only when another item of it follows.
          let j = i;
          while (j < lines.length && !lines[j].trim()) j += 1;
          const next = j < lines.length && lines[j].match(LIST_ITEM);
          if (j > i) {
            if (!next || next[1].length > indent + 1 || /^\d/.test(next[2]) !== ordered) break;
            i = j;
          }
        }
        const rawList = lines.slice(startI, i).join("\n");
        out.push(cachedBlock(ctx, "L", rawList, () => {
          const items = specs.map(({ head, textLines, rest }) => {
            const task = !ordered && head.match(/^\[( |x|X)\]\s+(.+)$/);
            if (task) {
              const checked = task[1].toLowerCase() === "x";
              return `<li class="task-item"><span class="task-box${checked ? " checked" : ""}">${checked ? "✓" : ""}</span><span>${renderInline(task[2])}</span></li>`;
            }
            return `<li>${textLines.map(renderInline).join("<br>")}${rest ? render(rest) : ""}</li>`;
          });
          return `<${tag}${ordered && first !== 1 ? ` start="${first}"` : ""}>${items.join("")}</${tag}>`;
        }));
        continue;
      }

      // Paragraph
      const paraLines = [];
      while (i < lines.length) {
        const cur = lines[i];
        const curT = cur.trim();
        if (!curT) break;
        if (/^(`{3,}|~{3,})/.test(curT)) break;
        if (paraLines.length && /^<agent-embed\b/i.test(curT)) break;
        if (paraLines.length && MATH_OPEN.test(curT) && mathBlock(lines, i)) break;
        if (/^#{1,6}\s+/.test(curT)) break;
        if (curT.startsWith(">")) break;
        if (/^(\s*)([-*+•]|\d+[.)])\s+/.test(cur)) break;
        if (/^([-*_])\1{2,}$/.test(curT.replace(/\s+/g, ""))) break;
        if (curT.includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1])) break;
        paraLines.push(curT);
        i += 1;
      }
      if (paraLines.length) {
        const rawPara = paraLines.join("\n");
        out.push(cachedBlock(ctx, "P", rawPara, () => `<p>${paraLines.map(renderInline).join("<br>")}</p>`));
      } else {
        i += 1;
      }
    }

    return out;
  }

  // ---- Offline Mermaid lazy loader & theme-aware renderer -------------------

  const MERMAID_SUPPORTED = /^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram|xychart-beta)\b/i;
  let mermaidLoadPromise = null;
  let mermaidInitializedTheme = null;
  let mermaidSeq = 0;

  function loadMermaid() {
    if (window.mermaid && typeof window.mermaid.render === "function") {
      return Promise.resolve(window.mermaid);
    }
    if (mermaidLoadPromise) return mermaidLoadPromise;
    mermaidLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "vendor/mermaid.min.js";
      s.async = true;
      s.onload = () => {
        if (window.mermaid) resolve(window.mermaid);
        else reject(new Error("mermaid global missing"));
      };
      s.onerror = () => {
        mermaidLoadPromise = null;
        reject(new Error("failed to load vendor/mermaid.min.js"));
      };
      document.head.appendChild(s);
    });
    return mermaidLoadPromise;
  }

  function mermaidThemeVars(dark) {
    const font = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
    if (dark) {
      return {
        fontFamily: font,
        fontSize: "13px",
        darkMode: true,
        background: "transparent",
        primaryColor: "#26262b",
        primaryTextColor: "#f5f5f7",
        primaryBorderColor: "#48484e",
        secondaryColor: "#1f2530",
        secondaryTextColor: "#f5f5f7",
        secondaryBorderColor: "#3a4556",
        tertiaryColor: "#2c2420",
        tertiaryTextColor: "#f5f5f7",
        tertiaryBorderColor: "#504138",
        lineColor: "#8e8e93",
        textColor: "#f5f5f7",
        mainBkg: "#26262b",
        nodeBorder: "#48484e",
        clusterBkg: "#1c1c20",
        clusterBorder: "#3a3a40",
        edgeLabelBackground: "#1c1c20",
        actorBkg: "#26262b",
        actorBorder: "#48484e",
        actorTextColor: "#f5f5f7",
        actorLineColor: "#636366",
        signalColor: "#d1d1d6",
        signalTextColor: "#f5f5f7",
        labelBoxBkgColor: "#26262b",
        labelBoxBorderColor: "#48484e",
        labelTextColor: "#f5f5f7",
        noteBkgColor: "#2c291f",
        noteBorderColor: "#5c5338",
        noteTextColor: "#f5f5f7",
        xyChart: {
          backgroundColor: "transparent",
          titleColor: "#f5f5f7",
          xAxisLabelColor: "#aeaeb2",
          xAxisTitleColor: "#d1d1d6",
          xAxisTickColor: "#48484e",
          xAxisLineColor: "#48484e",
          yAxisLabelColor: "#aeaeb2",
          yAxisTitleColor: "#d1d1d6",
          yAxisTickColor: "#48484e",
          yAxisLineColor: "#48484e",
          plotColorPalette: "#0a84ff,#30d158,#ff9f0a,#bf5af2,#ff375f,#64d2ff",
        },
      };
    }
    return {
      fontFamily: font,
      fontSize: "13px",
      darkMode: false,
      background: "transparent",
      primaryColor: "#f5f5f7",
      primaryTextColor: "#1d1d1f",
      primaryBorderColor: "#d1d1d6",
      secondaryColor: "#edf4ff",
      secondaryTextColor: "#1d1d1f",
      secondaryBorderColor: "#b8d4fe",
      tertiaryColor: "#f2f8f4",
      tertiaryTextColor: "#1d1d1f",
      tertiaryBorderColor: "#b7e1c4",
      lineColor: "#8e8e93",
      textColor: "#1d1d1f",
      mainBkg: "#f5f5f7",
      nodeBorder: "#d1d1d6",
      clusterBkg: "#fafafa",
      clusterBorder: "#e5e5ea",
      edgeLabelBackground: "#ffffff",
      actorBkg: "#f5f5f7",
      actorBorder: "#d1d1d6",
      actorTextColor: "#1d1d1f",
      actorLineColor: "#c7c7cc",
      signalColor: "#3a3a3c",
      signalTextColor: "#1d1d1f",
      labelBoxBkgColor: "#f5f5f7",
      labelBoxBorderColor: "#d1d1d6",
      labelTextColor: "#1d1d1f",
      noteBkgColor: "#fff9e6",
      noteBorderColor: "#f0d78c",
      noteTextColor: "#1d1d1f",
      xyChart: {
        backgroundColor: "transparent",
        titleColor: "#1d1d1f",
        xAxisLabelColor: "#636366",
        xAxisTitleColor: "#3a3a3c",
        xAxisTickColor: "#d1d1d6",
        xAxisLineColor: "#d1d1d6",
        yAxisLabelColor: "#636366",
        yAxisTitleColor: "#3a3a3c",
        yAxisTickColor: "#d1d1d6",
        yAxisLineColor: "#d1d1d6",
        plotColorPalette: "#007aff,#34c759,#ff9500,#af52de,#ff2d55,#5ac8fa",
      },
    };
  }

  function stripMermaidHeader(src) {
    return String(src || "")
      .replace(/^\s*%%\{[\s\S]*?\}%%\s*/, "")
      .replace(/^\s*---[\s\S]*?---\s*/, "")
      .replace(/^(?:\s*%%[^\n]*\n)+/, "")
      .trim();
  }

  let mermaidQueue = Promise.resolve();

  function renderMermaid(container, theme, onRendered) {
    if (!container) return Promise.resolve();
    const targets = Array.from(container.querySelectorAll(".md-mermaid")).filter(
      (el) => el.dataset.mermaidTheme !== theme && el.dataset.mermaidBusy !== theme
    );
    if (!targets.length) return Promise.resolve();

    const dark = theme === "dark";
    for (const el of targets) el.dataset.mermaidBusy = theme;

    mermaidQueue = mermaidQueue.then(async () => {
      let mermaid;
      try {
        mermaid = await loadMermaid();
      } catch (_) {
        for (const el of targets) delete el.dataset.mermaidBusy;
        return;
      }

      if (mermaidInitializedTheme !== theme) {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme: "base",
          themeVariables: mermaidThemeVars(dark),
          flowchart: { htmlLabels: false, curve: "basis" },
        });
        mermaidInitializedTheme = theme;
      }

      let renderedAny = false;
      for (const el of targets) {
        if (!el.isConnected) { delete el.dataset.mermaidBusy; continue; }
        const raw = el.dataset.mermaidSrc || "";
        const head = stripMermaidHeader(raw);
        if (!head || !MERMAID_SUPPORTED.test(head)) {
          delete el.dataset.mermaidBusy;
          continue;
        }
        const id = `swarm-mmd-${++mermaidSeq}`;
        try {
          const result = await mermaid.render(id, raw);
          if (!el.isConnected) continue;
          el.innerHTML = `<div class="md-mermaid-svg">${result.svg}</div>`;
          el.dataset.mermaidTheme = theme;
          el.classList.add("is-rendered");
          renderedAny = true;
        } catch (_) {
          // Clean up any temp container Mermaid created on failed parse, keeping clean code fallback.
          const stray = document.getElementById(`d${id}`) || document.getElementById(id);
          if (stray && stray.parentNode === document.body) stray.remove();
        } finally {
          delete el.dataset.mermaidBusy;
        }
      }
      if (renderedAny && typeof onRendered === "function") onRendered();
    });
    return mermaidQueue;
  }

  // Markdown shown as written: every character of the source stays in the text (so copying gives
  // the source back), and the markers only style what they mark, dimmed, the way an editor
  // highlights Markdown. For your own messages. atom, when given, is a sticky regex for tokens
  // shown as atom.html(match) and never parsed further (the app's @mentions).
  function renderSource(src, atom) {
    const mk = (s) => `<span class="md-mk">${escapeHtml(s)}</span>`;
    const isSpace = (c) => c === undefined || /\s/.test(c);
    const isWord = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

    // The index of the closing marker for an opening one at `from` (just past it), or -1.
    function findClose(s, from, marker) {
      for (let j = from; j <= s.length - marker.length; j += 1) {
        const c = s[j];
        if (c === "\\") { j += 1; continue; }
        if (c === "`") {
          const run = s.slice(j).match(/^`+/)[0];
          const end = s.indexOf(run, j + run.length);
          if (end > 0) { j = end + run.length - 1; continue; }
        }
        if (!s.startsWith(marker, j) || j === from || isSpace(s[j - 1])) continue;
        if (marker.length === 1 && (s[j + 1] === marker || s[j - 1] === marker)) continue;
        if (marker === "_" && isWord(s[j + 1])) continue;
        return j;
      }
      return -1;
    }

    function inline(s) {
      let out = "";
      let i = 0;
      while (i < s.length) {
        const c = s[i];
        const rest = s.slice(i);
        if (atom) {
          atom.lastIndex = i;
          const m = atom.exec(s);
          if (m && m.index === i && m[0]) { out += atom.html(m); i += m[0].length; continue; }
        }
        if (c === "\\" && i + 1 < s.length && /[\\`*_~\[\]()#>!-]/.test(s[i + 1])) {
          out += mk("\\") + escapeHtml(s[i + 1]);
          i += 2;
          continue;
        }
        if (c === "`") {
          const run = rest.match(/^`+/)[0];
          const end = s.indexOf(run, i + run.length);
          if (end > i + run.length) {
            out += `<code class="md-src-code">${mk(run)}${escapeHtml(s.slice(i + run.length, end))}${mk(run)}</code>`;
            i = end + run.length;
            continue;
          }
          out += escapeHtml(run);
          i += run.length;
          continue;
        }
        const link = rest.match(/^\[([^\]\n]+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/);
        if (link) {
          out += `<span class="md-src-link">${mk("[")}${inline(link[1])}${mk(`](${link[2]})`)}</span>`;
          i += link[0].length;
          continue;
        }
        const marker = /^(\*\*|__|~~)/.test(rest) ? rest.slice(0, 2) : (c === "*" || c === "_" ? c : "");
        if (marker && !isSpace(s[i + marker.length]) && !(marker === "_" && isWord(s[i - 1]))) {
          const end = findClose(s, i + marker.length, marker);
          if (end > 0) {
            const tag = marker === "~~" ? "del" : (marker.length === 2 ? "strong" : "em");
            out += `<${tag}>${mk(marker)}${inline(s.slice(i + marker.length, end))}${mk(marker)}</${tag}>`;
            i = end + marker.length;
            continue;
          }
          out += escapeHtml(marker);
          i += marker.length;
          continue;
        }
        out += escapeHtml(c);
        i += 1;
      }
      return out;
    }

    const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
    let fence = "";
    return lines.map((line) => {
      const f = line.match(/^\s*(`{3,}|~{3,})/);
      if (fence) {
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length)) {
          fence = "";
          return mk(line);
        }
        return `<code class="md-src-code md-src-block">${escapeHtml(line)}</code>`;
      }
      if (f) {
        fence = f[1];
        return mk(line);
      }
      let m;
      if ((m = line.match(/^(\s*(?:>\s?)+)(.*)$/))) return `<span class="md-src-quote">${mk(m[1])}${inline(m[2])}</span>`;
      if ((m = line.match(/^(\s*#{1,6}\s)(.*)$/))) return `<strong class="md-src-heading">${mk(m[1])}${inline(m[2])}</strong>`;
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return mk(line);
      if ((m = line.match(/^(\s*(?:[-*+•]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)(.*)$/))) {
        return `<span class="md-src-list">${escapeHtml(m[1])}</span>${inline(m[2])}`;
      }
      return inline(line);
    }).join("\n");
  }

  // conversationLink(id, labelHtml) returns HTML for a [name](conversation://id) link; mention(id) for @id.
  const api = {
    render,
    renderSource,
    renderBlocks,
    highlight,
    highlightLines,
    escapeHtml,
    mathToTex,
    parseBrainPath,
    brainMediaUrl,
    safeUrl,
    renderMermaid,
    conversationLink: null,
    mention: null,
    contextKey: "",
    sessionId: null,
    fileBaseDir: "",
    fileMachine: "",
    allowDemoEmbed: false,
  };
  window.SwarmMarkdown = api;
})();
