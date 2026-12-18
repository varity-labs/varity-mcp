// Ported from old-history PR #10 (varity_install_deps detects Python projects):
// pip3 is tried when pip fails, setup.py counts as a Python project, and a
// Pipfile project is pointed at pipenv instead of running pip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function handler() {
  const { registerInstallDepsTool } = await import("../dist/tools/install-deps.js");
  let fn;
  registerInstallDepsTool({ registerTool: (_n, _m, f) => { fn = f; } });
  return fn;
}
const text = (r) => r.content.map((c) => c.text).join("\n");

test("setup.py project installs with pip3 when pip fails", async () => {
  const bin = mkdtempSync(join(tmpdir(), "pipbin-"));
  const dir = mkdtempSync(join(tmpdir(), "pyproj-"));
  const oldPath = process.env.PATH;
  try {
    writeFileSync(join(bin, "pip"), "#!/bin/sh\necho pip broken >&2\nexit 1\n");
    writeFileSync(join(bin, "pip3"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "pip"), 0o755); chmodSync(join(bin, "pip3"), 0o755);
    writeFileSync(join(dir, "setup.py"), "from setuptools import setup\nsetup()\n");
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await (await handler())({ path: dir });
    assert.notEqual(result.isError, true);
    assert.match(text(result), /installed using pip3/);
  } finally {
    process.env.PATH = oldPath;
    rmSync(bin, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
  }
});

test("when pip3 also fails, the error quotes pip3's output", async () => {
  const bin = mkdtempSync(join(tmpdir(), "pipbin-"));
  const dir = mkdtempSync(join(tmpdir(), "pyproj-"));
  const oldPath = process.env.PATH;
  try {
    writeFileSync(join(bin, "pip"), "#!/bin/sh\necho pip broken >&2\nexit 1\n");
    writeFileSync(join(bin, "pip3"), "#!/bin/sh\necho pip3 needs python 3.12 >&2\nexit 1\n");
    chmodSync(join(bin, "pip"), 0o755); chmodSync(join(bin, "pip3"), 0o755);
    writeFileSync(join(dir, "requirements.txt"), "flask\n");
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await (await handler())({ path: dir });
    assert.match(text(result), /PIP_INSTALL_FAILED/);
    assert.match(text(result), /pip3 needs python 3\.12/);
  } finally {
    process.env.PATH = oldPath;
    rmSync(bin, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
  }
});

test("when pip fails and pip3 is missing, pip's real error is quoted", async () => {
  const bin = mkdtempSync(join(tmpdir(), "pipbin-"));
  const dir = mkdtempSync(join(tmpdir(), "pyproj-"));
  const oldPath = process.env.PATH;
  try {
    writeFileSync(join(bin, "pip"), "#!/bin/sh\necho 'ERROR: No matching distribution found for flask==99' >&2\nexit 1\n");
    chmodSync(join(bin, "pip"), 0o755);
    symlinkSync(process.execPath, join(bin, "node"));
    writeFileSync(join(dir, "requirements.txt"), "flask==99\n");
    // pip3 is absent: PATH is one temp dir holding only node and the fake pip, so no real pip runs.
    process.env.PATH = bin;
    const result = await (await handler())({ path: dir });
    assert.match(text(result), /PIP_INSTALL_FAILED/);
    assert.match(text(result), /pip output:[\s\S]*No matching distribution found for flask==99/);
    assert.match(text(result), /pip3 output:/);
  } finally {
    process.env.PATH = oldPath;
    rmSync(bin, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
  }
});

test("a Pipfile project is pointed at pipenv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pipenv-"));
  try {
    writeFileSync(join(dir, "Pipfile"), "[packages]\n");
    const result = await (await handler())({ path: dir });
    assert.match(text(result), /pipenv install/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
