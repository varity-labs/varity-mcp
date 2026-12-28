import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const genesis = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

function run(phase, evidence, inventorySeal, historySeal = genesis) {
  const { status, stderr, stdout } = spawnSync(process.execPath, ["scripts/release-journeys.mjs", phase], {
    input: JSON.stringify(evidence), encoding: "utf8",
    env: { JOURNEY_INVENTORY_SHA256: inventorySeal, JOURNEY_HISTORY_SHA256: historySeal },
  });
  assert.equal(stderr, "");
  const report = JSON.parse(stdout);
  assert.equal(status, report.pass ? 0 : 1);
  return report;
}

test("no evidence cannot clear the release gate", () => {
  assert.equal(run("candidate", {}, undefined).pass, false);
});

// Redacted projection of the first MCP draw in Ops 8f3895ab, seed 299, n=100.
const projection = {
  schema: "journey-pre-registration/3", scenario_id: "p7b-free-mcp-hosted-2940f9c2",
  drawn_at: "2026-12-28T17:00:00Z",
  tuple: { persona: "P7", tier: "free", entry_point: "mcp-hosted" },
};
const core = ["T1", "T2", "T3", "T4", "T10"];
const tasks = [...core, "T0", "T5", "T6", "T7", "T8", "T9",
  "E1", "E2", "E3", "E4", "E5", "E6", "E7", "E8", "E9", "E10"];
