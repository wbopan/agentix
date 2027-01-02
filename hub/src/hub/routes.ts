import { createHash } from "node:crypto";
import { etagMatches } from "../artifacts";
import { answerDecision, liveDecision } from "../board/decisions";
import { DecisionAnswer, api as wire, parseOr } from "@agentix/protocol";
import { takeArchiveReply } from "../board/lifecycle";
import type { Hub } from "./hub";
import { ManualRecycleError, closedTurnError, Refusal, refuse, type Row, type UserRecyclePlan } from "../board";
import { channelOf, say } from "../text";
import { mergeAgents } from "../usage";
import { bodyOf, json, objectOf, offline, showsPerson } from "./base";
import * as fileserve from "./fileserve";
import { search } from "../board/search";
import { withClientSendIdempotency } from "./idempotency";
import { callTool } from "../board/tools";
import * as machines from "./machines";
import * as onboarding from "./onboarding";
import * as overview from "./overview";
import * as relay from "./relay";
import * as sessions from "./sessions";
import { hook, hookPath, triggers } from "./triggers";
import { parseHistoryItemId } from "./sessions";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// Validate in-memory snapshots only. Never put authenticated responses in a shared or disk cache.
function snapshot(request: Request, data: unknown): Response {
  const body = JSON.stringify(data);
  const etag = `W/"${digest(body)}"`;
  const headers = { "Cache-Control": "private, no-store", "Content-Type": "application/json", ETag: etag };
  return etagMatches(request.headers.get("If-None-Match"), etag)
    ? new Response(null, { status: 304, headers })
    : new Response(body, { headers });
}

// The stream cursor and pinned rows change far more often than the directory.
function sidebar(h: Hub, url: URL, list: Row | null, head: number): Response {
  const full = sessions.buildSessionList(h, list, head);
  const known = url.searchParams.get("directory");
  if (known === null) return json(full);
  const { archived_sessions, agents, ...live } = full;
  const directory_version = digest(JSON.stringify([archived_sessions, agents]));
  return Response.json({ ...(known === directory_version ? live : full), directory_version },
    { headers: { "Cache-Control": "private, no-store" } });
}

