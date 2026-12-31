// The routes: the app's /v1 API, the board's /api, the runners' /sync uplink and the app's stream of changes.

import { answerDecision, liveDecision } from "../board/decisions";
import { DecisionAnswer, api as wire, parseOr } from "@agentix/protocol";
import { takeArchiveReply } from "../board/lifecycle";
import type { Hub, Target } from "./hub";
import { ManualRecycleError, closedTurnError, Refusal, refuse, type Row, type UserRecyclePlan } from "../board";
import { channelOf, say } from "../text";
import { mergeAgents } from "../usage";
import { bodyOf, FEED, json, objectOf, offline, showsPerson } from "./base";
import * as fileserve from "./fileserve";
import { search } from "./history";
import { withClientSendIdempotency } from "./idempotency";
import * as machines from "./machines";
import * as overview from "./overview";
import * as relay from "./relay";
import * as sessions from "./sessions";
import { hook, hookPath, triggers } from "./triggers";
import { parseHistoryItemId } from "./sessions";

export async function v1(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  if (request.method === "GET" && url.pathname === "/v1/triggers/summary") {
    const counts = (table: "webhooks" | "routines") => h.board.one(
      `SELECT count(*) FILTER (WHERE enabled=1) AS active, count(*) FILTER (WHERE enabled=0) AS paused FROM ${table}`);
    return json({ routines: counts("routines"), webhooks: counts("webhooks") });
  }
  if (hookPath.test(url.pathname)) return hook(h, request, parts[1]);
  if (parts[0] === "hooks") return json({ error: "Unknown webhook" }, 404);
  if (parts[0] === "routines" || parts[0] === "webhooks") return triggers(h, request, parts[0], parts, url);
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
      return json(sessions.buildSessionList(h, [], [], h.events.head()));
    }
    if (request.method === "GET" && parts.length === 2 && parts[0] === "sessions") {
      const limit = url.searchParams.get("limit");
      const page = h.mirror.page(parts[1], limit ? Number(limit) : null, url.searchParams.get("before"));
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
    const data = await overview.sessionOverview(h, parts[1]);
    return json(data);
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
    // without blocking the HTTP response on runner cold-starts or multi-runner probing.
    const targetSid = a?.session_id ? String(a.session_id) : sid;
    const cancelUrl = new URL(url.toString());
    cancelUrl.pathname = `/v1/sessions/${encodeURIComponent(targetSid)}/cancel`;
    cancelUrl.search = "";
    const forwardCancel = sessions.forwardKillCancel(h, a, targetSid, cancelUrl);
    if (typeof h.ctx.waitUntil === "function") h.ctx.waitUntil(forwardCancel);
    else void forwardCancel;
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
      const owner = h.board.machineOf(parts[1]) ?? h.found.get(parts[1]) ?? h.mirror.owner(parts[1]);
      const retired72h = h.board.recentRetiredSessions(parts[1], Date.now() - 72 * 3600_000, 12);
      const sameMachine = retired72h
        .filter((r) => !owner || r.machine === owner)
        .map((r) => r.session);
      if (sameMachine.length) {
        forwardUrl = new URL(url.toString());
        forwardUrl.searchParams.set("also", sameMachine.join(","));
      }
    }
    const response = await sessions.one(h, request, parts[1], forwardUrl, copied);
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
    await machines.toEveryMachine(h, "/v1/prefs", answer);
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
    const answers = await machines.askAll(h, "GET", `/v1/usage/agents?days=${days}`);
    return json({ days, agents: mergeAgents(answers.map(([, a]) => a.agents ?? [])) });
  }
  // Runtime > Processes: each online machine's own snapshot, named by the machine.
  if (request.method === "GET" && parts.length === 1 && parts[0] === "processes") {
    const answers = await machines.askAll(h, "GET", "/v1/processes");
    return json({ machines: answers.map(([machine, a]) => ({ ...a, machine })) });
  }
  if (request.method === "POST" && parts.length === 1 && parts[0] === "reports") return machines.report(h, request, url, copied);
  if (request.method === "GET" && parts.length === 1 && parts[0] === "events") return feed(h, request, url);
  if (request.method === "GET" && parts.length === 1 && parts[0] === "search") {
    const q = (url.searchParams.get("q") || "").trim();
    const limit = Math.min(50, Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 20)));
    const hits = q ? await search(h, q, limit, request.signal) : [];
    if (!hits) return json({ error: "search timed out" }, 504);
    return json({ hits });
  }
  if (parts[0] === "configs") return machines.configsApi(h, request, parts, url);
  // Push device tokens live in swarmd (`push.ts`); runners hand pushes here via /sync/push.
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
    const owner = sid ? (h.board.machineOf(sid) ?? h.found.get(sid) ?? h.mirror.owner(sid)) : undefined;
    const targetSock = (owner ? h.live(owner) : undefined) ?? h.mainSocket();
    let commands: Array<Record<string, unknown>> = [];
    if (targetSock) {
      const r = await relay.carry(h, targetSock, "GET", url.pathname + url.search, null, new Uint8Array(), copied);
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
  const online = (machine: string) => h.live(machine);
  const socket = h.mainSocket();
  // `/v1/file`, `/v1/fs/...`, `/v1/archive` also fall back to R2 for `~/artifacts/` (and legacy `~/durable/`) paths when runners are offline.
  if (request.method === "GET" && (parts[0] === "file" || parts[0] === "fs" || parts[0] === "archive")) {
    return fileserve.file(h, socket, request, url, copied);
  }
  if (!socket) return copied();
  if (request.method === "POST" && parts.length === 1 && parts[0] === "presence") {
    return machines.everywhere(h, socket, request, url, copied);
  }
  // Which conversations have a notification still out, or cleared: each machine knows its own.
  if (request.method === "GET" && parts.length === 2 && parts[0] === "notifications" && parts[1] === "state") {
    return machines.notificationState(h, url);
  }
  const sent = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
  const carry = (to: Target, path = url.pathname + url.search) => relay.carry(h, to, request.method, path, request.headers.get("Content-Type"), sent, copied, request.method === "GET" ? request.headers : undefined);
  if (request.method === "GET" && parts.length === 1 && parts[0] === "meta") {
    // Meta comes solely from the default cloud machine; no folder list is offered for new conversations.
    const target = h.newSocket() ?? socket;
    const answer = await carry(target);
    if (!answer.ok) return answer;
    const meta = (await answer.json()) as Row;
    meta.machine = h.machine(target);
    return json(meta);
  }
  if (request.method !== "GET" || parts.length !== 1 || parts[0] !== "sessions") return carry(socket);

  // A restored socket may already be ready when the hub upgrades, without a new hello.
  if (!h.appState.homeAgent()) h.ensureHome();

  // The conversation list asks every online machine for all non-subagent summaries, then projects Board's pin tree.
  const main = h.machine(socket);
  const names = [main, ...new Set(h.runners().map((ws) => h.machine(ws)).filter((name) => name !== main && h.live(name)))];
  const head = h.events.head();
  const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000));
  const listPath = "/v1/sessions?all=1";
  const answers = await Promise.all(names.map((name, i) => (i === 0 ? carry(socket!, listPath) : Promise.race([carry(online(name)!, listPath), late]))));
  const lists: Row[] = [];
  const answered: string[] = [];
  for (const [i, answer] of answers.entries()) {
    if (!answer?.ok) {
      await answer?.body?.cancel();
      continue;
    }
    lists.push(await answer.json());
    answered.push(names[i]);
  }
  return json(sessions.buildSessionList(h, lists, answered, head));
}

