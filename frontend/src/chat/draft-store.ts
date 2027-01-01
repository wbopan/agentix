// Native hosts can serve several accounts at one custom-scheme origin.
// Until the host identifies its storage scope, keep edits in this page only.
const fallback = new Map<string, unknown>();
const lifetime = 30 * 86400000;
export function draftStore<T>(scope: string, session: string, kind: "composer" | "draft" | "decision", id = "") {
  const key = "chat-edit:" + JSON.stringify([scope, session, kind, id]);
  // Card edits can be sent verbatim. Never fill another browser tab's
  // answer or outbound draft from a shared copy, even after a quota error.
  const web = /^https?:$/.test(location.protocol);
  const stores: ("sessionStorage" | "localStorage")[] = !web ? (scope ? ["localStorage"] : []) :
    kind === "composer" ? ["sessionStorage", "localStorage"] : ["sessionStorage"];
  return {
    read(): T | undefined {
      if (fallback.has(key)) return fallback.get(key) as T | undefined;
      for (const name of stores) {
        try {
          const storage = window[name];
          const raw = storage.getItem(key);
          if (!raw) continue;
          const record = JSON.parse(raw);
          if (record.expires > Date.now()) return record.value;
          storage.removeItem(key);
        } catch { /* Storage can be blocked or contain an invalid entry. */ }
      }
    },
    write(value?: T) {
      const record = JSON.stringify({ value, expires: Date.now() + lifetime });
      let saved = false;
      for (const name of stores) {
        try {
          // An empty composer masks a later write from another tab on reload.
          if (value === undefined && !(kind === "composer" && name === "sessionStorage")) window[name].removeItem(key);
          else window[name].setItem(key, record);
          saved = true;
        } catch {
          try { window[name].removeItem(key); } catch { /* Do not restore an older copy. */ }
        }
      }
      if (saved || value === undefined) fallback.delete(key);
      else fallback.set(key, value);
    },
  };
}
