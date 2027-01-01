import { expect, test as base, type Page } from "@playwright/test";

const members = [
  { name: "owner", label: "Planner", conversation: "planner", shape: "asterisk", color: "#405060", state: "working" },
  { name: "peer", label: "Reviewer", conversation: "review", shape: "asterisk", color: "#405060", state: "asking" },
];
function tool(msg: Record<string, unknown>) {
  return { id: "tool", ord: 1, ts: 100, kind: "tool", tool: { name: "user_message", status: "done",
    msg: { ids: ["msg_1"], head_id: "msg_1", bubbles: ["Review"], ...msg } } };
}
async function visit(page: Page, items: unknown[], sessionId = "project", draftScope = "account") {
  await page.goto("/index.html?demo=none");
  await page.evaluate(({ sessionId, draftScope, items, members }) => {
    window.SwarmChat!.receive({ type: "init", platform: "mac", lang: "en", draftScope });
    window.SwarmChat!.receive({ type: "setSession", sessionId, state: "idle", items, members });
  }, { sessionId, draftScope, items, members });
  await page.waitForSelector("#root:not(.arriving)");
}

const draft = { owner: "owner", channel: "Email", recipient: "test@example.com", subject: "Schedule", body: "Tomorrow", status: "open" };
const draftItems = [tool({ widget: { type: "draft" } }), {
  ...tool({ ids: ["msg_2"], head_id: "msg_2", bubbles: ["One more thing."] }), id: "reply", ord: 2, ts: 102,
}];
const decision = {
  owner: "owner", message_id: "msg_1", question: "Choose", status: "open", allow_custom_reply: true,
  card: { blocks: [{ type: "section", text: "Choose" }] },
  card_design: { options: [{ id: "a", label: "Ask @peer" }, { id: "b", label: "Wait" }] },
};