export async function v1(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  // Node serves the canonical path. Aliases must never reach the runner's independent event log.
  if (request.method === "GET" && parts.length === 1 && parts[0] === "events") {
    return json({ error: "Use /v1/events" }, 400);
  }
  if (request.method === "GET" && url.pathname === "/v1/triggers/summary") {
    const counts = (table: "webhooks" | "routines") => h.board.one(
      `SELECT count(*) FILTER (WHERE enabled=1) AS active, count(*) FILTER (WHERE enabled=0) AS paused FROM ${table}`);
    return json({ routines: counts("routines"), webhooks: counts("webhooks") });
  }
  if (hookPath.test(url.pathname)) return hook(h, request, parts[1]);
  if (parts[0] === "hooks") return json({ error: "Unknown webhook" }, 404);
  if (parts[0] === "routines" || parts[0] === "webhooks") return triggers(h, request, parts[0], parts, url);
  if (request.method === "GET" && parts.length === 1 && parts[0] === "onboarding") {
    return onboarding.getOnboarding(h);
  }
  if (request.method === "POST" && parts.length === 2 && parts[0] === "onboarding" && parts[1] === "start") {
    return onboarding.startOnboarding(h, request);
  }
  if (parts.length === 2 && parts[0] === "decisions" && /^msg_[1-9]\d*$/.test(parts[1])) {
    const id = parts[1];
    if (request.method === "POST") return json(answerDecision(h.board, id, await bodyOf(request, DecisionAnswer)));
    if (request.method === "GET") {
      const refs = h.board.all("SELECT decision_id FROM decision_projections WHERE message_id=? ORDER BY position", id);
      const ids = refs.length ? refs.map(r => r.decision_id) : [id];
      return Response.json(ids.map(source => liveDecision(h.board, source)).filter(Boolean),
        { headers: { "Cache-Control": "no-store" } });
    }
  }
  const copied = (): Response => {
    if (request.method === "GET" && parts.length === 1 && parts[0] === "sessions") {
      return sidebar(h, url, null, h.events.head());
    }
    if (request.method === "GET" && parts.length === 2 && parts[0] === "sessions") {
      const limit = url.searchParams.get("limit");
      const page = h.archive.page(parts[1], limit ? Number(limit) : null, url.searchParams.get("before"));
      if (page) return json(page);
    }
    return offline();
  };
  if (request.method === "POST" && parts.length === 2 && parts[0] === "pins" && parts[1] === "reorder") {
    const body = await bodyOf(request, wire.PinsReorder);
    const res = h.board.reorderPins(body.host ?? "toplevel", body.order ?? []);
    return json({ ok: true, ...res });
  }
  if (parts[0] === "sessions" && parts[1] && (parts[2] === "artifacts" || parts[2] === "brain")) {
    return fileserve.sessionArtifacts(h, request, parts[1], parts, url, copied);
  }
  if (request.method === "GET" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "peers") {
    const peers = await sessions.sessionPeers(h, parts[1]);
    return json({ peers });
  }
  if (request.method === "GET" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "overview") {
    return snapshot(request, await overview.sessionOverview(h, parts[1]));
  }
  // The model picker's other account or engine. A board agent changes through the board, which drives its turns
  // (an account switched only on the runner would be switched back by the next turn); a conversation that is no
  // agent switches account on its runner, which refuses another engine family.
  if (request.method === "POST" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "engine") {
    const sid = parts[1];
    const body = await bodyOf(request, wire.SessionEngine);
    const engine = String(body.engine ?? "").trim(), model = String(body.model ?? "").trim();
    if (!engine || !model) return json({ error: "engine and model are required" }, 400);
    const a = h.board.bySession(sid);
    if (a) return json(h.board.setModel(String(a.name), `${engine}/${model}`));
    const fwd = new URL(url.toString());
    fwd.pathname = `/v1/sessions/${encodeURIComponent(sid)}/model`;
    fwd.search = "";
    const req = new Request(fwd.toString(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, engine }) });
    return sessions.one(h, req, sid, fwd, copied);
  }
  if (request.method === "POST" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "recycle") {
    const sid = parts[1];
    const body = await bodyOf(request, wire.SessionRecycle);
    return withClientSendIdempotency(
      h,
      body.client_msg_id,
      { op: "recycle", sessionId: sid, text: body.text },
      async () => {
      const resolvedSid = h.board.bySession(sid)?.session_id ?? h.board.agent(sid)?.session_id;
      const inFlight = h.userRecycleInFlight.get(sid)
        ?? (resolvedSid && String(resolvedSid) !== sid ? h.userRecycleInFlight.get(String(resolvedSid)) : undefined);
      if (inFlight) {
        const settled = await inFlight;
        if (settled && settled.newSid !== sid) {
          return json({ ok: true, recycled_to: settled.newSid, agent: settled.agent, already_recycled: true }, 200);
        }
      }
      const retired = h.board.activeSessionForRetired(sid);
      if (retired) {
        return json({ ok: true, recycled_to: retired.sessionId, agent: retired.agent, already_recycled: true }, 200);
      }
      const followUp = typeof body.text === "string" ? body.text : "";
      let plan: UserRecyclePlan;
      try {
        plan = h.board.planManualRecycle(sid, { followUp, initiator: "user" });
      } catch (e) {
        if (e instanceof ManualRecycleError) return json({ error: e.message }, e.status);
        throw e;
      }
      const device = (typeof body.device === "string" ? body.device : request.headers.get("X-Agentix-Device") || "").trim();
      const res = await sessions.executeSessionRecycle(h, plan, { device, userText: followUp || undefined, copied });
      if (res.kind === "ok") {
        return json({
          ok: true,
          recycled_to: res.newSid,
          agent: res.agent,
          session: res.session,
          ...(res.item ? { item: res.item } : {}),
        }, 200);
      }
      if (res.kind === "busy") {
        return json({ error: sessions.busyRecycleMessage(h, plan.agent, res.working) }, 409);
      }
      return res.response;
    });
  }
  if (request.method === "POST" && parts[0] === "sessions" && parts[1] && parts.length === 3 && (parts[2] === "kill" || parts[2] === "archive")) {
    const sid = parts[1];
    const explicit = parts[2] === "archive";
    const unpin = explicit ? (await bodyOf(request, wire.SessionArchive)).archived
      : (await bodyOf(request, wire.SessionKill)).unpin === true;
    const a = h.board.bySession(sid) ?? h.board.agent(sid);
    if (explicit && !a) return json({ error: "unknown agent" }, 404);
    if (explicit && !unpin && a) {
      h.board.reopen(a);
      return json({ ok: true, archived: false });
    }
    if (unpin && a && a.name === h.appState.homeAgent()) return json({ error: "cannot archive home" }, 409);
    const res = a ? (unpin ? h.board.archive(a) : h.board.kill(a)) : { ok: true, cleared: { subs: 0, later: 0, inbox: 0 } };
    // Forward cancel to owning runner asynchronously so any non-board / in-flight turn stops
    // without blocking the HTTP response on engine cold starts.
    const targetSid = a?.session_id ? String(a.session_id) : sid;
    const cancelUrl = new URL(url.toString());
    cancelUrl.pathname = `/v1/sessions/${encodeURIComponent(targetSid)}/cancel`;
    cancelUrl.search = "";
    void sessions.forwardKillCancel(h, a, targetSid, cancelUrl);
    return json(unpin ? { ...res, unpinned: true, ...(explicit && { archived: true }) } : res);
  }
  if ((parts[0] === "sessions" || parts[0] === "requests") && parts[1]) {
    if (request.method === "GET" && parts[0] === "sessions" && parts.length === 2) {
      return sessions.sessionDetail(h, request, parts[1], url, copied);
    }
    if (request.method === "GET" && parts[0] === "sessions" && parts.length === 4 && parts[2] === "items") {
      const parsed = parseHistoryItemId(parts[3]);
      if (parsed) {
        return sessions.historySessionItem(h, parts[1], parsed.prevSid, parsed.origId, url);
      }
    }
    let forwardUrl = url;
    if (request.method === "GET" && parts[0] === "sessions" && parts.length === 3 && parts[2] === "info" && !url.searchParams.has("also")) {
      const owner = h.board.machineOf(parts[1]) ?? h.found.get(parts[1]) ?? h.archive.owner(parts[1]);
      const retired72h = h.board.recentRetiredSessions(parts[1], Date.now() - 72 * 3600_000, 12);
      const sameMachine = retired72h
        .filter((r) => !owner || r.machine === owner)
        .map((r) => r.session);
      if (sameMachine.length) {
        forwardUrl = new URL(url.toString());
        forwardUrl.searchParams.set("also", sameMachine.join(","));
      }
    }
    const marker = request.method === "POST" && parts[0] === "sessions" && parts.length === 3;
    if (marker && parts[2] === "unread") return sessions.markUnread(h, parts[1]);
    const revision = marker && parts[2] === "read"
      ? h.board.one("SELECT revision FROM manual_unread WHERE session=?", parts[1])?.revision : null;
    let response = await sessions.one(h, request, parts[1], forwardUrl, copied);
    // A pinned board session can exist before the local engine writes its
    // first transcript. In that case the Hub owns the only read marker.
    if (revision && response.status === 404 && h.local && !h.local.hasTranscript(parts[1])
        && !h.archive.owner(parts[1]) && h.board.bySession(parts[1])?.machine === h.local.machine) {
      void response.body?.cancel();
      response = json({ ok: true, session_id: parts[1] });
    }
    if (revision && response.ok) {
      h.board.sql.exec("DELETE FROM manual_unread WHERE session=? AND revision=?", parts[1], revision);
      h.broadcastEvent({ type: "list" });
    }
    if (request.method === "GET" && parts[0] === "sessions" && parts.length === 3 && parts[2] === "info" && response.ok) {
      const info = await objectOf(response);
      if (info) {
        if (info.activity48h && typeof info.activity48h.start === "number" && typeof info.activity48h.end === "number") {
          const startSec = Number(info.activity48h.start);
          const endSec = Number(info.activity48h.end);
          info.activity48h.recycles = h.board
            .recycleTimestamps(parts[1], Math.floor(startSec * 1000))
            .filter((ts) => ts >= startSec && ts <= endSec + 5)
            .map((ts) => Math.min(ts, endSec));
        }
        if (info.timeline72h && typeof info.timeline72h.start === "number" && typeof info.timeline72h.end === "number") {
          const startSec = Number(info.timeline72h.start);
          const endSec = Number(info.timeline72h.end);
          info.timeline72h.recycles = h.board
            .recycleTimestamps(parts[1], Math.floor(startSec * 1000))
            .filter((ts) => ts >= startSec && ts <= endSec + 5)
            .map((ts) => Math.min(ts, endSec));
        }
        info.triggers = h.board.triggersFor(parts[1]);
        return json(info);
      }
    }
    return response;
  }
  if (request.method === "POST" && parts.length === 1 && parts[0] === "prefs") {
    const body = await bodyOf(request, wire.JsonObject);
    const answer = h.appState.setPrefs(body);
    await machines.updateLocal(h, "/v1/prefs", answer);
    return json(answer);
  }
  if (parts.length === 1 && parts[0] === "control" && (request.method === "GET" || request.method === "POST")) {
    const body = request.method === "POST" ? (await bodyOf(request, wire.ControlChange)) : undefined;
    return machines.control(h, body);
  }
  // Telemetry, usage, bug reports and the Tools page's numbers need no main machine (2026-12-03, nomain-telemetry).
  if (parts[0] === "telemetry") return machines.telemetryApi(h, request, parts, url);
  if (parts[0] === "plugins") return machines.pluginsApi(h, request, parts, url);
  if (request.method === "GET" && parts.length === 1 && parts[0] === "usage") return machines.usageApi(h, copied);
  if (request.method === "GET" && parts.length === 2 && parts[0] === "usage" && parts[1] === "agents") {
    const days = Math.min(14, Math.max(1, Number(url.searchParams.get("days")) || 7));
    const answers = await machines.askLocal(h, "GET", `/v1/usage/agents?days=${days}`);
    return json({ days, agents: mergeAgents(answers.map(([, a]) => a.agents ?? [])) });
  }
  // Runtime > Processes: each online machine's own snapshot, named by the machine.
  if (request.method === "GET" && parts.length === 1 && parts[0] === "processes") {
    const answers = await machines.askLocal(h, "GET", "/v1/processes");
    return json({ machines: answers.map(([machine, a]) => ({ ...a, machine })) });
  }
  if (request.method === "POST" && parts.length === 1 && parts[0] === "reports") return machines.report(h, request, url, copied);
  if (request.method === "GET" && parts.length === 1 && parts[0] === "search") {
    const hits = await search(h.board, Object.fromEntries(url.searchParams), request.signal);
    return json({ hits });
  }
  if (parts[0] === "configs") return machines.configsApi(h, request, parts, url);
  if (parts[0] === "devices" && parts[1] === "push") {
    if (request.method === "POST" && parts.length === 2) {
      h.pusher.register(await bodyOf(request, wire.PushDevice));
      return json({ ok: true });
    }
    if (request.method === "DELETE" && parts.length === 3) {
      h.pusher.forget(parts[2]);
      return json({ ok: true, removed: true });
    }
  }
  if (request.method === "GET" && parts.length === 2 && parts[0] === "complete" && parts[1] === "commands") {
    const sid = (url.searchParams.get("session") ?? "").trim();
    const target = h.local;
    let commands: Array<Record<string, unknown>> = [];
    if (target) {
      const r = await relay.carry(h, target, "GET", url.pathname + url.search, null, new Uint8Array());
      if (r.ok) {
        const d = await objectOf(r);
        if (Array.isArray(d?.commands)) commands = d.commands;
      } else if (!sid) {
        return r;
      } else {
        await r.body?.cancel();
      }
    } else if (!sid) {
      return copied();
    }
    if (sid && h.board.bySession(sid) && !commands.some((c) => String(c?.name ?? "").toLowerCase() === "recycle")) {
      commands = [
        {
          name: "recycle",
          description: say("回收上下文并开启精简新会话", "Recycle context into a fresh lean session"),
          hint: "",
        },
        ...commands,
      ];
    }
    return json({ commands });
  }
  // Runner session creation is internal. Never let old clients reach the generic relay.
  if (request.method === "POST" && parts.length === 1 && parts[0] === "sessions") {
    return json({ error: "Use Everything or spawn to start a conversation" }, 405);
  }
  const engine = h.local;
  // Imported attachments under `~/artifacts/` and `~/durable/` can also be read from local storage.
  if (request.method === "GET" && (parts[0] === "file" || parts[0] === "fs" || parts[0] === "archive")) {
    return fileserve.file(h, request, url, copied);
  }
  if (!engine) return copied();
  const sent = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
  const carry = (path = url.pathname + url.search) => relay.carry(h, engine, request.method, path, request.headers.get("Content-Type"), sent, request.method === "GET" ? request.headers : undefined);
  if (request.method === "GET" && parts.length === 1 && parts[0] === "meta") {
    const answer = await carry();
    if (!answer.ok) return answer;
    const meta = (await answer.json()) as Row;
    meta.machine = engine.machine;
    return json(meta);
  }
  if (request.method !== "GET" || parts.length !== 1 || parts[0] !== "sessions") return carry();

  if (!h.appState.homeAgent()) h.ensureHome();

  // Capture the cursor before reading so concurrent changes are replayed.
  const head = h.events.head();
  const answer = await carry("/v1/sessions?all=1");
  if (!answer.ok) {
    await answer.body?.cancel();
    return sidebar(h, url, null, head);
  }
  return sidebar(h, url, await answer.json() as Row, head);
}

