// Exercise the same local engine entry point used by the Node Hub.
const { open } = await import(process.argv[2]);
const engine = await open();
const receive = message => process.send(message);
process.on("message", message => engine.dispatch(message));
engine.activate({ receive, change() {}, async push() { return { sent: 0, devices: 0 }; } });
receive(engine.hello);
process.once("SIGUSR1", async () => {
  await engine.shutdown("SIGUSR1", false);
  process.exit(0);
});
