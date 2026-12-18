// swarmd, the cloud side of Agentix: every request goes to the one Hub object. Runners and the app carry a key, and so does the agentix plugin's MCP address.

import { feedResponse } from "./feed";
import { setPersonFrom } from "./text";
import { fsPage, hardenFileHeaders } from "./fspage";
import { state } from "./state";
import { authorizeApi, isApi, matchesKey, web } from "./web";

export { Hub } from "./hub";
export { Cloud } from "./cloud";

// APP_KEY is the token the app already holds for the machines' desktops and ports.
// PLUGIN_KEY is the key in the agentix plugin's MCP address (plugins/agentix/plugin.yaml), as every plugin of the owner's has.
// ASSETS: the web client (public/, built by scripts/web.mjs), served behind the same keys as /v1 (src/web.ts).
export interface Env { HUB: DurableObjectNamespace; STATE: R2Bucket; ASSETS: Fetcher; RUNNER_KEY: string; HUB_KEY: string; APP_KEY: string; PLUGIN_KEY: string; PERSON?: string }
// The Hub also reads APNS: the push key as JSON {key_id, team_id, key} (src/push.ts).

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    setPersonFrom(env.PERSON);  // the Worker's own notices (src/feed.ts) speak the person's language too
    const url = new URL(request.url);
    const path = url.pathname;
    const hub = env.HUB.get(env.HUB.idFromName("hub"), { locationHint: "apac" });
    // The plugin's address, /mcp/<key>: the Hub sees it as /mcp.
    const plugin = /^\/mcp\/([^/]+)$/.exec(path);
    if (plugin) {
      if (!matchesKey(plugin[1], env.PLUGIN_KEY ? [env.PLUGIN_KEY] : [])) return new Response("unauthorized\n", { status: 401 });
      url.pathname = "/mcp";
      return hub.fetch(new Request(url, request));
    }
    // The `file://` pages an agent links (HTML, PDF, SVG): their own cookie sign-in, since a web view cannot
    // carry a bearer token (src/fspage.ts).
    if (path.startsWith("/__fs/")) return fsPage(request, env, url, (inner) => hub.fetch(inner));
    // The web client: the shell and the app's pages, signed in with the app's key (or the hub key) in a cookie.
    if (!isApi(path)) {
      return web(request, url, {
        keys: [env.APP_KEY, env.HUB_KEY].filter(Boolean),
        asset: (file, original) => {
          // Workers Static Assets only accepts GET/HEAD: never forward POST or its body/headers.
          const method = original.method === "HEAD" ? "HEAD" : "GET";
          const headers = new Headers();
          if (method === original.method) {
            for (const name of ["If-None-Match", "If-Modified-Since", "Accept-Encoding"]) {
              const value = original.headers.get(name);
              if (value) headers.set(name, value);
            }
          }
          return env.ASSETS.fetch(new Request(new URL(file, url), { method, headers }));
        },
      });
    }
    const under = (...prefixes: string[]) => prefixes.some((prefix) => path.startsWith(prefix));
    const keys = under("/exec/", "/sync/", "/state/") ? [env.RUNNER_KEY] : under("/api/", "/v1/") ? [env.HUB_KEY, env.APP_KEY] : undefined;
    if (keys === undefined) return new Response("not found\n", { status: 404 });
    // The web client's pages carry the key in their cookie (same-origin checked on writes & WS upgrades); runners always use Bearer.
    const denied = authorizeApi(request, url, keys, { allowCookie: under("/api/", "/v1/") });
    if (denied) return denied;
    // Runners' conversations and worktrees kept in R2 (src/state.ts).
    if (path.startsWith("/state/")) return state(request, env, path);
    // The app's stream of changes is held here, not in the Hub, which would stay awake for as long as it is open.
    if (request.method === "GET" && path === "/v1/events") {
      // The web client takes the Hub's feed socket itself (web/shell.js), hibernatable like the one held here, so
      // the Hub sleeps all the same; it answers the client's "ping" without waking.
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") return hub.fetch(request);
      const headers = new Headers(request.headers);
      headers.set("Upgrade", "websocket");
      const answer = await hub.fetch(new Request(url, { headers }));
      return answer.webSocket ? feedResponse(answer.webSocket) : answer;
    }
    const answer = await hub.fetch(request);
    if (answer.status >= 200 && answer.status < 300) {
      if (path.startsWith("/v1/fs/")) {
        const headers = new Headers(answer.headers);
        hardenFileHeaders(headers, { htmlScripts: false, attachHtml: true, attachSvg: true });
        return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
      }
      if (/^\/v1\/sessions\/[^/]+\/brain\//.test(path)) {
        const headers = new Headers(answer.headers);
        hardenFileHeaders(headers, { htmlScripts: true, attachHtml: false, attachSvg: true });
        return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
      }
    }
    return answer;
  },
};
