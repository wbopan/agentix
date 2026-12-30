import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { claudeAccounts, claudeExecutable, claudeGateway } from "../engines/claude";
import { codexCliBin } from "../engines/codex";
import { writeAtomic } from "../env/fsx";
import { overlay } from "../overlay";
import { available, BACKENDS, CHOICES, configured, configPath, type Backend } from "../sandbox";
import { BusyError, ValidationError } from "../store/errors";
import { supervisor } from "../sync/services";

async function version(binary: string): Promise<string> {
  if (!binary) return "";
  try {
    const result = await promisify(execFile)(binary, ["--version"], { timeout: 3000, maxBuffer: 4096 });
    return result.stdout.trim().split("\n")[0];
  } catch { return ""; }
}

// A deployment probe can fail independently of ordinary settings reads and writes.
function probe<T>(read?: () => T): T | undefined {
  try { return read?.call(overlay); }
  catch { return undefined; }
}

export async function runtimeSettings(effective: Backend) {
  const [claudeVersion, codexVersion] = await Promise.all([version(claudeExecutable()), version(codexCliBin())]);
  const guard = probe(overlay.egressGuardStatus);
  return {
    claudeVersion, codexVersion,
    gatewayPlugins: overlay.gatewayPlugins ?? [],
    claudeGateways: claudeAccounts().flatMap(account => {
      const gateway = claudeGateway(account);
      return gateway ? [{ slot: account.slot, model: gateway.model, context: gateway.context }] : [];
    }),
    sandbox: { configured: configured(), effective, available: BACKENDS.filter(available) },
    egress_guard: { available: !!guard && !!overlay.resetEgressGuard, locked: guard?.locked },
    services: supervisor?.status() ?? [],
    drive: { mounted: probe(overlay.driveMounted) ?? supervisor?.driveMounted() ?? false },
  };
}

export async function writeRuntimeSetting(body: Record<string, unknown>): Promise<void> {
  if (Object.keys(body).length !== 1) throw new ValidationError("Send one runtime change at a time");
  if ("sandbox" in body) {
    const choice = CHOICES.find(c => c === body.sandbox);
    if (!choice || (choice !== "auto" && !available(choice))) throw new ValidationError("Unknown or unavailable sandbox");
    writeAtomic(configPath(), choice + "\n", 0o600);
    return;
  }
  if (body.resetEgressGuard !== true) throw new ValidationError("Expected resetEgressGuard: true");
  if (!overlay.resetEgressGuard || !probe(overlay.egressGuardStatus)) throw new BusyError("Egress guard unavailable");
  try { await overlay.resetEgressGuard(); }
  catch { throw new BusyError("Egress guard reset failed"); }
}
