import { type LocalEngine, RunnerMessage } from "@agentix/protocol";
import type { Hub } from "./hub";
import { giveShared } from "./machines";
import { answered } from "./mcp";
import { push } from "./routes";

/** Attach a ready engine directory before the scheduler and public listener start. */
export function attach(hub: Hub, local: LocalEngine): void {
  const { machine } = local;
  hub.local = local;
  hub.appState.setDefaultMachine(machine);
  if (hub.appState.fallbackAt() !== undefined) hub.appState.setFallbackAt(undefined);
  local.activate({
    receive(raw) {
      const msg = RunnerMessage.parse(raw);
      switch (msg.type) {
        case "whose_answer": return answered(hub, machine, msg);
        case "http_body": case "http_end": case "http_head": case "hello": case "handed_off":
          throw new Error("Unexpected transport message from local engine");
        default: hub.receive(machine, msg);
      }
    },
    change(event) {
      if (event.type === "progress" || event.type === "state" || event.type === "reset") {
        hub.boardLiveGen++;
        hub.boardLiveInFlight = undefined;
        hub.boardLiveAt = 0;
      }
      for (const text of hub.events.append(machine, [event])) hub.publish(text);
    },
    async push(body) {
      return (await push(hub, machine, body)).json();
    },
  });
  const policies = hub.configs.get("policies");
  if (policies) local.dispatch({ type: "config", name: "policies", version: policies.version, body: policies.body });
  hub.receive(machine, local.hello);
  hub.board.link.syncSearch?.();
  hub.ctx.waitUntil(giveShared(hub, local));
}
