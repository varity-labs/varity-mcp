/**
 * SPN-3 (R1 review spec-c1f295a): the private-copy release gate is executable. `npm publish`
 * runs scripts/prepublish-guard.cjs (prepublishOnly); when the built package promises the
 * private copy, it refuses unless the live-acceptance receipt acceptance/r1-live.json exists
 * and names the gateway version, the flag (on), when it was observed and a passed result.
 * Each case runs the real script in a scratch root holding its own dist/ and acceptance/.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

const SCRIPT = new URL("../scripts/prepublish-guard.cjs", import.meta.url);
const RECEIPT_SCRIPT = new URL("../scripts/r1-receipt.cjs", import.meta.url);
const EVIDENCE = "R1 live acceptance, redacted transcript\n";
const PROMISE = 'export const FOLDER_RULE = "a folder is saved as a private copy Varity keeps";\n';
const NO_PROMISE = 'export const FOLDER_RULE = "";\n';
/** Like the package's own `files`, so the receipt is not part of the tarball it names. */
const PACKAGE = JSON.stringify({ name: "scratch", version: "2.3.30", type: "module", files: ["dist", "README.md"] });

/** The sha256 of the tarball `npm pack` makes of the promise-only scratch package. */
const PACKED = (() => {
  const root = mkdtempSync(join(tmpdir(), "prepublish-pack-"));
  try {
    mkdirSync(join(root, "dist", "tools"), { recursive: true });
    writeFileSync(join(root, "package.json"), PACKAGE);
    writeFileSync(join(root, "dist", "tools", "deploy-copy.js"), PROMISE);
    execFileSync("npm", ["pack", "--silent"], { cwd: root });
    const tarball = readdirSync(root).find((file) => file.endsWith(".tgz"));
    return createHash("sha256").update(readFileSync(join(root, tarball))).digest("hex");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})();
const RECEIPT = {
  gateway_version: "1.14.193",
  flag: { name: "VARITY_HOSTED_REPOS_DEPLOY_KEYS_ENABLED", value: true },
  observed_at: "2026-11-20T10:00:00Z",
  result: "passed",
  package_version: "2.3.30",
  tarball_sha256: PACKED,
  evidence: { path: "acceptance/r1-live-evidence.txt", sha256: createHash("sha256").update(EVIDENCE).digest("hex") },
};

/** A scratch package root: package.json (2.3.30), dist/tools/deploy-copy.js, README, acceptance/. */
function scratch(root, { promise, dist, readme, receipt, evidence = EVIDENCE, files = {} }) {
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "dist", "tools"), { recursive: true });
  copyFileSync(SCRIPT, join(root, "scripts", "prepublish-guard.cjs"));
  copyFileSync(RECEIPT_SCRIPT, join(root, "scripts", "r1-receipt.cjs"));
  writeFileSync(join(root, "package.json"), PACKAGE);
  if (dist !== null) writeFileSync(join(root, "dist", "tools", "deploy-copy.js"), dist ?? (promise ? PROMISE : NO_PROMISE));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  if (readme !== undefined) writeFileSync(join(root, "README.md"), readme);
  if (receipt !== undefined) {
    mkdirSync(join(root, "acceptance"));
    writeFileSync(join(root, "acceptance", "r1-live.json"), typeof receipt === "string" ? receipt : JSON.stringify(receipt));
    if (evidence !== null) writeFileSync(join(root, "acceptance", "r1-live-evidence.txt"), evidence);
  }
}

