// Single entrypoint for the Agentix Node 22 runner bundle (`dist/runner.mjs`).
// Dispatches subcommands (`sandbox`, `acct`, `headless`, `uplink`, `home`) or starts the runner daemon.

import { basename } from "node:path";
import { acctCli } from "./cli/acct";
import { machineName } from "./env/identity";
import { HOME } from "./env/paths";
import { installEnvProxyFetch } from "./env/proxy";
import { installHome, personOf } from "./home/home";
import { runUplink } from "./link/uplink";
import { loadOverlay } from "./overlay";
import { runRunner } from "./runner";
import { sandboxCli } from "./sandbox/cli";
import { Store } from "./store/index";

async function runAccountCommand(args: string[]): Promise<never> {
  const code = await acctCli(args);
  // Pipe writes can outlive the command. Queue a callback behind pending data
  // before exiting, without waiting for unrelated handles owned by an overlay.
  for (const stream of [process.stdout, process.stderr]) {
    if (stream.writableLength) {
      await new Promise<void>((resolve, reject) => {
        stream.write("", error => error ? reject(error) : resolve());
      });
    }
  }
  process.exit(code);
}

async function main(): Promise<void> {
  installEnvProxyFetch();
  await loadOverlay();
  const prog = basename(process.argv[1] || "runner");
  const args = process.argv.slice(2);

  if (prog === "agentix-headless") {
    return runAccountCommand(["run", ...args]);
  }
  if (prog === "agentix-acct") {
    return runAccountCommand(args);
  }

  const cmd = args[0];
  if (cmd === "sandbox") {
    process.exit(await sandboxCli(args.slice(1)));
  }
  if (cmd === "acct") {
    return runAccountCommand(args.slice(1));
  }
  if (cmd === "headless") {
    return runAccountCommand(["run", ...args.slice(1)]);
  }
  if (cmd === "uplink") {
    const rest = args.slice(1);
    const dry = rest.includes("--dry");
    const machine = rest.find((a) => !a.startsWith("-")) || machineName();
    if (!machine) {
      process.stderr.write("usage: runner uplink <machine> [--dry]\n");
      process.exit(2);
    }
    const store = new Store({ readOnly: true });
    store.catalog();
    await store.artifacts.scanAll();
    const res = await runUplink(store, machine, { dry });
    console.log("done", JSON.stringify(res));
    process.exit(0);
  }
  if (cmd === "home") {
    const rest = args.slice(1);
    const getFlag = (name: string) => {
      const i = rest.indexOf(name);
      return i >= 0 && i + 1 < rest.length ? rest[i + 1] : undefined;
    };
    const ablateRaw = (getFlag("--ablate") || "").trim().toLowerCase();
    const ablateSet = new Set(ablateRaw ? ablateRaw.split(",").map((s) => s.trim()).filter(Boolean) : []);
    const wikiOn =
      !ablateSet.has("nowiki") &&
      !ablateSet.has("no-wiki") &&
      !ablateSet.has("wiki") &&
      !ablateSet.has("both") &&
      !rest.includes("--no-wiki");
    const skillsOn =
      !ablateSet.has("noskills") &&
      !ablateSet.has("no-skills") &&
      !ablateSet.has("skills") &&
      !ablateSet.has("both") &&
      !rest.includes("--no-skills");
    const rawPronoun = getFlag("--pronoun") || "they";
    const pronoun = rawPronoun === "he" || rawPronoun === "she" || rawPronoun === "they" ? rawPronoun : "they";
    const person = personOf(
      getFlag("--id") || getFlag("--user") || "user",
      getFlag("--name") || "the user",
      pronoun,
      getFlag("--lang") || "",
    );
    const notes = installHome(getFlag("--home") || HOME, person, { wikiOn, skillsOn });
    for (const note of notes) console.log(note);
    process.exit(0);
  }

  await runRunner();
}

void main();
