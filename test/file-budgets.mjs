/**
 * The repository's one size budget check (engineering#402, PLAN §2.4). It reads
 * `.github/file-budgets.json` and fails when a source file is over `limits.src_lines`
 * lines, a test file over `limits.test_lines` lines or a markdown file over
 * `limits.doc_bytes` bytes without an allowlist entry; when an allowlisted file
 * grows past its recorded `size`; when AGENTS.md is over `limits.agents_lines`
 * lines or CLAUDE.md is not exactly `@AGENTS.md`; when a `keep` path is missing;
 * or when a `forbid` path exists. Lines are counted like `wc -l`.
 * The relative links of AGENTS.md and ARCHITECTURE.md are checked by
 * `scripts/check-architecture.cjs` (`npm run check:architecture`), not here.
 *
 * `node test/file-budgets.mjs --report` prints every counted file over its limit.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers/tmp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CODE = /\.(?:[cm]?[jt]sx?|py|sh)$/;

function globRegex(glob) {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?|\*/g, (m) => (m === "*" ? "[^/]*" : ".*"));
  return new RegExp(`^${body}$`);
}

/** The budget a file is held to, or null when the check does not count it. */
function budgetOf(path, limits) {
  if (path.endsWith(".md")) return { unit: "bytes", limit: limits.doc_bytes };
  if (!CODE.test(path)) return null;
  if (path.startsWith("test/") || /\.test\.[cm]?[jt]sx?$/.test(path)) return { unit: "lines", limit: limits.test_lines };
  return { unit: "lines", limit: limits.src_lines };
}

function measure(root, path, unit) {
  const text = readFileSync(join(root, path));
  return unit === "bytes" ? text.length : text.filter((byte) => byte === 10).length;
}

function exists(root, path) {
  try { readFileSync(join(root, path)); return true; } catch { return false; }
}

const REQUIRED_LIMITS = ["src_lines", "test_lines", "doc_bytes", "agents_lines"];

/** Throws when a required limit or an allowlist size is missing or not a number, so no rule passes silently. */
export function validateConfig(config) {
  for (const key of REQUIRED_LIMITS) {
    if (typeof config.limits?.[key] !== "number") throw new Error(`file-budgets.json: limits.${key} must be a number`);
  }
  for (const [path, entry] of Object.entries(config.allowlist ?? {})) {
    if (typeof entry?.size !== "number") throw new Error(`file-budgets.json: allowlist["${path}"].size must be a number`);
  }
  for (const key of ["exempt", "keep", "forbid"]) {
    if (!Array.isArray(config[key])) throw new Error(`file-budgets.json: ${key} must be a list`);
  }
}

/** Every failure for the tracked `files` under `root`, plus the over-limit `rows` for --report. */
export function checkBudgets(root, config, files) {
  validateConfig(config);
  const failures = [];
  const rows = [];
  const exempt = config.exempt.map(globRegex);
  for (const path of files) {
    if (exempt.some((pattern) => pattern.test(path))) continue;
    const budget = budgetOf(path, config.limits);
    if (!budget) continue;
    const size = measure(root, path, budget.unit);
    if (size <= budget.limit) continue;
    const entry = config.allowlist[path];
    rows.push({ path, size, unit: budget.unit, limit: budget.limit, reason: entry?.reason ?? "NOT ALLOWLISTED" });
    if (!entry) failures.push(`${path}: ${size} ${budget.unit} is over the ${budget.limit} limit and not allowlisted`);
    else if (size > entry.size) failures.push(`${path}: ${size} ${budget.unit} grew past its allowlisted ${entry.size}`);
  }
  const agentsLines = exists(root, "AGENTS.md") ? measure(root, "AGENTS.md", "lines") : 0;
  if (!exists(root, "AGENTS.md")) failures.push("AGENTS.md is missing");
  else if (agentsLines > config.limits.agents_lines) failures.push(`AGENTS.md: ${agentsLines} lines is over ${config.limits.agents_lines}`);
  if (!exists(root, "CLAUDE.md") || readFileSync(join(root, "CLAUDE.md"), "utf8").trim() !== "@AGENTS.md") {
    failures.push("CLAUDE.md must be exactly @AGENTS.md");
  }
  for (const path of config.keep) if (!exists(root, path)) failures.push(`keep path is missing: ${path}`);
  for (const path of config.forbid) if (exists(root, path)) failures.push(`forbidden path exists: ${path}`);
  return { failures, rows };
}

