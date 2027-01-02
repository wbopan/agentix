// React 19 standalone artifact preview host (`index.html?mode=artifact` / `setArtifact`).
import { useEffect, useRef } from "react";
import { resolveMediaUrl, sym } from "./agents";
import { inferArtifactKind, langFromPath, sameOriginFetchUrl } from "./format";
import type { RootSurface } from "./RootSurface";
import type { AppState } from "./types";
import { bindArtifactState } from "./artifact-state";
import { buildSandboxedHtml } from "./theme";
import { t } from "../shared/i18n";

export type ArtifactViewPayload =
  | { kind: "loading" }
  | { kind: "empty" }
  | { kind: "error"; message: string; symHtml: string }
  | { kind: "image"; url: string; name: string }
  | { kind: "html"; session: string; path: string; name: string; url: string; html: string; theme: "light" | "dark"; platform: string; insetTop: number; insetBottom: number; arrive: boolean }
  | { kind: "markdown"; html: string; arrive: boolean }
  | { kind: "code"; lang: string; highlighted: string; arrive: boolean };

export interface ArtifactViewProps {
  payload: ArtifactViewPayload;
  registerEmbed: (iframe: HTMLIFrameElement, mode: "inline" | "standalone", url: string) => string;
  hydrateRichContent: (el: Element | null) => void;
}

function HtmlArtifact({ payload, registerEmbed }: { payload: Extract<ArtifactViewPayload, { kind: "html" }>; registerEmbed: ArtifactViewProps["registerEmbed"] }) {
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const embedId = registerEmbed(frame, "standalone", payload.url);
    const unbind = bindArtifactState(frame, payload.session, payload.path);
    frame.srcdoc = buildSandboxedHtml(payload.html, {
      mode: "standalone",
      theme: payload.theme,
      platform: payload.platform,
      embedId,
      insetTop: payload.insetTop,
      insetBottom: payload.insetBottom,
    });
    return unbind;
  }, [payload.html, payload.url, payload.session, payload.path]);

  return (
    <div className={`artifact-html-wrap${payload.arrive ? " arrive" : ""}`}>
      <iframe ref={frameRef} className="artifact-html-frame" sandbox="allow-scripts" title={payload.name} />
    </div>
  );
}

function MarkdownArtifact({ payload, hydrateRichContent }: { payload: Extract<ArtifactViewPayload, { kind: "markdown" }>; hydrateRichContent: (el: Element | null) => void }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    hydrateRichContent(ref.current);
  }, [payload.html]);

  return <article ref={ref} className={`artifact-doc md${payload.arrive ? " arrive" : ""}`} dangerouslySetInnerHTML={{ __html: payload.html }} />;
}

export function ArtifactView({ payload, registerEmbed, hydrateRichContent }: ArtifactViewProps) {
  if (payload.kind === "loading") {
    return <div className="empty-state waits"><span className="spinner" /></div>;
  }
  if (payload.kind === "empty") {
    return <div className="empty-state"><div className="empty-title">{t("Empty artifact")}</div></div>;
  }
  if (payload.kind === "error") {
    return (
      <div className="empty-state">
        <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: payload.symHtml }} />
        <div className="empty-title">{t("Couldn't load artifact")}</div>
        <div className="empty-detail">{payload.message}</div>
      </div>
    );
  }
  if (payload.kind === "image") {
    return (
      <div className="artifact-image-wrap">
        <img className="artifact-image" src={payload.url} alt={payload.name} data-artifact-img="1" />
      </div>
    );
  }
  if (payload.kind === "html") {
    return <HtmlArtifact key={JSON.stringify([payload.session, payload.path])} payload={payload} registerEmbed={registerEmbed} />;
  }
  if (payload.kind === "markdown") {
    return <MarkdownArtifact payload={payload} hydrateRichContent={hydrateRichContent} />;
  }
  return (
    <article className={`artifact-doc md${payload.arrive ? " arrive" : ""}`}>
      <div className="md-code">
        <div className="md-code-head">
          <span className="md-code-lang">{payload.lang}</span>
          <button className="md-copy-btn" type="button" data-copy-code="1">
            <span className="sym" style={{ "--sym-size": "13px" } as React.CSSProperties} aria-hidden="true">content_copy</span>
            <span>{t("Copy")}</span>
          </button>
        </div>
        <pre><code dangerouslySetInnerHTML={{ __html: payload.highlighted }} /></pre>
      </div>
    </article>
  );
}

export function buildCodeArtifactPayload(relPath: string, name: string, text: string, arrive: boolean): ArtifactViewPayload {
  const lang = langFromPath(relPath || name);
  const highlighted = window.SwarmMarkdown.highlight(text, lang);
  return { kind: "code", lang, highlighted, arrive };
}

