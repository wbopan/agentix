// One runner process serves one Hub. The last validated snapshot also feeds
// offline launches, sandbox CLI cleanup and the Python maintenance commands.
import { PoliciesConfig, policyDefaults, type EffectivePolicies } from "@agentix/protocol";
import { join } from "node:path";
import { readObject, writeJsonAtomic } from "./env/fsx";
import { log } from "./env/log";
import { STATE } from "./env/paths";

const file = join(STATE, "policies.json");
const initial = PoliciesConfig.safeParse(readObject(file));
export let policies: EffectivePolicies = { ...policyDefaults, ...initial.data };

export function applyPolicies(body: unknown): boolean {
  const parsed = PoliciesConfig.safeParse(body);
  if (!parsed.success) {
    log("Rejected incompatible policies snapshot", parsed.error.issues.map(i => i.path));
    return false;
  }
  policies = { ...policyDefaults, ...parsed.data };
  try { writeJsonAtomic(file, parsed.data, 0, 0o600); }
  catch (e) { log("Could not persist policies", String(e)); }
  return true;
}

export function requiresReview(source?: string): boolean {
  if (source === "agy" || source === "cli") return policies.agyReviewPermissions;
  if (source === "claude") return policies.claudeMode !== "bypassPermissions";
  if (source === "codex") return policies.codexMode !== "agent-full-access";
  // A request can arrive before a new session is indexed.
  return !source && (policies.agyReviewPermissions || policies.claudeMode !== "bypassPermissions" || policies.codexMode !== "agent-full-access");
}
