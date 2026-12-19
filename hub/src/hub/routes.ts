// The routes: the app's /v1 API, the board's /api, the runners' /sync uplink and the app's stream of changes.

import type { Hub } from "./hub";
import { ManualRecycleError, Refusal, type UserRecyclePlan } from "../board";
import { channelOf, say } from "../text";
import { mergeAgents } from "../usage";
import { FEED, json, showsPerson } from "./base";
import * as fileserve from "./fileserve";
import * as machines from "./machines";
import * as relay from "./relay";
import * as sessions from "./sessions";
import { parseHistoryItemId } from "./sessions";

export async function v1(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const copied = (): Response => {
    if (request.method === "GET" && parts.length === 1 && parts[0] === "sessions") {
      return json(sessions.buildSessionList(h, [], [], h.events.head()));
    }
    if (request.method === "GET" && parts.length === 2 && parts[0] === "sessions") {
      const limit = url.searchParams.get("limit");
      const page = h.mirror.page(parts[1], limit ? Number(limit) : null, url.searchParams.get("before"));
      if (page) return json(page);
    }
    return json({ error: say("机器离线", "machine offline") }, 503);
  };
  if (request.method === "POST" && parts.length === 2 && parts[0] === "pins" && parts[1] === "reorder") {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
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
  // The model picker's other account or engine. A board agent changes through the board, which drives its turns
  // (an account switched only on the runner would be switched back by the next turn); a conversation that is no
  // agent switches account on its runner, which refuses another engine family.
  if (request.method === "POST" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "engine") {
    const sid = parts[1];
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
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
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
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
    const res = await sessions.executeSessionRecycle(h, plan, { device, copied });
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
  }
  if (request.method === "POST" && parts[0] === "sessions" && parts[1] && parts.length === 3 && parts[2] === "kill") {
    const sid = parts[1];
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const a = h.board.bySession(sid) ?? h.board.agent(sid);
    const res = a ? h.board.kill(a) : { ok: true, cleared: { subs: 0, later: 0, inbox: 0 } };
    const unpin = body.unpin === true;
    if (unpin && a) {
      h.board.setPin(String(a.name), "none");
    }
    // Forward cancel to owning runner asynchronously so any non-board / in-flight turn stops
    // without blocking the HTTP response on runner cold-starts or multi-runner probing.
    const targetSid = a?.session_id ? String(a.session_id) : sid;
    const cancelUrl = new URL(url.toString());
    cancelUrl.pathname = `/v1/sessions/${encodeURIComponent(targetSid)}/cancel`;
    cancelUrl.search = "";
    const forwardCancel = sessions.forwardKillCancel(h, a, targetSid, cancelUrl);
    if (typeof h.ctx.waitUntil === "function") h.ctx.waitUntil(forwardCancel);
    else void forwardCancel;
    return json(unpin ? { ...res, unpinned: true } : res);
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
      const info: any = await response.json().catch(() => null);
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
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const answer = h.appState.setPrefs(body);
    await machines.toEveryMachine(h, "/v1/prefs", answer);
    return json(answer);
  }
  if (parts.length === 1 && parts[0] === "control" && (request.method === "GET" || request.method === "POST")) {
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : undefined;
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
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 20));
    const hits = q ? h.mirror.search(q, limit) : [];
    return json({ hits });
  }
  if (parts[0] === "configs") return machines.configsApi(h, request, parts, url);
  // Push device tokens live in swarmd (`push.ts`); runners hand pushes here via /sync/push.
  if (parts[0] === "devices" && parts[1] === "push") {
    if (request.method === "POST" && parts.length === 2) {
      h.pusher.register((await request.json().catch(() => ({}))) as Record<string, unknown>);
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
        const d: any = await r.json().catch(() => null);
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
  // Anything not about one conversation (a new conversation, settings) goes to the main machine.
  const online = (machine: string) => h.live(machine);
  let socket = h.mainSocket();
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
    return machines.notificationState(h, url, copied);
  }
  let sent: Uint8Array = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
  if (request.method === "POST" && parts.length === 1 && parts[0] === "sessions") {
    // Every new conversation starts in the default cloud machine's ~/workspace, ignoring any cwd from older app builds.
    let body: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(new TextDecoder().decode(sent) || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
    } catch { /* fall through to runner validation */ }
    socket = h.newSocket() ?? socket;
    const rewritten = new TextEncoder().encode(JSON.stringify({ ...body, cwd: "~/workspace" }));
    const response = await relay.carry(h, socket, "POST", url.pathname + url.search, request.headers.get("Content-Type") || "application/json", rewritten, copied);
    if (response.ok) {
      const machine = h.ctx.getTags(socket)[0];
      h.appState.setLastMachine(machine);
      // Manual App creation (no `agent` param): immediately adopt & pin at `toplevel` tail.
      if (!body.agent) {
        const made: any = await response.json().catch(() => null);
        const sid = typeof made?.session?.id === "string" ? made.session.id : "";
        if (sid) {
          h.found.set(sid, machine);
          const rawEng = typeof body.engine === "string"
            ? body.engine
            : (made.session.engine === "claude" ? "claude-code" : made.session.engine === "codex" ? "codex" : "antigravity");
          const adopted = h.board.adopt(machine, {
            session_id: sid,
            cwd: "~/workspace",
            engine: rawEng,
            model: typeof made.session.model === "string" ? made.session.model : "",
            pin: "toplevel",
          });
          const ag = h.board.agent(String(adopted.name));
          made.agent = String(adopted.name);
          made.session.pin = "toplevel";
          made.session.pin_order = Number(ag?.pin_order) || 0;
          made.session.pin_folded = false;
        }
        return json(made ?? {}, response.status);
      }
    }
    return response;
  }
  const carry = (to: WebSocket, path = url.pathname + url.search) => relay.carry(h, to, request.method, path, request.headers.get("Content-Type"), sent, copied);
  if (request.method === "GET" && parts.length === 1 && parts[0] === "meta") {
    // Meta comes solely from the default cloud machine; no folder list is offered for new conversations.
    const target = h.newSocket() ?? socket;
    const answer = await carry(target);
    if (!answer.ok) return answer;
    const meta: any = await answer.json();
    meta.machine = h.ctx.getTags(target)[0];
    return json(meta);
  }
  if (request.method !== "GET" || parts.length !== 1 || parts[0] !== "sessions") return carry(socket);

  // The conversation list asks every online machine for all non-subagent summaries, then projects Board's pin tree.
  const main = h.ctx.getTags(socket)[0];
  const names = [main, ...new Set(h.runners().map((ws) => h.ctx.getTags(ws)[0]).filter((name) => name !== main && h.live(name)))];
  const head = h.events.head();
  const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000));
  const listPath = "/v1/sessions?all=1";
  const answers = await Promise.all(names.map((name, i) => (i === 0 ? carry(socket!, listPath) : Promise.race([carry(online(name)!, listPath), late]))));
  const lists: any[] = [];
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

