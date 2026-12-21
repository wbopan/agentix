// @ts-ignore: node:sqlite has no types here; the test only needs a real SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { AUTO_COLORS, BADGE_COLORS, GLYPHS, autoColor, autoGlyph, rankGlyphs } from "../src/badges";
import { Board } from "../src/board";

function setup() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: any[]) {
      if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
      const statement = db.prepare(query);
      const rows = /^\s*(SELECT|INSERT[^;]*RETURNING)/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  };
  const sent: Record<string, unknown>[] = [];
  let clock = 1_800_000_000_000;
  const board = new Board(sql, {
    connected: () => true,
    send: (_m, message: Record<string, unknown>) => {
      if (message.type !== "names") sent.push(message);
      return true;
    },
    repos: () => ["demo"],
    homeAgent: () => "everything",
  }, () => (clock += 1000));
  board.hello("mac", {
    type: "hello",
    home: "/home/ada",
    engines: { codex: { models: ["gpt-5"], default: "gpt-5" } },
  });
  const call = (agent: string, tool: string, args: Record<string, unknown> = {}) =>
    board.call(board.agent(agent)!, tool, args);
  return { board, sent, call };
}

describe("badge glyphs and rules", () => {
  it("provides 93 glyphs and maps domain subjects ahead of generic verbs", () => {
    expect(GLYPHS).toHaveLength(93);
    expect(AUTO_COLORS).toHaveLength(9);

    expect(autoGlyph("gpu-serve", "8-GPU Serving Guard", "Keep vLLM 8x H100 serving healthy")).toBe("chip");
    expect(autoGlyph("group-slides", "Lab Meeting Slides", "Build keynote deck for lab meeting")).toBe("slides");
    expect(autoGlyph("iclr-2027", "ICLR 2027", "Track conference acceptance and poster prep")).toBe("award");
    expect(autoGlyph("us-visa", "Visa Prep", "Check passport and visa appointment")).toBe("passport");
    expect(autoGlyph("cf-bill-audit", "Cloudflare Billing Audit", "Inspect invoice and billing cost spike")).toBe("receipt");
    expect(autoGlyph("mac-appkit-fix", "Native Mac Fixes", "Fix macOS AppKit header click bug")).toBe("laptop");
    expect(autoGlyph("hot-swap", "Serving Hot Swap", "Implement fast hot-swap circuit breaker")).toBe("bolt");
    expect(autoGlyph("container-migrate", "Container Migration", "Migrate service off cloud containers")).toBe("sync");
    expect(autoGlyph("cot-scout", "Strategy Scout", "Explore new reasoning strategy ideas")).toBe("lightbulb");
    expect(autoGlyph("pr42-review", "PR #42 Blind Review", "Independent blind review of PR #42")).toBe("scale");
    expect(autoGlyph("inbox", "Inbox", "Triage incoming signals and notifications")).toBe("inbox");
    expect(autoGlyph("agents-md", "AGENTS.md Spec", "Refine prompt guidelines and spec")).toBe("scroll");
    expect(autoGlyph("swarm-lead", "Agentix", "Coordinate multi-agent swarm harness")).toBe("swarm");
    // Mixed CJK+ASCII tokens match identically across JS and ICU/Swift ASCII lookaround boundaries.
    expect(autoGlyph("task-a", "GPU测试", "")).toBe("chip");
    expect(autoGlyph("task-b", "做PPT", "")).toBe("slides");
    // Substring traps must not fire on unrelated English words.
    expect(autoGlyph("task-c", "Coffee meetup", "")).toBe("coffee");
    expect(autoGlyph("task-d", "Machine offline", "")).not.toBe("laptop");
    expect(autoGlyph("task-e", "Answer question", "")).not.toBe("code");
  });

  it("caps repeated keywords per field so one repeated token does not drown out the subject", () => {
    const ranked = rankGlyphs("mac-fix", "Mac desktop fix", "fix fix fix fix fix macOS AppKit crash");
    expect(["laptop", "flame"]).toContain(ranked[0].glyph);
    expect(ranked[0].glyph).not.toBe("bug");
  });
});

