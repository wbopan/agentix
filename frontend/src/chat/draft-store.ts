// Native hosts can serve several accounts at one custom-scheme origin.
// Until the host identifies its storage scope, keep edits in this page only.
const fallback = new Map<string, unknown>();
const lifetime = 30 * 86400000;
export function draftStore<T>(scope: string, session: string, kind: string, id = "") {
  const key = "chat-edit:" + JSON.stringify([scope, session, kind, id]);
  const durable = Boolean(scope) || /^https?:$/.test(location.protocol);
  return {
    read(): T | undefined {
      if (fallback.has(key)) return fallback.get(key) as T | undefined;
      if (!durable) return;
      for (const name of kind === "composer" ? ["sessionStorage", "localStorage"] as const : ["localStorage"] as const) {
        try {
          const storage = window[name];
          const raw = storage.getItem(key);
          if (!raw) continue;
          const record = JSON.parse(raw);
          if (record.expires > Date.now()) return record.value;
          // Another tab may have saved a newer edit in local storage.
          storage.removeItem(key);
        } catch { /* A blocked or invalid entry need not hide the other copy. */ }
      }
    },
    write(value?: T) {
      if (!durable) {
        if (value === undefined) fallback.delete(key);
        else fallback.set(key, value);
        return;
      }
      const record = JSON.stringify({ value, expires: Date.now() + lifetime });
      // Each tab can have a different follow-up. Its own edit takes precedence
      // on reload unless that store failed to save the more recent value.
      if (kind === "composer") {
        try { sessionStorage.setItem(key, record); }
        catch {
          try { sessionStorage.removeItem(key); } catch { /* Tab storage is blocked. */ }
        }
      }
      try {
        if (value === undefined) localStorage.removeItem(key);
        else localStorage.setItem(key, record);
        fallback.delete(key);
      } catch { fallback.set(key, value); }
    },
  };
}
