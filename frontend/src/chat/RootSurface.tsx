import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { t } from "../shared/i18n";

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
      <div className="empty-title">{t("Couldn't load")}</div>
      <div className="empty-detail">{error || ""}</div>
      <button className="empty-retry" type="button" data-retry-load="1">{t("Retry")}</button>
    </div>
  );
}

// Manages an isolated React 19 root inside `#root` for non-transcript screens (Artifact / Placeholder),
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
