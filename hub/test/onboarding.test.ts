import { expect, it, vi } from "vitest";
import { TestEngine } from "./local-engine";
import { testHub } from "./node-host";

const headers = { Authorization: "Bearer app", "Content-Type": "application/json" };

it("tracks pending -> ready -> archived without losing completed state, and posts kickoff as system", async () => {
  const engine = new TestEngine("my-mac", {
    engines: {
      "claude-code": { default: "opus@medium", models: ["opus@medium"], family: "claude-code", label: "Claude Code" },
      codex: { default: "gpt-5", models: ["gpt-5"], family: "codex", label: "Codex" },
    },
  });
  engine.request = async () => Response.json({ sessions: [] });
  const { base } = await testHub({ APP_KEY: "app" }, engine);

  const initialRes = await fetch(base + "/v1/onboarding", { headers });
  expect(initialRes.status).toBe(200);
  const initial = (await initialRes.json()) as Record<string, unknown>;
  expect(initial).toMatchObject({
    completed: false,
    needs_onboarding: true,
    setup_status: "none",
    machine: "my-mac",
    home_session: "home-everything",
    setup_agent: null,
    setup_session: null,
  });
  expect(initial.engines).toEqual([
    { id: "claude-code", family: "claude-code", label: "Claude Code", default_model: "opus@medium" },
    { id: "codex", family: "codex", label: "Codex", default_model: "gpt-5" },
  ]);

  // Launch Setup Agent with essentials and selected goals.
  const startRes = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Ada", lang: "zh", goals: ["repos", "memory", "sandbox"] }),
  });
  expect(startRes.status).toBe(200);
  const started = (await startRes.json()) as Record<string, unknown>;
  expect(started).toMatchObject({ ok: true, pending: true, agent: "setup", channel: "onboarding" });

  // Engine receives the system-authored onboarding kickoff turn (never attributed as user speech).
  await vi.waitFor(() => {
    const turn = engine.turns.find((m) => m.agent === "setup");
    expect(turn).toBeTruthy();
    expect(turn?.text).toContain("Load the onboarding skill before anything else.");
    expect(turn?.text).not.toContain("Ada");
    expect(turn?.text).toContain("Reply in Chinese (zh).");
    expect(turn?.text).toContain("- sandbox:");
  });

  const posts = (await (await fetch(base + "/api/posts?channel=onboarding", { headers })).json()) as Array<Record<string, unknown>>;
  expect(posts).toHaveLength(1);
  expect(posts[0].sender).toBe("agentix");

  // While session is still starting, status is pending and repeat start is idempotent.
  const whilePending = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(whilePending).toMatchObject({
    person: { name: "Ada", lang: "zh" },
    completed: false,
    needs_onboarding: false,
    setup_status: "pending",
    setup_agent: "setup",
    setup_session: null,
  });

  const repeat = (await (await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Ignored", lang: "en", goals: ["repos"] }),
  })).json()) as Record<string, unknown>;
  expect(repeat).toMatchObject({ ok: true, already_started: true, pending: true, agent: "setup" });

  // Once the engine binds the session_id, onboarding becomes ready/completed.
  engine.receive({ type: "session", agent: "setup", session_id: "sid-setup-1" });
  const afterBind = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(afterBind).toMatchObject({
    completed: true,
    needs_onboarding: false,
    setup_status: "ready",
    person: { name: "Ada", lang: "zh" },
    setup_agent: "setup",
    setup_session: "sid-setup-1",
  });

  // Verify exactly one pinned Setup Agent exists with expected display metadata.
  const agentsBeforeSkip = (await (await fetch(base + "/api/agents", { headers })).json()) as Array<Record<string, unknown>>;
  expect(agentsBeforeSkip.filter((a) => String(a.name).startsWith("setup"))).toHaveLength(1);
  expect(agentsBeforeSkip.find((a) => a.name === "setup")).toMatchObject({
    display_name: "Setup Agent",
    pin: "toplevel",
    session_id: "sid-setup-1",
  });

  // Skipping while a bound Setup Agent is active and then clicking Launch again must reuse @setup (no duplicate setup-2).
  const skipWhileReady = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ skip: true }),
  });
  expect(skipWhileReady.status).toBe(200);
  const reopenAfterSkip = (await (await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Ada", lang: "zh", goals: ["repos"] }),
  })).json()) as Record<string, unknown>;
  expect(reopenAfterSkip).toMatchObject({
    ok: true,
    already_started: true,
    pending: false,
    agent: "setup",
    session_id: "sid-setup-1",
  });
  const agentsAfterReopen = (await (await fetch(base + "/api/agents", { headers })).json()) as Array<Record<string, unknown>>;
  expect(agentsAfterReopen.filter((a) => String(a.name).startsWith("setup"))).toHaveLength(1);
  expect(await (await fetch(base + "/v1/onboarding", { headers })).json()).toMatchObject({
    completed: true,
    needs_onboarding: false,
    setup_status: "ready",
    setup_agent: "setup",
    setup_session: "sid-setup-1",
  });

  // Archiving the finished Setup Agent must preserve completed=true and needs_onboarding=false.
  const archiveRes = await fetch(base + "/v1/sessions/sid-setup-1/archive", {
    method: "POST",
    headers,
    body: JSON.stringify({ archived: true }),
  });
  expect(archiveRes.status).toBe(200);
  const afterArchive = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(afterArchive).toMatchObject({
    completed: true,
    needs_onboarding: false,
    setup_status: "none",
    setup_agent: null,
    setup_session: null,
  });
}, 15000);

