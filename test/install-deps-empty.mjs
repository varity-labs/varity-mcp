/**
 * G6: a zero-dependency project is a real state. `npm install` exits 0 and
 * prints "up to date" without creating node_modules, so the installer's
 * "ready" claim was false and varity_build then refused with
 * MISSING_NODE_MODULES. The install must leave the directory the next tools
 * test for.
 */
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { registerInstallDepsTool } from "../dist/tools/install-deps.js";
import { registerBuildTool } from "../dist/tools/build.js";

function payload(response) {
  return JSON.parse(response.content[0].text);
}

/** Register one tool against a capture server and return its handler. */
function capture(register) {
  let handler;
  register({ registerTool(_name, _definition, callback) { handler = callback; } });
  return handler;
}

test("G6: an exit-0 zero-dependency install leaves node_modules so varity_build does not return MISSING_NODE_MODULES", async () => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "varity-empty-install-"));
  const bin = path.join(sandbox, "bin");
  const project = path.join(sandbox, "project");
  const previousPath = process.env.PATH;
  try {
    await mkdir(bin);
    await mkdir(project);
    await writeFile(path.join(project, "package.json"), JSON.stringify({ name: "zero-deps", version: "1.0.0" }));
    // npm exits 0 and says "up to date"; for a project with no dependencies it writes no node_modules.
    const npm = path.join(bin, "npm");
    await writeFile(npm, "#!/bin/sh\nprintf 'up to date in 1ms\\n'\nexit 0\n");
    await chmod(npm, 0o700);
    process.env.PATH = `${bin}:${previousPath ?? ""}`;

    const install = payload(await capture(registerInstallDepsTool)({ path: project }));
    assert.equal(install.success, true, JSON.stringify(install));
    await assert.doesNotReject(stat(path.join(project, "node_modules")), "an exit-0 install must leave node_modules");

    const build = payload(await capture(registerBuildTool)({ path: project }));
    assert.notEqual(build.error?.code, "MISSING_NODE_MODULES", JSON.stringify(build));
  } finally {
    process.env.PATH = previousPath;
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("G6: an exit-0 install whose node_modules cannot be created is an error, not a silent success", async () => {
  const sandbox = await mkdtemp(path.join(tmpdir(), "varity-empty-install-"));
  const bin = path.join(sandbox, "bin");
  const project = path.join(sandbox, "project");
  const previousPath = process.env.PATH;
  try {
    await mkdir(bin);
    await mkdir(project);
    await writeFile(path.join(project, "package.json"), JSON.stringify({ name: "zero-deps", version: "1.0.0" }));
    const npm = path.join(bin, "npm");
    // npm succeeds, but a plain file holds the name: the directory the next tool
    // tests for cannot be created, for root too (a read-only folder does not stop
    // root). Report that instead of telling varity_build to run and hit
    // MISSING_NODE_MODULES.
    await writeFile(npm, `#!/bin/sh\n: > '${project}/node_modules'\nprintf 'up to date in 1ms\\n'\nexit 0\n`);
    await chmod(npm, 0o700);
    process.env.PATH = `${bin}:${previousPath ?? ""}`;

    const install = payload(await capture(registerInstallDepsTool)({ path: project }));
    assert.equal(install.success, false, JSON.stringify(install));
    assert.equal(install.error.code, "MISSING_NODE_MODULES", JSON.stringify(install));
    assert.match(install.error.message, /node_modules could not be created/);
  } finally {
    process.env.PATH = previousPath;
    await rm(sandbox, { recursive: true, force: true });
  }
});