const now = new Date().toISOString();
const sealedAt = new Date(Date.now() - 1000).toISOString();
const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
const shipping = {
  commit: "a".repeat(40), version: "0.1.0", tarball: digest("old"), dependencies: digest("deps"),
  catalog: digest("catalog"), gateway: "b".repeat(40),
  pins: { plugin: "0.1.0", gateway: "0.1.0", portal: "0.1.0" },
  registry: { name: "io.github.varity-labs/varity-mcp", package: "@varity-labs/mcp",
    version: "0.1.0", integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` },
};
const candidate = { ...shipping, version: "0.2.0", commit: "c".repeat(40), tarball: digest("pack"), registry: null };
const published = { ...candidate, pins: { plugin: "0.2.0", gateway: "0.2.0", portal: "0.2.0" },
  registry: { ...shipping.registry, version: "0.2.0", integrity: `sha512-${Buffer.alloc(64, 2).toString("base64")}` } };

const local = { bare: "mcp-stdio", standalone: "plugin" };
const pinned = { full: "plugin", claude: "mcp-hosted", chatgpt: "mcp-hosted" };
const all = { ...local, ...pinned };
const native = { ...local, full: "plugin" };

function clientIdentity({ gateway, pins, ...rest }) {
  return { ...rest, pins: { plugin: pins.plugin } };
}

function fixture(phase = "candidate", surfaces = local) {
  const before = phase.endsWith("candidate");
  const project = phase.startsWith("client-") ? clientIdentity : value => value;
  const intended = project(before ? candidate : published);
  const inventory = { phase, shipping: project(shipping), lastAccepted: before ? null : project(candidate),
    intended, sealedAt, expiresAt, custodian: "keeper", attempts: [], exceptions: [] };
  const observations = [];
  for (const [surface, entry_point] of Object.entries(surfaces))
    for (let p = 1; p <= 7; p++) for (const tier of ["brand-new", "free", "paid"])
    for (const visit of ["first", "returning"]) for (let trial = 0; trial < 3; trial++) {
      const n = observations.length;
      const registration = surface === "claude" && p === 7 && tier === "free" && !trial && visit === "first"
        ? projection : { schema: projection.schema, drawn_at: sealedAt,
          scenario_id: `p${p}a-${tier}-${entry_point}-${n.toString(16).padStart(8, "0")}`,
          tuple: { persona: `P${p}`, tier, entry_point } };
      const planned = trial ? core : tasks;
      const binding = { id: `run-${n}`, scenario_id: registration.scenario_id, surface, visit,
        phase, artifact: digest(intended), client: entry_point === "mcp-hosted" ? `${surface}-web` : "claude-code", version: "1.2.3",
        operator: "walker", grader: "reviewer", actor: "human", humanOnly: false };
      inventory.attempts.push({ binding, registration, tasks: planned });
      observations.push({ binding, at: now, source: "real-client", evidence: digest(`trial-${n}`),
        status: "passed", failure: null, steps: planned.map(task => ({
          task, observed: 1, seq: 6, elapsedMs: 200, costMicros: 0, retries: 0, approvals: 1,
          switches: 1, prompts: 1, actions: 2, tools: 1, clarity: true, plainLanguage: true,
          recovery: task.startsWith("E") ? "verified" : "none",
        })) });
    }
  return JSON.parse(JSON.stringify({ inventory, observed: intended, observations, history: [] }));
}

test("candidate cannot credit pinned consumers even with matching artifact bindings", () => {
  const data = fixture("candidate", all);
  assert.equal(run("candidate", data, digest(data.inventory)).pass, false);
  for (const [surface, entry] of Object.entries(pinned)) {
    const extra = fixture("candidate", { ...local, [surface]: entry });
    assert.equal(run("candidate", extra, digest(extra.inventory)).pass, false, surface);
    const exempt = fixture();
    exempt.inventory.exceptions.push({ cell: `${surface}:P1:free:first:T1`, reason: "unsupported-client",
      reviewer: "examiner", evidence: digest("review") });
    assert.equal(run("candidate", exempt, digest(exempt.inventory)).pass, false, surface);
  }
});

test("candidate: bare and standalone only, with older shipping pins", () => {
  const data = fixture();
  const report = run("candidate", data, digest(data.inventory));
  assert.equal(report.pass, true);
  assert.deepEqual([report.passed, report.attempts, report.steps], [252, 252, 2604]);
  assert.ok(report.intentional.includes("version"));
  assert.deepEqual(report.drift, []);
});

test("E1–E10 require explicit zero incremental charge, even after verified recovery", () => {
  const data = fixture();
  const seal = digest(data.inventory);
  const step = task => data.observations[0].steps.find(s => s.task === task);
  for (const task of ["E4", "E1", "E2", "E3", "E5", "E6", "E7", "E8", "E9", "E10"]) {
    const error = step(task);
    const original = error.costMicros;
    error.costMicros = task === "E4" ? 1_000_000 : 1;
    const result = run("candidate", data, seal);
    assert.equal(result.pass, false, task);
    assert.deepEqual([result.passed, result.attempts], [251, 252]);
    assert.ok(result.reasons.includes("trial_failed"));
    error.costMicros = original;
  }
  step("T4").costMicros = 1_000_000;
  assert.equal(run("candidate", data, seal).pass, true);
  step("E4").costMicros = null;
  assert.equal(run("candidate", data, seal).pass, false);
  delete step("E4").costMicros;
  assert.equal(run("candidate", data, seal).pass, false);
});

test("resealing an array surface cannot satisfy a string surface", () => {
  const data = fixture();
  data.inventory.attempts[0].binding.surface = ["bare"];
  data.observations[0].binding.surface = ["bare"];
  assert.equal(run("candidate", data, digest(data.inventory)).pass, false);
});

test("three split paths cannot substitute for three complete core trials", () => {
  const { inventory, observations, ...rest } = fixture();
  for (let i = 0; i < 3; i++) {
    const tail = structuredClone(inventory.attempts[i]);
    tail.binding.id = `tail-${i}`;
    tail.registration.scenario_id = tail.binding.scenario_id = `p1a-brand-new-mcp-stdio-fffffff${i}`;
    tail.tasks = inventory.attempts[i].tasks.splice(3, 2);
    inventory.attempts.push(tail);
    observations.push({ ...observations[i], binding: tail.binding, evidence: digest(`tail-${i}`),
      steps: observations[i].steps.splice(3, 2) });
  }
  const result = run("candidate", { inventory, observations, ...rest }, digest(inventory));
  assert.equal(result.pass, false);
  assert.ok(result.reasons.includes("coverage"));
});

test("reversing observed steps fails even with unchanged registrations and seals", () => {
  const data = fixture();
  const seal = digest(data.inventory);
  for (const row of data.observations) row.steps.reverse();
  assert.equal(run("candidate", data, seal).pass, false);
});

test("sealing an out-of-order core path does not make it valid", () => {
  const data = fixture();
  data.inventory.attempts[1].tasks.reverse();
  data.observations[1].steps.reverse();
  assert.equal(run("candidate", data, digest(data.inventory)).pass, false);
});

function prior(phase = "published", surfaces = all) {
  const data = fixture(phase, surfaces);
  const previous = phase === "published" ? "candidate" : "client-candidate";
  data.history = [
    { phase: previous, artifact: digest(data.inventory.shipping), accepted: false, closedAt: sealedAt,
      attempts: [{ id: "prior-failed", scenario_id: "p1a-paid-plugin-aaaaaaaa", evidence: digest("failure"),
        status: "failed", failure: { stage: "T4", owner: "adapter", recovery: "verified" } }] },
    { phase: previous, artifact: digest(data.inventory.lastAccepted), accepted: true, closedAt: sealedAt,
      attempts: [{ id: "prior-passed", scenario_id: "p1a-paid-plugin-bbbbbbbb", evidence: digest("success"),
        status: "passed", failure: null }] },
  ];
  return data;
}

function sealed(data) {
  return run(data.inventory.phase, data, digest(data.inventory), digest(data.history));
}

for (const phase of ["client-candidate", "client-published"]) {
  test(`${phase}: sealed client-only cohort reports its own phase`, () => {
    const before = phase === "client-candidate";
    const report = sealed(before ? fixture(phase) : prior(phase, native));
    assert.equal(report.pass, true);
    assert.equal(report.phase, phase);
    assert.deepEqual([report.passed, report.attempts, report.steps, report.priorFailures],
      before ? [252, 252, 2604, 0] : [378, 378, 3906, 1]);
  });
}

test("client phases reject out-of-scope consumers and exceptions; legacy published still needs hosted", () => {
  for (const [surface, entry] of Object.entries(pinned)) {
    const data = fixture("client-candidate", { ...local, [surface]: entry });
    assert.equal(sealed(data).pass, false);
  }
  assert.equal(sealed(prior("client-published", all)).pass, false);
  for (const data of [fixture("client-candidate"), prior("client-published", native)]) {
    data.inventory.exceptions.push({ cell: "claude:P1:paid:first:T1", reason: "unsupported-client",
      reviewer: "examiner", evidence: digest("review") });
    assert.equal(sealed(data).pass, false);
  }
  assert.deepEqual(sealed(prior("published", native)).reasons, ["coverage"]);
});

test("client identity rejects invented service fields, pin overrides and re-bound artifact changes", () => {
  for (const data of [fixture("client-candidate"), prior("client-published", native)]) {
    const before = data.inventory.phase === "client-candidate";
    for (const change of [
      { gateway: shipping.gateway }, { pins: shipping.pins },
      { pins: { plugin: before ? candidate.version : shipping.version } },
      ...(before ? [] : [{ registry: null }, { registry: { ...published.registry, integrity: "" } },
        { tarball: shipping.tarball }, { commit: shipping.commit },
        { dependencies: digest("different") }, { catalog: digest("different") }]),
    ]) {
      const changed = structuredClone(data);
      Object.assign(changed.inventory.intended, change);
      changed.observed = changed.inventory.intended;
      const artifact = digest(changed.observed);
      for (const row of [...changed.inventory.attempts, ...changed.observations]) row.binding.artifact = artifact;
      assert.equal(sealed(changed).pass, false, JSON.stringify(change));
    }
  }
});

for (const phase of ["candidate", "client-candidate"]) {
  test(`${phase}: shared history detects a replay of only the other scope's transcript`, () => {
    const data = fixture(phase);
    const other = phase === "candidate" ? prior("client-published", native) : prior();
    data.history = other.history;
    const [row] = data.history[1].attempts;
    row.evidence = data.observations[0].evidence;
    const replay = sealed(data);
    assert.equal(replay.pass, false);
    assert.ok(replay.reasons.includes("trial_failed"), JSON.stringify(replay));
    row.evidence = digest("fresh");
    assert.equal(sealed(data).pass, true);
    for (const key of ["id", "scenario_id"]) {
      const original = row[key];
      row[key] = data.observations[0].binding[key];
      assert.equal(sealed(data).pass, false, key);
      row[key] = original;
    }
  });
}

