import { localRequest } from "./local-request";

// Runs inside the opaque-origin standalone iframe. Each read uses fresh data.
export const stateBoot = `
function access(key, json) {
  return new Promise(function(resolve, reject) {
    var channel = new MessageChannel();
    var timer = setTimeout(function() {
      channel.port1.close();
      reject(new Error("Artifact state timed out"));
    }, 18000);
    channel.port1.onmessage = function(event) {
      clearTimeout(timer);
      channel.port1.close();
      if (!event.data) return reject(new Error("Artifact state request failed"));
      resolve(JSON.parse(event.data.json));
    };
    parent.postMessage({type:"artifact-state", key:key, json:json}, "*", [channel.port2]);
  });
}
window.artifactState = {
  get: function(key) { return access(key); },
  set: async function(key, value) {
    var json = JSON.stringify(value);
    if (json === undefined) throw new Error("Expected JSON");
    return access(key, json);
  }
};`;

// Bind scope to the host's payload. Never use an iframe-supplied path or
// reply to a WindowProxy that could have navigated during the request.
export function bindArtifactState(frame: HTMLIFrameElement, session: string, path: string) {
  const receive = async (event: MessageEvent) => {
    if (!frame.contentWindow || event.source !== frame.contentWindow || event.data?.type !== "artifact-state") return;
    const port = event.ports[0];
    if (!port) return;
    const { key, json } = event.data;
    try {
      if (typeof key !== "string" || key.length > 64 ||
          (json !== undefined && (typeof json !== "string" || json.length > 16384))) throw new Error();
      port.postMessage(await localRequest("artifact-state", { session, path, key, json }));
    } catch {
      port.postMessage(null);
    } finally {
      port.close();
    }
  };
  window.addEventListener("message", receive);
  return () => window.removeEventListener("message", receive);
}
