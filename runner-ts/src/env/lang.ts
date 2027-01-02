import { execFileSync } from "node:child_process";
import { type Lang, matchLang } from "@agentix/protocol";

/** macOS keeps the person's languages in its own preferences. A terminal's LANG only follows the region. */
function appleLanguages(): string[] {
  try {
    const out = execFileSync("/usr/bin/defaults", ["read", "-g", "AppleLanguages"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    return out.match(/[A-Za-z][\w-]+/g) ?? [];
  } catch {
    return [];
  }
}

/** The supported language this system is set to, else English. LC_ALL wins, as everywhere in POSIX. */
export function systemLang(env: NodeJS.ProcessEnv = process.env, apple = process.platform === "darwin" ? appleLanguages : () => []): Lang {
  if (env.LC_ALL) return matchLang([env.LC_ALL]);
  const preferred = apple();
  return matchLang(preferred.length ? preferred : [env.LC_MESSAGES || env.LANG]);
}
