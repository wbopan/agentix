// Suppress CSS transitions synchronously across a theme or contrast switch so color and surface
// tokens snap together instead of flashing or freezing at currentTime=0 in occluded WKWebViews.

export function withoutThemeTransitions(apply?: () => void): void {
  const root = document.documentElement;
  root.classList.add("theme-switching");
  try {
    apply?.();
    // Flush style synchronously while transitions are disabled so every element commits its
    // new theme colors immediately and cancels any transition started by a media-query change.
    void root.offsetHeight;
  } finally {
    root.classList.remove("theme-switching");
  }
}

export function setDocumentTheme(next: "auto" | "light" | "dark"): boolean {
  const root = document.documentElement;
  const target = next === "auto" ? undefined : next;
  if (root.dataset.theme === target) return false;
  withoutThemeTransitions(() => {
    if (target === undefined) delete root.dataset.theme;
    else root.dataset.theme = target;
  });
  return true;
}

export function watchSystemThemeTransitions(onDarkChange?: () => void): void {
  if (typeof window.matchMedia !== "function") return;
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const contrast = window.matchMedia("(prefers-contrast: more)");
  if (typeof dark.addEventListener === "function") {
    dark.addEventListener("change", () => {
      withoutThemeTransitions();
      onDarkChange?.();
    });
  }
  if (typeof contrast.addEventListener === "function") {
    contrast.addEventListener("change", () => {
      withoutThemeTransitions();
    });
  }
}
