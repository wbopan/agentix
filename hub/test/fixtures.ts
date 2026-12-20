import type { Board } from "../src/board";

/** Seed a running top-level conversation for tests of later board operations. */
export function startAgent(board: Board, { name, text, model }: { name: string; text: string; model?: string }) {
  const place = board.defaultPlace(null);
  board.create(name, place, board.model(model, null, place.machine), null);
  board.setPin(name, "toplevel");
  board.say(name, text);
  return board.agent(name)!;
}