export function feed(h: Hub, request: Request, url: URL): Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "the stream of changes is served by the Worker" }, 400);
  const pair = new WebSocketPair();
  h.ctx.acceptWebSocket(pair[1], [FEED]);
  const since = Number(url.searchParams.get("since") ?? -1);
  const missed = h.events.since(Number.isFinite(since) ? since : -1, url.searchParams.get("boot") ?? "");
  pair[1].send(JSON.stringify({ h: 200, headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } }));
  const replay = missed ?? [h.events.reset()];
  for (let i = 0; i < replay.length; ) {
    let text = "";
    while (i < replay.length && text.length < 256 * 1024) text += replay[i++];
    pair[1].send(JSON.stringify({ e: text }));
  }
  h.trace("feed_open", { feeds: h.ctx.getWebSockets(FEED).length, since, missed: missed?.length ?? null });
  return new Response(null, { status: 101, webSocket: pair[0] });
}

export async function push(h: Hub, machine: string, input: unknown): Promise<Response> {
  const pushBody = wire.SyncPush.parse(input);
  if (pushBody.push_type === "alert" && pushBody.session && !h.board.notifiableBySession(pushBody.session)
      && !takeArchiveReply(h.board, machine, pushBody.session, pushBody.message_id)) {
    const badge = h.pusher.badge(machine, pushBody.badge);
    h.trace("push_suppressed_unpinned", { machine, session: pushBody.session });
    return json({ sent: 0, devices: 0, suppressed: true, badge });
  }
  return json(await h.pusher.send(machine, pushBody));
}

