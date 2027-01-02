import { api as wire, type Lang, LANGUAGES } from "@agentix/protocol";
import type { OnboardingState } from "../appstate";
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
  error?: string;
  bound: boolean;
  active: boolean;
} {
  if (!setupName) return { row: undefined, status: "none", bound: false, active: false };
  const row = h.board.agent(setupName);
  if (!row) return { row: undefined, status: "none", bound: false, active: false };
  const bound = Boolean(row.session_id);
  const archived = Boolean(row.archived_at);
  if (bound) {
    // Once a setup agent binds a session, onboarding is complete even if the user later archives it.
    return { row, status: archived ? "none" : "ready", bound: true, active: !archived };
  }
  if (archived) {
    return { row, status: "none", bound: false, active: false };
  }
  let error: string;
  if (row.working && row.turn_outcome !== "failed" && !row.retries) {
    const failure = h.local?.startupFailure?.(row.engine, Number(row.created));
    if (!failure && h.board.now() - Number(row.created) < 60_000) {
      return { row, status: "pending", bound: false, active: true };
    }
    error = failure ? `${row.engine} failed to start: ${failure}` : "Setup did not connect within 60 seconds.";
  } else {
    const last = h.board.one("SELECT text FROM steps WHERE agent = ? AND role = 'system' ORDER BY step DESC LIMIT 1", row.name);
    error = String(last?.text || "Setup ended before a session opened.");
  }
  return { row, status: "failed", bound: false, active: true, error };
}

function trackedAgents(stored: OnboardingState | undefined): string[] {
  const out = new Set<string>(stored?.setup_agents ?? []);
  if (stored?.setup_agent) out.add(stored.setup_agent);
  return [...out];
}

function trackedChannels(h: Hub, stored: OnboardingState | undefined): string[] {
  const out = new Set<string>(stored?.setup_channels ?? []);
  if (stored?.setup_channel) out.add(stored.setup_channel);
  for (const name of trackedAgents(stored)) {
    const ch = h.board.agent(name)?.channel;
    if (typeof ch === "string" && ch) out.add(ch);
  }
  return [...out];
}

function hasExistingActivity(h: Hub, stored: OnboardingState | undefined): boolean {
  const home = h.appState.homeAgent() ?? "";
  const ignoredAgents = new Set([home, ...trackedAgents(stored)].filter(Boolean));
  const otherAgents = h.board.all("SELECT name FROM agents");
  if (otherAgents.some((r) => !ignoredAgents.has(String(r.name)))) return true;

  const ignoredChannels = new Set(trackedChannels(h, stored));
  const postChannels = h.board.all("SELECT DISTINCT channel FROM posts");
  return postChannels.some((r) => !ignoredChannels.has(String(r.channel)));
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

  // Persist completion as soon as a setup agent successfully binds a session so later archiving never resets it.
  if (setup.bound && stored && !stored.completed) {
    h.appState.setOnboarding({
      ...stored,
      completed: true,
      completed_at: stored.completed_at ?? h.board.now(),
    });
  }

  const alreadyActive = hasExistingActivity(h, stored);
  const skipped = stored?.skipped === true;
  const completed = skipped || Boolean(stored?.completed) || setup.bound || alreadyActive;
  const setupStatus: SetupStatus = skipped ? "none" : setup.status;
  const needsOnboarding = !completed && setupStatus !== "pending";

  return json({
    completed,
    needs_onboarding: needsOnboarding,
    setup_status: setupStatus,
    setup_error: skipped ? null : setup.error ?? null,
    person: { id: person.id, name: person.name, lang: person.lang, lang_auto: person.langAuto },
    machine,
    engines,
    repos: h.board.availableRepos(),
    home_session: home?.session_id ? String(home.session_id) : null,
    setup_agent: !skipped && setup.active && setup.status !== "failed" && setup.row ? String(setup.row.name) : null,
    setup_session: !skipped && setup.active && setup.row?.session_id ? String(setup.row.session_id) : null,
  });
}

