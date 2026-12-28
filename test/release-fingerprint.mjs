import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const invoke = args => spawnSync(process.execPath, ["scripts/release-fingerprint.mjs", ...args],
  { encoding: "utf8", timeout: 15000 });
function refuse(...args) {
  const { status, stdout, stderr } = invoke(args);
  assert.deepEqual([status, stdout, stderr], [1, "", ""]);
}
function measure(...args) {
  const { status, stdout, stderr } = invoke(args);
  assert.equal(stderr, "");
  assert.equal(status, 0);
  const result = JSON.parse(stdout);
  assert.match(result.catalog, /^[a-f0-9]{64}$/);
  assert.match(result.dependencies, /^[a-f0-9]{64}$/);
  return result;
}

test("explicit source fingerprint repeats across processes and measures both factory surfaces", () => {
  const result = measure("--source");
  assert.deepEqual(result, { mode: "source", version: read("package.json").version, local: 31, remote: 13,
    catalog: result.catalog, dependencies: result.dependencies });
  assert.deepEqual(measure("--source"), result);
});

const integrity = byte => `sha512-${Buffer.alloc(64, byte).toString("base64")}`;
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const target = "node_modules/@varity-labs/mcp";
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "mcp-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, target);
  const pkg = read("package.json");
  const project = { name: "fixture", version: "1.0.0", dependencies: { [pkg.name]: pkg.version } };
  const { packages } = read("package-lock.json");
  packages[target] = { version: pkg.version, integrity: integrity(1), dependencies: pkg.dependencies };
  packages[""] = project;
  const lock = { ...project, lockfileVersion: 3, packages };
  delete lock.dependencies;
  // Only local build output and npm project dependencies; no install or client.
  cpSync("node_modules", join(root, "node_modules"), { recursive: true, filter: p => basename(p) !== ".bin" });
  mkdirSync(dir, { recursive: true });
  cpSync("dist", join(dir, "dist"), { recursive: true });
  write(join(dir, "package.json"), pkg);
  write(join(root, "package.json"), project);
  write(join(root, "package-lock.json"), lock);
  return { root, dir, pkg, project, lock };
}

test("isolated factory matches source but cannot borrow a missing SDK from the checkout", t => {
  const { root, dir } = fixture(t);
  assert.deepEqual(measure("--isolated", root), { ...measure("--source"), mode: "isolated" });
  const server = join(dir, "dist/server.js");
  const original = readFileSync(server, "utf8");
  writeFileSync(server, `export * from ${JSON.stringify(import.meta.resolve("../dist/server.js"))};`);
  refuse("--isolated", root);
  writeFileSync(server, original);
  const sdk = "node_modules/@modelcontextprotocol/sdk";
  assert.ok(read(`${sdk}/package.json`).version);
  renameSync(join(root, sdk), join(root, "removed"));
  refuse("--isolated", root);
  symlinkSync(join(root, "removed"), join(root, sdk), "dir");
  refuse("--isolated", root);
  refuse("--isolated", dir);
});

test("refuse incomplete trees, identity mismatches and invalid npm v3 metadata without diagnostics", t => {
  const { root, dir, pkg, project, lock } = fixture(t);
  const reject = () => refuse("--isolated", root);
  refuse();
  refuse("--source", root);
  refuse("--isolated", join(root, "absent"));
  for (const change of [{ name: "other" }, { version: "2.0.0" }, { version: ["2.0.0"] }]) {
    write(join(dir, "package.json"), { ...pkg, ...change });
    reject();
  }
  write(join(dir, "package.json"), pkg);
  for (const mutate of [
    l => { l.lockfileVersion = 2; },
    l => { delete l.packages[""]; },
    l => { l.packages[target].link = true; },
    l => { l.packages["node_modules/ajv"].integrity = "sha512-wrong"; },
    l => { l.packages["node_modules/ajv"].dev = true; },
    l => { delete l.packages["node_modules/ajv"]; },
    l => { delete l.packages[target].dependencies.zod; },
    l => { l.packages["node_modules/../outside"] = l.packages[target]; },
    l => { l.packages[""].dependencies.zod = pkg.dependencies.zod; },
  ]) {
    const changed = structuredClone(lock);
    mutate(changed);
    write(join(root, "package.json"), changed.packages[""] ?? project);
    write(join(root, "package-lock.json"), changed);
    reject();
  }
});