export async function sync(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const machine = url.searchParams.get("machine") ?? "";
  if (request.method === "GET" && parts[0] === "manifest") {
    return json(h.mirror.beginSync(machine, url.searchParams.get("versioned") === "1"));
  }
  if (request.method === "GET" && parts[0] === "census") return json(h.mirror.census());
  if (request.method === "POST" && (parts[0] === "session" || parts[0] === "session-delta")) {
    const push = await bodyOf(request, wire.SyncSession);
    if (push.machine !== machine) return json({ error: "machine mismatch" }, 400);
    const result = h.mirror.push(push);
    return result ? json(result) : json({ error: "stale or out-of-order mirror batch" }, 409);
  }
  if (request.method === "GET" && parts[0] === "shared") return json({ files: h.shared.manifest() });
  if (request.method === "POST" && parts[0] === "shared") {
    const body = await bodyOf(request, wire.SyncShared);
    if (body.get) return json({ files: h.shared.get(body.get) });
    h.shared.put(body.put ?? {}, body.gone ?? []);
    // The other machines fetch what this one changed.
    for (const ws of h.runners()) {
      if (h.machine(ws) !== machine) {
        try { h.dispatch(ws, { type: "shared" }); } catch { /* gone */ }
      }
    }
    return json({ ok: true });
  }
  if (request.method === "POST" && parts[0] === "push") {
    const pushBody = await bodyOf(request, wire.SyncPush);
    return push(h, machine, pushBody);
  }
  if (request.method === "POST" && parts[0] === "configs" && parts[1] && parts[2] === "status") {
    h.configs.report(parts[1], machine, await request.json());
    h.broadcastEvent({ type: "config_status", name: parts[1], machine });
    return json({ ok: true });
  }
  if (request.method === "GET" && parts[0] === "configs" && parts[1]) return json(h.configs.get(parts[1]) ?? { error: `no config named ${parts[1]}` }, h.configs.get(parts[1]) ? 200 : 404);
  return json({ error: "not found" }, 404);
}

export async function api(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const body: Row = request.method === "POST" ? await bodyOf(request, wire.JsonObject) : {};
  const route = `${request.method} ${parts[0]}${parts.length > 1 ? "/*" : ""}${parts[2] ? `/${parts[2]}` : ""}`;
  const agent = () => h.board.agent(parts[1]) ?? (() => { throw new Refusal(`no agent named ${parts[1]}`); })();
  switch (route) {
    case "GET machines":
      return json(h.board.machines());
    case "GET agents":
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
      return json(closedTurnError(me, h.board.now()) ?? h.board.call(me, body.tool, body.tool === "agents"
        ? { ...body.args, statuses: await overview.agentStatuses(h, me) } : body.args ?? {}));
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
