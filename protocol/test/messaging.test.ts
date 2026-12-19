import { describe, expect, it } from "vitest";
import { AttachedOutputsInput, Card, CardDesign, cardFitsBudget, normalizeSuggestedReplies, issueText } from "../src";
import { ATTACHMENTS, CARDS, DESIGNS } from "./corpus";

const verdict = (schema: { safeParse(v: unknown): { success: true; data: unknown } | { success: false; error: any } }, raw: unknown) => {
  const r = schema.safeParse(raw);
  return r.success ? { ok: r.data } : { error: issueText(r.error) };
};

describe("cards", () => {
  it("accepts a full card and keeps unknown block fields", () => {
    const r = Card.parse({ blocks: [{ type: "header", text: "Keep", extra: { nested: true } }], source: " board ", other: 1 });
    expect(r).toEqual({ blocks: [{ type: "header", text: "Keep", extra: { nested: true } }], source: "board" });
  });

  it("words each refusal", () => {
    expect(verdict(Card, { blocks: [{ type: "bogus" }] })).toEqual({ error: 'unsupported card block type "bogus"' });
    expect(verdict(Card, { blocks: [null] })).toEqual({ error: "each card block must be an object" });
    expect(verdict(Card, { blocks: [{ type: "header", text: "" }] })).toEqual({ error: "card header.text must be 1..80 characters" });
    expect(verdict(Card, { blocks: [{ type: "header" }] })).toEqual({ error: "card header.text must be 1..80 characters" });
    expect(verdict(Card, { blocks: [] })).toEqual({ error: "card.blocks must be a non-empty array" });
    expect(verdict(Card, [])).toEqual({ error: "card must be an object" });
    expect(verdict(Card, { blocks: [{ type: "table", headers: ["a"], rows: [["1", "2"]] }] })).toEqual({ error: "card table row must be an array matching headers" });
    expect(verdict(Card, { blocks: [{ type: "actions", elements: [{ id: "a", label: "x", style: "loud" }] }] }))
      .toEqual({ error: 'card button.style must be default, primary or danger (got "loud")' });
  });

  it("every corpus card gets a verdict with a worded refusal", () => {
    for (const raw of CARDS) {
      if (raw === undefined || raw === null) continue;
      const v = verdict(Card, raw);
      if ("error" in v) expect(v.error, JSON.stringify(raw)).not.toMatch(/^Invalid/);
    }
  });

  it("budgets card and design together", () => {
    const blocks = Array.from({ length: 8 }, () => ({ type: "section" as const, text: "a".repeat(4800) }));
    expect(cardFitsBudget({ blocks }, undefined)).toBe(false);
    expect(cardFitsBudget({ blocks: [{ type: "divider" }] }, { theme: "warm" })).toBe(true);
  });
});

describe("designs, attachments and chips", () => {
  it("normalizes designs", () => {
    expect(CardDesign.parse({ theme: " warm ", accent: null })).toEqual({ theme: "warm" });
    expect(verdict(CardDesign, { unknownKey: "x" })).toEqual({ error: "card_design does not accept unknownKey" });
    expect(verdict(CardDesign, [])).toEqual({ error: "card_design must be an object" });
  });

  it("normalizes attachments", () => {
    expect(AttachedOutputsInput.parse(undefined)).toEqual([]);
    expect(AttachedOutputsInput.parse([{ kind: " link ", ref: " https://example.com ", title: " T " }])).toEqual([{ kind: "link", ref: "https://example.com", title: "T" }]);
    expect(verdict(AttachedOutputsInput, "x")).toEqual({ error: "attached_outputs must be an array" });
    expect(verdict(AttachedOutputsInput, ATTACHMENTS[ATTACHMENTS.length - 1])).toEqual({ error: "attached_outputs allows at most 6 items" });
    expect(verdict(AttachedOutputsInput, [{ kind: "file", ref: "relative" }])).toEqual({ error: "attached_outputs file ref must be an absolute path or ~/ path" });
  });

  it("filters reply chips", () => {
    expect(normalizeSuggestedReplies(["好", "好", "bad\nline", "x".repeat(25), "a", "b", "c"])).toEqual(["好", "a", "b"]);
    expect(normalizeSuggestedReplies("nope")).toEqual([]);
  });
  void DESIGNS;
});
