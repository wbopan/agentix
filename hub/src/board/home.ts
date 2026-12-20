// A home reservation has a routable id before its first engine turn, but no runner transcript.
import type { Board } from "./board";
import { refuse, type Row } from "./base";
import { ablation } from "../ablation";

export const homeRole = () => ablation.has("noskills") ? "" : "Load the everything skill before taking any other action.";
export const reservationID = (name: string) => "home-" + name;

export function reserved(b: Board, agent: Row): boolean {
  return agent.session_id === reservationID(agent.name) && agent.name === b.link.homeAgent?.();
}

/** Changing an unused slot needs neither an engine handoff nor a runner command. */
export function selectModel(b: Board, agent: Row, model: { engine: string; model: string }): "set" {
  if (b.userRecycling.has(agent.name) || agent.working) refuse("home is starting");
  b.sql.exec("UPDATE agents SET engine = ?, model = ? WHERE name = ?", model.engine, model.model, agent.name);
  b.link.onPinsChanged?.();
  return "set";
}
