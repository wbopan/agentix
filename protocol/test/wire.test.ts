import { describe, expect, it } from "vitest";
import { ScheduleOptions, ChannelReadOptions, SpawnSubscribe, ClientInfo, JsonRpcRequest, ToolsCallParams, api, bridge } from "../src";

describe("MCP requests", () => {
  it("validates schedule keys and read options without coercing false strings", () => {
    expect(ScheduleOptions.parse({ replace_key: " watch ", private: true })).toEqual({ replace_key: "watch", private: true });
    for (const args of [{ replace_key: " " }, { replace_key: "x".repeat(129) }, { private: "false" }]) {
      expect(ScheduleOptions.safeParse(args).success).toBe(false);
    }
    expect(ChannelReadOptions.parse({ limit: 1, titles_only: true, query: " fix " }).query).toBe("fix");
    for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { titles_only: "false" }]) {
      expect(ChannelReadOptions.safeParse(args).success).toBe(false);
    }
  });
  it("defaults spawn subscriptions on and preserves an explicit opt-out", () => {
    expect(SpawnSubscribe.parse(undefined)).toBe(true);
    expect(SpawnSubscribe.parse(null)).toBe(true);
    expect(SpawnSubscribe.parse(false)).toBe(false);
    expect(SpawnSubscribe.safeParse("false").success).toBe(false);
  });
  it("takes params: null and _meta: null, as Pydantic and serde clients send them", () => {
    expect(JsonRpcRequest.safeParse({ jsonrpc: "2.0", id: 1, method: "tools/list", params: null }).success).toBe(true);
    expect(ToolsCallParams.safeParse({ name: "post", arguments: null, _meta: null }).success).toBe(true);
  });
  it("keeps the client's name when other clientInfo fields are null", () => {
    expect(ClientInfo.parse({ name: "foo", title: null, version: null }).name).toBe("foo");
  });
});

describe("app request bodies", () => {
  it("checks attachment objects before session creation or delivery", () => {
    for (const schema of [api.SessionMessage, api.SessionCreate]) {
      for (const bad of [null, {}, { data: null }, { data: 0 }, { data: "abc" }, { data: "a=b=" }, { data: "!!!!" }]) {
        expect(schema.safeParse({ attachments: [bad] }).success).toBe(false);
      }
      const files = [{ data: "AA==\n" }, { data: "" }];
      expect(schema.parse({ attachments: files }).attachments).toEqual([{ data: "AA==" }, { data: "" }]);
    }
  });
  it("rejects partial or inconsistent upload identifiers", () => {
    const base = { machine: "m", id: "s", summary: {}, detail: {}, items: [], first: true, stamp: "" };
    expect(api.SyncSession.safeParse(base).success).toBe(true);
    expect(api.SyncSession.safeParse({ ...base, upload_id: "u", base_version: 0, batch: 0 }).success).toBe(true);
    for (const fields of [
      { batch: 0 }, { upload_id: "u" }, { upload_id: "u", batch: 0 }, { base_version: 0 },
      { upload_id: "u", batch: 1, base_version: 0 }, { upload_id: "u", batch: -1, base_version: 0 },
      { first: true, stamp: "s1", removed_ids: ["x"] },
      { first: false, stamp: "", removed_ids: ["x"] },
      { first: false, stamp: "s1", removed_ids: [""] },
    ]) {
      expect(api.SyncSession.safeParse({ ...base, ...fields }).success).toBe(false);
    }
    expect(api.SyncSession.safeParse({ ...base, first: false, stamp: "s1", removed_ids: ["x"] }).success).toBe(true);
  });
  it("names the push device device_id, as the app sends it", () => {
    const body = api.PushDevice.parse({ device_id: "d1", token: "t", platform: "ios", env: "production" });
    expect(body.device_id).toBe("d1");
  });
  it("takes null for unset optional fields", () => {
    expect(api.SessionRecycle.safeParse({ text: null, device: null, client_msg_id: null }).success).toBe(true);
    expect(api.SessionKill.safeParse({ unpin: null }).success).toBe(true);
    expect(api.SessionCreate.safeParse({ agent: null, title: null, recycle_from: null }).success).toBe(true);
  });
  it("accepts optional client_msg_id on SessionMessage and SessionRecycle and bounds its length", () => {
    for (const schema of [api.SessionMessage, api.SessionRecycle]) {
      expect(schema.safeParse({ text: "hi" }).success).toBe(true);
      expect(schema.parse({ text: "hi", client_msg_id: " 550e8400-e29b-41d4-a716-446655440000 " }).client_msg_id)
        .toBe("550e8400-e29b-41d4-a716-446655440000");
      expect(schema.safeParse({ text: "hi", client_msg_id: "" }).success).toBe(false);
      expect(schema.safeParse({ text: "hi", client_msg_id: "   " }).success).toBe(false);
      expect(schema.safeParse({ text: "hi", client_msg_id: "x".repeat(129) }).success).toBe(false);
      expect(schema.safeParse({ text: "hi", client_msg_id: 12345 }).success).toBe(false);
    }
  });
  it("accepts optional topFade flag on bridge inset messages", () => {
    expect(bridge.ChatMessage.safeParse({ type: "inset", top: 58, bottom: 0, topFade: false }).success).toBe(true);
    expect(bridge.ChatMessage.safeParse({ type: "inset", top: 6 }).success).toBe(true);
    expect(bridge.ChatMessage.safeParse({ type: "inset", topFade: "off" }).success).toBe(false);
  });
});
