import { expect, it } from "vitest";
import { Card, CardDesign, CloseDecision, LiveRequestDecision, PostWidget, RequestDecision, SendMessage, UI_CARD_TAG_ATTRS } from "../src";

const options = [{ label: "Draft" }, { label: "Publish", id: "publish", consequence: "Visible immediately" }];
const decision = { question: "Next step?", options, recommended: 0, reason: "Review first." };

it("checks indices and generated ids, even when the caller supplies some ids", () => {
  expect(RequestDecision.parse(decision).card_design).toEqual({
    layout: "decision", pick_button_id: "opt_1",
    options: [{ id: "opt_1", label: "Draft" }, { id: "publish", label: "Publish", line: "Visible immediately" }],
  });
  for (const patch of [{ recommended: 2 }, { options: [options[0]] }, { options: [options[0], { id: "opt_1", label: "Other" }] },
    { reason: " " }, { question: "日".repeat(101) }, { last_message: "true" }]) {
    expect(RequestDecision.safeParse({ ...decision, ...patch }).success).toBe(false);
  }
});

it("normalizes design options and checks their references and presentation", () => {
  const design = { layout: "decision", answers: "buttons", options: [{ label: "A", button_id: "a" }, { label: "B" }] };
  expect(CardDesign.parse(design).options).toEqual([{ label: "A", id: "a" }, { label: "B", id: "opt_2" }]);
  for (const patch of [{ options: [{ label: "A" }] }, { pick_button_id: "missing" }, { answers: "invalid" },
    { date: "2026-02-31" }, { options: [{ id: "dismiss", label: "X" }, { label: "B" }] }]) {
    expect(CardDesign.safeParse({ ...design, ...patch }).success).toBe(false);
  }
});

const valid = (widget_code: string, type = "ui-card") => PostWidget.safeParse({ text: "Details", widget: { type, widget_code } }).success;
it("accepts supported elements with inert attributes and bounds both widget formats", () => {
  for (const t of Object.keys(UI_CARD_TAG_ATTRS).slice(1)) expect(valid(`<ui-card><${t}>1</${t}></ui-card>`)).toBe(true);
  expect(valid('<ui-card><ui-topline value="32"/><ui-button action="prompt:More">More</ui-button></ui-card>')).toBe(true);
  expect(valid('<ui-card><ui-route fromSub="X"/><ui-chart markLabel="Today"/><ui-versus awayTone="blue"/></ui-card>')).toBe(true);
  expect(valid("<svg></svg>", "visualize")).toBe(true);
  expect(valid("日".repeat(22000), "visualize")).toBe(false);
  expect(valid(" ", "visualize")).toBe(false);
});

it.each(["<script>alert(1)</script>", "<ui-item onclick='x'></ui-item>", "<ui-item style='color:red'></ui-item>",
  "<ui-card></ui-card>", "<ui-item></ui-day>", "<ui-item title='x' title='y'></ui-item>", "<ui-button action='javascript:x'/>", "<ui-item",
  "<ui-route fromsub='a' fromSub='b'/>", "<ui-button action='copy:https://example.com'/>",
  "<ui-button action='prompt:&#104;ttps://example.com'/>", "<ui-button action='press:javascript:x'/>",
  "<ui-item href='javascript:x'></ui-item>", "<!-- -->", "</ui-card><ui-card>", "<ui-item label='><img>'></ui-item>"])(
  "rejects malformed or active markup %s", body => expect(valid("<ui-card>" + body + "</ui-card>")).toBe(false));

it.each([
  "press:javascript&colon;alert(1)", "copy:https&colon;&sol;&sol;example.com", "prompt:data&colon;text/html,1",
  "press:java\tscript:alert(1)", "press:java\nscript:alert(1)", "copy:ht\ttps:/\t/example.com",
  "copy:javascript\t:alert(1)", "copy:x_javascript:alert(1)", "copy:blob:value", "copy:about:blank",
  "copy:swarm:open", "copy:sms:+123456", "copy:\\\\example.com", "prompt:h\u200bttps:example.com",
  "prompt: Open custom: link", "copy:javascript: alert(1)", "prompt:" + "x".repeat(1001), "press:two words", "press:$group", "press:" + "a".repeat(41),
])("rejects non-local actions %j", action => {
  expect(valid(`<ui-card><ui-button action="${action}">Go</ui-button></ui-card>`)).toBe(false);
});

it.each(["press: pick_1", "copy: 4417#", "prompt: Choose a time ($slot)", "prompt: Review R&D",
  "prompt: News: item", "copy: metadata: abc", "copy: Profile: local"])(
  "accepts local actions %j", action => {
    expect(valid(`<ui-card><ui-button action="${action}">Go</ui-button></ui-card>`)).toBe(true);
  });

