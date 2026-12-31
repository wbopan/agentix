import { CloseDecision, DecisionState, SendMessage, parseOr, type DecisionAnswer, type LiveDecision } from "@agentix/protocol";
import type { Board } from "./board";
import { refuse, type Row } from "./base";

export function liveDecision(b: Board, id: string): LiveDecision | undefined {
  const row = b.one(`SELECT d.*, u.text, u.card, u.card_design
    FROM decisions d JOIN user_messages u ON u.id = d.message_id WHERE d.message_id = ?`, id);
  if (!row) return;
  const state = DecisionState.parse(row);
  const [channel, n] = state.answer_message_id?.split("#") ?? [];
  const answer = channel ? b.one("SELECT text FROM posts WHERE channel = ? AND n = ?", channel, Number(n)) : undefined;
  return {
    ...state, question: row.text, card: JSON.parse(row.card), card_design: JSON.parse(row.card_design),
    allow_custom_reply: row.allow_custom_reply !== 0, see_more: row.see_more ?? undefined,
    answer_text: answer?.text,
  };
}

function ownedOpen(b: Board, name: string, id: string) {
  const d = liveDecision(b, id) ?? refuse("Unknown decision " + id);
  if (d.owner !== name) refuse("Only @" + d.owner + " can close or revise this decision");
  if (d.status !== "open") {
    const option = d.chose == null ? "" : ` chose=${d.chose} (${d.card_design.options?.[d.chose]?.label})`;
    refuse(`${id} already ${d.status}${option} ${d.answer_message_id ?? ""} ${d.answer_text ?? ""}`.trim());
  }
  return d;
}

// Check all references before writing even the first bubble.
export function prepareDecisions(b: Board, me: Row, args: Row) {
  const ids = parseOr(SendMessage.shape.decision_ids, args.decision_ids, refuse) ?? [];
  if (new Set(ids).size !== ids.length) refuse("Duplicate decision id");
  for (const id of ids) {
    if (!b.one("SELECT 1 FROM decisions WHERE message_id=? AND status='open'", id)) refuse(id + " is not open");
  }
  const prior = args.revises_message_id;
  if (prior) ownedOpen(b, me.name, prior);
  return (id: string) => {
    if (args.card_design?.layout === "decision") {
      b.sql.exec("INSERT INTO decisions(message_id,owner,see_more,allow_custom_reply) VALUES(?,?,?,?)",
        id, me.name, args.see_more ?? null, args.allow_custom_reply === false ? 0 : 1);
      if (prior) {
        // Move every slot atomically, but never redirect an answer for the old options.
        b.sql.exec("UPDATE decisions SET status='revised', revised_by=? WHERE message_id=?", id, prior);
        b.sql.exec("UPDATE decision_projections SET decision_id=? WHERE decision_id=?", id, prior);
      }
    }
    ids.forEach((source, index) => b.sql.exec(
      "INSERT INTO decision_projections(message_id,decision_id,position) VALUES(?,?,?)", id, source, index));
  };
}

export function closeDecision(b: Board, me: Row, args: Row) {
  const { message_id, chose, answer_message_id } = parseOr(CloseDecision, args, refuse);
  const d = ownedOpen(b, me.name, message_id);
  if (chose != null && !d.card_design.options?.[chose]) refuse("Unknown choice");
  const ref = answer_message_id?.startsWith("#") ? b.chatChannel(me) + answer_message_id : answer_message_id?.toLowerCase();
  if (ref && !b.hasDirectUserPost(ref, me)) refuse("Expected a direct user post in your channel");
  const status = ref ? "closed_by_agent" : "withdrawn";
  b.sql.exec("UPDATE decisions SET status=?, chose=?, answer_message_id=? WHERE message_id=?",
    status, chose ?? null, ref ?? null, message_id);
  b.link.onDecisionChanged?.(message_id);
  return `${message_id} ${status}. Agent note only. No user approval or wake.`;
}

// Only the authenticated app route can create a user answer. One synchronous
// transaction consumes the open card and queues a direct turn, even if offline.
export function answerDecision(b: Board, id: string, input: DecisionAnswer) {
  const d = liveDecision(b, id) ?? refuse("Unknown decision");
  if (d.status !== "open" && d.status !== "withdrawn") refuse("Already " + d.status);
  const option = input.chose == null ? undefined : d.card_design.options?.[input.chose];
  if (input.chose != null && !option) refuse("Unknown choice");
  if (!option && !d.allow_custom_reply) refuse("Custom replies are disabled");
  const text = option
    ? `Pressed the button "${option.label}" (action_id: ${option.id}) on card ${id}.`
    : `Reply to card ${id}: ${input.text}`;
  const owner = b.existing(d.owner);
  const reserved = b.atomic(() => {
    const chat = b.reserveUserChat(owner.session_id ?? "", text, owner) ?? refuse("Unable to record the answer");
    b.sql.exec("UPDATE decisions SET status=?, chose=?, answer_message_id=? WHERE message_id=?",
      option ? "answered_tap" : "answered_text", input.chose ?? null, chat.ref, id);
    b.sql.exec("INSERT INTO inbox (agent,text,message_id,ts) VALUES(?,?,?,?)", d.owner, text, chat.ref, b.now());
    return chat;
  });
  b.link.onDecisionChanged?.(id);
  if (owner.archived_at) b.reopen(owner);
  b.commitUserChat(reserved);
  b.pump(d.owner);
  return liveDecision(b, id);
}
