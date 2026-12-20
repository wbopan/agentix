import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, inject, it } from "vitest";
import { HOME, STATE } from "../src/env/paths";
import { pinSessionResident } from "../src/home/wiki";
import { Store } from "../src/store/index";

it("keeps default Wiki snapshots and telemetry inside the temporary test home", () => {
  // Fail before writing anything if the setup hook is missing or ran too late.
  expect(dirname(HOME)).toBe(inject("dist" as never));
  expect(process.env.HOME).toBe(HOME);
  expect(process.env.AGENTIX_STATE).toBeUndefined();
  expect(STATE).toBe(join(HOME, ".local", "share", "agentix"));

  const store = new Store();
  expect(store.stateDir).toBe(STATE);
  expect(store.telemetry.path).toBe(join(STATE, "telemetry.db"));
  pinSessionResident(store.stateDir, "fixture", "claude", { "profile.md": "fixture" });
  const index = JSON.parse(readFileSync(join(STATE, "wiki-snapshots", "sessions.json"), "utf8"));
  expect(Object.keys(index)).toEqual(["fixture"]);
  store.telemetry.record("test", { session: "fixture" });
  store.telemetry.close();
  expect(existsSync(join(STATE, "telemetry.db"))).toBe(true);
});
