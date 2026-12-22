// Ported from varity-mcp PRs #21 and #32 (old history): local build/dev tools
// name the real cause instead of a vague failure.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";

// dev-server keeps a registry under ~/.varitykit; a start in this file must not write the real one.
const home = mkdtempSync(join(tmpdir(), "devhome-"));
process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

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

// Review of #121: only a known framework binary is pre-checked; any other
// first word (node, npm, npx, tsx, an env assignment) must not be MISSING_DEPS.
async function devBinaryFor(script, bins = []) {
  const { missingDevBinary } = await import("../dist/tools/dev-server.js");
  const dir = mkdtempSync(join(tmpdir(), "devbin-"));
  try {
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    for (const bin of bins) writeFileSync(join(dir, "node_modules", ".bin", bin), "#!/bin/sh\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: script } }));
    return await missingDevBinary(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a plain node dev script is not pre-checked", async () => {
  assert.equal(await devBinaryFor("node server.js"), null);
});

test("launchers (npm, npx, pnpm, yarn, bun, tsx) are not pre-checked", async () => {
  for (const script of ["npm run start", "npx next dev", "pnpm next dev", "yarn dev:web", "bun run server.ts", "tsx watch src/index.ts"]) {
    assert.equal(await devBinaryFor(script), null, script);
  }
});

test("an env-prefixed script checks the framework binary after the assignments", async () => {
  assert.equal(await devBinaryFor("NODE_OPTIONS=--max-old-space-size=4096 next dev", ["next"]), null);
  assert.equal(await devBinaryFor("NODE_OPTIONS=--max-old-space-size=4096 next dev"), "next");
});

test("a framework binary hoisted to a workspace root's node_modules/.bin is found", async () => {
  const { missingDevBinary } = await import("../dist/tools/dev-server.js");
  const root = mkdtempSync(join(tmpdir(), "devbin-ws-"));
  try {
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".bin", "next"), "#!/bin/sh\n");
    const app = join(root, "packages", "web");
    mkdirSync(join(app, "node_modules"), { recursive: true });
    writeFileSync(join(app, "package.json"), JSON.stringify({ scripts: { dev: "next dev" } }));
    assert.equal(await missingDevBinary(app), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("varity_dev_server starts a workspace package that has no local node_modules", async () => {
  const { registerDevServerTool } = await import("../dist/tools/dev-server.js");
  let handler;
  registerDevServerTool({ registerTool: (_name, _meta, fn) => { handler = fn; } });
  const root = mkdtempSync(join(tmpdir(), "devbin-hoisted-"));
  try {
    // npm workspaces with everything hoisted: only the root has node_modules.
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".bin", "next"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const app = join(root, "packages", "web");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "package.json"), JSON.stringify({ scripts: { dev: "next dev" } }));
    const startedAt = Date.now();
    const result = await handler({ action: "start", path: app, port: 38617 });
    const text = result.content.map((c) => c.text).join("\n");
    // The pre-checks pass; the stub then exits at once, so the start itself reports START_FAILED.
    assert.doesNotMatch(text, /MISSING_DEPS/);
    assert.match(text, /START_FAILED/);
    assert.ok(Date.now() - startedAt < 2900, "an exit is reported when it happens, not after the full wait");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a local zero-byte stub shadows a real root binary, as on npm's PATH", async () => {
  const { missingDevBinary } = await import("../dist/tools/dev-server.js");
  const root = mkdtempSync(join(tmpdir(), "devbin-shadow-"));
  try {
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".bin", "next"), "#!/bin/sh\n");
    const app = join(root, "packages", "web");
    mkdirSync(join(app, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(app, "node_modules", ".bin", "next"), "");
    writeFileSync(join(app, "package.json"), JSON.stringify({ scripts: { dev: "next dev" } }));
    assert.equal(await missingDevBinary(app), "next");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a zero-byte stub in node_modules/.bin counts as missing", async () => {
  const { missingDevBinary } = await import("../dist/tools/dev-server.js");
  const dir = mkdtempSync(join(tmpdir(), "devbin-stub-"));
  try {
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "vite"), "");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    assert.equal(await missingDevBinary(dir), "vite");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a known framework binary that is missing is reported", async () => {
  assert.equal(await devBinaryFor("vite --host"), "vite");
  assert.equal(await devBinaryFor("vite --host", ["vite"]), null);
});
