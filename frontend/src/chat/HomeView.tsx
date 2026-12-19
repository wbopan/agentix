// React 19 Home view and chat empty/loading/error placeholder surfaces.
import { useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

export interface HomeActiveSession {
  id: string;
  title?: string;
  preview?: string;
  working?: boolean;
  waitingOnYou?: boolean;
}

export interface HomeViewProps {
  active: HomeActiveSession[];
  error: string;
  renderStateGlyph: (st: string, color: string) => string;
  agentTextHtml: (text: string) => string;
}

export function HomeView({ active, error, renderStateGlyph, agentTextHtml }: HomeViewProps) {
  const activeRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const hadActive = useRef(active.length > 0);
  const hadError = useRef(Boolean(error));

  useEffect(() => {
    if (active.length > 0 && !hadActive.current && activeRef.current) {
      (window as any).SwarmMotion?.reveal(activeRef.current, 0, { duration: 220 });
    }
    hadActive.current = active.length > 0;
  }, [active.length > 0]);

  useEffect(() => {
    if (error && !hadError.current && errorRef.current) {
      (window as any).SwarmMotion?.reveal(errorRef.current, 0, { duration: 200 });
    }
    hadError.current = Boolean(error);
  }, [Boolean(error)]);

  return (
    <div className="home-view">
      <h1 className="home-title">What are we working on?</h1>
      {active.length > 0 ? (
        <div className="home-active" ref={activeRef}>
          {active.map((s) => (
            <button key={s.id} className="home-active-row" type="button" data-open-session={s.id}>
              <span
                style={{ display: "contents" }}
                dangerouslySetInnerHTML={{
                  __html: renderStateGlyph(s.waitingOnYou ? "asking" : (s.working ? "working" : "waiting"), "var(--ink3)"),
                }}
              />
              <span className="home-active-text">
                <span className="home-active-title">{s.title || ""}</span>
                {s.preview ? (
                  <span className="home-active-sub" dangerouslySetInnerHTML={{ __html: agentTextHtml(s.preview) }} />
                ) : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {error ? <div className="home-error" ref={errorRef}>{error}</div> : null}
    </div>
  );
}

export function ChatPlaceholder({ mode, error, symHtml }: { mode: "loading" | "error"; error?: string; symHtml?: string }) {
  if (mode === "loading") {
    return (
      <div className="empty-state">
        <span className="spinner" />
      </div>
    );
  }
  return (
    <div className="empty-state">
      {symHtml ? <span style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: symHtml }} /> : null}
      <div className="empty-title">Couldn&apos;t load</div>
      <div className="empty-detail">{error || ""}</div>
      <button className="empty-retry" type="button" data-retry-load="1">Retry</button>
    </div>
  );
}

// Manages an isolated React 19 root inside `#root` for non-transcript screens (Home / Placeholder),
// unmounting cleanly when the transcript or file viewer takes over `#root`.
export class RootSurface {
  private reactRoot: Root | null = null;
  private host: HTMLElement | null = null;

  constructor(private readonly container: HTMLElement) {}

  render(node: React.ReactNode) {
    if (!this.host || !this.container.contains(this.host)) {
      this.unmount();
      this.container.replaceChildren();
      this.host = document.createElement("div");
      this.host.style.display = "contents";
      this.container.appendChild(this.host);
      this.reactRoot = createRoot(this.host);
    }
    flushSync(() => {
      this.reactRoot!.render(node);
    });
  }

  unmount() {
    if (this.reactRoot) {
      flushSync(() => this.reactRoot!.unmount());
      this.reactRoot = null;
    }
    if (this.host) {
      this.host.remove();
      this.host = null;
    }
  }
}
