// Built as runner-ts/dist/local.mjs in an isolated CLI installation. The
// parent controls turn outcomes while the Hub owns scheduling and persistence.
import type { RunnerMessage } from "@agentix/protocol";
import { TestEngine } from "./local-engine";

export async function open() {
  const engine = new TestEngine("local");
  if (process.send) {
    engine.dispatch = frame => {
      if (frame.type === "send") process.send!(frame);
    };
    process.on("message", (frame: RunnerMessage) => {
      engine.receive(frame);
      process.send!({ type: "processed" });
    });
  }
  return engine;
}
