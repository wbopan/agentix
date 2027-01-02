// The first script of each of the app's pages when the web client hosts them (scripts/web.mjs puts it there).
// In the app, a page talks to the native side through `window.webkit.messageHandlers` (`swarm` for the transcript,
// `page` for Channels and the Wiki) and loads the hub's files over the app's own `swarm://api` scheme. In a browser
// the shell (/shell.js, `AgentixHost`) is that native side, and the hub's files come from this site, signed in by
// its cookie. Opened on its own, outside the shell, the page keeps its standalone preview.
(() => {
  "use strict";
  let host = null;
  try { host = window.parent !== window ? window.parent.AgentixHost : null; } catch (_) { /* another site */ }
  if (!host) return;
  // The transcript handles web links and clipboard writes directly in a
  // browser. The API base alone does not identify the host.
  window.AGENTIX_SHELL = true;
  // Where the pages build the hub's addresses (markdown.js, app.js): this site, so images and files load signed in.
  window.AGENTIX_API = location.origin;
  // Native message handlers answer later, never inside postMessage: keep that order.
  const handler = (name) => ({ postMessage: (msg) => setTimeout(() => host.receive(name, msg, window), 0) });
  const webkit = { messageHandlers: { swarm: handler("swarm"), page: handler("page") } };
  try { Object.defineProperty(window, "webkit", { value: webkit, configurable: true }); } catch (_) { window.webkit = webkit; }
  // What the app answers at its own addresses (`/v1/agent-labels`: every agent's name and mark).
  window.SwarmDemoComplete = (path) => host.complete(path);
})();