base.describe.configure({ mode: "default" });
base.use({ viewport: { width: 560, height: 840 } });
for (const browserName of ["chromium", "webkit"] as const) base.describe(browserName, () => {
  const test = base.extend({ browserName });

  test("suggestions respect blocked composers and only insert on supported hosts", async ({ page }) => {
    const items = [tool({ suggested_replies: ["Review first", "Send this"] })];
    await visit(page, items);
    const chip = page.locator(".qr-chip").first();
    const actions = () => page.evaluate(() => window.__swarmSent.filter(m => ["fillReply", "send"].includes(m.action))
      .map(m => [m.action, m.sessionId, m.text]));
    await expect(chip).toBeEnabled();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", quickRepliesDisabled: true }));
    await expect(chip).toBeDisabled();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", quickRepliesDisabled: false, readOnly: true }));
    await expect(chip).toBeDisabled();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "patch", readOnly: false }));
    await expect(chip).toBeEnabled();
    expect(await actions()).toEqual([]);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "init", platform: "mac", fillReply: true }));
    await chip.click({ modifiers: ["Alt"] });
    expect(await actions()).toEqual([["fillReply", "project", "Review first"]]);
    await page.locator(".qr-chip").last().click();
    expect(await actions()).toEqual([["fillReply", "project", "Review first"], ["send", "project", "Send this"]]);
    await expect(chip).toHaveCount(0);
  });

  test("a custom reply can be deferred, recovered and confirmed without resending after a lost response", async ({ page }) => {
    const items = [tool({ decision_ids: ["msg_1"] })];
    const posts: unknown[] = [];
    let confirmed = false;
    await page.route("**/v1/decisions/msg_1", route => {
      if (route.request().method() === "POST") {
        posts.push(route.request().postDataJSON());
        if (posts.length === 1) return route.abort();
        confirmed = true;
      }
      const response = confirmed ? { ...decision, status: "answered_text", answer_text: "Other", answer_message_id: "owner#4" } : decision;
      return route.fulfill({ json: [response] });
    });
    await visit(page, items);
    const card = page.locator(".live-decision");
    const field = card.getByRole("textbox");
    const owner = card.locator(".decision-meta .member-ref");
    await expect(owner).toHaveText("Planner");
    await owner.hover();
    await expect(owner).toHaveAttribute("title", "@owner\nWorking");
    await expect(card.locator(".icard-radio .member-ref")).toHaveText("Reviewer");
    await expect(card.locator(".icard-radio [role=link]")).toHaveCount(0);
    await card.locator(".icard-radio").first().press("2");
    await expect(card.locator(".icard-radio").last()).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(card.locator(".icard-radio").first()).toBeFocused();
    await field.fill("Other");
    await field.press("Escape");
    await expect(field).not.toBeFocused();
    await card.getByRole("button", { name: "Not now" }).click();
    await expect(field).toHaveCount(0);
    await card.getByRole("button", { name: "Resume" }).click();
    await expect(field).toHaveValue("Other");
    expect(posts).toEqual([]);
    await visit(page, items, "another");
    await expect(field).toHaveValue("");
    await visit(page, items);
    await expect(field).toHaveValue("Other");
    await field.press("Control+Enter");
    await expect(card.getByRole("alert")).toContainText("Could not confirm reply");
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue("Other");
    expect(posts).toEqual([{ text: "Other" }]);
    await field.press("Meta+Enter");
    await expect(card).toContainText("Answered in chat");
    await card.locator("summary").click();
    await expect(card.locator(".decision-receipt")).toContainText("Other");
    expect(posts).toEqual([{ text: "Other" }, { text: "Other" }]);
    expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("chat-edit:")))).toEqual([]);
  });

  test("edited subjects are capability gated, account scoped and included in the exact submission", async ({ page }) => {
    const requests: Record<string, string>[] = [];
    let editable = false, submitted = false;
    await page.route("**/v1/drafts", route => {
      const data = route.request().postDataJSON();
      if (data.action !== "read") {
        requests.push(data);
        submitted = true;
        // The Hub accepted the submission but its response was lost.
        return route.abort();
      }
      return route.fulfill({ json: {
        ...draft, ...(editable && { canEditSubject: true }),
        ...(submitted && { status: "submitted", subject: requests[0].subject, body: requests[0].body }),
      } });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    const body = card.getByRole("textbox", { name: "Message" });
    const title = card.getByRole("textbox", { name: "Subject" });
    await expect(body).toHaveValue(draft.body);
    await expect(title).toHaveCount(0);
    await expect(card.locator(".member-ref")).toHaveText("Planner");
    await expect(card).toContainText("Newer messages");
    editable = true;
    await visit(page, draftItems);
    await title.fill("Reschedule");
    await body.fill("  At 09:00\n\nThanks");
    await expect(card).toContainText("Edited");
    await card.getByRole("button", { name: "Copy" }).click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "copyText").at(-1)?.text))
      .toBe("Reschedule\n\n  At 09:00\n\nThanks");
    await visit(page, draftItems, "project", "another-account");
    await expect(title).toHaveValue(draft.subject);
    await expect(body).toHaveValue(draft.body);
    await visit(page, draftItems);
    await expect(title).toHaveValue("Reschedule");
    await expect(body).toHaveValue("  At 09:00\n\nThanks");
    await body.press("Control+Enter");
    const undo = card.getByRole("button", { name: "Undo" });
    await expect(undo).toBeFocused();
    await expect(card).toContainText("Submitting in");
    await page.keyboard.press("Escape");
    await expect(body).toBeFocused();
    await page.waitForTimeout(3100);
    expect(requests).toEqual([]);
    await card.getByRole("button", { name: "Send", exact: true }).click();
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card).toContainText("Submitted to Planner");
    await expect(body).toBeDisabled();
    expect(requests).toEqual([{ id: "msg_1", action: "send", subject: "Reschedule", body: "  At 09:00\n\nThanks" }]);
    expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("chat-edit:")))).toEqual([]);
  });

  test("a copy-only reply keeps its context separate from the edited clipboard text", async ({ page }) => {
    const actions: string[] = [];
    await page.route("**/v1/drafts", route => {
      actions.push(route.request().postDataJSON().action);
      return route.fulfill({ json: { ...draft, paste_only: true, canEditSubject: true,
        reply_to: { from: "Teammate", at: "14:00", snippet: "<button>Earlier message</button>" } } });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    await expect(card.locator("blockquote")).toContainText("<button>Earlier message</button>");
    await expect(card.locator("blockquote button")).toHaveCount(0);
    await expect(card.getByRole("button")).toHaveCount(1);
    await card.getByRole("textbox", { name: "Subject" }).fill("");
    await card.locator("textarea").fill("New message");
    await card.locator("textarea").press("Meta+Enter");
    await expect(card.getByRole("button", { name: "Undo" })).toHaveCount(0);
    await card.getByRole("button", { name: "Copy", exact: true }).click();
    expect(await page.evaluate(() => window.__swarmSent.filter(m => m.action === "copyText").at(-1)?.text)).toBe("New message");
    expect(actions).toEqual(["read"]);
  });

  test("clearing a subject is explicit and only an owner report updates the submission receipt", async ({ page }) => {
    let status = "open";
    let delivery = "sending";
    const submissions: unknown[] = [];
    await page.route("**/v1/drafts", route => {
      const data = route.request().postDataJSON();
      if (data.action !== "read") {
        submissions.push(data);
        status = "submitted";
      }
      return route.fulfill({ json: { ...draft, status, canEditSubject: true,
        ...(status === "submitted" && { subject: "", delivery_status: delivery }) } });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    await card.getByRole("textbox", { name: "Subject" }).fill("");
    await card.locator("textarea").press("Meta+Enter");
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card.getByRole("status")).toContainText("Submitted to Planner");
    delivery = "failed";
    await card.getByRole("button", { name: "Check status" }).click();
    await expect(card.getByRole("status")).toContainText("Planner reported a send failure");
    await expect(card.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
    expect(submissions).toEqual([{ action: "send", body: draft.body, subject: "", id: "msg_1" }]);
    delivery = "sent";
    await visit(page, draftItems, "separate");
    await expect(card.getByRole("status")).toContainText("Planner reported sending this message");
  });

  test("an oversized draft stays editable and navigation cancels a pending submission", async ({ page }) => {
    const requests: string[] = [];
    await page.route("**/v1/drafts", route => {
      requests.push(route.request().postDataJSON().action);
      return route.fulfill({ json: draft });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    await card.locator("textarea").fill("€".repeat(2800));
    await expect(card.getByRole("alert")).toContainText("8192 UTF-8 bytes");
    await expect(card.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await card.locator("textarea").fill("Review later");
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(card.getByRole("button", { name: "Discard edits?" })).toBeVisible();
    await card.getByRole("button", { name: "Send", exact: true }).click();
    await expect(card.getByRole("button", { name: "Undo" })).toBeVisible();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "setSession", sessionId: "next", items: [] }));
    await page.waitForTimeout(3150);
    expect(requests).toEqual(["read"]);
    await visit(page, draftItems);
    await expect(card.locator("textarea")).toHaveValue("Review later");
  });

  test("host queue shortcuts stay inside cards and hiding the chat cancels an outstanding Undo window", async ({ page }) => {
    const requests: string[] = [];
    await page.route("**/v1/drafts", route => {
      requests.push(route.request().postDataJSON().action);
      return route.fulfill({ json: draft });
    });
    const command = () => page.evaluate(() => window.SwarmChat!.receive({ type: "command", name: "submitQueue" }));
    const queues = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "composerKey"));
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    const field = card.locator("textarea");
    await field.fill("");
    await command();
    await expect(field).toBeEnabled();
    await field.fill("Edited here");
    await command();
    await expect(card.getByRole("button", { name: "Undo" })).toBeFocused();
    await command();
    await page.evaluate(() => window.SwarmChat!.receive({ type: "setHidden", hidden: true }));
    await page.waitForTimeout(3150);
    await page.evaluate(() => window.SwarmChat!.receive({ type: "setHidden", hidden: false }));
    expect(requests).toEqual(["read"]);
    expect(await queues()).toEqual([]);
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue("Edited here");
    const answers: unknown[] = [];
    await page.route("**/v1/decisions/msg_1", route => {
      if (route.request().method() === "POST") answers.push(route.request().postDataJSON());
      return route.fulfill({ json: [answers.length ? {
        ...decision, status: "answered_text", answer_message_id: "owner#4", answer_text: "Confirmed",
      } : decision] });
    });
    await visit(page, [tool({ decision_ids: ["msg_1"] })]);
    const custom = page.locator(".live-decision textarea");
    await custom.focus();
    await command();
    expect(answers).toEqual([]);
    await custom.fill("Deferred");
    await custom.press("Escape");
    await custom.fill("Confirmed");
    await command();
    await expect(page.locator(".live-decision")).toContainText("Answered in chat");
    expect(answers).toEqual([{ text: "Confirmed" }]);
    expect(await queues()).toEqual([]);
  });

  test("losing the submission and status responses keeps edits until a confirmed refresh", async ({ page }) => {
    const attempts: string[] = [];
    let available = false;
    await page.route("**/v1/drafts", route => {
      const { action } = route.request().postDataJSON();
      attempts.push(action);
      if (attempts.length === 1) return route.fulfill({ json: draft });
      if (!available) return route.abort();
      return route.fulfill({ json: { ...draft, body: "Edited here", status: "submitted" } });
    });
    await visit(page, draftItems);
    const card = page.locator(".widget-draft");
    await card.locator("textarea").fill("Edited here");
    await card.getByRole("button", { name: "Send", exact: true }).click();
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card.getByRole("alert")).toContainText("Could not confirm");
    await expect(card.locator("textarea")).toHaveValue("Edited here");
    await expect(card.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await expect(card.getByRole("button", { name: "Cancel" })).toBeDisabled();
    available = true;
    await card.getByRole("button", { name: "Refresh" }).click();
    await expect(card.getByRole("status")).toContainText("Submitted to Planner");
    expect(attempts).toEqual(["read", "send", "read", "read"]);
  });

  test("chart inspection stays local and a prompt waits for keyboard confirmation", async ({ page }) => {
    const widget_code = '<ui-card><ui-chart kind="bars"><ui-point label="One" value="17.25"></ui-point><ui-point label="Two" value="31"></ui-point></ui-chart>' +
      '<ui-chart kind="line"><ui-point label="Low" value="-12.5"></ui-point><ui-point label="High" value="10"></ui-point></ui-chart>' +
      '<ui-actions><ui-button action="prompt: Review the chart">Review chart</ui-button></ui-actions></ui-card>';
    await visit(page, [tool({ widget: { type: "ui-card", widget_code } })]);
    const chart = page.locator(".uic-chart.is-bars");
    await chart.hover({ position: { x: 22, y: 36 } });
    await expect(chart.getByRole("status")).toHaveText("One 17.25");
    await chart.press("ArrowRight");
    await expect(chart.getByRole("status")).toHaveText("Two 31");
    await chart.press("Escape");
    await expect(chart.getByRole("status")).toHaveCount(0);
    const line = page.locator(".uic-chart.is-line");
    await line.press("ArrowRight");
    await expect(line.getByRole("status")).toHaveText("Low -12.5");
    const press = page.getByRole("button", { name: "Review chart" });
    const confirmation = page.getByRole("region", { name: "Confirm message" });
    await press.click();
    await expect(confirmation).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(confirmation).toHaveCount(0);
    const sends = () => page.evaluate(() => window.__swarmSent.filter(m => m.action === "send").map(m => m.text));
    expect(await sends()).toEqual([]);
    await press.click();
    await expect(confirmation).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(confirmation).toHaveCount(0);
    expect(await sends()).toEqual(["Review the chart"]);
  });
});
