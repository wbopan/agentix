import { api as wire } from "@agentix/protocol";
import { BADGE_COLORS } from "../badges";
import { engineFamily, person, setPerson, uniqueName } from "../text";
import { bodyOf, json } from "./base";
import type { Hub } from "./hub";

export interface OnboardingEngineSummary {
  id: string;
  family: string;
  label: string;
  default_model: string;
}

const GOAL_DESCRIPTIONS: Record<string, string> = {
  repos: "Connect Git repositories into ~/projects so future agents get isolated worktrees.",
  memory: "Initialize ~/personal-wiki/profile.md and preferences.md, and offer to start a persistent memory-maintainer agent.",
  remote: "Review optional phone/remote access (prefer Tailscale over Cloudflare quick tunnel, asking before exposing).",
  sandbox: "Inspect available sandbox backends (Seatbelt / bubblewrap) and engine defaults.",
};

function engineLabel(id: string, family: string, declared?: string): string {
  if (declared?.trim()) return declared.trim();
  if (family === "claude-code") return "Claude Code";
  if (family === "codex") return "Codex";
  if (family === "antigravity") return "Antigravity";
  return id;
}

/** Only report engines from the currently attached live local engine—never stale persisted machine rows. */
function liveMachineAndEngines(h: Hub): { machine: string | null; engines: OnboardingEngineSummary[] } {
  const machine = h.local?.machine ?? null;
  if (!machine) return { machine: null, engines: [] };
  const raw = h.board.machines()[machine]?.engines ?? {};
  const engines: OnboardingEngineSummary[] = Object.entries(raw).map(([id, info]) => {
    const family = engineFamily(id, raw);
    return {
      id,
      family,
      label: engineLabel(id, family, info.label),
      default_model: info.default,
    };
  });
  return { machine, engines };
}

type SetupStatus = "none" | "pending" | "ready" | "failed";

function inspectSetupAgent(h: Hub, setupName: string | undefined): {
  row: ReturnType<Hub["board"]["agent"]>;
  status: SetupStatus;
} {
  if (!setupName) return { row: undefined, status: "none" };
  const row = h.board.agent(setupName);
  if (!row || row.archived_at) return { row: undefined, status: "none" };
  if (row.session_id) return { row, status: "ready" };
  if (row.working && String(row.turn_outcome ?? "") !== "failed") return { row, status: "pending" };
  return { row, status: "failed" };
}

function hasExistingActivity(h: Hub, setupAgentName?: string, setupChannel?: string): boolean {
  const home = h.appState.homeAgent() ?? "";
  const ignoredAgents = new Set([home, ...(setupAgentName ? [setupAgentName] : [])].filter(Boolean));
  const otherAgents = h.board.all("SELECT name FROM agents");
  if (otherAgents.some((r) => !ignoredAgents.has(String(r.name)))) return true;
  if (setupChannel) {
    const otherPost = h.board.one("SELECT 1 FROM posts WHERE channel != ? LIMIT 1", setupChannel);
    return Boolean(otherPost);
  }
  const anyPost = h.board.one("SELECT 1 FROM posts LIMIT 1");
  return Boolean(anyPost);
}

function currentPronoun(): "he" | "she" | "they" {
  if (person.he === "he") return "he";
  if (person.he === "she") return "she";
  return "they";
}

/** `GET /v1/onboarding`: live setup readiness, detected engines, and whether first-run setup is still pending. */
export function getOnboarding(h: Hub): Response {
  if (!h.appState.homeAgent()) h.ensureHome();
  const stored = h.appState.onboarding();
  const { machine, engines } = liveMachineAndEngines(h);
  const homeName = h.appState.homeAgent();
  const home = homeName ? h.board.agent(homeName) : undefined;
  const setup = inspectSetupAgent(h, stored?.setup_agent);
  const setupChannel = setup.row?.channel ? String(setup.row.channel) : stored?.setup_channel;
  const alreadyActive = hasExistingActivity(h, stored?.setup_agent, setupChannel);

  // An unbound failed setup attempt must never lock the Hub into `completed: true`.
  const setupBound = setup.status === "ready";
  const setupPending = setup.status === "pending";
  const completed = Boolean(stored?.completed && (setup.status !== "failed")) || setupBound || alreadyActive;
  const needsOnboarding = !completed && !setupPending;

  return json({
    completed,
    needs_onboarding: needsOnboarding,
    setup_status: setup.status,
    person: { id: person.id, name: person.name, lang: person.lang },
    machine,
    engines,
    repos: h.board.availableRepos(),
    home_session: home?.session_id ? String(home.session_id) : null,
    setup_agent: setup.row && setup.status !== "failed" ? String(setup.row.name) : null,
    setup_session: setup.row?.session_id ? String(setup.row.session_id) : null,
  });
}