test("a later other-scope acceptance neither displaces nor supplies the published predecessor", () => {
  for (const data of [prior(), prior("client-published", native)]) {
    const other = structuredClone(data.history[1]);
    other.phase = other.phase === "candidate" ? "client-candidate" : "candidate";
    other.artifact = digest(other.phase === "candidate" ? candidate : clientIdentity(candidate));
    Object.assign(other.attempts[0], { id: "other", scenario_id: "p1a-paid-plugin-cccccccc", evidence: digest("other") });
    data.history.push(other);
    assert.equal(sealed(data).pass, true);
    data.history.splice(1, 1);
    other.artifact = digest(data.inventory.lastAccepted);
    assert.equal(sealed(data).pass, false);
  }
});

test("client history, trials and seals cannot cross scopes or hide prior failure", () => {
  const data = prior("client-published", native);
  const inventorySeal = digest(data.inventory);
  const historySeal = digest(data.history);
  for (const mutate of [
    d => { d.history = []; d.inventory.lastAccepted = null; },
    d => { d.history[1].phase = "candidate"; },
    d => { d.history[1].phase = "client-published"; },
    d => { d.history[0].phase = "unknown"; },
    d => { d.history[0].attempts[0].failure.recovery = "open"; },
    d => { d.observations[0].evidence = d.history[1].attempts[0].evidence; },
    d => { d.inventory.attempts[0].binding.phase = d.observations[0].binding.phase = "published"; },
    d => { d.inventory.attempts[0].binding.grader = d.observations[0].binding.grader = "walker"; },
    d => { d.observations[0].steps[0].observed = 2; },
    d => { d.inventory.attempts[1].tasks.reverse(); d.observations[1].steps.reverse(); },
    d => { d.observed.registry.integrity = shipping.registry.integrity; },
  ]) {
    const changed = structuredClone(data);
    mutate(changed);
    assert.equal(sealed(changed).pass, false, String(mutate));
  }
  const evaluate = () => run("client-published", data, inventorySeal, historySeal);
  data.history.shift();
  assert.deepEqual(evaluate().reasons, ["history_seal"]);
  data.inventory.phase = "published";
  assert.deepEqual(evaluate().reasons, ["inventory_seal"]);
});

