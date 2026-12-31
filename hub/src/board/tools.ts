// The board's MCP tools, as agents call them.

import { search } from "./search";
import { conversationMessages, expandedStep } from "./conversation";
import { progress } from "./runner";
import { manage } from "./triggers";
import { watchCI } from "./ci";
import { widgetReference } from "../card-schemas";
import { closeDecision, prepareDecisions } from "./decisions";
import { CHAT_GRACE } from "./chat";
import type { Board } from "./board";
import { splitMessageBubbles, bubbleCountNote, PostWidget, LiveRequestDecision, AutoAttach, ScheduleOptions, ScheduleKey, ChannelReadOptions, SpawnSubscribe, AttachedOutputsInput, MAX_CARD_BYTES, MAX_CARD_TEXT_BYTES, NO_REPLY_REASONS, cardFitsBudget, normalizeSuggestedReplies, parseOr, utf8Bytes, Card, CardDesign, EditableCardDesign } from "@agentix/protocol";
import { BADGE_COLORS, GLYPHS } from "../badges";
import { channelOf, cut, mentions, person, sameEngineFamily, RESERVED, stamp } from "../text";
import { AGENTS_DEFAULT_LIMIT, END_TURN_META, LAST_STEP, PAGE, READ_POST_CHARS, READ_TOTAL_CHARS, RECENT_ACTIVE_MS, Refusal, SYSTEM, integer, integers, list, oneLine, refuse, type CitedItem, type ResolvedContext, type Row, type ToolResult, type ToolReturn } from "./base";
import * as format from "./format";
import { ensureLook, refreshAutoShape } from "./look";
import { archiveReply } from "./lifecycle";
import * as pins from "./pins";

/** Replay only this message's addressed handoffs in delivery order. Older hubs allowed
 *  unrelated senders to cite a ref, so a disconnected edge must never establish authority. */
function citationBlock(b: Board, me: Row, source: Row, ref: string, targets: string[]): string | undefined {
  const roots = new Set(b.all("SELECT name FROM mentions WHERE seq = ?", source.seq).map(r => String(r.name)));
  const reached = new Set(roots);
  const parents = new Map<string, Set<string>>();
  const edges = b.all(`SELECT p.sender, m.name FROM post_citations c
    JOIN posts p ON p.seq = c.seq JOIN mentions m ON m.seq = c.seq
    WHERE c.ref = ? AND c.seq > ? ORDER BY c.seq`, ref, source.seq);
  for (const { sender, name } of edges) {
    if (!reached.has(sender)) continue;
    reached.add(name);
    if (!parents.has(name)) parents.set(name, new Set());
    parents.get(name)!.add(sender);
  }
  if (!reached.has(me.name) || (roots.has(me.name) && !b.hasDirectUserPost(ref, me))) {
    return `context_message_ids requires a message sent or cited directly to you ("${ref}" belongs to another conversation)`;
  }
  // A new edge closes a cycle exactly when its target can already reach the caller.
  // Also block every original addressee, including co-recipients on another branch.
  const upstream = new Set<string>([me.name]);
  for (const name of upstream) {
    for (const parent of parents.get(name) ?? []) upstream.add(parent);
  }
  const blocked = targets.find(name => roots.has(name) || upstream.has(name));
  if (blocked) return `circular citation of ${ref} to @${blocked}. Send a separate report with auto_attach: false.`;
}

/** Resolve original user posts and the caller's own context strictly from server records. */
export function resolveContextMessages(b: Board, me: Row, rawIds: unknown, defaultChannel: string, automatic: boolean, targets: string[]): ResolvedContext | undefined {
  if (rawIds === undefined || rawIds === null) return undefined;
  if (!Array.isArray(rawIds)) return refuse("context_message_ids must be an array of message IDs");
  if (rawIds.length === 0) return undefined;
  if (rawIds.length > 8) return refuse("context_message_ids allows at most 8 message IDs");

  const MAX_EACH = 24_000;
  const MAX_TOTAL = 32_000;
  const ownChannel = b.chatChannel(me);
  const seen = new Set<string>();
  const items: CitedItem[] = [];
  let totalChars = 0;

  for (const raw of rawIds) {
    if (typeof raw !== "string" || !raw.trim()) {
      return refuse("each entry in context_message_ids must be a non-empty message ID string (channel#seq, #seq, or msg_<n>)");
    }
    const token = raw.trim();
    const msgMatch = /^msg_(\d+)$/i.exec(token);
    if (msgMatch) {
      const canonical = `msg_${msgMatch[1]}`;
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      const row = b.one("SELECT id, agent, text FROM user_messages WHERE id = ?", canonical)
        ?? refuse(`message "${token}" not found`);
      if (String(row.agent) !== String(me.name)) {
        return refuse(`context_message_ids can only cite ${person.name}'s messages or your own messages ("${canonical}" belongs to @${row.agent})`);
      }
      const rawText = String(row.text ?? "").replace(/\r\n?/g, "\n").trim();
      if (!rawText) return refuse(`message "${canonical}" has no text to cite`);
      const clipped = rawText.length > MAX_EACH ? `${rawText.slice(0, MAX_EACH)}\n… (truncated)` : rawText;
      totalChars += clipped.length;
      if (totalChars > MAX_TOTAL) return refuse(`cited messages exceed ${MAX_TOTAL} characters combined`);
      items.push({ from: String(me.name), ref: canonical, text: clipped });
      continue;
    }

    const postMatch = /^(?:([a-z0-9][a-z0-9-]*))?#(\d+)$/i.exec(token);
    if (!postMatch || !Number.isSafeInteger(Number(postMatch[2]))) {
      return refuse(`"${token}" is not a valid message ID (expected channel#seq, #seq, or msg_<n>)`);
    }
    const n = Number(postMatch[2]);
    let found: Row | undefined;
    if (postMatch[1]) {
      const ch = postMatch[1].toLowerCase();
      found = b.one("SELECT seq, channel, n, sender, text FROM posts WHERE channel = ? AND n = ?", ch, n);
    } else {
      found = b.one("SELECT seq, channel, n, sender, text FROM posts WHERE channel = ? AND n = ?", ownChannel, n);
      if (!found && defaultChannel && defaultChannel !== ownChannel) {
        found = b.one("SELECT seq, channel, n, sender, text FROM posts WHERE channel = ? AND n = ?", defaultChannel, n);
      }
    }
    if (automatic && found?.sender !== person.id) return undefined;
    const row = found ?? refuse(`message "${token}" not found`);
    const canonical = `${row.channel}#${row.n}`;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const sender = String(row.sender ?? "");
    if (sender !== person.id && sender !== String(me.name)) {
      return refuse(`context_message_ids can only cite ${person.name}'s messages or your own messages ("${canonical}" was authored by @${sender})`);
    }
    if (sender === person.id) {
      const reason = citationBlock(b, me, row, canonical, targets);
      if (reason && automatic) return undefined;
      if (reason) return refuse(reason);
    }
    const rawText = String(row.text ?? "").replace(/\r\n?/g, "\n").trim();
    if (!rawText) return refuse(`message "${canonical}" has no text to cite`);
    const clipped = rawText.length > MAX_EACH ? `${rawText.slice(0, MAX_EACH)}\n… (truncated)` : rawText;
    totalChars += clipped.length;
    if (totalChars > MAX_TOTAL) return refuse(`cited messages exceed ${MAX_TOTAL} characters combined`);
    items.push({ from: sender, ref: canonical, text: clipped });
  }

  const humanItems = items.filter((item) => item.from === person.id);
  if (!humanItems.length) {
    return refuse(`context_message_ids must include at least one message from ${person.name} (you may also include your own adjacent message IDs for context)`);
  }
  return {
    items,
    cite: humanItems.map((item) => item.text).join("\n\n"),
    citeRef: humanItems.map((item) => item.ref).join(", "),
  };
}

