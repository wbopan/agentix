import { expect, it } from "vitest";
import { bubbleCountNote, splitMessageBubbles } from "../src";

it.each([
  "Intro:\n- one\n- two",
  "# Heading\n1. one\n2. two",
  "Intro:\n- parent\n\n  - child 1\n  - child 2",
  "1. Step one\n\n   Detail for step one.\n\n2. Step two",
  "- item\n\n  First detail\n\n  Second detail",
])("keeps the closing paragraph and indentation of %s", list => {
  const first = `${list}\n\nClosing`;
  const text = `${first}\n\nNext`;
  expect(splitMessageBubbles(first)).toEqual([first]);
  expect(splitMessageBubbles(text)).toEqual([first, "Next"]);
  const note = bubbleCountNote(text, 2);
  expect(note).toBe(" (2 bubbles, lists grouped)");
  expect(splitMessageBubbles(text, false, 2, `Sent msg_1, msg_2${note}.`)).toEqual([first, "Next"]);
});

it.each([
  "Intro:\n```yaml\n- fake\n```",
  "Intro:\n> - quote",
  "- item\n# Heading",
  "- item\n> quote",
  "- item\n| A |\n| - |",
])("does not extend a list through structured content in %s", block => {
  expect(splitMessageBubbles(`${block}\n\nNext`)).toEqual([block, "Next"]);
});

it("preserves historical inline list edit targets at the same cap", () => {
  const text = "Intro:\n- item\n\nClosing\n\nNext";
  expect(splitMessageBubbles(text, false, 2, "Sent msg_1, msg_2 (2 bubbles).")).toEqual([
    "Intro:\n- item", "Closing\n\nNext",
  ]);
});

it("replays divider receipts without shifting old edits at the same cap", () => {
  const text = "First\n\n---\n\nSecond\n\nThird";
  expect(splitMessageBubbles(text, false, 2, "Sent msg_1, msg_2 (2 bubbles).")).toEqual([
    "First", "---\n\nSecond\n\nThird",
  ]);
  for (const limit of [1, 2, 4]) {
    const sent = splitMessageBubbles(text, false, limit);
    const note = bubbleCountNote(text, sent.length);
    expect(splitMessageBubbles(text, false, sent.length, note)).toEqual(sent);
  }
  const nested = "- item\n\n  - child\n\n---";
  expect(splitMessageBubbles(nested, false, 1, bubbleCountNote(nested, 1))).toEqual(["- item\n\n  - child"]);
});
