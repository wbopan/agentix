// A route table: "GET /v1/sessions/:id/info" style patterns, `*rest` for the remaining segments. Segments are
// percent-decoded once; the query is a URLSearchParams.

import { ApiRequest, ApiResponse, HttpError, json } from "./http";

export interface RouteContext {
  req: ApiRequest;
  params: Record<string, string>;
  /** The remaining decoded segments of a `*rest` pattern. */
  rest: string[];
  /** The raw (still encoded) remaining segments of a `*rest` pattern. */
  rawRest: string[];
  query: URLSearchParams;
  path: string;
}
export type Handler = (ctx: RouteContext) => ApiResponse | Promise<ApiResponse>;

interface Route { method: string; segs: string[]; rest: boolean; handler: Handler }

const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

export class Router {
  private routes: Route[] = [];
  /** Maps an error thrown by a handler to a response; HttpError is handled before it. */
  onError: (e: unknown, req: ApiRequest) => ApiResponse = (e) => json(500, { error: String((e as Error)?.message ?? e) });

  add(method: string, pattern: string, handler: Handler): this {
    const segs = pattern.split("/").filter(Boolean);
    const rest = segs.at(-1)?.startsWith("*") ?? false;
    this.routes.push({ method, segs: rest ? segs.slice(0, -1) : segs, rest, handler });
    return this;
  }
  get(p: string, h: Handler) { return this.add("GET", p, h); }
  post(p: string, h: Handler) { return this.add("POST", p, h); }
  delete(p: string, h: Handler) { return this.add("DELETE", p, h); }

  async handle(req: ApiRequest): Promise<ApiResponse> {
    const qi = req.url.indexOf("?");
    const path = qi < 0 ? req.url : req.url.slice(0, qi);
    const query = new URLSearchParams(qi < 0 ? "" : req.url.slice(qi + 1));
    const raw = path.split("/").filter(Boolean);
    for (const r of this.routes) {
      if (r.method !== req.method) continue;
      if (r.rest ? raw.length <= r.segs.length : raw.length !== r.segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < r.segs.length; i++) {
        const want = r.segs[i];
        if (want.startsWith(":")) params[want.slice(1)] = decode(raw[i]);
        else if (want !== raw[i]) { ok = false; break; }
      }
      if (!ok) continue;
      const rawRest = r.rest ? raw.slice(r.segs.length) : [];
      try {
        return await r.handler({ req, params, rest: rawRest.map(decode), rawRest, query, path });
      } catch (e) {
        if (e instanceof HttpError) return json(e.status, { error: e.message, ...e.extra });
        return this.onError(e, req);
      }
    }
    return json(404, { error: "not found" });
  }
}
