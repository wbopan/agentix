// React 19 standalone artifact preview host (`index.html?mode=artifact` / `setArtifact`).
import { useEffect, useRef } from "react";
import { langFromPath } from "./format";
import { buildSandboxedHtml } from "./theme";

export type ArtifactViewPayload =
  | { kind: "loading" }
  | { kind: "empty" }
  | { kind: "error"; message: string; symHtml: string }
  | { kind: "image"; url: string; name: string }
  | { kind: "html"; name: string; url: string; html: string; theme: "light" | "dark"; platform: string; insetTop: number; insetBottom: number; arrive: boolean }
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
    frame.srcdoc = buildSandboxedHtml(payload.html, {
      mode: "standalone",
      theme: payload.theme,
      platform: payload.platform,
      embedId,
      insetTop: payload.insetTop,
      insetBottom: payload.insetBottom,
    });
  }, [payload.html, payload.url]);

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
    return <div className="empty-state"><div className="empty-title">Empty artifact</div></div>;
  }
  if (payload.kind === "error") {
    return (
      <div className="empty-state">
        <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: payload.symHtml }} />
        <div className="empty-title">Couldn&apos;t load artifact</div>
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
    return <HtmlArtifact payload={payload} registerEmbed={registerEmbed} />;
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
            <span>Copy</span>
          </button>
        </div>
        <pre><code dangerouslySetInnerHTML={{ __html: payload.highlighted }} /></pre>
      </div>
    </article>
  );
}

export function buildCodeArtifactPayload(relPath: string, name: string, text: string, arrive: boolean): ArtifactViewPayload {
  const lang = langFromPath(relPath || name);
  const highlighted = (window as any).SwarmMarkdown.highlight(text, lang);
  return { kind: "code", lang, highlighted, arrive };
}