// R15 owns the comparison. Give it a complete synthetic passing denominator
// so another failing gate cannot disguise an ignored fingerprint.
const sha = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function freeze({ version, dependencies, catalog }) {
  const phase = "candidate";
  const shipping = { commit: "a".repeat(40), version: "0.1.0", tarball: sha("old"), dependencies: sha("deps"),
    catalog: sha("tools"), gateway: "b".repeat(40), pins: { plugin: "0.1.0", gateway: "0.1.0", portal: "0.1.0" },
    registry: { name: "io.github.varity-labs/varity-mcp", package: "@varity-labs/mcp",
      version: "0.1.0", integrity: integrity(2) } };
  const intended = { ...shipping, version, dependencies, catalog, commit: "c".repeat(40), tarball: sha("pack"), registry: null };
  const sealedAt = new Date(Date.now() - 1000).toISOString();
  const inventory = { phase, shipping, intended, lastAccepted: null, custodian: "keeper", sealedAt,
    expiresAt: new Date(Date.now() + 3600000).toISOString(), attempts: [], exceptions: [] };
  const observations = [];
  const core = ["T1", "T2", "T3", "T4", "T10"];
  const all = [...core, "T0", "T5", "T6", "T7", "T8", "T9", ...Array.from({ length: 10 }, (_, i) => `E${i + 1}`)];
  const surfaces = { bare: "mcp-stdio", full: "plugin", standalone: "plugin", claude: "mcp-hosted", chatgpt: "mcp-hosted" };
  for (const [surface, entry_point] of Object.entries(surfaces)) for (let p = 1; p <= 7; p++)
    for (const tier of ["brand-new", "free", "paid"]) for (const visit of ["first", "returning"])
      for (const tasks of [all, core, core]) {
        const n = observations.length;
        const scenario_id = `p${p}a-${tier}-${entry_point}-${String(n).padStart(8, "0")}`;
        const registration = { schema: "journey-pre-registration/3", scenario_id, drawn_at: sealedAt,
          tuple: { persona: `P${p}`, tier, entry_point } };
        const binding = { id: `run-${n}`, scenario_id, surface, visit, phase, artifact: sha(intended),
          client: entry_point === "mcp-hosted" ? `${surface}-web` : "cursor", version: "1.0.0",
          operator: "walker", grader: "reviewer", actor: "human", humanOnly: false };
        inventory.attempts.push({ registration, binding, tasks });
        observations.push({ binding, at: new Date().toISOString(), source: "real-client", evidence: sha(n),
          status: "passed", failure: null, steps: tasks.map(task => ({ task, observed: 1, seq: 6, elapsedMs: 200,
            costMicros: 0, retries: 0, approvals: 1, switches: 1, prompts: 1, actions: 2, tools: 1,
            clarity: true, plainLanguage: true, recovery: task.startsWith("E") ? "verified" : "none" })) });
      }
  const env = { JOURNEY_INVENTORY_SHA256: sha(inventory), JOURNEY_HISTORY_SHA256: sha([]) };
  return ({ version, catalog, dependencies }, drift) => {
    const observed = { ...intended, version, catalog, dependencies };
    const input = JSON.stringify({ inventory, observations, observed, history: [] });
    const result = spawnSync(process.execPath, ["scripts/release-journeys.mjs", phase], { input, env, encoding: "utf8" });
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, drift ? 1 : 0);
    assert.equal(report.pass, !drift);
    assert.deepEqual(report.reasons, drift ? ["identity_drift"] : []);
    assert.deepEqual(report.drift, drift ? [drift] : []);
  };
}

test("R15 accepts reordered catalogs, rejects schema-only and transitive integrity drift independently", t => {
  const { root, dir, lock, pkg } = fixture(t);
  // Serve protocol responses via the target SDK, not a mock of the hashing code.
  writeFileSync(join(dir, "dist/server.js"), `
    import { Server } from "@modelcontextprotocol/sdk/server/index.js";
    import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
    import { createRequire } from "node:module";
    const data = createRequire(import.meta.url)("../tools.json");
    export function createVarityServer({ toolset }) {
      const server = new Server({ name: "varity", version: ${JSON.stringify(pkg.version)} },
        { capabilities: { tools: {} }, instructions: data.instructions + toolset });
      server.setRequestHandler(ListToolsRequestSchema, () => data[toolset]);
      return server;
    }`);
  const tool = name => ({ name, title: name, description: "Test", annotations: {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: { value: { type: "string", enum: ["a", "b"] } } } });
  const data = { instructions: "Review ", local: { tools: [tool("one"), tool("two")] }, remote: { tools: [tool("three")] } };
  const observe = (value = data) => {
    write(join(dir, "tools.json"), value);
    return measure("--isolated", root);
  };
  const expected = observe();
  const compare = freeze(expected);
  data.local.tools.reverse();
  data.local.tools[0] = Object.fromEntries(Object.entries(data.local.tools[0]).reverse());
  compare(observe());
  const changed = structuredClone(data);
  changed.remote.tools[0].inputSchema.properties.value.enum.reverse();
  compare(observe(changed), "catalog");
  assert.notEqual(observe({ ...data, instructions: "Other " }).catalog, expected.catalog);
  lock.packages["node_modules/ajv"].integrity = integrity(9);
  write(join(root, "package-lock.json"), lock);
  compare(observe(), "dependencies");
  for (const remote of [{ tools: [] }, { tools: [tool("same"), tool("same")] },
    { ...data.remote, nextCursor: "" }, { tools: [{ name: "broken" }] },
    { tools: [{ ...tool("partial"), annotations: {} }] }]) {
    write(join(dir, "tools.json"), { ...data, remote });
    refuse("--isolated", root);
  }
});
