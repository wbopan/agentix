import { DatabaseSync } from "node:sqlite";
import { hostState } from "../src/node";
import { Hub } from "../src/hub";

export function memoryHub(env: ConstructorParameters<typeof Hub>[1] = {}, db = new DatabaseSync(":memory:")) {
  const storage = hostState(db, (): Hub => hub);
  const hub = new Hub(storage, env);
  return hub;
}
