// In-process boundaries. No addresses, credentials or serialized tunnel frames.
import type { Hello, HubMessage, RunnerMessage } from "./runner";

export interface LocalEngine {
  machine: string;
  hello: Hello;
  dispatch(message: HubMessage): void;
  request(method: string, path: string, headers: Record<string, string>, body: Uint8Array, controller: AbortController): Promise<Response>;
  activate(callbacks: {
    receive(message: RunnerMessage): void;
    change(event: Record<string, unknown>): void;
    push(body: unknown): Promise<unknown>;
  }): void;
  shutdown(reason: string, full: boolean): Promise<void>;
}