function guard(options, env = {}) {
  const root = mkdtempSync(join(tmpdir(), "prepublish-guard-"));
  try {
    scratch(root, options);
    const run = spawnSync(process.execPath, [join(root, "scripts", "prepublish-guard.cjs")], { encoding: "utf8", env: { ...process.env, ...env } });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("SPN-3: a package that promises the private copy is refused without the live-acceptance receipt", () => {
  const { status, output } = guard({ promise: true });
  assert.notEqual(status, 0);
  assert.match(output, /private copy/);
  assert.match(output, /acceptance\/r1-live\.json/);
});

test("SPN-3: an incomplete or failed receipt is refused, naming what is missing", () => {
  for (const [receipt, why] of [
    ["not json", /not valid JSON/],
    [{ ...RECEIPT, result: "failed" }, /result/],
    [{ ...RECEIPT, flag: { name: "VARITY_HOSTED_REPOS_DEPLOY_KEYS_ENABLED", value: false } }, /flag/],
    [{ ...RECEIPT, gateway_version: "" }, /gateway_version/],
    [{ ...RECEIPT, observed_at: "yesterday" }, /observed_at/],
  ]) {
    const { status, output } = guard({ promise: true, receipt });
    assert.notEqual(status, 0, JSON.stringify(receipt));
    assert.match(output, why, output);
  }
});

test("SPN-3: with a passed receipt, or with no private-copy promise, the guard lets the publish through", () => {
  assert.equal(guard({ promise: true, receipt: RECEIPT }).status, 0);
  assert.equal(guard({ promise: false }).status, 0);
});

test("SPA-3: scripts/r1-receipt.cjs accepts a valid receipt", () => {
  const root = mkdtempSync(join(tmpdir(), "r1-receipt-"));
  try {
    scratch(root, { promise: true, receipt: RECEIPT });
    assert.equal(require("../scripts/r1-receipt.cjs").receiptProblem(root, { version: "2.3.30" }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SPA-3: a committed receipt is valid", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const root = fileURLToPath(new URL("..", import.meta.url));
  if (existsSync(join(root, "acceptance", "r1-live.json"))) {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.equal(require("../scripts/r1-receipt.cjs").receiptProblem(root, pkg), null);
  }
});

test("SPA-2: a receipt for another package_version is refused", () => {
  const { status, output } = guard({ promise: true, receipt: { ...RECEIPT, package_version: "2.3.29" } });
  assert.notEqual(status, 0);
  assert.match(output, /package_version/, output);
});

test("2.3.31 live: a receipt passes only for the tarball it tested, also under npm publish --dry-run", () => {
  for (const [receipt, why] of [
    [{ ...RECEIPT, tarball_sha256: "e".repeat(64) }, /tarball_sha256 names another build/],
    [{ ...RECEIPT, tarball_sha256: undefined }, /tarball_sha256 .* is missing/],
  ]) {
    const { status, output } = guard({ promise: true, receipt });
    assert.notEqual(status, 0);
    assert.match(output, why, output);
  }
  const rebuilt = guard({ dist: `${PROMISE}export const NEW = 1;\n`, receipt: RECEIPT });
  assert.notEqual(rebuilt.status, 0, "the same version built from other code");
  const dryRun = guard({ promise: true, receipt: RECEIPT }, { npm_config_dry_run: "true" });
  assert.equal(dryRun.status, 0, dryRun.output);
});

test("same-version altered tarball fails with the original valid receipt", () => {
  const { status, output } = guard({ dist: PROMISE + "\n// changed build\n", receipt: RECEIPT });
  assert.equal(status, 1, output);
  assert.match(output, /tarball_sha256 names another build/, output);
});

test("SPA-2: a receipt whose evidence file is missing or whose sha256 differs is refused", () => {
  for (const [options, why] of [
    [{ evidence: null }, /evidence/],
    [{ evidence: "a different transcript\n" }, /sha256/],
    [{ receipt: { ...RECEIPT, evidence: { ...RECEIPT.evidence, path: "../outside.txt" } } }, /evidence/],
    [{ receipt: { ...RECEIPT, evidence: undefined } }, /evidence/],
  ]) {
    const { status, output } = guard({ promise: true, receipt: RECEIPT, ...options });
    assert.notEqual(status, 0, JSON.stringify(options));
    assert.match(output, why, output);
  }
});

test("SPA-2: README-only promise is gated", () => {
  const { status, output } = guard({ promise: false, readme: "Varity keeps a private copy of your folder.\n" });
  assert.notEqual(status, 0);
  assert.match(output, /acceptance\/r1-live\.json/, output);
});

test("SPA-2: a dist whose FOLDER_RULE is reworded without the phrase 'private copy' is still gated", () => {
  const { status, output } = guard({ dist: 'export const FOLDER_RULE = "a folder is kept by Varity and built.";\n' });
  assert.notEqual(status, 0);
  assert.match(output, /acceptance\/r1-live\.json/, output);
});

test("SP30-3: evidence holding a key, owner id, email, bearer token or GitHub token is refused (the repository is public)", () => {
  for (const leak of [
    "deploy key vk_live_9f8e7d6c5b4a",
    "owner did:privy:cm1abc2def",
    "signed in as founder@example.com",
    "Authorization: Bearer abc.def.ghi",
    "token ghs_16C7e42F292c6912E7710c838347Ae178B4a",
    "token ghp_16C7e42F292c6912E7710c838347Ae178B4a",
  ]) {
    const evidence = `R1 live acceptance\n${leak}\n`;
    const receipt = { ...RECEIPT, evidence: { ...RECEIPT.evidence, sha256: createHash("sha256").update(evidence).digest("hex") } };
    const { status, output } = guard({ promise: true, receipt, evidence });
    assert.notEqual(status, 0, leak);
    assert.match(output, /not redacted/, output);
  }
  assert.equal(guard({ promise: true, receipt: RECEIPT }).status, 0, "the redacted transcript passes");
});

const CLEANUP = "If Varity saved a private copy of a folder for this app, that copy is deleted too.";

test("ST30-4: the delete tool's cleanup sentence alone, in dist or README, is no promise", () => {
  const { status, output } = guard({
    promise: false,
    readme: `| varity_delete_deployment | Request deletion. ${CLEANUP} |\n`,
    files: { "dist/tools/delete-deployment.js": `export const D = "Request deletion. ${CLEANUP}";\n` },
  });
  assert.equal(status, 0, output);
});

test("ST30-4: SERVER_RULES that promise the copy are gated", () => {
  const { status, output } = guard({
    promise: false,
    files: { "dist/toolsets/instructions.js": 'export const SERVER_RULES = "Varity packs it " +\n    "and keeps a private copy and builds it.";\n' },
  });
  assert.notEqual(status, 0);
  assert.match(output, /acceptance\/r1-live\.json/, output);
});

test("ST30-4: fail closed: a dist without the deploy copy module, or a FOLDER_RULE that is not a plain string, is gated", () => {
  for (const options of [{ dist: null }, { dist: "export const FOLDER_RULE = `a folder ${x}`;\n" }]) {
    const { status, output } = guard(options);
    assert.notEqual(status, 0, JSON.stringify(options));
    assert.match(output, /acceptance\/r1-live\.json|BLOCKED/, output);
  }
});

test("SP31-1: fail closed: a dist whose FOLDER_RULE export is gone (renamed, moved or unexported) is gated", () => {
  for (const dist of [
    'export const FOLDER_TEXT = "a folder is kept by Varity and built.";\n',
    'const FOLDER_RULE = "a folder is kept by Varity and built.";\n',
  ]) {
    const { status, output } = guard({ dist });
    assert.notEqual(status, 0, dist);
    assert.match(output, /acceptance\/r1-live\.json/, output);
  }
});
