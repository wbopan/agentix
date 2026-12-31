// Run with node --test frontend/tests/check-artifact.test.mjs after build:node.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-artifact.mjs", import.meta.url));
const cases = [
  ["responsive", '<h1>Order details</h1><div style="overflow:auto"><div style="width:800px;text-align:right"><button>Submit</button></div></div>'],
  ["fixed", '<header style="position:fixed;top:0;left:0;width:680px;display:flex;justify-content:space-between"><strong>Order details</strong><button>Submit</button></header>', "offscreen BUTTON", true],
  ["left", '<div style="position:absolute;left:-190px;width:210px">Missing text</div>', "offscreen text in DIV"],
  ["grid", '<section style="display:grid;grid-template-columns:1fr 0px"><div>Details</div><div id="actions" style="overflow:hidden"><button>Submit</button></div></section>', "clipped DIV#actions"],
];
for (const [name, html, issue, mobileOnly] of cases) {
  test(name, t => {
    const dir = mkdtempSync(join(tmpdir(), "preview-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "page.html");
    writeFileSync(file, "<!doctype html><html><body>" + html + "</body></html>");
    const result = spawnSync(process.execPath, [script, file], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, issue ? 1 : 0, result.stdout + result.stderr);
    for (const device of ["mobile", "desktop"]) {
      for (const theme of ["light", "dark"]) {
        const expected = issue && (!mobileOnly || device === "mobile") ? "FAIL " + issue : "PASS";
        assert.ok(result.stdout.includes(device + "-" + theme + " " + expected), result.stdout);
      }
    }
  });
}
