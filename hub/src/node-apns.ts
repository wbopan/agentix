import { connect, type ClientHttp2Session, type SecureClientSessionOptions } from "node:http2";
import type { PushPost } from "./push";

/** Multiplex sends per APNs environment. A GOAWAY drains outstanding streams on the old session. */
export class NodeApns {
  private sessions = new Map<string, ClientHttp2Session>();

  constructor(private options: SecureClientSessionOptions = {}) {}

  post: PushPost = async (target, { headers, body }) => {
    const { origin, pathname } = new URL(target);
    let session = this.sessions.get(origin);
    if (!session || session.closed || session.destroyed) {
      const client = connect(origin, this.options);
      const forget = () => {
        if (this.sessions.get(origin) === client) this.sessions.delete(origin);
      };
      client.on("error", forget).on("goaway", forget).on("close", forget);
      client.setTimeout(60_000, () => client.close());
      this.sessions.set(origin, client);
      session = client;
    }
    return new Promise<Response>((resolve, reject) => {
      const stream = session.request({ ":method": "POST", ":path": pathname, ...headers });
      let status = 0;
      let text = "";
      const timeout = setTimeout(() => stream.destroy(new Error("APNs timeout")), 15_000);
      stream.on("response", (head) => { status = Number(head[":status"]); });
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { text += chunk; });
      stream.on("error", reject);
      stream.on("close", () => {
        clearTimeout(timeout);
        if (status && stream.readableEnded && !stream.rstCode) resolve(new Response(text, { status }));
        else reject(new Error("APNs stream closed"));
      });
      stream.end(body);
    });
  };

  close() {
    for (const session of this.sessions.values()) session.destroy();
    this.sessions.clear();
  }
}
