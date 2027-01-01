import assert from "node:assert/strict";
import { access, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import { registerMigrateTool } from "../dist/tools/migrate.js";
import { tempDir } from "./helpers/tmp.mjs";

function payload(response) {
  return JSON.parse(response.content[0].text);
}

function captureHandler() {
  let handler;
  registerMigrateTool({
    registerTool(_name, _definition, callback) {
      handler = callback;
    },
  });
  return handler;
}

const CLONE_SUCCEEDS = "#!/bin/sh\nfor arg in \"$@\"; do target=\"$arg\"; done\n/bin/mkdir -p \"$target\"\nexit 0\n";

/** Runs `body` with only fake commands on PATH and an empty `scratch` as TMPDIR, then restores both. */
async function withFakeCli(body) {
  const sandbox = tempDir("varity-mcp-migrate-");
  const bin = path.join(sandbox, "bin");
  const scratch = path.join(sandbox, "scratch");
  const previousPath = process.env.PATH;
  const previousTmp = process.env.TMPDIR;
  try {
    await mkdir(bin);
    await mkdir(scratch);
    process.env.PATH = bin;
    process.env.TMPDIR = scratch;
    await body({ sandbox, scratch, fake: (command, script) => writeFile(path.join(bin, command), script, { mode: 0o700 }) });
  } finally {
    process.env.PATH = previousPath;
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  }
}

test("migration apply refuses before creating a clone or running a command", () => withFakeCli(async ({ sandbox, scratch, fake }) => {
  const receipt = path.join(sandbox, "command-receipt");
  for (const command of ["git", "varitykit"]) await fake(command, `#!/bin/sh\nprintf ran > "${receipt}"\nexit 1\n`);
  const result = payload(await captureHandler()({
    github_url: "https://github.com/owner/project",
    dry_run: false,
  }));
  assert.equal(result.success, false);
  assert.equal(result.error.code, "MIGRATION_SOURCE_CUSTODY_REQUIRED");
  await assert.rejects(access(receipt), { code: "ENOENT" });
  assert.deepEqual((await readdir(sandbox)).sort(), ["bin", "scratch"]);
  assert.deepEqual(await readdir(scratch), []);
}));

test("migration preview removes its temporary clone after clone failure", () => withFakeCli(async ({ scratch, fake }) => {
  await fake("git", "#!/bin/sh\nprintf 'clone failed safely' >&2\nexit 1\n");
  const result = payload(await captureHandler()({
    github_url: "https://github.com/owner/project",
    dry_run: true,
  }));
  assert.equal(result.success, false);
  assert.equal(result.error.code, "CLONE_FAILED");
  assert.deepEqual(await readdir(scratch), []);
}));

test("a varitykit whose interpreter lacks the module refuses cleanly with pipx guidance and no local path", () => withFakeCli(async ({ scratch, fake }) => {
  await fake("git", CLONE_SUCCEEDS);
  // A console script is on PATH but its interpreter cannot import the module.
  await fake("varitykit", "#!/bin/sh\nprintf '/usr/local/bin/python: No module named varitykit\\n' >&2\nexit 1\n");
  const result = payload(await captureHandler()({
    github_url: "https://github.com/owner/project",
    dry_run: true,
  }));
  assert.equal(result.success, false);
  assert.equal(result.error.code, "VARITYKIT_UNAVAILABLE");
  assert.doesNotMatch(result.error.message, /\/usr\/local\/bin|\/home\//);
  assert.match(result.error.message, /temporary clone was removed/);
  assert.match(result.error.suggestion, /pipx install --force varitykit/);
  assert.deepEqual(await readdir(scratch), []);
}));

test("migration preview removes its temporary clone after owner preview failure", () => withFakeCli(async ({ scratch, fake }) => {
  await fake("git", CLONE_SUCCEEDS);
  await fake("varitykit", "#!/bin/sh\nprintf 'preview failed safely' >&2\nexit 1\n");
  const result = payload(await captureHandler()({
    github_url: "https://github.com/owner/project",
    dry_run: true,
  }));
  assert.equal(result.success, false);
  assert.equal(result.error.code, "MIGRATION_PREVIEW_FAILED");
  assert.deepEqual(await readdir(scratch), []);
}));

test("a missing transitive module is a preview failure, not varitykit unavailable", () => withFakeCli(async ({ scratch, fake }) => {
  await fake("git", CLONE_SUCCEEDS);
  // varitykit itself starts; one of its own imports is missing.
  await fake("varitykit", "#!/bin/sh\nprintf \"ModuleNotFoundError: No module named 'httpx'\\n\" >&2\nexit 1\n");
  const result = payload(await captureHandler()({
    github_url: "https://github.com/owner/project",
    dry_run: true,
  }));
  assert.equal(result.success, false);
  assert.equal(result.error.code, "MIGRATION_PREVIEW_FAILED");
  assert.match(result.error.message, /No module named 'httpx'/);
  assert.deepEqual(await readdir(scratch), []);
}));