test("published: bind accepted candidate, registry, exact bytes and all three pins; retain prior failures", () => {
  const data = prior();
  const historySeal = digest(data.history);
  const inventorySeal = digest(data.inventory);
  const report = run("published", data, inventorySeal, historySeal);
  assert.equal(report.pass, true);
  assert.deepEqual([report.passed, report.attempts, report.steps], [630, 630, 6510]);
  assert.ok(data.inventory.attempts.some(plan => plan.registration.scenario_id === projection.scenario_id));
  assert.equal(report.priorFailures, 1);
  for (const mutate of [
    d => d.history.shift(),
    d => { d.observed.tarball = shipping.tarball; },
    d => { d.observed.registry.integrity = shipping.registry.integrity; },
    d => { d.observed.registry.name = "different"; },
    d => { d.observed.pins.portal = shipping.version; },
  ]) {
    const changed = structuredClone(data);
    mutate(changed);
    assert.equal(run("published", changed, inventorySeal, historySeal).pass, false, String(mutate));
  }
  for (const mutate of [
    d => { d.inventory.intended.tarball = d.observed.tarball = shipping.tarball; },
    d => { d.inventory.intended.pins.plugin = d.observed.pins.plugin = shipping.version; },
    d => { d.inventory.lastAccepted = null; },
    d => { d.history[0].attempts[0].failure.recovery = "open"; },
    d => { d.history[0].attempts[0].id = "run-0"; },
  ]) {
    const changed = structuredClone(data);
    mutate(changed);
    assert.equal(run("published", changed, digest(changed.inventory), digest(changed.history)).pass, false, String(mutate));
  }
});

