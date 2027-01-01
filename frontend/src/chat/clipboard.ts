import { L } from "./format";
import type { AppState } from "./types";

export type CopyText = (text: string, onCopied?: () => void) => void;

export function createChatCopy(state: AppState, post: (msg: Record<string, unknown>) => void): CopyText {
  return async (text, onCopied) => {
    if (!window.AGENTIX_SHELL) {
      post({ action: "copyText", text });
      if (!window.webkit?.messageHandlers?.swarm) navigator.clipboard?.writeText(text).catch(() => {});
      onCopied?.();
      return;
    }
    // Browser clipboard access can require the original user gesture. The
    // shell's asynchronous message bridge would lose it before writing.
    const session = state.sessionId;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (state.sessionId !== session || state.screen !== "chat" || document.hidden ||
          document.documentElement.classList.contains("host-hidden")) return;
      const dialog = document.createElement("dialog");
      dialog.className = "md-viewer manual-copy";
      const label = L(state.lang, "Copy manually", "手动复制");
      dialog.setAttribute("aria-label", label);
      const field = document.createElement("textarea");
      field.setAttribute("aria-label", label);
      field.readOnly = true;
      field.value = text;
      const done = document.createElement("button");
      done.type = "button";
      done.textContent = L(state.lang, "Done", "完成");
      const close = () => dialog.close();
      done.onclick = close;
      dialog.append(L(state.lang, "Clipboard unavailable. Copy the selected text.", "无法访问剪贴板，请手动复制选中的文字。"), field, done);
      dialog.addEventListener("keydown", e => e.stopPropagation());
      dialog.addEventListener("close", () => {
        window.removeEventListener("chatHidden", close);
        dialog.remove();
      });
      window.addEventListener("chatHidden", close);
      document.body.append(dialog);
      dialog.showModal();
      field.focus({ preventScroll: true });
      // A forward selection scrolls long snippets to their last character.
      field.setSelectionRange(0, field.value.length, "backward");
      field.scrollTo(0, 0);
      return;
    }
    if (session === state.sessionId) onCopied?.();
  };
}
