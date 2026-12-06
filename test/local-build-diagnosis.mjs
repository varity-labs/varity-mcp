// Ported from varity-mcp PRs #21 and #32 (old history): local build/dev tools
// name the real cause instead of a vague failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";

test("a Bus error during the build is reported as running out of memory", () => {
  const source = readFileSync(new URL("../src/tools/build.ts", import.meta.url), "utf8");
  assert.match(source, /output\.includes\("Bus error"\)\s*\n\s*\? "The build ran out of memory/);
});

test("varity_dev_server reports a missing dev binary before spawning", async () => {
  const { registerDevServerTool } = await import("../dist/tools/dev-server.js");
  let handler;
  registerDevServerTool({ registerTool: (_name, _meta, fn) => { handler = fn; }, tool: (...a) => { handler = a[a.length - 1]; } });
  const dir = mkdtempSync(join(tmpdir(), "devbin-"));
  try {
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "next dev" } }));
    const result = await handler({ action: "start", path: dir });
    const text = result.content.map((c) => c.text).join("\n");
    assert.match(text, /MISSING_DEPS/);
    assert.match(text, /dev server binary 'next' is missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
