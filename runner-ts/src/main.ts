export {};
// Entry of dist/runner.mjs.
// The experimental warning of node:sqlite is noise in the runner's log; anything else still prints.
process.removeAllListeners("warning");
process.on("warning", (w) => { if (w.name !== "ExperimentalWarning") process.stderr.write(`${w.name}: ${w.message}\n`); });

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "sandbox") {
  const { sandboxCli } = await import("./sandbox/cli");
  process.exit(await sandboxCli(args));
} else {
  const { runRunner } = await import("./runner");
  await runRunner();
}
