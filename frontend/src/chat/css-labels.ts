import { t } from "../shared/i18n";

// Labels app.css draws with `content`.
export function sayInCss() {
  const labels = {
    "show-quote": t("Show Quote"), "hide-quote": t("Hide Quote"), "no-steps": t("No steps yet"),
    working: t("Working"), "needs-input": t("Needs input"), failed: t("Failed"),
  };
  for (const [name, text] of Object.entries(labels)) document.documentElement.style.setProperty(`--say-${name}`, JSON.stringify(text));
}
