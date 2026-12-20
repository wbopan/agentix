// Keep one list of XcodeGen test identifiers for dispatch, selection and verification.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

function select(spec, test) {
  const ids = [];
  const yaml = spec.replace(/^ +- (\w+\/(test\w+)\(\)) *$/gm, (line, id, method) => {
    if (test !== "full" && test !== method) return "";
    ids.push(id);
    return line;
  });
  if (!ids.length || (test !== "full" && ids.length !== 1)) {
    throw Error("Unknown or ambiguous simulator test: " + test);
  }
  return { ids, yaml };
}

if (require.main === module) {
  const test = process.argv[2] || "full";
  const spec = fs.readFileSync(path.join(__dirname, "../simulator.yml"), "utf8");
  // Device-specific probes are available individually outside the default cross-device run.
  const dir = path.join(__dirname, "sim");
  let extra = "";
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith("UITests.swift"))) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const [, method] of source.matchAll(/func (test\w+)\(\)/g)) {
      const id = path.basename(file, ".swift") + "/" + method + "()";
      if (method === test && !spec.includes(id)) extra += "            - " + id + "\n";
    }
  }
  process.stdout.write(select(spec + extra, test).yaml);
}
module.exports = select;