const readConfig = (root) => JSON.parse(readFileSync(join(root, ".github/file-budgets.json"), "utf8"));
const trackedFiles = (root) => execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);

if (process.argv.includes("--report")) {
  for (const row of checkBudgets(ROOT, readConfig(ROOT), trackedFiles(ROOT)).rows) {
    console.log(`${row.size}\t${row.unit}\t${row.limit}\t${row.reason}\t${row.path}`);
  }
} else {
  test("the repository is within its file budgets", () => {
    assert.deepEqual(checkBudgets(ROOT, readConfig(ROOT), trackedFiles(ROOT)).failures, []);
  });

  test("fixture: each budget rule fails on its violation and passes when within it", () => {
    const dir = tempDir("mcp-file-budgets-");
    {
      const write = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
      const lines = (n) => "x\n".repeat(n);
      const config = {
        limits: { src_lines: 500, test_lines: 600, doc_bytes: 30000, agents_lines: 150 },
        exempt: ["gen/**"],
        allowlist: { "src/big.ts": { size: 700, reason: "fixture" } },
        keep: ["src/planned.ts"],
        forbid: ["src/retired.ts"],
      };
      const run = (files) => checkBudgets(dir, config, files).failures;
      write("AGENTS.md", lines(150));
      write("CLAUDE.md", "@AGENTS.md\n");
      write("src/planned.ts", lines(1));
      write("src/ok.ts", lines(500));
      write("test/ok.mjs", lines(600));
      write("gen/huge.ts", lines(5000));
      write("src/big.ts", lines(650));
      const base = ["AGENTS.md", "CLAUDE.md", "src/planned.ts", "src/ok.ts", "test/ok.mjs", "gen/huge.ts", "src/big.ts"];
      assert.deepEqual(run(base), [], "within budget, exempt and shrunk allowlisted files pass");

      write("src/new.ts", lines(501));
      assert.match(run([...base, "src/new.ts"]).join(), /src\/new\.ts: 501 lines is over the 500 limit/);
      write("test/new.mjs", lines(601));
      assert.match(run([...base, "test/new.mjs"]).join(), /test\/new\.mjs: 601 lines is over the 600 limit/);
      write("NOTES.md", "x".repeat(30001));
      assert.match(run([...base, "NOTES.md"]).join(), /NOTES\.md: 30001 bytes/);
      write("src/big.ts", lines(701));
      assert.match(run(base).join(), /src\/big\.ts: 701 lines grew past its allowlisted 700/);
      write("src/big.ts", lines(650));

      write("CLAUDE.md", "@AGENTS.md\nmore\n");
      assert.match(run(base).join(), /CLAUDE\.md must be exactly @AGENTS\.md/);
      write("CLAUDE.md", "@AGENTS.md\n");
      write("AGENTS.md", lines(151));
      assert.match(run(base).join(), /AGENTS\.md: 151 lines is over 150/);
      write("AGENTS.md", lines(150));

      rmSync(join(dir, "src/planned.ts"));
      assert.match(run(base.filter((path) => path !== "src/planned.ts")).join(), /keep path is missing: src\/planned\.ts/);
      write("src/planned.ts", lines(1));
      write("src/retired.ts", lines(1));
      assert.match(run(base).join(), /forbidden path exists: src\/retired\.ts/);
      rmSync(join(dir, "src/retired.ts"));

      const without = (key) => ({ ...config, limits: Object.fromEntries(Object.entries(config.limits).filter(([k]) => k !== key)) });
      for (const key of ["src_lines", "test_lines", "doc_bytes", "agents_lines"]) {
        assert.throws(() => checkBudgets(dir, without(key), base), new RegExp(`limits\\.${key} must be a number`));
      }
      assert.throws(() => checkBudgets(dir, { ...config, limits: { ...config.limits, src: 500, src_lines: "500" } }, base), /limits\.src_lines must be a number/);
      assert.throws(() => checkBudgets(dir, { ...config, allowlist: { "src/big.ts": { max: 700, reason: "fixture" } } }, base), /allowlist\["src\/big\.ts"\]\.size must be a number/);
    }
  });
}
