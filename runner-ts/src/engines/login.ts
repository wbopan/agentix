import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { HOME } from "../env/paths";
import { type Account, GATEWAY_KIND, loadAccounts } from "./accounts";
import { claudeAcpCommand, claudeGatewayConfigured, claudeLoginEnv } from "./claude";
import { CODEX_LOGIN, codexAcpBin, codexGatewayConfigured, codexHomeOf } from "./codex";
import { cliBinary } from "./discovery";

const codexOptions = Object.entries(CODEX_LOGIN).flatMap(([key, value]) => ["-c", `${key}="${value}"`]);
const commands = { "claude-code": "claude", codex: "codex", antigravity: "agy" } as const;

// Never forward the probe's output (it can contain private account details).
async function signedIn(account: Account, binary: string): Promise<boolean> {
  const { engine, auth } = account;
  // Managed providers authenticate through their own gateway at launch.
  try {
    if (auth.kind === GATEWAY_KIND) return engine === "claude-code" && claudeGatewayConfigured(account);
    if (auth.kind === "codex-gateway-token") return engine === "codex" && codexGatewayConfigured(account);
    const path = (process.env.PATH || "").split(delimiter).filter(isAbsolute);
    const env: NodeJS.ProcessEnv = { HOME, PATH: [dirname(process.execPath), ...path].join(delimiter) };
    if (engine === "claude-code") Object.assign(env, claudeLoginEnv(account));
    if (engine === "codex") env.CODEX_HOME = codexHomeOf(account);
    if (engine === "antigravity") env.HOME = auth.home || HOME;
    const args = engine === "claude-code" ? ["auth", "status", "--json"]
      : engine === "codex" ? [...codexOptions, "login", "status"] : ["login", "--status"];
    const { stdout, stderr } = await promisify(execFile)(binary, args, {
      cwd: HOME, env, timeout: 6000, killSignal: "SIGKILL", maxBuffer: 65536,
    });
    if (engine === "claude-code") return JSON.parse(stdout).loggedIn === true;
    const output = stdout + "\n" + stderr;
    return engine === "codex" ? /^Logged in (?:using|with) ChatGPT\b/im.test(output) : /^Signed in as\s+\S+/im.test(output);
  } catch { return false; }
}

export async function discover(checkLogin: boolean) {
  const results = await Promise.all(loadAccounts().map(async account => {
    const command = commands[account.engine];
    const binary = cliBinary(command);
    if (!binary) return;
    const adapter = command === "agy" || existsSync(command === "claude" ? claudeAcpCommand()[1] : codexAcpBin());
    const ready = adapter && checkLogin && await signedIn(account, binary);
    return { command, slot: account.slot, adapter, ready };
  }));
  return results.filter(item => item !== undefined);
}
