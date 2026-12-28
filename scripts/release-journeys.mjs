import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function requireValid(condition) {
  if (!condition) throw new Error();
}

async function readEvidence() {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    requireValid(bytes <= 16 * 1024 * 1024);
    chunks.push(chunk);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).trim();
  const evidence = JSON.parse(text);
  requireValid(JSON.stringify(evidence) === text); // Also rejects duplicate JSON members.
  return evidence;
}

function fields(value, names) {
  const keys = names.split(" ");
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const matches = pattern => value => typeof value === "string" && pattern.test(value);
const sha = matches(/^[a-f0-9]{64}$/);
const commit = matches(/^[a-f0-9]{40}$/);
const id = matches(/^[a-z][a-z0-9-]{0,63}$/);
const version = matches(/^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/);
const integer = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const list = (value, max) => Array.isArray(value) && value.length <= max;

function time(value) {
  const date = new Date(value);
  requireValid(typeof value === "string" && (date.toISOString() === value || date.toISOString() === value.replace("Z", ".000Z")));
  return date.getTime();
}

function identity(value, clientOnly) {
  requireValid(fields(value, clientOnly ? "commit version tarball dependencies catalog pins registry"
    : "commit version tarball dependencies catalog gateway pins registry"));
  requireValid(commit(value.commit) && (clientOnly || commit(value.gateway)) && version(value.version));
  requireValid([value.tarball, value.dependencies, value.catalog].every(sha));
  requireValid(fields(value.pins, clientOnly ? "plugin" : "plugin gateway portal") && Object.values(value.pins).every(version));
  const r = value.registry;
  if (r !== null) {
    requireValid(fields(r, "name package version integrity") && r.name === "io.github.varity-labs/varity-mcp"
      && r.package === "@varity-labs/mcp" && r.version === value.version
      && matches(/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/)(r.integrity));
  }
}

const surfaces = { bare: "mcp-stdio", full: "plugin", standalone: "plugin",
  claude: "mcp-hosted", chatgpt: "mcp-hosted" };
const unpacked = ["bare", "standalone"];
const phases = new Map([
  ["candidate", { candidate: "candidate", required: unpacked }],
  ["published", { candidate: "candidate", required: Object.keys(surfaces) }],
  ["client-candidate", { candidate: "client-candidate", required: unpacked, clientOnly: true }],
  ["client-published", { candidate: "client-candidate", required: [...unpacked, "full"], clientOnly: true }],
]);
const localClients = new Set(["cursor", "vscode", "vscode-insiders", "windsurf", "claude-code",
  "claude-desktop", "codex", "opencode"]);
const core = new Set(["T1", "T2", "T3", "T4", "T10"]);
const tasks = Array.from({ length: 21 }, (_, i) => i <= 10 ? `T${i}` : `E${i - 10}`);

function requirements(requiredSurfaces) {
  const cells = new Map();
  for (const surface of requiredSurfaces) {
    for (let p = 1; p <= 7; p++) {
      for (const tier of ["brand-new", "free", "paid"]) {
        for (const visit of ["first", "returning"]) {
          for (const task of tasks) {
            cells.set(`${surface}:P${p}:${tier}:${visit}:${task}`, core.has(task) ? 3 : 1);
          }
        }
      }
    }
  }
  return cells;
}

function exemptCells(inventory, seen, cells) {
  requireValid(list(inventory.exceptions, cells.size - 1));
  const participants = new Set([inventory.custodian]);
  for (const { binding } of inventory.attempts) {
    participants.add(binding.operator);
    participants.add(binding.grader);
  }
  for (const e of inventory.exceptions) {
    requireValid(fields(e, "cell reason reviewer evidence") && cells.delete(e.cell)
      && id(e.reviewer) && !participants.has(e.reviewer) && sha(e.evidence) && !seen.proof.has(e.evidence)
      && ["unsupported-client", "tier-ineligible", "device-incompatible"].includes(e.reason));
    seen.proof.add(e.evidence);
  }
}

function planAttempts(inventory, seen, cells) {
  const plans = new Map();
  const artifact = digest(inventory.intended);
  for (const plan of inventory.attempts) {
    requireValid(fields(plan, "binding registration tasks"));
    const { binding: b, registration: r } = plan;
    requireValid(fields(r, "schema scenario_id drawn_at tuple") && r.schema === "journey-pre-registration/3"
      && fields(r.tuple, "persona tier entry_point") && time(r.drawn_at) <= time(inventory.sealedAt));
    const { persona, tier, entry_point } = r.tuple;
    requireValid(fields(b, "id scenario_id surface visit phase artifact client version operator grader actor humanOnly"));
    requireValid([b.id, b.client, b.operator, b.grader].every(id) && version(b.version)
      && new Set([b.operator, b.grader, inventory.custodian]).size === 3);
    requireValid(b.phase === inventory.phase && b.artifact === artifact && ["model", "human"].includes(b.actor));
    requireValid(typeof b.surface === "string" && Object.hasOwn(surfaces, b.surface) && surfaces[b.surface] === entry_point
      && matches(/^P[1-7]$/)(persona) && ["brand-new", "free", "paid"].includes(tier)
      && ["first", "returning"].includes(b.visit));
    requireValid(entry_point === "mcp-hosted"
      ? [`${b.surface}-web`, `${b.surface}-mobile`].includes(b.client) : localClients.has(b.client));
    const pattern = new RegExp(`^${persona.toLowerCase()}[a-z]-${tier}-${entry_point}-[a-f0-9]{8}$`);
    requireValid(matches(pattern)(r.scenario_id) && r.scenario_id === b.scenario_id);
    requireValid(!seen.ids.has(b.id) && !seen.scenarios.has(b.scenario_id));
    seen.ids.add(b.id);
    seen.scenarios.add(b.scenario_id);
    requireValid(list(plan.tasks, 21) && plan.tasks.length && new Set(plan.tasks).size === plan.tasks.length);
    requireValid(typeof b.humanOnly === "boolean");
    if (b.humanOnly || persona === "P6" || (persona === "P7" && b.client.endsWith("-mobile"))
      || (b.visit === "first" && plan.tasks.includes("T2")) || plan.tasks.includes("T8")) {
      requireValid(b.actor === "human");
    }
    const cell = `${b.surface}:${persona}:${tier}:${b.visit}`;
    requireValid(plan.tasks.every(task => tasks.includes(task) && cells.has(`${cell}:${task}`)));
    plans.set(b.id, { ...plan, cell });
  }
  return plans;
}

function validStep(step) {
  return fields(step, "task observed seq elapsedMs costMicros retries approvals switches prompts actions tools clarity plainLanguage recovery")
    && integer(step.observed, 3) && step.observed <= 1 && integer(step.seq, 7) && step.seq >= 5
    && integer(step.elapsedMs, 86_400_000) && step.elapsedMs > 0 && integer(step.costMicros, 1_000_000_000)
    && [step.retries, step.approvals, step.switches, step.prompts, step.actions, step.tools]
      .every(n => integer(n, 100_000))
    && step.clarity === true && step.plainLanguage === true
    && (step.task.startsWith("E")
      ? step.costMicros === 0 && step.recovery === "verified"
      : ["none", "verified"].includes(step.recovery));
}

function failureRecord(row) {
  if (row.status === "passed") return row.failure === null;
  const f = row.failure;
  return ["failed", "rescued", "abandoned", "missing-proof", "blocked"].includes(row.status)
    && fields(f, "stage owner recovery") && tasks.includes(f.stage) && id(f.owner)
    && ["verified", "open"].includes(f.recovery);
}

function priorCohorts(history, inventory, seen, reasons) {
  requireValid(list(history, 1000));
  const { candidate } = phases.get(inventory.phase);
  let latest = null;
  let failures = 0;
  let closed = 0;
  for (const cohort of history) {
    requireValid(fields(cohort, "phase artifact accepted closedAt attempts") && sha(cohort.artifact)
      && phases.has(cohort.phase) && typeof cohort.accepted === "boolean"
      && list(cohort.attempts, 10_000) && cohort.attempts.length);
    requireValid(time(cohort.closedAt) >= closed && time(cohort.closedAt) <= time(inventory.sealedAt));
    closed = time(cohort.closedAt);
    // Only predecessor credit is scope-specific. Replay and recovery checks span all phases.
    if (cohort.accepted && phases.get(cohort.phase).candidate === candidate) latest = cohort;
    for (const row of cohort.attempts) {
      requireValid(fields(row, "id scenario_id evidence status failure") && failureRecord(row));
      requireValid(id(row.id) && id(row.scenario_id) && !seen.ids.has(row.id) && !seen.scenarios.has(row.scenario_id));
      seen.ids.add(row.id);
      seen.scenarios.add(row.scenario_id);
      if (row.status !== "missing-proof" || row.evidence !== null) {
        requireValid(sha(row.evidence) && !seen.proof.has(row.evidence));
        seen.proof.add(row.evidence);
      }
      if (row.failure) {
        requireValid(!cohort.accepted);
        failures++;
        if (row.failure.recovery !== "verified") reasons.add("prior_recovery");
      }
    }
  }
  requireValid(latest ? latest.artifact === digest(inventory.lastAccepted) && inventory.lastAccepted !== null
    : inventory.lastAccepted === null);
  if (inventory.phase !== candidate) requireValid(latest?.phase === candidate);
  return failures;
}

function checkRelease({ phase, intended, lastAccepted, shipping }) {
  requireValid(shipping.registry !== null);
  const { candidate, clientOnly } = phases.get(phase);
  if (phase === candidate) {
    if (clientOnly) requireValid(intended.pins.plugin === shipping.pins.plugin);
    requireValid(intended.registry === null);
    return;
  }
  requireValid(lastAccepted?.registry === null && intended.registry !== null);
  for (const key of ["commit", "version", "tarball", "dependencies", "catalog"]) {
    requireValid(lastAccepted[key] === intended[key]);
  }
  requireValid(Object.values(intended.pins).every(pin => pin === intended.version));
}

function creditTrial(cells, { cell, tasks }) {
  // Only an intact path in one registration can advance the core requirement.
  const required = [...core].filter(task => cells.has(`${cell}:${task}`));
  const complete = equal(tasks.filter(task => core.has(task)), required);
  for (const task of tasks) {
    if (core.has(task) && !complete) continue;
    const key = `${cell}:${task}`;
    cells.set(key, cells.get(key) - 1);
  }
}

function reconcile(observations, plans, seen, sealedAt, reasons, cells) {
  const total = plans.size;
  const now = Date.now();
  let passed = 0;
  let steps = 0;
  let blocked = 0;
  for (const row of observations) {
    requireValid(fields(row, "binding at source evidence status failure steps") && failureRecord(row));
    const plan = plans.get(row.binding.id);
    requireValid(plan && equal(plan.binding, row.binding));
    plans.delete(row.binding.id);
    requireValid(list(row.steps, 21));
    const authenticShape = row.source === "real-client" && time(row.at) > time(sealedAt)
      && time(row.at) <= now && sha(row.evidence) && !seen.proof.has(row.evidence);
    let ok = authenticShape && row.status === "passed";
    if (row.failure) {
      requireValid(plan.tasks.includes(row.failure.stage));
      if (row.failure.recovery === "open") reasons.add("recovery");
      if (row.status === "blocked" && authenticShape && !row.steps.length) blocked++;
    }
    seen.proof.add(row.evidence);
    for (const [index, step] of row.steps.entries()) {
      requireValid(step.task === plan.tasks[index] && index < plan.tasks.length);
      steps++;
      if (!validStep(step)) ok = false;
    }
    const missing = row.steps.length !== plan.tasks.length;
    if (missing) reasons.add("missing_step");
    if (ok && !missing) {
      creditTrial(cells, plan);
      passed++;
    } else reasons.add("trial_failed");
  }
  if (plans.size) reasons.add("missing_attempt");
  return { passed, steps, attempts: total - blocked, blocked, missing: plans.size };
}

function evaluate(phase, evidence) {
  requireValid(process.argv.length === 3 && phases.has(phase));
  const { clientOnly, required: requiredSurfaces } = phases.get(phase);
  requireValid(fields(evidence, "inventory history observed observations"));
  const { inventory, history, observed, observations } = evidence;
  if (digest(inventory) !== process.env.JOURNEY_INVENTORY_SHA256) return { pass: false, reasons: ["inventory_seal"] };
  if (digest(history) !== process.env.JOURNEY_HISTORY_SHA256) return { pass: false, reasons: ["history_seal"] };
  requireValid(fields(inventory, "phase intended lastAccepted shipping attempts exceptions custodian sealedAt expiresAt"));
  const { intended, shipping, lastAccepted, attempts, custodian, sealedAt, expiresAt } = inventory;
  const now = Date.now();
  requireValid(inventory.phase === phase && id(custodian) && time(sealedAt) <= now && now < time(expiresAt));
  requireValid(list(attempts, 10_000) && attempts.length && list(observations, 10_000));
  for (const value of [intended, shipping, observed]) identity(value, clientOnly);
  if (lastAccepted !== null) identity(lastAccepted, clientOnly);
  const changes = (from, to) => Object.keys(from).filter(k => !equal(from[k], to[k]));
  const drift = changes(intended, observed);
  const reasons = new Set();
  if (drift.length) reasons.add("identity_drift");
  checkRelease(inventory);
  const seen = { ids: new Set(), scenarios: new Set(), proof: new Set() };
  const priorFailures = priorCohorts(history, inventory, seen, reasons);
  const cells = requirements(requiredSurfaces);
  exemptCells(inventory, seen, cells);
  const plans = planAttempts(inventory, seen, cells);
  // Cell exceptions cannot remove a phase's obligation to exercise a consumer.
  const plannedSurfaces = new Set(attempts.map(({ binding }) => binding.surface));
  if (requiredSurfaces.some(surface => !plannedSurfaces.has(surface))) reasons.add("coverage");
  const counts = reconcile(observations, plans, seen, sealedAt, reasons, cells);
  if ([...cells.values()].some(count => count > 0)) reasons.add("coverage");
  return { pass: !reasons.size, reasons: [...reasons], intentional: changes(shipping, intended),
    drift, ...counts, priorFailures };
}

const phase = process.argv[2];
let report;
try {
  report = evaluate(phase, await readEvidence());
} catch {
  report = { pass: false, reasons: ["invalid_input"] };
}
if (phases.get(phase)?.clientOnly) report.phase = phase;
console.log(JSON.stringify(report));
process.exitCode = report.pass ? 0 : 1;
