// `runner.mjs sandbox ...`: filled in with the sandbox port.
export async function sandboxCli(args: string[]): Promise<number> {
  process.stderr.write(`sandbox: not implemented yet (${args.join(" ")})\n`);
  return 2;
}