test("three of seven, two blocked separately; omitting four failures from either ledger still fails", () => {
  const data = fixture();
  const plans = data.inventory.attempts;
  const rows = data.observations;
  const baseline = plans.length;
  for (const [i, status] of ["failed", "rescued", "abandoned", "missing-proof", "blocked", "blocked"].entries()) {
    const plan = structuredClone(plans[1]);
    plan.binding.id = `additional-${i}`;
    plan.registration.scenario_id = plan.binding.scenario_id = `p1a-brand-new-mcp-stdio-aaaaaaa${i}`;
    const row = structuredClone(rows[1]);
    row.binding = plan.binding;
    row.evidence = digest(`additional-${i}`);
    row.status = status;
    row.failure = { stage: "T1", owner: "install", recovery: "open" };
    if (status === "missing-proof") row.evidence = null;
    if (status === "blocked") row.steps = [];
    plans.push(plan);
    rows.push(row);
  }
  const cell = structuredClone(data);
  cell.inventory.attempts.splice(3, baseline - 3);
  cell.observations.splice(3, baseline - 3);
  const result = run("candidate", cell, digest(cell.inventory));
  assert.equal(result.pass, false);
  assert.deepEqual([result.passed, result.attempts, result.blocked], [3, 7, 2]);
  assert.ok(result.reasons.includes("trial_failed"));
  plans.splice(baseline + 4);
  rows.splice(baseline + 4);
  const seal = digest(data.inventory);
  assert.equal(run("candidate", data, seal).pass, false);
  rows.splice(baseline);
  const omitted = run("candidate", data, seal);
  assert.equal(omitted.attempts, baseline + 4);
  assert.deepEqual(omitted.reasons, ["missing_attempt"]);
  plans.splice(baseline);
  assert.deepEqual(run("candidate", data, seal).reasons, ["inventory_seal"]);
});

for (const [phase, required] of Object.entries({
  candidate: local, published: all, "client-candidate": local, "client-published": native,
})) {
  test(`${phase}: no required surface can disappear, even with every cell independently exempted`, () => {
    for (const surface of Object.keys(required)) {
      const data = phase.endsWith("candidate") ? fixture(phase) : prior(phase, required);
      const { inventory } = data;
      const keep = row => row.binding.surface !== surface;
      inventory.attempts = inventory.attempts.filter(keep);
      data.observations = data.observations.filter(keep);
      const evaluate = () => run(phase, data, digest(inventory), digest(data.history));
      assert.deepEqual(evaluate().reasons, ["coverage"], surface);
      for (let p = 1; p <= 7; p++) for (const tier of ["brand-new", "free", "paid"])
        for (const visit of ["first", "returning"]) for (const task of tasks) {
          const cell = `${surface}:P${p}:${tier}:${visit}:${task}`;
          inventory.exceptions.push({ cell, reason: "unsupported-client", reviewer: "examiner", evidence: digest(cell) });
        }
      assert.equal(evaluate().pass, false, surface);
    }
  });
}

test("one unreachable cell needs a specific independent review; no blanket exemption", () => {
  const data = fixture();
  data.inventory.attempts[0].tasks.pop();
  data.observations[0].steps.pop();
  const evaluate = () => run("candidate", data, digest(data.inventory));
  assert.ok(evaluate().reasons.includes("coverage"));
  const exception = { cell: "bare:P1:brand-new:first:E10", reason: "unsupported-client",
    reviewer: "examiner", evidence: digest("review") };
  data.inventory.exceptions.push(exception);
  assert.equal(evaluate().pass, true);
  for (const change of [{ reviewer: "walker" }, { reviewer: "keeper" }, { cell: "*" },
    { reason: "" }, { evidence: null }, { cell: "bare:P1:brand-new:first:T4" }]) {
    data.inventory.exceptions[0] = { ...exception, ...change };
    assert.equal(evaluate().pass, false, JSON.stringify(change));
  }
});