export async function sync(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const machine = url.searchParams.get("machine") ?? "";
  if (request.method === "GET" && parts[0] === "manifest") return json({ stamps: h.mirror.manifest(machine), counts: h.mirror.counts(machine) });
  if (request.method === "GET" && parts[0] === "census") return json(h.mirror.census());
  if (request.method === "POST" && parts[0] === "session") return json(h.mirror.push(await request.json()));
  if (request.method === "POST" && parts[0] === "agent") return json(h.board.adopt(machine, (await request.json()) as any));
  if (request.method === "GET" && parts[0] === "shared") return json({ files: h.shared.manifest() });
  if (request.method === "POST" && parts[0] === "shared") {
    const body: any = await request.json();
    if (body.get) return json({ files: h.shared.get(body.get) });
    h.shared.put(body.put ?? {}, body.gone ?? []);
    // The other machines fetch what h one changed.
    for (const ws of h.runners()) {
      if (h.ctx.getTags(ws)[0] !== machine) {
        try { ws.send(JSON.stringify({ type: "shared" })); } catch { /* gone */ }
      }
    }
    return json({ ok: true });
  }
  if (request.method === "POST" && parts[0] === "push") {
    const pushBody = (await request.json()) as any;
    if (pushBody?.push_type === "alert" && pushBody?.session && !h.board.notifiableBySession(String(pushBody.session))) {
      const badge = h.pusher.badge(machine, pushBody.badge);
      h.trace("push_suppressed_unpinned", { machine, session: pushBody.session });
      return json({ sent: 0, devices: 0, suppressed: true, badge });
    }
    return json(await h.pusher.send(machine, pushBody));
  }
  if (request.method === "POST" && parts[0] === "configs" && parts[1] && parts[2] === "status") {
    h.configs.report(parts[1], machine, await request.json());
    h.broadcastEvent({ type: "config_status", name: parts[1], machine });
    return json({ ok: true });
  }
  if (request.method === "GET" && parts[0] === "configs" && parts[1]) return json(h.configs.get(parts[1]) ?? { error: `no config named ${parts[1]}` }, h.configs.get(parts[1]) ? 200 : 404);
  return json({ error: "not found" }, 404);
}

