import { expect, it, vi } from "vitest";
import { TestEngine } from "./local-engine";
import { testHub } from "./node-host";

const headers = { Authorization: "Bearer app", "Content-Type": "application/json" };

it("reports pending onboarding on a fresh Hub, tracks pending -> ready, and is idempotent", async () => {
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

  // Engine receives the direct user-authored onboarding kickoff turn.
  await vi.waitFor(() => {
    const turn = engine.turns.find((m) => m.agent === "setup");
    expect(turn).toBeTruthy();
    expect(turn?.text).toContain("Load the onboarding skill before anything else.");
    expect(turn?.text).toContain('Address the user as "Ada"');
    expect(turn?.text).toContain("Chinese (zh)");
    expect(turn?.text).toContain("- sandbox:");
  });

  // While session is still starting, status is pending and repeat start is idempotent.
  const whilePending = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(whilePending).toMatchObject({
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

  // Once the engine reports the bound session_id, onboarding transitions to ready/completed.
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

  const agents = (await (await fetch(base + "/api/agents", { headers })).json()) as Array<Record<string, unknown>>;
  expect(agents.filter((a) => String(a.name).startsWith("setup"))).toHaveLength(1);
  expect(agents.find((a) => a.name === "setup")).toMatchObject({
    display_name: "Setup Agent",
    pin: "toplevel",
    session_id: "sid-setup-1",
  });
}, 15000);

it("recovers cleanly when the first Setup Agent fails before binding a session, and honors explicit empty goals", async () => {
  const engine = new TestEngine("recover-mac", {
    engines: { codex: { default: "m", models: ["m"], family: "codex" } },
  });
  engine.request = async () => Response.json({ sessions: [] });
  const { base } = await testHub({ APP_KEY: "app" }, engine);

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

  // Simulate session creation failure before binding a session_id.
  engine.receive({ type: "turn_end", agent: "setup", turn: 1, session_id: null, error: "ACP failed" });

  // Hub must not get stuck in completed: true; it reports setup_status=failed and needs_onboarding=true.
  const failedStatus = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(failedStatus).toMatchObject({
    completed: false,
    needs_onboarding: true,
    setup_status: "failed",
    setup_agent: null,
    setup_session: null,
  });

  // Retrying archives the dead unbound agent and spawns a fresh setup-2 cleanly.
  const retryRes = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Alex", lang: "en", goals: ["repos"] }),
  });
  expect(retryRes.status).toBe(200);
  const retry = (await retryRes.json()) as Record<string, unknown>;
  expect(retry).toMatchObject({ ok: true, pending: true, agent: "setup-2", channel: "onboarding-2" });
  expect(retry.already_started).toBeUndefined();
}, 15000);

it("supports skipping onboarding and suppresses onboarding on already-active hubs", async () => {
  const engine = new TestEngine("local", {
    engines: { codex: { default: "m", models: ["m"], family: "codex" } },
  });
  engine.request = async () => Response.json({ sessions: [] });
  const { base } = await testHub({ APP_KEY: "app" }, engine);

  const skipRes = await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ skip: true }),
  });
  expect(skipRes.status).toBe(200);
  expect(await skipRes.json()).toMatchObject({ ok: true, skipped: true, session_id: "home-everything" });

  const status = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(status).toMatchObject({ completed: true, needs_onboarding: false });

  // A separate hub that already has messages in Everything never prompts first-run onboarding.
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
    body: JSON.stringify({ lang: "fr", goals: ["unknown"] }),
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

  // Person must remain untouched after a 409 failure.
  const afterFail = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(afterFail).toMatchObject({
    needs_onboarding: true,
    person: { name: "the user", lang: "en" },
  });

  // A Hub with no attached local engine at all also refuses cleanly with 409.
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