function handoffContext(b: Board, me: Row, args: Row, channel: string, immediate: boolean, targets: string[]) {
  const enabled = parseOr(AutoAttach, args.auto_attach ?? b.policies.autoAttach, refuse);
  const automatic = enabled && immediate && args.context_message_ids == null
    && me.working && me.turn_source === "person" && Boolean(me.turn_message_id);
  const cited = resolveContextMessages(b, me, automatic ? [me.turn_message_id] : args.context_message_ids, channel, automatic, targets);
  const citeNote = cited ? ` (${automatic ? "auto-attached" : "citing"} ${cited.citeRef})` : "";
  return { cited, citeNote };
}

/** Network entry points can yield between search pages without holding a board transaction. */
export async function callTool(b: Board, me: Row, name: string, args: Row, signal: AbortSignal): Promise<ToolResult> {
  if (name !== "search_conversations") return b.call(me, name, args);
  try {
    return { text: JSON.stringify(await search(b, args, signal, me)), isError: false };
  } catch (error) {
    if (error instanceof Refusal) return { text: error.message, isError: true };
    throw error;
  }
}

export function call(b: Board, me: Row, tool: string, args: Row): ToolResult {
  try {
    const handler = (b.tools as Record<string, (me: Row, args: Row) => ToolReturn>)[tool];
    if (!handler) refuse(`no tool named ${tool}`);
    if (me.archived_at && tool === "spawn") refuse("unarchive before spawning");
    if (me.archived_at && ((tool === "subscribe" && args.channel && !args.remove) ||
        (tool === "watch_ci" && !args.remove) || (tool === "post" && args.at) ||
        (tool === "no_reply_needed" && args.reason === "holding_updates"))) {
      refuse("unarchive before scheduling or subscribing");
    }
    const res = handler(me, args ?? {});
    return typeof res === "string"
      ? { text: res, isError: false }
      : { text: res.text, isError: false, ...(res._meta ? { _meta: res._meta } : {}) };
  } catch (error) {
    if (error instanceof Refusal) {
      if (["send_message", "post_widget", "request_decision"].includes(tool)) {
        b.sql.exec("UPDATE agents SET turn_last_send_err = ?, messaging_active = 1 WHERE name = ?", error.message.slice(0, 300), me.name);
      }
      return { text: error.message, isError: true };
    }
    throw error;
  }
}

export function resolveSender(b: Board, ref: unknown): string {
  const wanted = String(ref ?? "").trim().replace(/^@/, "");
  if (!wanted) refuse("from cannot be empty");
  if (wanted.toLowerCase() === person.id) return person.id;
  if (wanted.toLowerCase() === SYSTEM) return SYSTEM;
  return b.existing(wanted).name;
}

export function nextUserMessageSeq(b: Board): number {
  return (Number(b.one("SELECT max(seq) AS m FROM user_messages")?.m) || 0) + 1;
}