export interface ArtifactControllerDeps {
  root: HTMLElement;
  appState: AppState;
  rootSurface: RootSurface;
  enterArtifactChrome: () => void;
  syncTopFade: () => void;
  resetTranscript: () => void;
  clearPendingTray: () => boolean;
  applyTheme: (theme: string) => void;
  effectiveTheme: () => "light" | "dark";
  registerEmbed: (iframe: HTMLIFrameElement, mode: "inline" | "standalone", url: string) => string;
  hydrateRichContent: (el: Element | null) => void;
}

export function createArtifactRenderer(deps: ArtifactControllerDeps) {
  let fetchToken = 0;

  return function renderArtifact(msg: Record<string, unknown>): void {
    const { root, appState, rootSurface } = deps;
    deps.enterArtifactChrome();
    appState.screen = "artifact";
    deps.syncTopFade();
    deps.resetTranscript();
    deps.clearPendingTray();

    if (typeof msg.sessionId === "string" && msg.sessionId) {
      appState.sessionId = msg.sessionId;
      window.SwarmMarkdown.sessionId = msg.sessionId;
    }
    if (typeof msg.theme === "string" && msg.theme) deps.applyTheme(msg.theme);

    const relPath = String(msg.relPath || msg.name || "");
    const name = String(msg.name || relPath.split("/").pop() || "Artifact");
    const kind = String(msg.kind || inferArtifactKind(relPath || name));
    const url = resolveMediaUrl(String(msg.url || (appState.sessionId && relPath ? window.SwarmMarkdown.brainMediaUrl(appState.sessionId, relPath) : "")));
    const hasInlineContent = typeof msg.content === "string";
    let contentSig = "";
    if (hasInlineContent) {
      const contentStr = msg.content as string;
      let h = 2166136261 >>> 0;
      for (let i = 0; i < contentStr.length; i += 1) {
        h ^= contentStr.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      contentSig = `${contentStr.length}:${h}`;
    }
    const key = `${appState.sessionId || ""}|${relPath}|${kind}|${String(msg.updatedAt || "")}|${contentSig}|${url}`;
    if (appState.artifactKey === key && root.childElementCount > 0) return;
    appState.artifactKey = key;
    appState.artifact = { sessionId: appState.sessionId || "", relPath, name, kind, url, updatedAt: String(msg.updatedAt || "") };

    const token = ++fetchToken;
    if (window.SwarmFileView) window.SwarmFileView.clear();
    root.classList.toggle("artifact-kind-html", kind === "html");

    const mountArtifact = (payload: ArtifactViewPayload) => {
      rootSurface.render(
        <ArtifactView payload={payload} registerEmbed={deps.registerEmbed} hydrateRichContent={deps.hydrateRichContent} />,
      );
    };

    if (kind === "image") {
      mountArtifact({ kind: "image", url, name });
      window.scrollTo(0, 0);
      return;
    }

    const paintLoaded = (text: string, arrive: boolean) => {
      if (token !== fetchToken || appState.screen !== "artifact") return;
      if (kind === "html") {
        mountArtifact({
          kind: "html", name, url, html: text, session: String(msg.sessionId || ""), path: relPath,
          theme: deps.effectiveTheme(), platform: appState.platform,
          insetTop: appState.insetTop, insetBottom: appState.insetBottom, arrive,
        });
        return;
      }
      if (kind === "markdown") {
        mountArtifact({ kind: "markdown", html: window.SwarmMarkdown.render(text), arrive });
        window.scrollTo(0, 0);
        return;
      }
      if (window.SwarmFileView) {
        rootSurface.unmount();
        window.SwarmFileView.set({ path: relPath || name, name, text, size: text.length });
        return;
      }
      mountArtifact(buildCodeArtifactPayload(relPath, name, text, arrive));
      window.scrollTo(0, 0);
    };

    if (hasInlineContent) { paintLoaded(msg.content as string, false); return; }
    if (!url) { mountArtifact({ kind: "empty" }); return; }

    mountArtifact({ kind: "loading" });
    const versionedUrl = msg.updatedAt && /^swarm:\/\/api\//i.test(url) && !url.includes("?")
      ? `${url}?v=${encodeURIComponent(String(msg.updatedAt))}`
      : url;
    fetch(sameOriginFetchUrl(versionedUrl))
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
      .then((text) => paintLoaded(text, true))
      .catch((err: unknown) => {
        if (token !== fetchToken || appState.screen !== "artifact") return;
        root.classList.remove("artifact-kind-html");
        mountArtifact({
          kind: "error",
          message: err instanceof Error ? err.message : t("Failed to load"),
          symHtml: sym("error", 24),
        });
      });
  };
}
