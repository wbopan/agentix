// Temporary Workers entry point for a stopped board. Keep the same class name and namespace.
// No Board construction, schema migrations, relay handlers or scheduled work during the copy.
import type { Env } from "./index";
import { exportPage, PAUSED } from "./export";
import { state } from "./state";
import { bearerOf, matchesKey } from "./web";

export { Cloud } from "./cloud";

const offline = () => new Response("migration in progress\n", { status: 503, headers: { "Cache-Control": "no-store" } });

export class Hub implements DurableObject {
  private readonly instance = crypto.randomUUID();

  constructor(private ctx: DurableObjectState, private env: Env) {
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.kv.put(PAUSED, true);
      await ctx.storage.deleteAlarm();
      for (const socket of ctx.getWebSockets()) this.webSocketMessage(socket);
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/api/admin/export") return offline();
    const response = exportPage(request, this.env.HUB_KEY, this.ctx.storage.sql, this.instance);
    response.headers.set("X-Agentix-Export-Only", "1");
    return response;
  }

  async alarm() { /* A racing delivery must leave scheduled rows intact. */ }
  webSocketMessage(socket: WebSocket) {
    if (socket.readyState === 1) socket.close(1001, "Migration");
  }
  webSocketClose() {}
  webSocketError() {}
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET" || request.headers.has("Upgrade")) return offline();
    const path = new URL(request.url).pathname;
    const admin = path === "/api/admin/export";
    if (!admin && !path.startsWith("/state/artifacts/")) return offline();
    const key = admin ? env.HUB_KEY : env.RUNNER_KEY;
    if (!key || !matchesKey(bearerOf(request), [key])) return new Response("unauthorized\n", { status: 401 });
    if (!admin) return state(request, env, path);
    return env.HUB.get(env.HUB.idFromName("hub"), { locationHint: "apac" }).fetch(request);
  },
};