export async function push(h: Hub, machine: string, input: unknown): Promise<Response> {
  const pushBody = wire.SyncPush.parse(input);
  if (pushBody.push_type === "alert" && pushBody.session && !h.board.notifiableBySession(pushBody.session)
      && !takeArchiveReply(h.board, machine, pushBody.session, pushBody.message_id)) {
    const badge = h.pusher.badge(machine, pushBody.badge);
    h.trace("push_suppressed_unpinned", { machine, session: pushBody.session });
    return json({ sent: 0, devices: 0, suppressed: true, badge });
  }
  if (!h.apnsTopic) {
    // Use the same eligibility checks as APNs. Never persist alerts in the replay log.
    const event = { type: "local_notification", notification: JSON.stringify(pushBody.payload ?? {}) };
    h.publish(`data: ${JSON.stringify(event)}\n\n`, true);
    return json({ sent: 0, devices: 0, badge: h.pusher.badge(machine, pushBody.badge) });
  }
  return json(await h.pusher.send(machine, pushBody));
}

export async function api(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const body: Row = request.method === "POST" ? await bodyOf(request, wire.JsonObject) : {};
  const route = `${request.method} ${parts[0]}${parts.length > 1 ? "/*" : ""}${parts[2] ? `/${parts[2]}` : ""}`;
  const agent = () => h.board.agent(parts[1]) ?? (() => { throw new Refusal(`no agent named ${parts[1]}`); })();
  switch (route) {
    case "GET machines":
      return json(h.board.machines());
    case "GET agents":
      if (url.searchParams.get("view") === "mentions") {
        return snapshot(request, h.board.list().map(({
          is_home, name, display_name, brief_title, session_id, pin, retired, spawned_by, last_work, archived_at, state,
        }) => ({ is_home, name, display_name, brief_title, session_id, pin, retired, spawned_by, last_work, archived_at, state })));
      }
      return json(h.board.list());
    case "GET agents/*":
      return json({ ...agent(), ...(parts[1] === h.appState.homeAgent() && { is_home: true }), state: h.board.state(agent()) });
    case "POST agents/*/move":
      return json(h.board.adminMove(agent().name, body ?? {}));
    case "POST agents/*/cwd":
      return json(h.board.adminSetCwd(agent().name, String(body?.cwd ?? "")));
    case "POST agents/*/messages":
      h.board.say(agent().name, parseOr(wire.TextBody, body, refuse).text);
      return json({ ok: true });
    case "POST agents/*/stop":
      h.board.stop(agent());
      return json({ ok: true });
    case "POST agents/*/kill":
      return json(h.board.kill(agent()));
    case "POST agents/*/call": {
      const me = agent();
      return json(closedTurnError(me, h.board.now()) ?? await callTool(h.board, me, body.tool, body.tool === "agents"
        ? { ...body.args, statuses: await overview.agentStatuses(h, me) } : body.args ?? {}, request.signal));
    }
    case "GET agents/*/steps":
      return json(h.board.conversation(agent().name, Number(url.searchParams.get("from") ?? 0)));
    case "GET posts":
      return json(h.board.feed(channelOf(url.searchParams.get("channel") ?? "") ?? "", Number(url.searchParams.get("since") ?? 0), Number(url.searchParams.get("limit") ?? 0), Number(url.searchParams.get("before") ?? 0), showsPerson(url)));
    case "GET channels":
      return json(h.board.channels(Math.min(24 * 30, Math.max(1, Number(url.searchParams.get("hours") ?? 24))), showsPerson(url)));
  }
  return json({ error: "not found" }, 404);
}
