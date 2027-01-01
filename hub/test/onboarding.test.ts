import { expect, it, vi } from "vitest";
import { TestEngine } from "./local-engine";
import { testHub } from "./node-host";

const headers = { Authorization: "Bearer app", "Content-Type": "application/json" };

it("reports pending onboarding on a fresh Hub and launches Setup Agent idempotently", async () => {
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
  expect(started).toMatchObject({ ok: true, agent: "setup", channel: "onboarding" });

  // Engine receives the direct user-authored onboarding kickoff turn.
  await vi.waitFor(() => {
    const turn = engine.turns.find((m) => m.agent === "setup");
    expect(turn).toBeTruthy();
    expect(turn?.text).toContain("Load the onboarding skill before anything else.");
    expect(turn?.text).toContain('Address the user as "Ada"');
    expect(turn?.text).toContain("Chinese (zh)");
    expect(turn?.text).toContain("- sandbox:");
  });

  // Setup agent is pinned at top level and onboarding is marked complete.
  const agents = (await (await fetch(base + "/api/agents", { headers })).json()) as Array<Record<string, unknown>>;
  expect(agents.find((a) => a.name === "setup")).toMatchObject({
    display_name: "Setup Agent",
    pin: "toplevel",
  });

  const after = (await (await fetch(base + "/v1/onboarding", { headers })).json()) as Record<string, unknown>;
  expect(after).toMatchObject({
    completed: true,
    needs_onboarding: false,
    person: { name: "Ada", lang: "zh" },
    setup_agent: "setup",
  });

  // Calling start again while @setup is active returns idempotently without duplicating agents.
  const repeat = (await (await fetch(base + "/v1/onboarding/start", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Ada", lang: "zh", goals: ["repos"] }),
  })).json()) as Record<string, unknown>;
  expect(repeat).toMatchObject({ ok: true, already_started: true, agent: "setup" });
  const agentsAfterRepeat = (await (await fetch(base + "/api/agents", { headers })).json()) as Array<Record<string, unknown>>;
  expect(agentsAfterRepeat.filter((a) => String(a.name).startsWith("setup"))).toHaveLength(1);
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

it("returns 409 when no engine is available and 400 on invalid payloads", async () => {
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
    body: JSON.stringify({ name: "Alex", lang: "en", goals: ["repos"] }),
  });
  expect(noEngineRes.status).toBe(409);
  expect(await noEngineRes.json()).toMatchObject({
    error: expect.stringContaining("No coding engine is ready"),
  });
}, 15000);
