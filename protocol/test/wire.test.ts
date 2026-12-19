import { describe, expect, it } from "vitest";
import { ClientInfo, JsonRpcRequest, ToolsCallParams, api } from "../src";

describe("MCP requests", () => {
  it("takes params: null and _meta: null, as Pydantic and serde clients send them", () => {
    expect(JsonRpcRequest.safeParse({ jsonrpc: "2.0", id: 1, method: "tools/list", params: null }).success).toBe(true);
    expect(ToolsCallParams.safeParse({ name: "post", arguments: null, _meta: null }).success).toBe(true);
  });
  it("keeps the client's name when other clientInfo fields are null", () => {
    expect(ClientInfo.parse({ name: "foo", title: null, version: null }).name).toBe("foo");
  });
});

describe("app request bodies", () => {
  it("names the push device device_id, as the app sends it", () => {
    const body = api.PushDevice.parse({ device_id: "d1", token: "t", platform: "ios", env: "production" });
    expect(body.device_id).toBe("d1");
  });
  it("takes null for unset optional fields", () => {
    expect(api.SessionRecycle.safeParse({ text: null, device: null }).success).toBe(true);
    expect(api.SessionKill.safeParse({ unpin: null }).success).toBe(true);
    expect(api.SyncAgent.safeParse({ name: null, session_id: "s", pin: null }).success).toBe(true);
  });
});
