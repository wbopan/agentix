// Page-wide drag-and-drop file forwarding to the native composer.
import { CHAT_MOTION_SPEED } from "./motion";
import type { AppState } from "./types";

export function installFileDropForwarder(
  dropRing: HTMLElement | null,
  appState: AppState,
  postToSwift: (msg: Record<string, unknown>) => void,
): void {
  if (!dropRing) return;
  let dragDepth = 0;
  const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files"));
  const canDrop = () => appState.screen !== "none" && !appState.readOnly;
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e) || !canDrop()) return;
    dragDepth += 1;
    window.SwarmMotion?.present(dropRing, true, "fade", { speed: CHAT_MOTION_SPEED });
  });
  window.addEventListener("dragover", (e) => { if (hasFiles(e) && canDrop()) e.preventDefault(); });
  const resetDrag = () => {
    dragDepth = 0;
    window.SwarmMotion?.present(dropRing, false, "fade", { speed: CHAT_MOTION_SPEED });
  };
  window.addEventListener("dragleave", (e) => {
    if (e.relatedTarget == null) { resetDrag(); return; }
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) window.SwarmMotion?.present(dropRing, false, "fade", { speed: CHAT_MOTION_SPEED });
  });
  window.addEventListener("dragend", resetDrag);
  window.addEventListener("blur", resetDrag);
  window.addEventListener("drop", (e) => {
    resetDrag();
    if (!hasFiles(e) || !canDrop()) return;
    e.preventDefault();
    const draftId = appState.draftId;
    const files = Array.from(e.dataTransfer!.files || []).slice(0, 10);
    Promise.all(files.map((f) => new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: f.name, mime: f.type || "application/octet-stream", data: String(reader.result).replace(/^data:[^,]*,/, "") });
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(f);
    }))).then((list) => {
      const out = list.filter(Boolean);
      if (out.length && draftId === appState.draftId && canDrop()) postToSwift({ action: "composerFiles", draftId, files: out });
    });
  });
}
