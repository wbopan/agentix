import type { Hello, HubMessage, LocalEngine, RunnerMessage, SendTurn } from "@agentix/protocol";

// A controlled engine boundary for tests running the real Node Hub. The Hub
// installs its own callbacks through activate(), just as it does at startup.
export class TestEngine implements LocalEngine {
  machine: string;
  hello: Hello;
  callbacks!: Parameters<LocalEngine["activate"]>[0];
  frames: HubMessage[] = [];
  turns: SendTurn[] = [];

  constructor(machine: string, hello: Partial<Hello> = {}) {
    this.machine = machine;
    this.hello = { type: "hello", engines: {}, busy: [], ...hello };
  }

  activate(callbacks: typeof this.callbacks) { this.callbacks = callbacks; }
  receive(message: RunnerMessage) { this.callbacks.receive(message); }
  dispatch(message: HubMessage) {
    this.frames.push(message);
    if (message.type === "send") this.turns.push(message);
  }

  request: LocalEngine["request"] = async () => Response.json({ error: "Not found" }, { status: 404 });
  hasTranscript: LocalEngine["hasTranscript"] = () => false;
  searchVersions: LocalEngine["searchVersions"] = () => [];
  messages: LocalEngine["messages"] = () => undefined;
  artifacts: LocalEngine["artifacts"] = () => [];
  summary: LocalEngine["summary"] = () => undefined;
  items: LocalEngine["items"] = () => undefined;
  async shutdown() {}
}