export function createTools(b: Board) {
  function send(me: Row, args: Row, widget?: PostWidget["widget"], checkDensity = true): ToolReturn {
    const text = String(args.text ?? "").trim();
    if (!text) refuse("text is required");
    const card = cardOf(args.card);
    const cardDesign = designOf(args.card_design);
    checkCard(card, cardDesign, text, args.card_as_is, checkDensity);
    const attached = parseOr(AttachedOutputsInput, args.attached_outputs, refuse);
    const suggested = normalizeSuggestedReplies(args.suggested_replies);
    const lastMessage = args.last_message === true;
    const notify = args.notify === false ? 0 : 1;

    const rawRefs = list(args.referenced_agent_ids);
    const refIds: string[] = [];
    const seenRefs = new Set<string>();
    for (const r of rawRefs) {
      const resolved = b.find(r);
      const canonical = resolved ? String(resolved.name) : r.replace(/^@/, "").trim();
      if (canonical && !seenRefs.has(canonical)) {
        seenRefs.add(canonical);
        refIds.push(canonical);
        if (refIds.length >= 3) break;
      }
    }

    const storeDecisions = prepareDecisions(b, me, args);
    const bubbles = splitMessageBubbles(text, Boolean(card || widget), b.policies.maxBubbles);
    if (!bubbles.length && attached.length) bubbles.push(text); // Keep the attachment editable.
    if (!bubbles.length) refuse("Include text beyond horizontal rules or attach an output");
    const baseSeq = nextUserMessageSeq(b);
    const headId = `msg_${baseSeq}`;
    const channel = b.chatChannel(me);
    const ts = b.now();
    const ids: string[] = [];

    b.atomic(() => {
      for (let i = 0; i < bubbles.length; i += 1) {
        const seq = baseSeq + i;
        const id = `msg_${seq}`;
        ids.push(id);
        const isFirst = i === 0;
        const isLast = i === bubbles.length - 1;
        b.sql.exec(
          `INSERT INTO user_messages (id, seq, agent, channel, head_id, seq_in_batch, text, referenced_agent_ids, suggested_replies, attached_outputs, card, card_design, widget, last_message, notify, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, seq, me.name, channel, headId, i, bubbles[i],
          JSON.stringify(isFirst ? refIds : []),
          JSON.stringify(isLast ? suggested : []),
          JSON.stringify(isLast ? attached : []),
          isLast && card ? JSON.stringify(card) : "",
          isLast && cardDesign ? JSON.stringify(cardDesign) : "",
          widget ? JSON.stringify(widget) : "",
          isLast && lastMessage ? 1 : 0,
          notify,
          ts + i * 60,
          ts + i * 60,
        );
      }

      storeDecisions(ids[ids.length - 1]);
      b.recordChat(String(me.name), channel, text, [person.id], undefined, args.card_design ? headId : "");
    });
    if (args.revises_message_id) b.link.onDecisionChanged?.(args.revises_message_id);
    const nextOutcome = lastMessage ? "answered" : (me.turn_outcome === "answered" ? "answered" : "interim_sent");
    const closedTurn = lastMessage ? (Number(me.turn) || 0) : (Number(me.closed_turn) || 0);
    const wasLegacy = Number(me.messaging_active) !== 1;
    b.sql.exec(
      "UPDATE agents SET turn_outcome = ?, turn_last_send_err = '', holding_due = 0, holding_max = 0, closed_turn = ?, closed_at = coalesce(closed_at, ?), messaging_active = 1 WHERE name = ?",
      nextOutcome, closedTurn, lastMessage ? b.now() : null, me.name,
    );
    const closing = notify && me.archived_at && archiveReply(b, me);
    if (closing && !closing.closed && !closing.delivered) closing.id = headId;
    if (wasLegacy || closing) b.names(String(me.machine));

    progress(b, me, nextOutcome === "answered" ? "answered" : "interim");
    // External clients have no runner lifecycle. A local tool call can also race ahead of own_turn.
    if (me.machine === "external" || (!me.working && lastMessage)) b.finishChat(me.name);
    else if (!me.working) b.link.alarm?.(ts + CHAT_GRACE);
    const idList = ids.join(", ");
    const countNote = bubbleCountNote(text, ids.length);
    if (lastMessage) {
      return {
        text: `Sent ${idList}${countNote}. This ends your turn—stop now without calling more tools.`,
        _meta: END_TURN_META,
      };
    }
    return `Sent interim ${idList}${countNote}. Continue your work. Set last_message=true on the final message, decision or widget, or call no_reply_needed.`;
  }

  return {
    close_decision: (me: Row, args: Row) => closeDecision(b, me, args),
    request_decision: (me: Row, args: Row) => send(me, parseOr(LiveRequestDecision, args, refuse), undefined, false),
    post_widget: (me: Row, args: Row) => {
      if (!Object.keys(args).length) return widgetReference;
      const { widget, ...message } = parseOr(PostWidget, args, refuse);
      return send(me, message, widget);
    },
    send_message: (me: Row, args: Row): ToolReturn => {
      const allowed = new Set(["text", "decision_ids", "last_message", "referenced_agent_ids", "suggested_replies", "attached_outputs", "notify"]);
      for (const key of Object.keys(args)) {
        if (!allowed.has(key)) refuse(`send_message does not accept ${key}`);
      }
      if (args.last_message !== undefined && typeof args.last_message !== "boolean") refuse("last_message must be boolean");
      return send(me, args);
    },

    no_reply_needed: (me: Row, args: Row): ToolReturn => {
      for (const key of Object.keys(args)) {
        if (key !== "reason" && key !== "note") refuse(`no_reply_needed does not accept ${key}`);
      }
      const reasonRaw = args.reason === undefined || args.reason === null || args.reason === ""
        ? "nothing_to_add"
        : String(args.reason).trim();
      if (!(NO_REPLY_REASONS as readonly string[]).includes(reasonRaw)) {
        refuse(`reason must be one of ${NO_REPLY_REASONS.join(", ")}`);
      }
      const nextOutcome = me.turn_outcome === "answered" ? "answered" : "no_reply";
      let holdingDue = Number(me.holding_due) || 0;
      let holdingMax = Number(me.holding_max) || 0;
      if (reasonRaw === "holding_updates") {
        const nowTs = b.now();
        holdingMax = holdingMax > nowTs ? holdingMax : nowTs + b.policies.holdingMaxMinutes * 60_000;
        holdingDue = holdingMax;
        b.link.alarm?.(holdingDue);
      }
      const wasLegacy = Number(me.messaging_active) !== 1;
      b.sql.exec(
        "UPDATE agents SET turn_outcome = ?, turn_last_send_err = '', holding_due = ?, holding_max = ?, closed_turn = ?, closed_at = coalesce(closed_at, ?), messaging_active = 1 WHERE name = ?",
        nextOutcome, holdingDue, holdingMax, Number(me.turn) || 0, b.now(), me.name,
      );
      if (wasLegacy) b.names(String(me.machine));
      progress(b, me, "no_reply");
      if (!me.working) b.finishChat(me.name);
      const holdingNote = reasonRaw === "holding_updates"
        ? ` You will be woken automatically after ${b.policies.holdingQuietMinutes} min of user silence following a message or at most ${b.policies.holdingMaxMinutes} min after the first hold.`
        : "";
      return {
        text: `Confirmed (no_reply_needed: ${reasonRaw}).${holdingNote} Stop now without calling more tools.`,
        _meta: END_TURN_META,
      };
    },

    update_message: (me: Row, args: Row): string => {
      for (const key of Object.keys(args)) {
        if (!["message_id", "text", "card", "card_design", "card_as_is"].includes(key)) refuse(`update_message does not accept ${key}`);
      }
      const messageId = String(args.message_id ?? "").trim();
      if (!messageId) refuse("message_id is required");
      const existing = b.one("SELECT * FROM user_messages WHERE id = ?", messageId) ?? refuse(`no message with id "${messageId}"`);
      if (String(existing.agent) !== String(me.name)) refuse(`message "${messageId}" does not belong to @${me.name}`);
      if (b.one("SELECT 1 FROM decisions WHERE message_id=?", messageId)) refuse("Use revises_message_id to replace a decision");
      if (args.text === undefined && args.card === undefined && args.card_design === undefined) {
        refuse("provide at least one of text, card, or card_design to update");
      }
      const nextText = args.text !== undefined ? String(args.text).trim() : String(existing.text);
      if (!nextText) refuse("text cannot be empty");
      const nextCard: Card | undefined = args.card !== undefined ? cardOf(args.card) : (existing.card ? JSON.parse(String(existing.card)) : undefined);
      const nextDesign: CardDesign | undefined = args.card_design !== undefined
        ? parseOr(EditableCardDesign.nullable(), args.card_design, refuse) ?? undefined
        : (existing.card_design ? JSON.parse(String(existing.card_design)) : undefined);
      if (existing.widget && (nextCard || nextDesign || utf8Bytes(nextText) > 1024)) refuse("Widgets only support preview edits up to 1024 bytes");
      checkCard(nextCard, nextDesign, nextText, args.card_as_is, args.card !== undefined);
      b.sql.exec(
        "UPDATE user_messages SET text = ?, card = ?, card_design = ?, updated_at = ? WHERE id = ?",
        nextText,
        nextCard ? JSON.stringify(nextCard) : "",
        nextDesign ? JSON.stringify(nextDesign) : "",
        b.now(),
        messageId,
      );
      return `Updated ${messageId}.`;
    },

    forward: (): ToolReturn => {
      return refuse("The forward tool was removed. Use post(..., context_message_ids=[...]) or spawn(..., context_message_ids=[...]) instead.");
    },

    routines: (me: Row, args: Row) => JSON.stringify(manage(b, "routines", args, me.name)),
    webhooks: (me: Row, args: Row) => JSON.stringify(manage(b, "webhooks", args, me.name)),
    cancel_scheduled: (me: Row, args: Row) => {
      const key = parseOr(ScheduleKey, args.replace_key, refuse);
      if (!b.one("SELECT 1 FROM later WHERE sender = ? AND replace_key = ?", me.name, key)) {
        return "No pending post for that key.";
      }
      b.sql.exec("DELETE FROM later WHERE sender = ? AND replace_key = ?", me.name, key);
      b.names();
      return "Cancelled the scheduled post.";
    },

    post: (me: Row, args: Row) => {
      if ("cite" in args || "forward" in args) {
        refuse("post no longer accepts cite or forward. Pass context_message_ids on post or spawn instead.");
      }
      const text = String(args.text ?? "").trim();
      const title = oneLine(args.title);
      const channel = b.channel(args.channel);
      const hasAt = args.at !== undefined && args.at !== null && args.at !== "";
      const recipients = list(args.to);
      const targets = recipients.map(t => b.find(t.replace(/^@/, "").trim())?.name).filter(Boolean);
      const hasPeer = targets.some(name => name !== me.name);
      const { cited, citeNote } = handoffContext(b, me, args, channel, !hasAt && hasPeer, targets);
      if (!title || (!text && !cited)) refuse("title and text are required");
      if (hasAt && cited) {
        refuse("post(at=...) cannot include context_message_ids; scheduled wake-ups must not carry user-message authority");
      }
      if (cited && !hasPeer) {
        refuse("context_message_ids requires at least one existing recipient other than yourself in `to`");
      }
      const { replace_key: key, private: privateWake } = parseOr(ScheduleOptions, args, refuse);
      if (privateWake) {
        if (recipients.length !== 1 || b.find(recipients[0].replace(/^@/, "").trim())?.name !== me.name) {
          refuse("private requires only yourself in to");
        }
        recipients[0] = me.name;
      }
      if (hasAt) {
        const at = Date.parse(String(args.at));
        if (!Number.isFinite(at)) refuse("at is a time with its zone, such as 2026-11-30T14:30+08:00");
        if (at > b.now()) {
          b.sql.exec(
            `INSERT INTO later (sender, channel, title, text, recipients, at, replace_key, private_wake)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(sender, replace_key) DO UPDATE SET channel=excluded.channel, title=excluded.title,
               text=excluded.text, recipients=excluded.recipients, at=excluded.at, private_wake=excluded.private_wake`,
            me.name, channel, title, text, JSON.stringify(recipients), at, key ?? null, privateWake ? 1 : 0,
          );
          b.link.alarm?.(at);
          b.names();
          if (privateWake) return `Will wake you privately at ${stamp(at)} (UTC+8). No channel post will be created.`;
          return `Will post in ${channel} at ${stamp(at)} (UTC+8)${recipients.length ? ` and wake ${recipients.join(", ")}` : ""}. Nothing is posted until then, and it is cleared if you are killed via update(kill=true).`;
        }
      }
      if (key || privateWake) refuse("replace_key and private require a future at time");
      const made = b.post(me.name, channel, title, text, recipients, false, cited);
      const says: Record<string, string> = {
        deferred: "will be woken with your replies at the end of your turn",
        idle: "was idle and is woken now", working: "is working and gets it when its turn ends",
        offline: "is offline and gets it when its machine reconnects",
        unknown: "is not an agent on the board and got nothing (see `agents`)",
      };
      const to = Object.entries(made.to ?? {}).map(([name, state]) => `@${name} ${says[state] ?? state}.`);
      const subNote = made.sub?.length ? `Subscribers woken: ${made.sub.map((n) => `@${n}`).join(", ")}.` : "";
      const summary = [to.join(" "), subNote].filter(Boolean).join(" ") || "It woke nobody.";
      const lines = [`Posted ${channel}#${made.seq}${citeNote}. ${summary}`];
      const named = mentions(text).filter((name) => name !== me.name && !(name in (made.to ?? {})) && b.agent(name));
      if (named.length) lines.push(`${named.map((n) => `@${n}`).join(", ")} ${named.length > 1 ? "are" : "is"} named in the text but not in \`to\`, so not woken. Post again with \`to\` if ${named.length > 1 ? "they have" : "it has"} to act.`);
      return lines.join("\n");
    },

    read: (me: Row, args: Row) => {
      const cited = list(args.seqs);
      const since = cited.length ? undefined : integer(args.since, "since");
      const options = parseOr(ChannelReadOptions, cited.length ? {} : args, refuse);
      const limit = options.limit ?? PAGE;
      const query = options.query;
      const from = !cited.length && args.from != null && String(args.from).trim() ? resolveSender(b, args.from) : undefined;
      const channel = cited.length && cited.every((c) => c.includes("#") && !c.startsWith("#")) ? "" : b.channel(args.channel);
      let rows: Row[];
      let more = false;
      if (cited.length) {
        rows = cited.flatMap((text) => {
          const [, other, n] = /^(?:(.+)#)?(\d+)$/.exec(text.replace(/^#/, "")) ?? refuse(`"${text}" is not a post: write 12, or channel#12 for another channel`);
          return b.all("SELECT * FROM posts WHERE channel = ? AND n = ?", other ? b.channel(other) : channel, Number(n));
        });
      } else {
        const where = ["channel = ?"];
        const bindings: unknown[] = [channel];
        if (from) { where.push("sender = ?"); bindings.push(from); }
        if (since !== undefined) { where.push("n > ?"); bindings.push(since); }
        if (query) {
          const dates = new Set<string>();
          const keyword = query.replace(/(?:^|\s)(after|before):(\S+)(?=\s|$)/g, (_, edge: string, date: string) => {
            const ts = Date.parse(date + "T00:00:00+08:00");
            if (dates.has(edge) || !Number.isFinite(ts) || stamp(ts).slice(0, 10) !== date) {
              refuse("query accepts one after:YYYY-MM-DD and one before:YYYY-MM-DD");
            }
            dates.add(edge);
            where.push(edge === "after" ? "ts >= ?" : "ts < ?");
            bindings.push(ts);
            return "";
          }).trim();
          if (keyword) {
            where.push("(instr(lower(title), lower(?)) OR instr(lower(text), lower(?)))");
            bindings.push(keyword, keyword);
          }
        }
        const fields = options.titles_only ? "seq, channel, n, sender, title, ts" : "*";
        const order = since === undefined ? "DESC" : "ASC";
        rows = b.all(`SELECT ${fields} FROM posts WHERE ${where.join(" AND ")} ORDER BY n ${order} LIMIT ?`,
          ...bindings, since === undefined ? limit : limit + 1);
        if (since === undefined) rows.reverse();
        more = rows.length > limit;
        rows = rows.slice(0, limit);
      }
      let body = "";
      let budgetTrimmed = false;
      if (cited.length) {
        body = rows.length ? format.posts(b, rows, channel) : "";
      } else if (rows.length) {
        const rendered = rows.map((p) => ({ row: p, text: format.formatPost(b, p, channel, READ_POST_CHARS) }));
        const kept: { row: Row; text: string }[] = [];
        let used = 0;
        if (since === undefined) {
          for (let i = rendered.length - 1; i >= 0; i--) {
            const add = rendered[i].text.length + (kept.length ? 2 : 0);
            if (kept.length && used + add > READ_TOTAL_CHARS) break;
            kept.push(rendered[i]);
            used += add;
          }
          kept.reverse();
          budgetTrimmed = kept.length < rendered.length;
        } else {
          for (let i = 0; i < rendered.length; i++) {
            const add = rendered[i].text.length + (kept.length ? 2 : 0);
            if (kept.length && used + add > READ_TOTAL_CHARS) {
              more = true;
              break;
            }
            kept.push(rendered[i]);
            used += add;
          }
        }
        rows = kept.map((k) => k.row);
        body = kept.map((k) => k.text).join("\n\n");
      }
      for (const seen of new Set(rows.map((p) => p.channel).concat(channel || []))) b.touch(me.name, seen);
      const head = channel ? b.head(channel) : 0;
      const fromLabel = (from ? ` from ${from}` : "") + (query ? " matching query" : "");
      const about = cited.length ? ""
        : !rows.length ? (since !== undefined ? `No posts${fromLabel} after #${since}; the newest is #${head}.` : `No posts${fromLabel}; the newest is #${head}.`)
        : since === undefined
          ? (from || query
            ? `Latest ${rows.length} post${rows.length === 1 ? "" : "s"}${fromLabel} (channel newest is #${head}).${budgetTrimmed ? " Older ones omitted to fit output limit: read with since." : ""}`
            : rows[0].n > 1 ? `The latest ${rows.length} of ${head} posts. Older ones: read with since.` : `All ${head} post${head === 1 ? "" : "s"}.`)
        : `Posts${fromLabel} after #${since}; the newest is #${head}.`;
      const tail = more ? [`More posts follow: read again with since=${rows[rows.length - 1].n}.`] : [];
      return [...(channel ? [`# ${channel}`] : []), ...(about ? [about] : []), ...(body ? [body] : []), ...tail].join("\n\n");
    },

    watch_ci: (me: Row, args: Row) => watchCI(b, me.name, args),
    subscribe: (me: Row, args: Row) => {
      const hasChannel = args.channel !== undefined && args.channel !== null && String(args.channel).trim() !== "";
      const hasFrom = args.from !== undefined && args.from !== null && String(args.from).trim() !== "";
      const remove = args.remove === true || args.remove === "true";
      const once = args.once === true || args.once === "true";
      const sinceArg = integer(args.since, "since");
      if (!hasChannel && !hasFrom && !remove && !once && sinceArg === undefined) {
        const subs = b.subsOf(me.name);
        return subs.length
          ? `Active subscriptions:\n${subs.map((s) => `- ${format.formatSub(s)}`).join("\n")}`
          : "No active subscriptions.";
      }
      // "*" is every channel, for one sender only (the memory maintainer follows the person's words everywhere).
      const every = String(args.channel ?? "").trim() === "*";
      const rawChannel = every ? "*" : channelOf(String(args.channel ?? "")) ?? refuse("channel is required");
      const sender = hasFrom ? resolveSender(b, args.from) : "";
      if (every && sinceArg !== undefined) refuse('since numbers posts within one channel; leave it out with channel "*"');
      if (every && !sender && !remove) refuse(`channel "*" needs from: subscribe to one sender's posts in every channel (from="${person.id}")`);
      if (remove) {
        const before = b.subsOf(me.name).length;
        if (hasFrom) b.sql.exec("DELETE FROM subscriptions WHERE agent = ? AND channel = ? AND sender = ?", me.name, rawChannel, sender);
        else b.sql.exec("DELETE FROM subscriptions WHERE agent = ? AND channel = ?", me.name, rawChannel);
        const removed = before - b.subsOf(me.name).length;
        return removed
          ? `Unsubscribed from ${rawChannel}${sender ? ` (from ${sender})` : ""}.`
          : `No matching subscription for ${rawChannel}${sender ? ` (from ${sender})` : ""}.`;
      }
      const channel = rawChannel === me.name || every ? rawChannel : b.channel(rawChannel);
      const existing = b.one("SELECT * FROM subscriptions WHERE agent = ? AND channel = ? AND sender = ?", me.name, channel, sender);
      const since = sinceArg !== undefined
        ? (b.one("SELECT max(seq) AS seq FROM posts WHERE channel = ? AND n <= ?", channel, sinceArg)?.seq ?? 0)
        : existing && !existing.chat_only ? Number(existing.since) : every ? Number(b.one("SELECT max(seq) AS seq FROM posts")?.seq ?? 0) : b.headSeq(channel);
      const keep = existing && sinceArg === undefined;
      b.sql.exec(
        `INSERT INTO subscriptions (agent, channel, sender, since, chat_after, chat_since, once, created, wakes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]') ON CONFLICT (agent, channel, sender) DO UPDATE SET
         chat_only = 0, spawn_user = 0, since = excluded.since, chat_after = excluded.chat_after, chat_since = excluded.chat_since, once = excluded.once, wakes = '[]'`,
        me.name, channel, sender, since, keep ? existing.chat_after : since,
        keep ? existing.chat_since : sinceArg === undefined ? b.latestChatBatch() : 0, once ? 1 : 0, b.now(),
      );
      if (!every) b.touch(me.name, channel);
      const label = format.formatSub({ channel, sender, once: once ? 1 : 0 });
      if (once) return `Subscribed to ${label}${sinceArg !== undefined ? ` after #${sinceArg}` : ""}. End your turn now: the next matching post wakes you once.`;
      return existing && !existing.chat_only && sinceArg === undefined && Boolean(existing.once) === once
        ? `Already subscribed to ${label}.`
        : `Subscribed to ${label}${sinceArg !== undefined ? ` after #${sinceArg}` : ""}. Matching posts will wake you.`;
    },

    spawn: (me: Row, args: Row) => {
      const subscribe = parseOr(SpawnSubscribe, args.subscribe, refuse);
      const brief = String(args.brief ?? "").trim();
      const briefTitle = oneLine(args.brief_title);
      const required = "id, name, brief_title, channel and brief are required";
      const channel = channelOf(String(args.channel ?? "")) ?? refuse(`${required}; a channel is letters, digits and hyphens`);
      if (!String(args.id ?? "").trim() || !oneLine(args.name) || !brief || !briefTitle) refuse(required);
      const id = args.id;
      if (typeof id !== "string" || id.length > 24 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
        refuse("Choose an id of 1–24 lowercase letters or digits with single hyphens between words.");
      }
      if (RESERVED.has(id)) refuse(`The id ${id} is reserved. Choose another id.`);
      if (b.agent(id)) refuse(`The id ${id} is taken. Reuse @${id} with post or choose another id.`);
      const head = b.head(channel);
      if (head && !b.one("SELECT 1 FROM seen WHERE agent = ? AND channel = ?", me.name, channel)) {
        refuse(`A channel named ${channel} already exists (${head} posts) and you have not read it. Call read(channel="${channel}") first: if it is the right place for this agent, spawn again with the same channel; if it is someone else's work, choose another name.`);
      }
      const repos = b.availableRepos();
      const rawRepo = args.repo === undefined || args.repo === null ? "" : String(args.repo).trim();
      let repo = "";
      if (!rawRepo) {
        const choices = [...repos, "none"].join(", ");
        refuse(`repo is required. Choose one of: ${choices} (use "none" for non-code tasks).`);
      } else if (rawRepo.toLowerCase() === "none") {
        repo = "";
      } else if (repos.includes(rawRepo)) {
        repo = rawRepo;
      } else {
        const known = repos.length ? repos.join(", ") : "(none configured in environment.repos)";
        refuse(`unknown repo "${rawRepo}". Available repos: ${known}, or "none" for non-code tasks.`);
      }
      const place = b.defaultPlace();
      const model = b.model(args.model, me, place.machine);
      if (args.compact_at !== undefined) {
        refuse(`Per-agent compact_at is no longer supported. The shared compaction threshold is ${b.policies.compactTokens} tokens. Board policies can override it per engine.`);
      }

      // Resolve pin target and optional badge look before inserting so invalid inputs refuse cleanly.
      let pinTarget = "none";
      if (args.pin !== undefined && args.pin !== null && String(args.pin).trim() !== "") {
        pinTarget = pins.resolvePinTarget(b, "", args.pin);
      }
      const initialLook = lookOf(args);

      if ("cite" in args || "forward" in args) {
        refuse("spawn no longer accepts cite or forward. Pass context_message_ids instead.");
      }
      const { cited, citeNote } = handoffContext(b, me, args, channel, true, [id]);
      const a = b.create(id, place, model, channel, repo);
      b.sql.exec("UPDATE agents SET display_name = ?, brief_title = ?, spawned_by = ? WHERE name = ?", oneLine(args.name), briefTitle, me.name, a.name);
      if (Object.keys(initialLook).length) {
        b.restyle(b.agent(a.name)!, initialLook);
      }
      if (pinTarget !== "none") {
        b.setPin(String(a.name), pinTarget);
      }
      ensureLook(b, String(a.name));
      if (subscribe) {
        const since = b.headSeq(channel);
        for (const sender of [person.id, a.name]) {
          b.sql.exec(
            "INSERT OR IGNORE INTO subscriptions (agent, channel, sender, since, chat_after, chat_since, chat_only, spawn_user, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            me.name, channel, sender, since, since, b.latestChatBatch(), Number(sender !== person.id), Number(sender === person.id), b.now(),
          );
        }
      }
      const { seq, to } = b.post(me.name, channel, briefTitle, brief, [a.name], false, cited);
      const state = to?.[a.name] === "offline" ? `${place.machine} is offline: it starts when the machine reconnects.` : "It is working on it now.";
      const shown = pinTarget === "none"
        ? "Not pinned: runs silently in the background (no notifications)."
        : pinTarget === "toplevel"
          ? `Pinned at top level in ${person.name}'s sidebar (notifies ${person.name}).`
          : `Pinned under @${pinTarget} in ${person.name}'s sidebar.`;
      return `Started @${a.name} on ${place.machine}:${a.cwd} with ${model.engine}/${model.model}. Its brief is ${channel}#${seq}${citeNote}. ${state} ${shown}`;
    },

    agents: (me: Row, args: Row) => {
      const channel = args.channel ? b.channel(args.channel) : undefined;
      const showAll = args.all === true || args.all === "true";
      const subsSet = b.subscribedAgents();
      const wakesMap = b.upcomingWakes();
      const now = b.now();
      const lastPostMap = new Map<string, number>();
      for (const r of b.all("SELECT a.name, p.ts FROM agents a JOIN posts p ON p.seq = a.last_post")) {
        lastPostMap.set(String(r.name), Number(r.ts) || 0);
      }
      const archived: Row[] = [];
      const visible = (a: Row) => {
        a.status = a.archived_at ? "archived" : (args.statuses instanceof Map && args.statuses.get(a.name))
          || (a.working ? "working" : a.turn_outcome === "failed" ? "failed" : "idle");
        if (!a.archived_at) return true;
        archived.push(a);
        return false;
      };
      const enrich = (a: Row) => {
        const n = String(a.name);
        const lastActive = Math.max(Number(a.created) || 0, Number(a.last_step_at) || 0, lastPostMap.get(n) ?? 0);
        const active = a.status !== "idle" || subsSet.has(n) || wakesMap.has(n);
        const pinned = String(a.pin || "none") !== "none";
        return { a, lastActive, active, pinned };
      };
      const sortEnriched = (rows: ReturnType<typeof enrich>[]) => rows.sort((x, y) =>
        (Number(!x.active) - Number(!y.active))
        || (Number(!x.pinned) - Number(!y.pinned))
        || (y.lastActive - x.lastActive)
        || String(x.a.name).localeCompare(String(y.a.name)),
      );

      const sections: string[] = [];
      if (channel) {
        const rows = sortEnriched(
          b.all(
            `SELECT *, ${LAST_STEP} FROM agents WHERE (name IN (SELECT sender FROM posts WHERE channel = ?)
               OR name IN (SELECT m.name FROM mentions m JOIN posts p ON p.seq = m.seq WHERE p.channel = ?))`,
            channel, channel,
          ).filter(visible).map(enrich),
        );
        const body = rows.map((r) => b.record(r.a, me)).join("\n") || "None.";
        sections.push(`## Agents in ${channel}`, body);
      } else {
        const allRows = sortEnriched(b.all(`SELECT *, ${LAST_STEP} FROM agents`).filter(visible).map(enrich));
        const filtered = showAll
          ? allRows
          : allRows.filter((r) => r.a.name === me.name || r.active || r.pinned || (now - r.lastActive <= RECENT_ACTIVE_MS));
        const shown = showAll ? filtered : filtered.slice(0, AGENTS_DEFAULT_LIMIT);
        const activeOrPinned = shown.filter((r) => r.a.name === me.name || r.active || r.pinned);
        const recentIdle = shown.filter((r) => r.a.name !== me.name && !r.active && !r.pinned);
        sections.push(
          "## Active & Pinned",
          activeOrPinned.map((r) => b.record(r.a, me)).join("\n") || "None.",
        );
        if (recentIdle.length) {
          sections.push("## Recent", recentIdle.map((r) => format.line(b, r.a, me)).join("\n"));
        }
        const omitted = allRows.length - shown.length;
        if (omitted > 0) {
          sections.push(`${omitted} older idle unpinned agent${omitted === 1 ? "" : "s"} omitted (pass all=true to list all; any tool still finds them by id, name or conversation id).`);
        }
      }
      if (archived.length) {
        sections.push(`## Archived (${archived.length})`, showAll
          ? archived.sort((x, y) => y.archived_at - x.archived_at).map(a => b.record(a, me)).join("\n")
          : "Collapsed; pass all=true to expand.");
      }
      const machines = b.machines();
      const defaults: string[] = [];
      const models: string[] = [];
      for (const machine of Object.values(machines)) {
        for (const [engine, info] of Object.entries(machine.engines)) {
          if (info.default) {
            const defLine = `- ${engine} -> ${info.default}`;
            if (!defaults.includes(defLine)) defaults.push(defLine);
          }
          for (const m of info.models) {
            const line = `- ${engine}/${m}${m === info.default ? " (default)" : ""}`;
            if (!models.includes(line)) models.push(line);
          }
        }
      }
      const repos = b.availableRepos();
      const repoLines = [...repos.map((r) => `- ${r}`), "- none (no repo, ~/workspace)"];
      return [
        ...sections,
        ...(defaults.length ? ["## Engine defaults (omit model to inherit, or pass bare engine name)", defaults.join("\n")] : []),
        "## Models (model)", models.join("\n") || "None.",
        "## Repos (repo)", repoLines.join("\n"),
      ].join("\n\n");
    },

    update: (me: Row, args: Row) => {
      if (args.recycle === true || args.recycle === "true") {
        refuse("recycle must be executed through Hub");
      }
      const a = args.agent ? b.existing(args.agent) : me;
      const model = args.model !== undefined ? b.model(args.model, a, a.machine) : undefined;
      if (args.compact_at !== undefined) {
        refuse(`Per-agent compact_at is no longer supported. The shared compaction threshold is ${b.policies.compactTokens} tokens. Board policies can override it per engine.`);
      }
      const targetModel = model ?? { engine: a.engine, model: a.model };
      const engineChanged = targetModel.engine !== a.engine;
      const machEngines = b.machines()[String(a.machine)]?.engines;
      const moving = engineChanged && !sameEngineFamily(a.engine, targetModel.engine, machEngines);
      if (moving) b.checkMove(a, a.machine);

      if (args.archived !== undefined) {
        if (![true, false, "true", "false"].includes(args.archived)) refuse("archived must be boolean");
        if (args.kill || args.stop || args.pin !== undefined || args.pin_folded !== undefined || moving) {
          refuse("change archive state separately from stop, kill, pin or engine moves");
        }
        if (a.name === b.link.homeAgent?.()) refuse("cannot archive home");
        if (b.userRecycling.has(a.name)) refuse("wait for the current recycle to finish before changing archive state");
      }
      // Validate pin target before writing anything.
      let pinTarget: string | undefined;
      if (args.pin !== undefined) {
        pinTarget = pins.resolvePinTarget(b, String(a.name), args.pin);
      }

      const look = lookOf(args);
      if (Object.keys(look).length && (!a.session_id || moving)) {
        refuse(moving
          ? `${a.name} is moving to a new conversation; change appearance after the new conversation starts`
          : `${a.name} has no conversation yet, so there is nothing to change in the app`);
      }

      const changed: string[] = [];
      let metaChanged = false;
      if (args.name !== undefined) {
        b.sql.exec("UPDATE agents SET display_name = ? WHERE name = ?", oneLine(args.name), a.name);
        b.retitle(a.name);
        b.names();
        metaChanged = true;
        changed.push(`name ${oneLine(args.name) || "cleared (the app shows the id)"}`);
      }
      if (args.brief_title !== undefined) {
        b.sql.exec("UPDATE agents SET brief_title = ? WHERE name = ?", oneLine(args.brief_title), a.name);
        metaChanged = true;
        changed.push(`brief title ${oneLine(args.brief_title)}`);
      }
      if (metaChanged && !("shape" in look)) {
        refreshAutoShape(b, String(a.name), !moving);
      }
      if (model) {
        changed.push(b.applyModel(a, model) === "moved"
          ? `engine ${model.engine}/${model.model}: a new conversation that picks up from its record starts now`
          : `model ${model.engine}/${model.model} from its next turn`);
      }

      const killed = args.kill === true || args.kill === "true";
      const stopped = args.stop === true || args.stop === "true";
      if (args.archived !== undefined) {
        if (args.archived === true || args.archived === "true") {
          b.archive(a, a.name === me.name);
          changed.push("archived");
        } else {
          b.reopen(a);
          changed.push("unarchived");
        }
      } else if (killed) {
        const res = b.kill(a);
        changed.push(`killed (cleared ${res.cleared.subs} sub(s), ${res.cleared.later} scheduled wake(s), ${res.cleared.inbox} queued inbox item(s))`);
      } else if (stopped) {
        b.stop(a);
        changed.push(a.working ? "its turn stopped (subscriptions and scheduled wakes kept)" : "stop: it was not in a turn");
      }

      if (pinTarget !== undefined) {
        const { promoted } = b.setPin(String(a.name), pinTarget);
        const desc = pinTarget === "none"
          ? "unpinned (no notifications)"
          : pinTarget === "toplevel"
            ? "pinned at top level"
            : `pinned under @${pinTarget}`;
        changed.push(promoted.length ? `${desc}; promoted ${promoted.map((p) => `@${p}`).join(", ")} to top level` : desc);
      }
      if (args.pin_folded !== undefined) {
        const folded = args.pin_folded === true || args.pin_folded === "true";
        const updated = b.setPinFolded(String(a.name), folded);
        changed.push(updated.pin === "toplevel" ? (folded ? "folded in sidebar" : "unfolded in sidebar") : "pin_folded ignored (not pinned at top level)");
      }

      if (Object.keys(look).length) {
        b.restyle(a, look);
        const now = JSON.parse(b.agent(a.name)!.look || "{}");
        b.link.send(a.machine, { type: "organize", session: a.session_id, shape: now.shape, color: now.color ?? "" });
        for (const key of ["shape", "color"] as const) {
          if (key in look) changed.push(look[key] ? `${key} ${look[key]}` : `${key} back to automatic`);
        }
      }

      return `${changed.length ? `Updated ${a.name}: ${changed.join("; ")}.` : `Nothing to change on ${a.name}.`}\n\n${b.record(b.agent(a.name)!, me)}`;
    },

    read_conversation: (_me: Row, args: Row) => {
      const a = b.existing(args.agent);
      const steps = integers(args.steps, "steps");
      const from = integer(args.from_step, "from_step");
      const before = integer(args.before_message, "before_message");
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const head = `# ${a.name}\n\n${b.state(a)}, ${a.engine}/${a.model}.`;
      if (args.only_messages === true || args.only_messages === "true") {
        if (steps?.length || from !== undefined) refuse("only_messages uses before_message instead of step numbers");
        return conversationMessages(b, a.name, head, query, before);
      }
      if (before !== undefined) refuse("before_message requires only_messages=true");
      const show = (s: Row, text: string) => `## Step ${s.step}, ${s.role}${s.tool ? ` ${s.tool}` : ""}\n\n${text}`;
      if (steps?.length) {
        const rows = b.all("SELECT step, role, tool, text, tool_io FROM steps WHERE agent = ? AND step IN (SELECT value FROM json_each(?)) ORDER BY step", a.name, JSON.stringify(steps));
        return [head, ...rows.map((s) => show(s, expandedStep(s)))].join("\n\n") + (rows.length ? "" : " No such steps.");
      }
      if (query) {
        const raw = from === undefined
          ? b.all(
            "SELECT step, role, tool, text FROM steps WHERE agent = ? AND (instr(lower(text), lower(?)) > 0 OR instr(lower(coalesce(tool, '')), lower(?)) > 0) ORDER BY step DESC LIMIT ?",
            a.name, query, query, PAGE + 1,
          )
          : b.all(
            "SELECT step, role, tool, text FROM steps WHERE agent = ? AND step >= ? AND (instr(lower(text), lower(?)) > 0 OR instr(lower(coalesce(tool, '')), lower(?)) > 0) ORDER BY step ASC LIMIT ?",
            a.name, from, query, query, PAGE + 1,
          );
        const more = raw.length > PAGE;
        const rows = from === undefined ? raw.slice(0, PAGE).reverse() : raw.slice(0, PAGE);
        if (!rows.length) {
          return `${head} No steps matching "${query}"${from !== undefined ? ` from step ${from}` : ""}.`;
        }
        const snippet = (text: string, max = 300) => {
          if (text.length <= max) return text;
          const idx = text.toLowerCase().indexOf(query.toLowerCase());
          if (idx < 0) return cut(text, max);
          const start = Math.max(0, idx - Math.floor(max / 3));
          const end = Math.min(text.length, start + max);
          const prefix = start > 0 ? "…" : "";
          const suffix = end < text.length ? ` … (${text.length} characters in full)` : "";
          return `${prefix}${text.slice(start, end)}${suffix}`;
        };
        const about = ` ${rows.length} step${rows.length === 1 ? "" : "s"} matching "${query}" (steps ${rows[0].step} to ${rows[rows.length - 1].step}); read_conversation with steps=[...] includes full step text and available tool previews.`;
        const tail = more
          ? [from === undefined
            ? `Older matches exist before step ${rows[0].step}: pass from_step=1 with query to scan forward from the start.`
            : `More matches follow: from_step=${rows[rows.length - 1].step + 1}.`]
          : [];
        return [head + about, ...rows.map((s) => show(s, snippet(String(s.text)))), ...tail].join("\n\n");
      }
      let rows = from === undefined
        ? b.all("SELECT step, role, tool, text FROM steps WHERE agent = ? ORDER BY step DESC LIMIT ?", a.name, PAGE).reverse()
        : b.all("SELECT step, role, tool, text FROM steps WHERE agent = ? AND step >= ? ORDER BY step LIMIT ?", a.name, from, PAGE + 1);
      const more = rows.length > PAGE;
      rows = rows.slice(0, PAGE);
      if (!rows.length) return `${head} No steps yet.`;
      const about = ` Steps ${rows[0].step} to ${rows[rows.length - 1].step}, each cut to about 300 characters; read_conversation with steps=[...] includes full step text and available tool previews.`;
      const tail = more ? [`More steps follow: from_step=${rows[rows.length - 1].step + 1}.`] : [];
      return [head + about, ...rows.map((s) => show(s, cut(s.text, 300))), ...tail].join("\n\n");
    },

    report_issue: (me: Row, args: Row) => {
      const singleLine = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
      const component = singleLine(args.component);
      const summary = singleLine(args.summary);
      if (!component || !summary) refuse("component and summary are required");
      if (component.length > 200) refuse("component must be at most 200 characters");
      if (summary.length > 1000) refuse("summary must be at most 1000 characters");
      const details = String(args.details ?? "").trim().slice(0, 4000);
      const normKey = JSON.stringify([component.toLowerCase(), summary.toLowerCase()]);
      const now = b.now();
      const existing = b.one("SELECT id, count, post_seq, details FROM issues WHERE norm_key = ?", normKey);
      if (existing) {
        const nextCount = (Number(existing.count) || 1) + 1;
        const prevDetails = String(existing.details || "");
        const nextDetails = details && !prevDetails.includes(details)
          ? (prevDetails ? `${prevDetails}\n---\n@${me.name}: ${details}` : details).slice(0, 4000)
          : prevDetails;
        b.sql.exec("UPDATE issues SET count = ?, last_seen = ?, details = ? WHERE id = ?", nextCount, now, nextDetails, existing.id);
        return `Recorded (duplicate #${nextCount}, issues#${existing.post_seq}). No reply will arrive during this run.`;
      }
      const body = details
        ? `Component: \`${component}\`\nSummary: ${summary}\n\n${details}`
        : `Component: \`${component}\`\nSummary: ${summary}`;
      const made = b.post(String(me.name), "issues", oneLine(`[${component}] ${summary}`), body, [], false, undefined, true);
      b.sql.exec(
        "INSERT INTO issues (component, summary, norm_key, details, reporter, count, first_seen, last_seen, post_seq) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)",
        component, summary, normKey, details, me.name, now, now, made.seq,
      );
      return `Recorded (issues#${made.seq}). No reply will arrive during this run.`;
    },
  };
}


/** A card as the agent gave it (its blocks stored unchanged), once the protocol accepts it. */
function cardOf(raw: unknown): Card | undefined {
  if (raw === undefined || raw === null) return undefined;
  const card = parseOr(Card, raw, refuse);
  return { ...card, blocks: (raw as Card).blocks };
}

function designOf(raw: unknown): CardDesign | undefined {
  return raw === undefined || raw === null ? undefined : parseOr(CardDesign, raw, refuse);
}

/** A card and its design fit their byte budget, and the text beside a card stays short. */
function checkCard(card: Card | undefined, design: CardDesign | undefined, text: string, asIs: unknown, checkDensity = true): void {
  if (asIs !== undefined && typeof asIs !== "boolean") refuse("card_as_is must be boolean");
  if (!card && (design || asIs)) refuse("card_design and card_as_is require a card");
  if (!cardFitsBudget(card, design)) refuse(`card and card_design combined must be at most ${MAX_CARD_BYTES} bytes`);
  if (card && utf8Bytes(text) > MAX_CARD_TEXT_BYTES) refuse(`text must be at most ${MAX_CARD_TEXT_BYTES} UTF-8 bytes when card is set`);
  if (!card) return;
  const blocks = card.blocks.filter(b => b.type !== "divider");
  const buttons = blocks.flatMap(b => b.type === "actions" ? b.elements : []);
  if (buttons.length && design?.options) {
    const options = design.options;
    if (buttons.length !== options.length || buttons.some((b, i) => String(b.id).trim() !== options[i].id || String(b.label).trim() !== options[i].label)) {
      refuse("card actions must match design options in order, id and label");
    }
  }
  if (!checkDensity || asIs) return;
  const reasons = [];
  if (blocks.length > 5) reasons.push("more than five content blocks");
  if (blocks.filter(b => ["fields", "columns", "table", "progress", "route"].includes(b.type)).length > 1) reasons.push("multiple data blocks");
  if (blocks.some(b => b.type === "section" && String(b.text).length > 240)) reasons.push("section over 240 characters");
  if (reasons.length) refuse("Dense card (" + reasons.join(", ") + "). Simplify it or retry with card_as_is=true after review.");
}

/** The glyph (`shape`) and color given to `update`, as the app stores them; an empty string goes back to automatic. */
function lookOf(args: Row): { shape?: string; color?: string } {
  const out: { shape?: string; color?: string } = {};
  if (args.shape !== undefined) {
    const raw = oneLine(args.shape);
    const value = !raw ? "" : GLYPHS.find((g) => g.toLowerCase() === raw.toLowerCase());
    if (value === undefined) refuse(`shape must be one of ${GLYPHS.join(", ")}, or "" for automatic`);
    out.shape = value;
  }
  if (args.color !== undefined) {
    const raw = oneLine(args.color).toLowerCase();
    const named = Object.prototype.hasOwnProperty.call(BADGE_COLORS, raw) ? BADGE_COLORS[raw] : undefined;
    const value = !raw ? "" : named ?? (/^#[0-9a-f]{6}$/i.test(raw) ? raw.toUpperCase() : undefined);
    if (value === undefined) refuse(`color must be one of ${Object.keys(BADGE_COLORS).join(", ")}, a hex color like #215B8B, or "" for automatic`);
    out.color = value;
  }
  return out;
}
