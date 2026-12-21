// Exercise the real Node engine host with the legacy completion protocol:
// omits `inherited_prompt_done` from hello and suppresses `prompt_done` while a
// local prompt for the same session is still active on the current connection.
import net from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const origEmit = net.Server.prototype.emit;
net.Server.prototype.emit = function patchedEmit(event, ...args) {
  if (event === "connection" && typeof this.address() === "string" && args[0]) {
    const conn = args[0];
    const localPrompts = new Map();
    let inBuf = "";

    const origWrite = conn.write.bind(conn);
    conn.write = (chunk, encoding, cb) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const out = [];
      for (const line of text.split("\n")) {
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { out.push(line); continue; }
        if (msg && typeof msg === "object") {
          if (msg.agyhost && typeof msg.agyhost === "object") {
            delete msg.agyhost.inherited_prompt_done;
            out.push(JSON.stringify(msg));
            continue;
          }
          if ("id" in msg && !("method" in msg) && !("agyhost_event" in msg) && localPrompts.has(msg.id)) {
            localPrompts.delete(msg.id);
          }
          if (msg.agyhost_event === "prompt_done" && [...localPrompts.values()].includes(msg.sessionId)) {
            continue;
          }
        }
        out.push(line);
      }
      if (!out.length) {
        if (typeof encoding === "function") encoding();
        else if (typeof cb === "function") cb();
        return true;
      }
      return origWrite(out.join("\n") + "\n", encoding, cb);
    };

    const ret = origEmit.call(this, event, ...args);
    conn.prependListener("data", (buf) => {
      inBuf += typeof buf === "string" ? buf : buf.toString("utf8");
      for (;;) {
        const idx = inBuf.indexOf("\n");
        if (idx < 0) break;
        const line = inBuf.slice(0, idx);
        inBuf = inBuf.slice(idx + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.method === "session/prompt" && "id" in msg && msg.params?.sessionId) {
          localPrompts.set(msg.id, msg.params.sessionId);
        }
      }
    });
    return ret;
  }
  return origEmit.call(this, event, ...args);
};

const hostPath = process.env.LEGACY_AGYHOST || resolve(new URL("../../dist/agyhost.mjs", import.meta.url).pathname);
await import(pathToFileURL(hostPath).href);
