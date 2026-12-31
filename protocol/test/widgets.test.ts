import { expect, it } from "vitest";
import { CardDesign, CloseDecision, LiveRequestDecision, PostWidget, RequestDecision, SendMessage, UI_CARD_TAG_ATTRS } from "../src";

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

it.each(["press: pick_1", "copy: 4417#", "prompt: Choose a time ($slot)", "prompt: Review R&D"])(
  "accepts local actions %j", action => {
    expect(valid(`<ui-card><ui-button action="${action}">Go</ui-button></ui-card>`)).toBe(true);
  });

it("accepts rich decision details on the live surface", () => {
  const notes = { pro: "Fast", con: "Cost", warn: "Final" };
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