it("stays uncompleted across consecutive unbound failures, honors empty goals, and allows skip after failure", async () => {
  const engine = new TestEngine("recover-mac", {
    engines: { codex: { default: "m", models: ["m"], family: "codex" } },
  });
  engine.request = async () => Response.json({ sessions: [] });
  const { base } = await testHub({ APP_KEY: "app" }, engine);

  // Attempt 1 with explicit empty goals.
  const first = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Alex", lang: "en", goals: [] }),
  });
  expect(first.status).toBe(200);
  await vi.waitFor(() => expect(engine.turns.some((t) => t.agent === "setup")).toBe(true));
  const firstTurn = engine.turns.find((t) => t.agent === "setup")!;
  expect(firstTurn.text).toContain("left all preset setup checkboxes unchecked");
  expect(firstTurn.text).not.toContain("- repos:");
  expect(firstTurn.text).not.toContain("- memory:");

  // Fail attempt 1 before session binding.
  engine.receive({ type: "turn_end", agent: "setup", turn: 1, session_id: null, error: "ACP failed" });
  expect(await (await fetch(base + "/v1/onboarding", { headers })).json()).toMatchObject({
    completed: false,
    needs_onboarding: true,
    setup_status: "failed",
    setup_agent: null,
    setup_session: null,
  });

  // Attempt 2 creates setup-2 on onboarding-2.
  const retryRes = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Alex", lang: "en", goals: ["repos"] }),
  });
  expect(retryRes.status).toBe(200);
  expect(await retryRes.json()).toMatchObject({ ok: true, pending: true, agent: "setup-2", channel: "onboarding-2" });

  // Fail attempt 2 as well: prior failed attempts must NOT trick hasExistingActivity into completed=true.
  engine.receive({ type: "turn_end", agent: "setup-2", turn: 1, session_id: null, error: "ACP failed again" });
  expect(await (await fetch(base + "/v1/onboarding", { headers })).json()).toMatchObject({
    completed: false,
    needs_onboarding: true,
    setup_status: "failed",
    setup_agent: null,
    setup_session: null,
  });

  // Explicit skip after failure must cleanly complete onboarding and clear setup_status to none.
  const skipAfterFail = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ skip: true }),
  });
  expect(skipAfterFail.status).toBe(200);
  expect(await skipAfterFail.json()).toMatchObject({ ok: true, skipped: true, session_id: "home-everything" });
  expect(await (await fetch(base + "/v1/onboarding", { headers })).json()).toMatchObject({
    completed: true,
    needs_onboarding: false,
    setup_status: "none",
    setup_agent: null,
    setup_session: null,
  });
}, 15000);

it("suppresses onboarding on already-active hubs", async () => {
  const activeEngine = new TestEngine("active-mac", {
    engines: { codex: { default: "m", models: ["m"], family: "codex" } },
  });
  activeEngine.request = async () => Response.json({ sessions: [] });
  const activeHub = await testHub({ APP_KEY: "app" }, activeEngine);
  await fetch(activeHub.base + "/v1/sessions", { headers });
  await fetch(activeHub.base + "/api/agents/everything/messages", {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hello already active hub" }),
  });
  const activeStatus = (await (await fetch(activeHub.base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(activeStatus).toMatchObject({ completed: true, needs_onboarding: false });
}, 15000);

it("returns 409 without mutating person when no engine is live, and 400 on invalid payloads", async () => {
  const engine = new TestEngine("empty-box", { engines: {} });
  engine.request = async () => Response.json({ sessions: [] });
  const { base } = await testHub({ APP_KEY: "app" }, engine);

  const badRes = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ lang: "xx", goals: ["repos"] }),
  });
  expect(badRes.status).toBe(400);

  const noEngineRes = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "ShouldNotStick", lang: "zh", goals: ["repos"] }),
  });
  expect(noEngineRes.status).toBe(409);
  expect(await noEngineRes.json()).toMatchObject({
    error: expect.stringContaining("No coding engine is ready"),
  });

  const afterFail = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(afterFail).toMatchObject({
    needs_onboarding: true,
    person: { name: "the user", lang: "en" },
  });

  const offlineHub = await testHub({ APP_KEY: "app" });
  const offlineRes = await fetch(offlineHub.base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "OfflineTest", lang: "zh", goals: ["repos"] }),
  });
  expect(offlineRes.status).toBe(409);
  const offlineStatus = (await (await fetch(offlineHub.base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(offlineStatus).toMatchObject({ machine: null, engines: [] });
}, 15000);

it("rejects an unavailable choice and reports session startup errors before a retry", async () => {
  const engine = new TestEngine("local", { engines: {
    "claude-code": { default: "opus", models: ["opus"] },
    codex: { default: "gpt", models: ["gpt"] },
  } });
  const { base } = await testHub({ APP_KEY: "app" }, engine);
  const start = (id: string) => fetch(base + "/v1/onboarding/start", {
    method: "POST", headers, body: JSON.stringify({ engine: id, name: "Ada" }),
  });
  expect((await start("unknown")).status).toBe(409);
  expect(engine.turns).toHaveLength(0);
  expect((await start("codex")).status).toBe(200);
  await vi.waitFor(() => expect(engine.turns[0]?.engine).toBe("codex"));
  engine.receive({ type: "turn_end", agent: "setup", turn: 1, stop: "error", error: "Provider refused startup" });
  expect(await (await fetch(base + "/v1/onboarding", { headers })).json()).toMatchObject({
    setup_status: "failed", setup_error: expect.stringContaining("Provider refused startup"),
  });
  expect((await start("claude-code")).status).toBe(200);
  await vi.waitFor(() => expect(engine.turns[1]?.engine).toBe("claude-code"));
});