describe("board look selection, sibling dedup, and spawn options", () => {
  it("accepts optional shape and color on spawn and validates bad inputs including prototype keys", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;

    expect(t.call(lead, "spawn", {
      id: "bad-shape", name: "Bad", channel: "c1", brief_title: "B", brief: "go", repo: "none", shape: "nope",
    }).isError).toBe(true);
    expect(t.call(lead, "spawn", {
      id: "bad-color", name: "Bad", channel: "c1", brief_title: "B", brief: "go", repo: "none", color: "beige",
    }).isError).toBe(true);
    for (const protoKey of ["constructor", "toString", "__proto__"]) {
      expect(t.call(lead, "spawn", {
        id: `bad-${protoKey.toLowerCase().replace(/[^a-z]/g, "")}`, name: "Bad", channel: "c1",
        brief_title: "B", brief: "go", repo: "none", color: protoKey,
      }).isError).toBe(true);
      expect(t.call(lead, "update", { color: protoKey }).isError).toBe(true);
    }

    expect(t.call(lead, "spawn", {
      id: "custom-a", name: "Custom A", channel: "c1", brief_title: "Fix bugs", brief: "go", repo: "none",
      shape: "award", color: "violet",
    }).isError).toBe(false);

    const look = JSON.parse(String(t.board.agent("custom-a")!.look));
    expect(look.shape).toBe("award");
    expect(look.color).toBe(BADGE_COLORS.violet);
    expect(look.manualShape).toBe(true);
    expect(look.manualColor).toBe(true);

    // Renaming or updating brief_title must NOT overwrite a manually chosen shape.
    t.board.receive("mac", { type: "session", agent: "custom-a", session_id: "S-CUSTOM" });
    t.call(lead, "update", { agent: "custom-a", name: "Billing Audit", brief_title: "Check invoices" });
    expect(JSON.parse(String(t.board.agent("custom-a")!.look)).shape).toBe("award");
  });

  it("re-evaluates automatic glyph on rename or brief_title change without touching manual picks", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "spawn", {
      id: "misc-worker", name: "Helper", channel: "c2", brief_title: "General task", brief: "Do work", repo: "none",
    });
    t.board.receive("mac", { type: "session", agent: "misc-worker", session_id: "S-MISC" });
    expect(JSON.parse(String(t.board.agent("misc-worker")!.look)).shape).toBe("asterisk");

    t.call(lead, "update", { agent: "misc-worker", name: "Slides Deck", brief_title: "Build keynote slides" });
    expect(JSON.parse(String(t.board.agent("misc-worker")!.look)).shape).toBe("slides");
    expect(t.sent.filter((m) => m.type === "organize" && m.session === "S-MISC" && m.shape === "slides")).toHaveLength(1);

    // Renaming from the app also updates an automatic glyph.
    t.board.restyleConversation("S-MISC", { title: "Visa Passport Check" });
    expect(JSON.parse(String(t.board.agent("misc-worker")!.look)).shape).toBe("passport");

    // Once picked manually in the app, subsequent renames keep the manual glyph.
    t.board.restyleConversation("S-MISC", { shape: "rocket" });
    t.board.restyleConversation("S-MISC", { title: "GPU Cluster" });
    expect(JSON.parse(String(t.board.agent("misc-worker")!.look)).shape).toBe("rocket");
  });

  it("avoids color collisions across pinned siblings and keeps each group distinct", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "update", { pin: "toplevel" });

    // Spawn 9 pinned children under lead: all 9 should receive distinct palette colors.
    const colors = new Set<string>();
    for (let i = 1; i <= 9; i++) {
      const id = `child-${i}`;
      expect(t.call(lead, "spawn", {
        id, name: `Child ${i}`, channel: `ch-${i}`, brief_title: "Work", brief: "Go", repo: "none", pin: lead,
      }).isError).toBe(false);
      const look = JSON.parse(String(t.board.agent(id)!.look));
      expect(AUTO_COLORS).toContain(look.color);
      colors.add(look.color);
    }
    expect(colors.size).toBe(9);
  });

  it("avoids duplicate glyphs in a pinned group when a strong runner-up is free", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "update", { pin: "toplevel" });

    // Both match meetup/chat (coffee & chat); the second should automatically pick the runner-up glyph.
    t.call(lead, "spawn", {
      id: "friend-a", name: "Alice", channel: "fa", brief_title: "Coffee chat follow-up", brief: "Chat", repo: "none", pin: lead,
    });
    t.call(lead, "spawn", {
      id: "friend-b", name: "Bob", channel: "fb", brief_title: "Coffee chat follow-up", brief: "Chat", repo: "none", pin: lead,
    });

    const lookA = JSON.parse(String(t.board.agent("friend-a")!.look));
    const lookB = JSON.parse(String(t.board.agent("friend-b")!.look));
    expect(lookA.shape).toBe("coffee");
    expect(lookB.shape).toBe("chat");
    expect(lookA.color).not.toBe(lookB.color);
  });

  it("preserves manual colors when repinning and recomputes sibling color on Automatic reset", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "update", { pin: "toplevel" });

    // First sibling takes rose.
    t.call(lead, "spawn", {
      id: "sib-1", name: "One", channel: "s1", brief_title: "Task", brief: "Go", repo: "none", pin: lead, color: "rose",
    });
    // Second sibling explicitly picks rose too: manual color must be preserved.
    t.call(lead, "spawn", {
      id: "sib-2", name: "Two", channel: "s2", brief_title: "Task", brief: "Go", repo: "none", pin: lead, color: "rose",
    });
    t.board.receive("mac", { type: "session", agent: "sib-2", session_id: "S-SIB2" });
    expect(JSON.parse(String(t.board.agent("sib-2")!.look)).color).toBe(BADGE_COLORS.rose);

    // Clicking Automatic in the app resets sib-2 to a non-colliding sibling color (not rose) and notifies the runner.
    t.board.restyleConversation("S-SIB2", { shape: null, color: null });
    const resetLook = JSON.parse(String(t.board.agent("sib-2")!.look));
    expect(resetLook.color).not.toBe(BADGE_COLORS.rose);
    expect(AUTO_COLORS).toContain(resetLook.color);
    const org = t.sent.filter((m) => m.type === "organize" && m.session === "S-SIB2").pop();
    expect(org?.color).toBe(resetLook.color);

    // Unpinned agent keeps deterministic autoColor without storing a color on Automatic reset.
    expect(autoColor("sib-2")).toBeTruthy();
  });

  it("preserves legacy pre-flag shapes (alone or with color) across rename and repinning until explicitly reset", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "update", { pin: "toplevel" });

    // Host already has a child wearing `rocket`.
    t.call(lead, "spawn", {
      id: "existing-rocket", name: "Launcher", channel: "er", brief_title: "Launch", brief: "go", repo: "none",
      pin: lead, shape: "rocket",
    });

    // Legacy row 1: `{ shape, color }` without manual flags.
    t.call(lead, "spawn", { id: "legacy-both", name: "Old", channel: "l1", brief_title: "Work", brief: "go", repo: "none" });
    t.board.receive("mac", { type: "session", agent: "legacy-both", session_id: "S-L1" });
    t.board.sql.exec("UPDATE agents SET look = ? WHERE name = ?", JSON.stringify({ shape: "rocket", color: "#9A3550" }), "legacy-both");

    // Legacy row 2: `{ shape }` alone without manual flags.
    t.call(lead, "spawn", { id: "legacy-shape", name: "Old2", channel: "l2", brief_title: "Work", brief: "go", repo: "none" });
    t.board.receive("mac", { type: "session", agent: "legacy-shape", session_id: "S-L2" });
    t.board.sql.exec("UPDATE agents SET look = ? WHERE name = ?", JSON.stringify({ shape: "rocket" }), "legacy-shape");

    // Renaming either legacy agent must preserve `rocket`.
    t.call(lead, "update", { agent: "legacy-both", name: "Visa Passport" });
    t.board.restyleConversation("S-L2", { title: "Visa Passport" });
    expect(JSON.parse(String(t.board.agent("legacy-both")!.look)).shape).toBe("rocket");
    expect(JSON.parse(String(t.board.agent("legacy-shape")!.look)).shape).toBe("rocket");

    // Pinning either legacy agent into a group that already has `rocket` must preserve `rocket`.
    t.call(lead, "update", { agent: "legacy-both", pin: lead });
    t.call(lead, "update", { agent: "legacy-shape", pin: lead });
    expect(JSON.parse(String(t.board.agent("legacy-both")!.look)).shape).toBe("rocket");
    expect(JSON.parse(String(t.board.agent("legacy-both")!.look)).color).toBe("#9A3550");
    expect(JSON.parse(String(t.board.agent("legacy-shape")!.look)).shape).toBe("rocket");

    // Once explicitly reset to Automatic, subsequent renames auto-refresh again.
    t.board.restyleConversation("S-L2", { shape: null });
    expect(JSON.parse(String(t.board.agent("legacy-shape")!.look)).shape).toBe("passport");
    t.board.restyleConversation("S-L2", { title: "Keynote Slides" });
    expect(JSON.parse(String(t.board.agent("legacy-shape")!.look)).shape).toBe("slides");
  });

  it("clears auto sibling color on unpin while preserving manually picked colors", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "update", { pin: "toplevel" });

    // Occupy `target-auto`'s default hash color in `lead`'s group so pinning forces a sibling color.
    const defaultInk = autoColor("target-auto");
    t.call(lead, "spawn", {
      id: "blocker", name: "Blocker", channel: "blk", brief_title: "Task", brief: "go", repo: "none",
      pin: lead, color: defaultInk,
    });
    t.call(lead, "spawn", {
      id: "target-auto", name: "Auto", channel: "ta", brief_title: "Task", brief: "go", repo: "none", pin: lead,
    });
    t.board.receive("mac", { type: "session", agent: "target-auto", session_id: "S-TA" });

    const pinnedLook = JSON.parse(String(t.board.agent("target-auto")!.look));
    expect(pinnedLook.color).not.toBe(defaultInk);
    expect(pinnedLook.manualColor).toBe(false);

    // Unpinning clears the auto color and notifies the runner.
    t.call(lead, "update", { agent: "target-auto", pin: "none" });
    const unpinnedLook = JSON.parse(String(t.board.agent("target-auto")!.look));
    expect(unpinnedLook.color).toBeUndefined();
    const clearMsg = t.sent.filter((m) => m.type === "organize" && m.session === "S-TA").pop();
    expect(clearMsg).toEqual({ type: "organize", session: "S-TA", color: "" });

    // A manually chosen color stays intact when unpinned.
    t.call(lead, "spawn", {
      id: "target-manual", name: "Manual", channel: "tm", brief_title: "Task", brief: "go", repo: "none",
      pin: lead, color: "rose",
    });
    t.board.receive("mac", { type: "session", agent: "target-manual", session_id: "S-TM" });
    t.call(lead, "update", { agent: "target-manual", pin: "none" });
    expect(JSON.parse(String(t.board.agent("target-manual")!.look)).color).toBe(BADGE_COLORS.rose);
  });

  it("computes automatic glyph from the new title when title and Automatic reset arrive together", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "spawn", {
      id: "combo-a", name: "Old", channel: "ca", brief_title: "General", brief: "go", repo: "none", shape: "rocket",
    });
    t.board.receive("mac", { type: "session", agent: "combo-a", session_id: "S-CA" });

    const resolved = t.board.restyleConversation("S-CA", { title: "Visa Passport", shape: null, color: null });
    expect(resolved).toEqual({ title: "Visa Passport", shape: "passport", color: null });
    expect(JSON.parse(String(t.board.agent("combo-a")!.look)).shape).toBe("passport");
  });

  it("batches sibling collision resolution when promoting multiple children to toplevel", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "update", { pin: "toplevel" });

    for (let i = 1; i <= 10; i++) {
      t.call(lead, "spawn", {
        id: `kid-${i}`, name: `Kid ${i}`, channel: `k-${i}`, brief_title: "Work", brief: "go", repo: "none", pin: lead,
      });
    }
    // Unpinning lead promotes all 10 kids to toplevel; all 9 auto palette colors should be distributed cleanly.
    t.call(lead, "update", { pin: "none" });
    const topColors = new Set<string>();
    for (let i = 1; i <= 10; i++) {
      const look = JSON.parse(String(t.board.agent(`kid-${i}`)!.look));
      expect(AUTO_COLORS).toContain(look.color);
      topColors.add(look.color);
    }
    expect(topColors.size).toBe(9);
  });

  it("pre-seeds manual fields during batch promotion so earlier auto siblings never collide with later manual picks", () => {
    const t = setup();
    const lead = t.board.adopt("mac", { cwd: "~", engine: "codex", model: "gpt-5", session_id: "S-LEAD" }).name as string;
    t.call(lead, "update", { pin: "toplevel" });

    // Top-level already occupies coffee + rose.
    t.call(lead, "spawn", {
      id: "top-coffee", name: "Top", channel: "tc", brief_title: "Work", brief: "go", repo: "none",
      pin: "toplevel", shape: "coffee", color: "rose",
    });

    // Another host has an auto child ordered BEFORE a manual child (chat + peach) and a half-manual child (amber).
    t.call(lead, "spawn", {
      id: "host-a", name: "Host", channel: "ha", brief_title: "Host", brief: "go", repo: "none", pin: "toplevel",
    });
    t.call(lead, "spawn", {
      id: "kid-2", name: "X", channel: "k2", brief_title: "Coffee chat", brief: "go", repo: "none", pin: "host-a",
    });
    // Force kid-2's auto color to rose (colliding with top-coffee) so promotion must pick a fresh sibling color.
    t.board.sql.exec(
      "UPDATE agents SET look = ? WHERE name = ?",
      JSON.stringify({ shape: "coffee", color: BADGE_COLORS.rose, manualShape: false, manualColor: false }),
      "kid-2",
    );
    t.call(lead, "spawn", {
      id: "manual-kid", name: "Manual", channel: "mk", brief_title: "Work", brief: "go", repo: "none",
      pin: "host-a", shape: "chat", color: "peach",
    });
    t.call(lead, "spawn", {
      id: "half-manual", name: "Half", channel: "hm", brief_title: "Work", brief: "go", repo: "none",
      pin: "host-a", color: "amber",
    });

    // Unpinning host-a promotes kid-2, manual-kid, and half-manual to toplevel together.
    t.call(lead, "update", { agent: "host-a", pin: "none" });
    const kid2 = JSON.parse(String(t.board.agent("kid-2")!.look));
    const manual = JSON.parse(String(t.board.agent("manual-kid")!.look));
    const half = JSON.parse(String(t.board.agent("half-manual")!.look));
    expect(manual.shape).toBe("chat");
    expect(manual.color).toBe(BADGE_COLORS.peach);
    expect(half.color).toBe(BADGE_COLORS.amber);
    expect(kid2.color).not.toBe(BADGE_COLORS.rose);
    expect(kid2.color).not.toBe(BADGE_COLORS.peach);
    expect(kid2.color).not.toBe(BADGE_COLORS.amber);
    expect(kid2.shape).not.toBe("chat");
  });
});
