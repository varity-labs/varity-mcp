// Ported from varity-mcp PR #25 (VAR-352): every MCP error response that quotes
// local CLI output strips terminal escape sequences first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("tools that quote local CLI output strip ANSI escapes first", () => {
  for (const file of ["src/tools/build.ts", "src/tools/install-deps.ts", "src/tools/open-browser.ts", "src/tools/deploy-logs.ts"]) {
    const source = read(file);
    assert.match(source, /import \{ stripAnsi \} from "\.\.\/utils\/ansi\.js";/, `${file} imports the shared stripAnsi`);
  }
  assert.match(read("src/tools/build.ts"), /const output = stripAnsi\(result\.stdout/);
  assert.match(read("src/tools/install-deps.ts"), /pip output:\\n\$\{stripAnsi\([^\n]*\.slice\(-1000\)\}[\s\S]*pip3 output:\\n\$\{stripAnsi\([^\n]*\.slice\(-1000\)\}/);
  assert.match(read("src/tools/open-browser.ts"), /const reason = stripAnsi\(/);
});

test("stripAnsi removes colour and cursor sequences", async () => {
  const { stripAnsi } = await import("../dist/utils/ansi.js");
  assert.equal(stripAnsi("\x1b[31mError\x1b[0m: \x1b[?25lbuild failed\x1b[?25h"), "Error: build failed");
});