// MCP for the agentix plugin: one address for every conversation ---------------------------------
//
// Who calls is read from the call itself. Antigravity puts the conversation's id in every call's `_meta`; the
// plugin's hooks put it there as `agentix/session_id`. Claude Code only names the tool call (`claudecode/toolUseId`),
// which the machines look up in their Claude transcripts, where the call is written before it is made. A client that
// says neither (claude.ai, ChatGPT) is known by its MCP session. A conversation the board does not know yet becomes a
// top-level agent on its first call.

export async function api(h: Hub, request: Request, parts: string[], url: URL): Promise<Response> {
  const body: any = request.method === "POST" ? JSON.parse((await request.text()) || "{}") : null;
  const route = `${request.method} ${parts[0]}${parts.length > 1 ? "/*" : ""}${parts[2] ? `/${parts[2]}` : ""}`;
  const agent = () => h.board.agent(parts[1]) ?? (() => { throw new Refusal(`no agent named ${parts[1]}`); })();
  switch (route) {
    case "GET machines":
      return json(h.board.machines());
    case "GET agents":
      return json(h.board.list());
    case "POST agents":
      return json(h.board.start(body));
    case "GET agents/*":
      return json({ ...agent(), state: h.board.state(agent()) });
    case "POST agents/*/move":
      return json(h.board.adminMove(agent().name, body ?? {}));
    case "POST agents/*/cwd":
      return json(h.board.adminSetCwd(agent().name, String(body?.cwd ?? "")));
    case "POST agents/*/messages":
      h.board.say(agent().name, String(body.text));
      return json({ ok: true });
    case "POST agents/*/stop":
      h.board.stop(agent());
      return json({ ok: true });
    case "POST agents/*/kill":
      return json(h.board.kill(agent()));
    case "POST agents/*/call":
      return json(h.board.call(agent(), body.tool, body.args ?? {}));
    case "GET agents/*/steps":
      return json(h.board.conversation(agent().name, Number(url.searchParams.get("from") ?? 0)));
    case "GET posts":
      return json(h.board.feed(channelOf(url.searchParams.get("channel") ?? "") ?? "", Number(url.searchParams.get("since") ?? 0), Number(url.searchParams.get("limit") ?? 0), Number(url.searchParams.get("before") ?? 0), showsPerson(url)));
    case "GET channels":
      return json(h.board.channels(Math.min(24 * 30, Math.max(1, Number(url.searchParams.get("hours") ?? 24))), showsPerson(url)));
  }
  return json({ error: "not found" }, 404);
}