function buildSetupKickoff(displayName: string, lang: Lang, goals: string[]): string {
  const langLabel = `${LANGUAGES[lang].name} (${lang})`;
  const identityNote = displayName && displayName !== "the user"
    ? `Address the user as "${displayName}" and reply in ${langLabel}.`
    : `Reply in ${langLabel}.`;
  const goalsSection = goals.length
    ? [
      "Selected setup goals:",
      ...goals.map((key) => `- ${key}: ${GOAL_DESCRIPTIONS[key] ?? key}`),
      "",
      "Inspect what is already configured on this machine first, then greet the user concisely via send_message / request_decision (with last_message=true) and walk through the selected goals step by step.",
    ]
    : [
      "The user left all preset setup checkboxes unchecked.",
      "Inspect what is already configured on this machine first, greet the user concisely via send_message (with last_message=true), ask if there is anything they would like configured, or offer to wrap up setup right away.",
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

  if (!body.skip) await h.local?.refreshLogins?.();
  const hasName = Boolean(body.name?.trim());
  const hasLang = Boolean(body.lang);
  const nextName = body.name?.trim() || person.name;
  const nextLang = body.lang ?? person.lang;
  const langAuto = person.langAuto && !hasLang;

  const homeName = h.appState.homeAgent();
  const home = homeName ? h.board.agent(homeName) : undefined;
  const homeSession = home?.session_id ? String(home.session_id) : null;
  const stored = h.appState.onboarding();

  function saveIdentity() {
    if (nextName === person.name && nextLang === person.lang && langAuto === person.langAuto) return;
    const pronoun = currentPronoun();
    h.local?.savePerson?.({ user: person.id, name: nextName, pronoun, lang: nextLang, langAuto });
    setPerson(person.id, nextName, pronoun, nextLang, langAuto);
  }

  if (body.skip) {
    saveIdentity();
    const existing = inspectSetupAgent(h, stored?.setup_agent);
    if (existing.row && !existing.bound && !existing.row.archived_at) {
      h.board.archive(existing.row);
    }
    const keepActiveBound = Boolean(existing.row && existing.bound && existing.active);
    const agentsHistory = trackedAgents(stored);
    const channelsHistory = trackedChannels(h, stored);
    h.appState.setOnboarding({
      completed: true,
      skipped: true,
      completed_at: h.board.now(),
      ...(keepActiveBound && existing.row ? {
        setup_agent: String(existing.row.name),
        setup_channel: String(existing.row.channel || stored?.setup_channel || "onboarding"),
      } : {}),
      ...(agentsHistory.length ? { setup_agents: agentsHistory } : {}),
      ...(channelsHistory.length ? { setup_channels: channelsHistory } : {}),
      ...(stored?.goals ? { goals: stored.goals } : {}),
      ...(hasName ? { person_name: nextName } : stored?.person_name ? { person_name: stored.person_name } : {}),
      ...(hasLang ? { person_lang: nextLang } : stored?.person_lang ? { person_lang: stored.person_lang } : {}),
    });
    return json({ ok: true, skipped: true, session_id: homeSession });
  }

  const existing = inspectSetupAgent(h, stored?.setup_agent);
  if (existing.row && existing.active && (existing.status === "ready" || existing.status === "pending")) {
    if (stored?.skipped) {
      const { skipped: _cleared, ...rest } = stored;
      h.appState.setOnboarding({
        ...rest,
        completed: existing.bound || Boolean(stored.completed),
        setup_agent: String(existing.row.name),
        setup_channel: String(existing.row.channel || stored.setup_channel || "onboarding"),
      });
    }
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

  const primary = body.engine ? engines.find(e => e.id === body.engine) : engines[0];
  if (!primary) return json({ error: "The selected engine is unavailable. Check its login and run ./agentix up." }, 409);
  saveIdentity();

  // Clean up a previously failed unbound attempt so retries recover cleanly.
  if (existing.row && existing.status === "failed") {
    h.board.archive(existing.row);
  }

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
  // Post as system ("agentix") with channel-only delivery so auto-generated instructions are never
  // misattributed as user-authored citable speech and never wake wildcard subscribers.
  const recipient = String(agent.name);
  h.board.post("agentix", channel, "Set up Agentix", kickoff, [recipient], false, undefined, "channel");

  const latest = h.board.agent(recipient);
  const boundSession = latest?.session_id ? String(latest.session_id) : null;
  const agentsHistory = Array.from(new Set([...trackedAgents(stored), recipient]));
  const channelsHistory = Array.from(new Set([...trackedChannels(h, stored), channel]));
  h.appState.setOnboarding({
    completed: Boolean(boundSession) || Boolean(stored?.completed),
    ...(boundSession ? { completed_at: h.board.now() } : stored?.completed_at ? { completed_at: stored.completed_at } : {}),
    setup_agent: recipient,
    setup_channel: channel,
    setup_agents: agentsHistory,
    setup_channels: channelsHistory,
    goals,
    ...(hasName ? { person_name: nextName } : stored?.person_name ? { person_name: stored.person_name } : {}),
    ...(hasLang ? { person_lang: nextLang } : stored?.person_lang ? { person_lang: stored.person_lang } : {}),
  });
  h.broadcastEvent({ type: "list" });

  return json({
    ok: true,
    pending: !boundSession,
    agent: recipient,
    session_id: boundSession,
    channel,
  });
}