function buildSetupKickoff(displayName: string, lang: string, goals: string[]): string {
  const langLabel = lang === "zh" ? "Chinese (zh)" : "English (en)";
  const identityNote = displayName && displayName !== "the user"
    ? `Address the user as "${displayName}" and reply in ${langLabel}. If ~/.config/agentix/person still holds defaults, offer to update it so future restarts keep this name and language.`
    : `Reply in ${langLabel}.`;
  const goalsSection = goals.length
    ? [
      "Selected setup goals:",
      ...goals.map((key) => `- ${key}: ${GOAL_DESCRIPTIONS[key] ?? key}`),
      "",
      "Inspect what is already configured on this machine first, then greet the user concisely and walk through the selected goals step by step.",
    ]
    : [
      "The user left all preset setup checkboxes unchecked.",
      "Inspect what is already configured on this machine first, greet the user concisely, ask if there is anything they would like configured, or offer to wrap up setup right away.",
    ];
  return [
    "Load the onboarding skill before anything else.",
    "",
    "The user just finished the first-run connection sheet and launched you to complete Agentix setup.",
    identityNote,
    "",
    ...goalsSection,
  ].join("\n");
}

/** `POST /v1/onboarding/start`: apply user essentials and either skip to Everything or spawn the Setup Agent. */
export async function startOnboarding(h: Hub, request: Request): Promise<Response> {
  if (!h.appState.homeAgent()) h.ensureHome();
  const body = await bodyOf(request, wire.OnboardingStart);

  const hasName = Boolean(body.name?.trim());
  const hasLang = body.lang === "en" || body.lang === "zh";
  const nextName = body.name?.trim() || person.name;
  const nextLang: "en" | "zh" = body.lang ?? (person.lang === "zh" ? "zh" : "en");

  const homeName = h.appState.homeAgent();
  const home = homeName ? h.board.agent(homeName) : undefined;
  const homeSession = home?.session_id ? String(home.session_id) : null;

  if (body.skip) {
    if (nextName !== person.name || nextLang !== person.lang) {
      setPerson(person.id, nextName, currentPronoun(), nextLang);
    }
    const existing = h.appState.onboarding();
    h.appState.setOnboarding({
      completed: true,
      completed_at: h.board.now(),
      ...(existing?.setup_agent ? { setup_agent: existing.setup_agent } : {}),
      ...(existing?.setup_channel ? { setup_channel: existing.setup_channel } : {}),
      ...(existing?.goals ? { goals: existing.goals } : {}),
      ...(hasName ? { person_name: nextName } : existing?.person_name ? { person_name: existing.person_name } : {}),
      ...(hasLang ? { person_lang: nextLang } : existing?.person_lang ? { person_lang: existing.person_lang } : {}),
    });
    return json({ ok: true, skipped: true, session_id: homeSession });
  }

  const stored = h.appState.onboarding();
  const existing = inspectSetupAgent(h, stored?.setup_agent);
  if (existing.row && (existing.status === "ready" || existing.status === "pending")) {
    return json({
      ok: true,
      already_started: true,
      pending: existing.status === "pending",
      agent: String(existing.row.name),
      session_id: existing.row.session_id ? String(existing.row.session_id) : null,
      channel: String(existing.row.channel || stored?.setup_channel || "onboarding"),
    });
  }

  // Validate live local engine BEFORE mutating person or archiving a prior failed attempt.
  const { machine, engines } = liveMachineAndEngines(h);
  if (!machine || !engines.length) {
    return json({
      error: "No coding engine is ready yet. Install and sign in to Claude Code, Codex, or Antigravity, then run ./agentix up.",
    }, 409);
  }

  // Clean up a previously failed unbound attempt so retries recover cleanly.
  if (existing.row && existing.status === "failed") {
    h.board.archive(existing.row);
  }

  if (nextName !== person.name || nextLang !== person.lang) {
    setPerson(person.id, nextName, currentPronoun(), nextLang);
  }

  const primary = engines[0];
  const agentId = uniqueName("setup", (candidate) => Boolean(h.board.agent(candidate)));
  const channel = uniqueName("onboarding", (candidate) => Boolean(h.board.head(candidate)));
  const agent = h.board.create(
    agentId,
    { machine, path: "~/workspace" },
    { engine: primary.id, model: primary.default_model },
    channel,
    "",
  );
  h.board.sql.exec(
    "UPDATE agents SET display_name = ?, brief_title = ?, look = ? WHERE name = ?",
    "Setup Agent",
    "Set up Agentix",
    JSON.stringify({ shape: "sparkle", color: BADGE_COLORS.sky }),
    agent.name,
  );
  h.board.setPin(String(agent.name), "toplevel");

  // Respect explicit empty goals array `[]`; only default when omitted/null.
  const goals = body.goals == null ? ["repos", "memory"] : Array.from(new Set(body.goals));
  const kickoff = buildSetupKickoff(nextName, nextLang, goals);
  h.board.say(String(agent.name), kickoff);

  const latest = h.board.agent(String(agent.name));
  const boundSession = latest?.session_id ? String(latest.session_id) : null;
  h.appState.setOnboarding({
    completed: Boolean(boundSession),
    ...(boundSession ? { completed_at: h.board.now() } : {}),
    setup_agent: String(agent.name),
    setup_channel: channel,
    goals,
    ...(hasName ? { person_name: nextName } : stored?.person_name ? { person_name: stored.person_name } : {}),
    ...(hasLang ? { person_lang: nextLang } : stored?.person_lang ? { person_lang: stored.person_lang } : {}),
  });
  h.broadcastEvent({ type: "list" });

  return json({
    ok: true,
    pending: !boundSession,
    agent: String(agent.name),
    session_id: boundSession,
    channel,
  });
}
