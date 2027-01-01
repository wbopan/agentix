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

function liveMachineAndEngines(h: Hub): { machine: string | null; engines: OnboardingEngineSummary[] } {
  const all = h.board.machines();
  const preferred = h.local?.machine;
  const machine = preferred && all[preferred] ? preferred : Object.keys(all)[0] ?? null;
  if (!machine) return { machine: null, engines: [] };
  const raw = all[machine]?.engines ?? {};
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

function hasExistingActivity(h: Hub): boolean {
  const home = h.appState.homeAgent() ?? "";
  const nonHomeAgent = h.board.one("SELECT 1 FROM agents WHERE name != ? LIMIT 1", home);
  if (nonHomeAgent) return true;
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
  const setupAgent = stored?.setup_agent ? h.board.agent(stored.setup_agent) : undefined;
  const alreadyActive = hasExistingActivity(h);
  const needsOnboarding = !(stored?.completed === true || alreadyActive);

  return json({
    completed: !needsOnboarding,
    needs_onboarding: needsOnboarding,
    person: { id: person.id, name: person.name, lang: person.lang },
    machine,
    engines,
    repos: h.board.availableRepos(),
    home_session: home?.session_id ? String(home.session_id) : null,
    setup_agent: setupAgent && !setupAgent.archived_at ? String(setupAgent.name) : null,
    setup_session: setupAgent && !setupAgent.archived_at && setupAgent.session_id ? String(setupAgent.session_id) : null,
  });
}

function buildSetupKickoff(displayName: string, lang: string, goals: string[]): string {
  const selected = goals.length ? goals : ["repos", "memory"];
  const goalLines = selected
    .map((key) => `- ${key}: ${GOAL_DESCRIPTIONS[key] ?? key}`)
    .join("\n");
  const langLabel = lang === "zh" ? "Chinese (zh)" : "English (en)";
  const identityNote = displayName && displayName !== "the user"
    ? `Address the user as "${displayName}" and reply in ${langLabel}. If ~/.config/agentix/person still holds defaults, offer to update it so future restarts keep this name and language.`
    : `Reply in ${langLabel}.`;
  return [
    "Load the onboarding skill before anything else.",
    "",
    "The user just finished the first-run connection sheet and launched you to complete Agentix setup.",
    identityNote,
    "",
    "Selected setup goals:",
    goalLines,
    "",
    "Inspect what is already configured on this machine first, then greet the user concisely and walk through the selected goals step by step.",
  ].join("\n");
}

/** `POST /v1/onboarding/start`: apply user essentials and either skip to Everything or spawn the Setup Agent. */
export async function startOnboarding(h: Hub, request: Request): Promise<Response> {
  if (!h.appState.homeAgent()) h.ensureHome();
  const body = await bodyOf(request, wire.OnboardingStart);

  const nextName = body.name?.trim() || person.name;
  const nextLang = body.lang ?? (person.lang === "zh" ? "zh" : "en");
  if (nextName !== person.name || nextLang !== person.lang) {
    setPerson(person.id, nextName, currentPronoun(), nextLang);
  }

  const homeName = h.appState.homeAgent();
  const home = homeName ? h.board.agent(homeName) : undefined;
  const homeSession = home?.session_id ? String(home.session_id) : null;

  if (body.skip) {
    const existing = h.appState.onboarding();
    h.appState.setOnboarding({
      completed: true,
      completed_at: h.board.now(),
      ...(existing?.setup_agent ? { setup_agent: existing.setup_agent } : {}),
      ...(existing?.goals ? { goals: existing.goals } : {}),
      person_name: nextName,
      person_lang: nextLang,
    });
    return json({ ok: true, skipped: true, session_id: homeSession });
  }

  const stored = h.appState.onboarding();
  const activeExisting = stored?.setup_agent ? h.board.agent(stored.setup_agent) : undefined;
  if (activeExisting && !activeExisting.archived_at) {
    return json({
      ok: true,
      already_started: true,
      agent: String(activeExisting.name),
      session_id: activeExisting.session_id ? String(activeExisting.session_id) : null,
      channel: String(activeExisting.channel || "onboarding"),
    });
  }

  const { machine, engines } = liveMachineAndEngines(h);
  if (!machine || !engines.length) {
    return json({
      error: "No coding engine is ready yet. Install and sign in to Claude Code, Codex, or Antigravity, then run ./agentix up.",
    }, 409);
  }

  const primary = engines[0];
  const agentId = uniqueName("setup", (candidate) => Boolean(h.board.agent(candidate)));
  const channel = "onboarding";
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

  const goals = Array.from(new Set(body.goals ?? ["repos", "memory"]));
  const kickoff = buildSetupKickoff(nextName, nextLang, goals);
  h.board.say(String(agent.name), kickoff);

  h.appState.setOnboarding({
    completed: true,
    completed_at: h.board.now(),
    setup_agent: String(agent.name),
    goals,
    person_name: nextName,
    person_lang: nextLang,
  });
  h.broadcastEvent({ type: "list" });

  const latest = h.board.agent(String(agent.name));
  return json({
    ok: true,
    agent: String(agent.name),
    session_id: latest?.session_id ? String(latest.session_id) : null,
    channel,
  });
}
