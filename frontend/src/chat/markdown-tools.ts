import type { CopyText } from "./clipboard";
import { L, type Lang } from "./format";
import type { ScrollController } from "./scroll";

function button(label: string, run: (btn: HTMLButtonElement) => void) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.ariaLabel = label;
  btn.addEventListener("click", e => {
    e.stopPropagation();
    run(btn);
  });
  return btn;
}

function tableText(table: HTMLTableElement) {
  return Array.from(table.rows, row => Array.from(row.cells, cell =>
    cell.innerText.replace(/[\t\r\n]+/g, " ").trim()).join("\t")).join("\n");
}

function edges(wrap: HTMLElement) {
  wrap.classList.toggle("more-left", wrap.scrollLeft > 1);
  wrap.classList.toggle("more-right", wrap.scrollWidth - wrap.clientWidth - wrap.scrollLeft > 1);
}

// Add controls only to the renderer's opaque Markdown islands in the chat.
// Other surfaces use the same renderer with their own file and page commands.
export function createMarkdownTools(scroll: ScrollController, copy: CopyText, theme: () => string) {
  let viewer: HTMLDialogElement | undefined;
  const watched = new Set<HTMLElement>();
  const observer = new ResizeObserver(entries => {
    for (const entry of entries) edges(entry.target as HTMLElement);
  });
  function close() {
    // Let the close event reach the document before detaching the dialog.
    // The read timer may now resume even if the viewport did not move.
    viewer?.close();
  }
  function enhance(container: HTMLElement, lang: Lang) {
    const label = (en: string, zh: string) => L(lang, en, zh);
    for (const wrap of watched) if (!wrap.isConnected) {
      observer.unobserve(wrap);
      watched.delete(wrap);
    }
    for (const block of container.querySelectorAll<HTMLElement>(".agent-body :is(.md-table-wrap, .md-code, .md-mermaid):not([data-tools])")) {
      block.dataset.tools = "1";
      const code = block.querySelector<HTMLElement>(":scope > pre code");
      const table = block.querySelector<HTMLTableElement>(":scope > table");
      const source = block.dataset.mermaidSrc;
      const header = block.querySelector<HTMLElement>(":scope > .md-code-head");
      const tools = document.createElement("div");
      tools.className = "md-tools";
      const copyBtn = () => button(label("Copy", "复制"), btn => {
        copy(table ? tableText(table) : source ?? code?.textContent ?? "", () => {
          btn.ariaLabel = label("Copied", "已复制");
          setTimeout(() => { btn.ariaLabel = label("Copy", "复制"); }, 1400);
        });
      });
      if (table) {
        watched.add(block);
        observer.observe(block);
        block.addEventListener("scroll", () => edges(block), { passive: true });
        // Short tables have room in the last heading. Keep wide table
        // actions in view even when the final column is offscreen.
        const headings = table.tHead?.rows[0]?.cells;
        if (headings && headings.length <= 2 && headings.length > 0) headings[headings.length - 1].append(tools);
        else block.prepend(tools);
      } else if (header && code) {
        header.insertBefore(tools, header.querySelector("[data-copy-code]"));
        const lines = (code.textContent || "").trimEnd().split("\n").length;
        if (lines > 32) {
          const expand = label(`Show ${lines} lines`, `展开 ${lines} 行`);
          const fold = button(expand, btn => {
            const y = scrollY;
            const collapsed = block.classList.toggle("code-folded");
            btn.setAttribute("aria-expanded", String(!collapsed));
            btn.ariaLabel = collapsed ? expand : label("Collapse", "收起");
            // An explicit expansion should not send the reader to the end.
            scroll.jumpTo(y);
          });
          fold.dataset.codeFold = "";
          fold.setAttribute("aria-expanded", "false");
          block.classList.add("code-folded");
          tools.append(fold);
        }
      } else if (source != null) {
        block.prepend(tools);
        const toggle = button(label("Show code", "显示源码"), btn => {
          const y = scrollY;
          const show = block.classList.toggle("show-source");
          btn.ariaLabel = show ? label("Show diagram", "显示图表") : label("Show code", "显示源码");
          btn.setAttribute("aria-pressed", String(show));
          scroll.jumpTo(y);
          block.dispatchEvent(new Event("toggle"));
        });
        toggle.className = "md-source-toggle";
        tools.append(toggle);
      } else continue;
      const zoom = button(label("Expand", "放大"), trigger => {
        close();
        const dialog = viewer = document.createElement("dialog");
        dialog.className = "md-viewer md";
        dialog.setAttribute("aria-label", label("Expanded view", "放大查看"));
        const bar = document.createElement("div");
        bar.className = "md-tools";
        bar.append(copyBtn(), button(label("Done", "完成"), close));
        const body = document.createElement("div");
        body.className = "md-viewer-body";
        const content = block.cloneNode(true) as HTMLElement;
        content.classList.remove("more-left", "more-right", "code-folded");
        content.querySelectorAll(".md-tools, .md-code-head, .md-img-retry").forEach(el => el.remove());
        content.querySelectorAll("a").forEach(a => a.removeAttribute("href"));
        // Mermaid styles and arrows reference document-wide SVG IDs. Give the
        // enlarged diagram its own rendering, without touching the source view.
        if (source != null) {
          content.querySelector(".md-mermaid-svg")?.remove();
          content.classList.remove("is-rendered");
          delete content.dataset.mermaidTheme;
          delete content.dataset.mermaidBusy;
        }
        body.append(content);
        dialog.append(bar, body);
        dialog.addEventListener("close", () => {
          dialog.remove();
          if (viewer !== dialog) return;
          viewer = undefined;
          if (trigger.isConnected) trigger.focus({ preventScroll: true });
        });
        dialog.addEventListener("keydown", e => e.stopPropagation());
        dialog.addEventListener("click", e => { if (e.target === dialog) close(); });
        document.body.append(dialog);
        dialog.showModal();
        if (source != null) void window.SwarmMarkdown.renderMermaid(dialog, theme());
      });
      if (header) {
        zoom.className = "md-zoom";
        zoom.title = label("Expand", "放大");
      }
      tools.append(zoom);
      if (!header) tools.append(copyBtn());
    }
  }
  return { enhance, close };
}
