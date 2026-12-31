import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { person } from "../src/text";
import { start, type HostOptions } from "../src/node";

export async function testHub(credentials: NodeJS.ProcessEnv = {}, local?: HostOptions["local"]) {
  const data = mkdtempSync(join(tmpdir(), "hub-test-"));
  const web = join(data, "web");
  const previousPerson = { ...person };
  const host = start({ data, web, host: "127.0.0.1", port: 0, credentials, local });
  onTestFinished(async () => {
    Object.assign(person, previousPerson);
    await host.close();
    rmSync(data, { recursive: true, force: true });
  });
  await once(host.server, "listening");
  const address = host.server.address();
  if (!address || typeof address === "string") throw new Error("Missing Hub port");
  return { ...host, data, base: "http://127.0.0.1:" + address.port, web };
}
