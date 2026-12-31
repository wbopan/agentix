// Custom-scheme WebKit requests may lose their POST body. Only the trusted
// top-level page can use these two fixed routes through the native host.
export async function localRequest<T>(route: "drafts" | "artifact-state", input: unknown): Promise<T> {
  const payload = JSON.stringify(input);
  if (location.protocol !== "swarm:") {
    const response = await fetch("/v1/" + route, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: payload,
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("Request rejected");
    return response.json();
  }
  const result = await new Promise<string>((resolve, reject) => {
    const requestId = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    const finish = (data?: string) => {
      clearTimeout(timer);
      window.removeEventListener("localResult", receive);
      if (data) resolve(data);
      else reject(new Error("Request failed"));
    };
    const receive = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.requestId === requestId) finish(detail.data);
    };
    const timer = setTimeout(finish, 15000);
    window.addEventListener("localResult", receive);
    window.webkit?.messageHandlers?.swarm?.postMessage({ action: "localRequest", requestId, route, payload });
  });
  return JSON.parse(result);
}
