// Antigravity's conversation files.
//
// Every conversation is a SQLite file, <data dir>/conversations/<id>.db, whose `steps` table holds one protobuf
// message per step. The schema is not published; the field numbers used across the runner were read off real
// conversations (agy 1.5, Antigravity 2.33) and are the same in both apps.

export type PbValue = number | Uint8Array;
export type PbField = [number, PbValue];

const UTF8 = new TextDecoder("utf-8");
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

class Truncated extends Error {}

/** Decode one protobuf message into [field, value] pairs; a value is a number (varint) or bytes. Varints above
 *  2^53 lose precision; the runner only reads small ones (kinds, statuses, seconds, nanos). */
export function pb(data: Uint8Array): PbField[] {
  const out: PbField[] = [];
  const n = data.length;
  let i = 0;
  const varint = (): number => {
    let v = 0;
    let mul = 1;
    for (;;) {
      if (i >= n) throw new Truncated("truncated");
      const c = data[i++]!;
      v += (c & 0x7f) * mul;
      if (c < 0x80) return v;
      mul *= 128;
    }
  };
  while (i < n) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    let v: PbValue;
    if (wire === 2) {
      const size = varint();
      if (i + size > n) throw new Truncated("truncated");
      v = data.subarray(i, i + size);
      i += size;
    } else if (wire === 0) {
      v = varint();
    } else if (wire === 1 || wire === 5) {
      const w = wire === 1 ? 8 : 4;
      v = data.subarray(i, Math.min(i + w, n));
      i += w;
    } else {
      throw new Truncated(`wire type ${wire}`);
    }
    out.push([field, v]);
  }
  return out;
}

const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array;

/** Lenient access to a decoded message: missing or malformed parts read as empty. Each message is decoded once;
 *  a field's first value and the message inside it are kept for the next lookup. */
export class Msg {
  readonly fields: PbField[];
  private first: Map<number, PbValue> | null = null;
  private kids: Map<number, Msg> | null = null;

  constructor(data: unknown) {
    let fields: PbField[] = [];
    if (isBytes(data)) {
      try {
        fields = pb(data);
      } catch {
        fields = [];
      }
    }
    this.fields = fields;
  }

  all(n: number): PbValue[] {
    return this.fields.filter(([f]) => f === n).map(([, v]) => v);
  }

  raw(n: number): PbValue | undefined {
    if (!this.first) {
      this.first = new Map();
      for (const [f, v] of this.fields) if (!this.first.has(f)) this.first.set(f, v);
    }
    return this.first.get(n);
  }

  /** Raw bytes of field `n` (empty when absent or a number). */
  bytes(n: number): Uint8Array {
    const v = this.raw(n);
    return isBytes(v) ? v : new Uint8Array();
  }

  msg(...path: number[]): Msg {
    let m: Msg = this;
    for (const n of path) {
      if (!m.kids) m.kids = new Map();
      let sub = m.kids.get(n);
      if (!sub) {
        sub = new Msg(m.raw(n));
        m.kids.set(n, sub);
      }
      m = sub;
    }
    return m;
  }

  msgs(n: number): Msg[] {
    return this.all(n).map((v) => new Msg(v));
  }

  str(...path: number[]): string {
    const v = this.msg(...path.slice(0, -1)).raw(path[path.length - 1]!);
    return isBytes(v) ? UTF8.decode(v) : "";
  }

  int(...path: number[]): number {
    const v = this.msg(...path.slice(0, -1)).raw(path[path.length - 1]!);
    return typeof v === "number" ? v : 0;
  }
}

/** The role agy's parent gave a subagent it invoked ("Backend Perf Engineer"), from the conversation's summary
 *  (field 17.8.2; 17.8.1 is its type, `self` or `research`, which is also `agent_name`). */
export const subagentRole = (raw: unknown): string | null => new Msg(raw).msg(17, 8).str(2) || null;

// Python's str.isprintable(): no control, format, surrogate, private-use, unassigned or separator characters
// other than the plain space. "\n", "\t" and "\r" are allowed on top.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/u;

/** The first readable string inside a message whose shape is not known. */
export function firstText(data: Uint8Array | null | undefined, depth = 0): string {
  let fields: PbField[] = [];
  if (data && data.length && depth < 5) {
    try {
      fields = pb(data);
    } catch {
      fields = [];
    }
  }
  if (fields.length && fields.every(([f]) => f > 0 && f < 1000)) {
    for (const [, v] of fields) {
      if (isBytes(v) && v.length) {
        const t = firstText(v, depth + 1);
        if (t) return t;
      }
    }
    return "";
  }
  if (!data) return "";
  let text: string;
  try {
    text = UTF8_STRICT.decode(data);
  } catch {
    return "";
  }
  return UNPRINTABLE.test(text.replace(/[\n\t\r]/g, "")) ? "" : text;
}
