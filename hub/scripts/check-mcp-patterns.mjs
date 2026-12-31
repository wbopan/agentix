// A single invalid regex can prevent a client from loading the entire toolbox.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import hub from "../dist/hub-node.cjs";

const patterns = [];
function check(path, pattern) {
  assert.equal(typeof pattern, "string", path);
  assert.doesNotThrow(() => new RegExp(pattern, "u"), path);
  patterns.push({ path, pattern });
}

function visit(path, node) {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    const child = path + "." + key;
    if (key === "pattern") check(child, value);
    else if (["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"].includes(key)) {
      // Map keys are user-defined names, even when a property is named "pattern".
      for (const [name, schema] of Object.entries(value)) {
        if (key === "patternProperties") check(child + "." + name, name);
        visit(child + "." + name, schema);
      }
    } else {
      visit(child, value);
    }
  }
}

const data = mkdtempSync(join(tmpdir(), "agentix-mcp-"));
const host = hub.start({ data, host: "127.0.0.1", port: 0, token: "test", credentials: {} });
try {
  await once(host.server, "listening");
  const response = await fetch(`http://127.0.0.1:${host.server.address().port}/mcp/test`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(response.status, 200);
  const { result: { tools } } = await response.json();
  assert.ok(tools.some(tool => tool.name === "post_widget"));
  for (const tool of tools) {
    assert.ok(tool.inputSchema, tool.name);
    visit(tool.name + ".inputSchema", tool.inputSchema);
    visit(tool.name + ".outputSchema", tool.outputSchema);
  }
  console.log(`Checking ${patterns.length} patterns across ${tools.length} MCP tools`);
  execFileSync("go", ["run", join(import.meta.dirname, "check-mcp-patterns.go")], {
    input: JSON.stringify(patterns), timeout: 120_000, stdio: ["pipe", "inherit", "inherit"],
  });
} finally {
  await host.close();
  rmSync(data, { recursive: true, force: true });
}
