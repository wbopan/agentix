// The web client's shell (web/shell.js). It plays the app's native side for the app's own pages: it reads
// the hub (/v1, /api, signed in by the site's cookie), keeps the change stream (/v1/events) open, and
// hands each page what the app would (`SwarmChat.receive` for the transcript, `Page.init` and
// `Page.reply` for Channels and the Wiki).
import { createRoot } from "react-dom/client";
import { camel } from "../shared/hub-data";
import { App } from "./App";
import { closeAgentDetail } from "./detail";
import { loadList } from "./data";
import { go, installHost, reinitChat } from "./host";
import { api } from "./hub";
import { connect } from "./stream";
import { changed, narrow, S } from "./store";

installHost();
const shellEl = document.getElementById("shell");
if (shellEl && shellEl.nodeType === 1) createRoot(shellEl).render(<App />);

window.addEventListener("hashchange", go);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  S.drawer = false;
  changed();
  closeAgentDetail();
});

// An iPhone's keyboard does not shrink the page: hold the shell to what is visible so the composer stays above it.
const vv = window.visualViewport;
if (vv) {
  const fit = () => { document.documentElement.style.setProperty("--shell-h", `${vv.height}px`); window.scrollTo(0, 0); };
  vv.addEventListener("resize", fit);
  fit();
}

// Between a phone's width and a wider one: the drawer closes and the chat page learns its new size class.
let wasNarrow = narrow();
window.addEventListener("resize", () => {
  if (narrow() === wasNarrow) return;
  wasNarrow = narrow();
  S.drawer = false;
  changed();
  reinitChat();
});

(async () => {
  try { S.person = await api("GET", "/person.json"); } catch (_) { /* marks only */ }
  try { S.meta = camel(await api("GET", "/v1/meta")); } catch (_) { S.meta = { engines: [] }; }
  try { await loadList(); } catch (e) { S.note = (e as Error).message; }
  go();
  connect();
})();
