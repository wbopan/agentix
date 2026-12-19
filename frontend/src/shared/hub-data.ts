// The hub's data as the pages read it.

// The hub writes snake_case; the pages read what the app decodes, camelCase. Structured explicit-message
// payloads (`tool.msg`) are kept verbatim so card/block keys stay canonical.
const camelKey = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
export function camel<T = unknown>(v: unknown): T {
  if (Array.isArray(v)) return v.map(camel) as T;
  if (!v || typeof v !== "object") return v as T;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[camelKey(k)] = k === "msg" ? x : camel(x);
  return out as T;
}

// Markdown as one plain line (titles and previews in lists).
export const plain = (t: unknown) =>
  String(t || "").replace(/```[\s\S]*?```/g, " ").replace(/[`*_#>]+/g, "").replace(/\s+/g, " ").trim();
