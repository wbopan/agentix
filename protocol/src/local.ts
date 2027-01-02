// In-process boundaries. No addresses, credentials or serialized tunnel frames.
import type { Lang } from "./lang";
import type { Hello, HubMessage, RunnerMessage } from "./runner";

export interface LocalEngine {
  machine: string;
  hello: Hello;
  refreshLogins?(): Promise<void>;
  startupFailure?(engine: string, since: number): string | undefined;
  savePerson?(identity: { user: string; name: string; pronoun: "he" | "she" | "they"; lang: Lang; langAuto: boolean }): void;
  searchWiki?(query: string, limit: number, session: string, claude: boolean): Promise<{ path: string; snippet: string }[]>;
  hasTranscript(id: string): boolean;
  searchVersions(): Iterable<[string, string]>;
  messages(id: string): Iterable<Record<string, unknown>> | undefined;
  artifacts(id: string): Record<string, unknown>[];
  summary(id: string): Record<string, unknown> | undefined;
  items(id: string, workspace?: boolean): Record<string, unknown>[] | undefined;
  dispatch(message: HubMessage): void;
  request(method: string, path: string, headers: Record<string, string>, body: Uint8Array, controller: AbortController): Promise<Response>;
  activate(callbacks: {
    receive(message: RunnerMessage): void;
    change(event: Record<string, unknown>): void;
    push(body: unknown): Promise<unknown>;
  }): void;
  shutdown(reason: string, full: boolean): Promise<void>;
}