test("METHOD human work cannot be credited to a model or the grader", () => {
  const data = prior();
  const evaluate = () => run("published", data, digest(data.inventory), digest(data.history));
  function bind(index, change) {
    Object.assign(data.inventory.attempts[index].binding, change);
    Object.assign(data.observations[index].binding, change);
  }
  bind(4, { actor: "model" }); // Returning client, no first consent or checkout.
  assert.equal(evaluate().pass, true);
  for (const [index, change] of [
    [1, { actor: "model" }], [3, { actor: "model" }], [94, { actor: "model" }], [4, { humanOnly: true }],
    [490, { actor: "model", client: "claude-mobile" }], [0, { grader: "walker" }],
    [0, { client: "sdk" }], [629, { client: "claude-web" }],
  ]) {
    const saved = { ...data.observations[index].binding };
    bind(index, change);
    assert.equal(evaluate().pass, false, JSON.stringify(change));
    bind(index, saved);
  }
});

test("reject replay, synthetic results, drift, malformed measurements and bad grades independently", () => {
  const original = fixture();
  const seal = digest(original.inventory);
  for (const mutate of [
    rows => { rows[0].steps.pop(); },
    rows => { rows[0].steps.push(rows[0].steps[0]); },
    rows => { rows[0].steps[0].observed = 2; },
    rows => { rows[0].steps[0].seq = 4; },
    rows => { rows[0].steps[0].recovery = "open"; },
    rows => { rows[0].steps[0].tools = null; },
    rows => { delete rows[0].steps[0].costMicros; },
    rows => { rows[0].steps[0].retries = -1; },
    rows => { rows[0].steps[0].clarity = false; },
    rows => { rows[0].steps[0].plainLanguage = false; },
    rows => { rows[0].evidence = rows[1].evidence; },
    rows => { rows[0].at = sealedAt; },
    rows => { rows[0].binding.artifact = digest(shipping); },
    rows => { rows[0].binding.phase = "published"; },
    rows => { rows[0].binding.version = "1.1.1"; },
    rows => { rows[0].binding.scenario_id = projection.scenario_id; },
    rows => { rows[0].source = "sdk"; rows[1] = rows[2] = rows[0]; },
    rows => { for (const row of rows.slice(0, 3)) row.source = "synthetic"; },
    rows => { rows.push({ ...rows[0], binding: { ...rows[0].binding, id: "extra" } }); },
    rows => { rows[0].status = "rescued"; rows[0].failure = { stage: "T4", owner: "adapter", recovery: "verified" }; },
  ]) {
    const data = structuredClone(original);
    mutate(data.observations);
    assert.equal(run("candidate", data, seal).pass, false, String(mutate));
  }
  original.observed.tarball = shipping.tarball;
  const drift = run("candidate", original, seal);
  assert.equal(drift.pass, false);
  assert.deepEqual(drift.drift, ["tarball"]);
});

test("custody is external, mandatory even at genesis; reject registration drift and reuse", () => {
  const data = fixture();
  const seal = digest(data.inventory);
  assert.equal(run("candidate", data, undefined).pass, false);
  assert.equal(run("candidate", data, seal, "").pass, false);
  assert.equal(run("published", data, seal).pass, false);
  for (const mutate of [
    d => { d.inventory.expiresAt = sealedAt; },
    d => { d.inventory.attempts[1].registration.tuple.entry_point = "plugin"; },
    d => { d.inventory.attempts[1].registration.tuple.persona = "P2"; },
    d => { d.inventory.attempts[1].registration.drawn_at = now; },
    d => {
      const [a, b] = d.inventory.attempts;
      b.registration = a.registration;
      b.binding.scenario_id = d.observations[1].binding.scenario_id = a.binding.scenario_id;
    },
    d => { d.inventory.attempts.splice(1, 1); d.observations.splice(1, 1); },
    d => { d.inventory.attempts = []; d.observations = []; },
  ]) {
    const changed = structuredClone(data);
    mutate(changed);
    assert.equal(run("candidate", changed, digest(changed.inventory)).pass, false, String(mutate));
  }
  data.observations[0].private = "do-not-print";
  assert.deepEqual(run("candidate", data, seal), { pass: false, reasons: ["invalid_input"] });
});