it("preserves historical notes but rejects pro and con on new decisions", () => {
  const notes = { pro: "Fast", con: "Cost", warn: "月".repeat(100), line: "A".repeat(300) };
  const stored = { layout: "decision", options: [{ label: "A", ...notes }, { label: "B" }] };
  expect(CardDesign.parse(stored).options?.[0]).toMatchObject(notes);
  for (const key of ["pro", "con"]) {
    const input = { ...decision, options: [{ ...options[0], [key]: "Fast" }, options[1]] };
    expect(RequestDecision.safeParse(input).success).toBe(false);
  }
});

it("accepts rich decision details on the live surface", () => {
  const notes = { warn: "Final" };
  const details = { see_more: "**More**", allow_custom_reply: true, revises_message_id: "msg_1" };
  const input = { ...decision, ...details, options: [{ ...options[0], ...notes }, options[1]], last_message: true };
  const result = RequestDecision.parse(input);
  expect(result).toMatchObject({ ...details, last_message: true });
  expect(CardDesign.parse(result.card_design).options?.[0]).toMatchObject(notes);
  expect(LiveRequestDecision.parse(input)).toEqual(result);
  expect(LiveRequestDecision.parse({ ...decision, last_message: true }).last_message).toBe(true);
  expect(SendMessage.parse({ text: "Choose", decision_ids: ["msg_1"] }).decision_ids).toEqual(["msg_1"]);
  expect(CloseDecision.safeParse({ message_id: "msg_1", withdraw: true, chose: 0 }).success).toBe(false);
});

it("keeps draft text intact and rejects missing, oversized and mixed widget fields", () => {
  const draft = { type: "draft", channel: "Email", recipient: "team@example.com", body: "  Hello\n  " };
  const parse = (patch: object) => PostWidget.safeParse({ text: "Review", widget: { ...draft, ...patch } });
  expect(parse({}).data?.widget).toEqual(draft);
  expect(parse({ subject: "  进度 · مرحبا  " }).data?.widget).toEqual({ ...draft, subject: "进度 · مرحبا" });
  for (const field of ["channel", "recipient", "subject"]) {
    for (const char of "\x00\x1f\x7f\u202a\u202e\u2066\u2069") {
      expect(parse({ [field]: "a" + char + "b" }).success).toBe(false);
    }
  }
  for (const patch of [{ channel: "" }, { recipient: "x\ny" }, { body: " " }, { body: "€".repeat(2731) },
    { widget_code: "<svg/>" }, { type: "visualize", widget_code: "<svg/>" }]) {
    expect(parse(patch).success).toBe(false);
  }
});

it("supports neutral decisions and CJK labels without inventing a recommendation", () => {
  const choice = { label: "日".repeat(40), consequence: "月".repeat(66) + "ab", warn: "月".repeat(26) + "ab" };
  const input = { question: "Which?", options: [choice, options[1]] };
  const neutral = RequestDecision.parse(input);
  expect(neutral.card_design).not.toHaveProperty("pick_button_id");
  expect(neutral.card.blocks).toEqual([{ type: "section", text: "Which?" }]);
  expect(CardDesign.parse(neutral.card_design).options?.[0]).toMatchObject({ line: choice.consequence, warn: choice.warn });
  for (const field of ["consequence", "warn"] as const) {
    const oversized = { ...choice, [field]: choice[field] + "x" };
    expect(RequestDecision.safeParse({ ...input, options: [oversized, options[1]] }).success).toBe(false);
  }
  expect(RequestDecision.safeParse({ ...input, recommended: 0 }).success).toBe(false);
  expect(RequestDecision.safeParse({ ...input, recommended: 0, reason: "日".repeat(100) }).success).toBe(true);
  expect(RequestDecision.safeParse({ ...input, options: [{ label: "日".repeat(41) }, options[1]] }).success).toBe(false);
});

it("round-trips the full decision reason budget through the stored card schema", () => {
  for (const length of [200, 201, 300]) {
    const reason = "A".repeat(length);
    const result = RequestDecision.parse({ ...decision, reason });
    const stored = Card.parse(result.card);
    expect(stored.blocks).toContainEqual(expect.objectContaining({ text: reason }));
    expect(stored.blocks.filter(b => b.type === "section").at(-1)?.text).toEqual(decision.question);
  }
  expect(RequestDecision.safeParse({ ...decision, reason: "A".repeat(301) }).success).toBe(false);
});

it("distinguishes ordinary punctuation from URI actions and explains markup failures", () => {
  for (const value of ["prompt: Re: review", "prompt: Topic: follow up", "copy: key:value", "copy: localhost:8080"]) {
    expect(valid('<ui-card><ui-button action="' + value + '"/></ui-card>')).toBe(true);
  }
  for (const [body, hint] of [["<ui-track now/>", "now"], ["<ui-item style='x'/>", "style"],
    ["<ui-text></ui-event>", "ui-event"], ["<ui-invalid/>", "ui-invalid"], ["<ui-item action='bad'/>", "action"]]) {
    const result = PostWidget.safeParse({ text: "Check", widget: { type: "ui-card", widget_code: "<ui-card>" + body + "</ui-card>" } });
    expect(result.error?.issues[0].message).toContain(hint);
  }
});
