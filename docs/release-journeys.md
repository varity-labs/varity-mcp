# Offline release journey check

Run before publication and again **after** aligning the published consumers:

```sh
node scripts/release-journeys.mjs candidate < candidate-evidence.json
node scripts/release-journeys.mjs published < published-evidence.json
```

Exit 0 means the supplied records reconcile, **not permission to publish**.
Keep the [release guards and live receipt](../ARCHITECTURE.md#verification).
An independent reviewer must open the original registrations, transcripts,
observations and release records and verify actor authority, client eligibility,
grades, clock, exceptions, cleanup, and the actual installed bytes. In particular,
seeing an older deployed pin is not a trial of the candidate. A JSON label cannot
prove that a client was real, that the person consented or that a seal was issued
before the run. Never give the evaluator credentials, transcripts or customer data.

## Which clients count

The CLI phase fixes the required surfaces. Pins, bindings and exceptions cannot
change them. Counts below assume no exceptions and no extra attempts.

* **Candidate:** `bare` and `standalone` only (252 trials, 2,604 steps).
  An authorized operator must verify the executable, pack, installed tree,
  client and skill revision before registration. Run a bare client, then invoke
  the standalone skill separately with the verified candidate as its only
  connected server. Test the shipping full plugin and hosted clients separately:
  they load their own pins. Do not override them, substitute a shadow gateway,
  or submit their trials or exceptions as candidate evidence.
* **Published:** repeat both and add `full`, `claude` and `chatgpt` (630 trials,
  6,510 steps). Verify the native plugin launcher, aligned gateway on both
  replicas and independent Claude and ChatGPT grants. Do not promote until
  this fresh cohort passes.

On each surface verify the conversation, return visit and cleanup. Missing
operator authority or unverified identity blocks release.

### Independent client-only review

For a release scoped to local consumers, use this separate pair instead:

```sh
node scripts/release-journeys.mjs client-candidate < client-candidate-evidence.json
node scripts/release-journeys.mjs client-published < client-published-evidence.json
```

* Before npm, `client-candidate` requires the same bare and standalone trials
  and isolation as `candidate`. Measure the shipping plugin pin independently;
  `intended.pins.plugin` must retain it. Test that plugin separately, without
  overriding its launcher or counting it as a candidate trial.
* After npm and the plugin pin refresh, `client-published` requires fresh bare,
  standalone and native `full` plugin trials (378 trials, 3,906 steps). Verify
  the real launcher loads the released version. Neither hosted attempts nor
  hosted exceptions belong in either client phase.
* In **every** client identity omit `gateway` and use only `{plugin}` in `pins`.
  The published plugin pin must equal the release version. Keep all other
  identity, Registry, integrity and accepted-candidate checks below. The latest
  accepted predecessor for `client-published` must be `client-candidate`.
* Use the exact command phase in the sealed inventory and each registration
  binding and observation. Share one sealed history across all four phases,
  including failures. Client reports include `phase`. Never
  relabel or reuse trials between scopes. A client report cannot clear the
  five-surface gate, prove hosted behavior or verify a CLI wheel.

Separately bind the exact wheel digest and authorized deployment and run IDs
through CLI → MCP → plugin. Check that returning to a saved run neither repeats
a write nor substitutes a newer run. Repeat with the published wheel after
both publications; require that evidence alongside `client-published`.

## Measure the release identity

From the reviewed checkout use the same OS, architecture, Node and npm versions
for every comparison (Node 22.15+ on the 22 line or Node 24 for synchronous
module resolution hooks). Use a standard Node distribution with its bundled
npm `semver` and `npm-package-arg` libraries; absence blocks measurement.
Run separately for the shipping baseline, candidate
and later published package. Each path is an **already prepared, independently
vetted, isolated npm project root**, not the MCP package directory. The sole
direct runtime dependency must be `@varity-labs/mcp`. This command runs code
from the target; a worker is not a sandbox. Never point it at untrusted files.

```sh
node scripts/release-fingerprint.mjs --isolated /path/to/isolated-project
```

Only `mode: "isolated"` qualifies. Record the command's `version`, `local` and
`remote` tool counts, `catalog` and `dependencies` with the platform, toolchain,
reviewed source commit, pack SHA256, install provenance and registry integrity
where applicable. Keep this record outside the repo. Independently verify the
installed bytes, actual editor/plugin and, for the original phases, serving gateway identities. Neither
lock metadata nor an in-memory SDK exchange proves those facts or a user trial.
`node scripts/release-fingerprint.mjs --source` after a build measures the
checkout for tests only. Never substitute it for an unavailable authorized
install or retry an installation that was refused.

* `catalog` hashes `{local,remote}`, each `{instructions,tools}` from a separate
  initialization and complete `tools/list` on the exported factory. No tool
  runs. The verified package version selects an exact pair of reviewed sets;
  there is no fallback for unknown versions. The pre-metrics contract at
  `78a4333` has 30 local and 12 remote names. The contract after `93a614a`
  adds `varity_deployment_metrics` to both. Before adding a version, check
  [the factory contract](../test/remote-toolset.mjs) at its exact source,
  not the observation itself. Sort tools by name, retain full tool objects
  and preserve nested arrays. Hash each target's own instructions and hints.
* `dependencies` hashes the npm v3 lock's runtime `{path,version,integrity}`
  records sorted by project-relative lock path, excluding the project, MCP and
  dev-only packages. Require matching installed manifests, unlinked packages,
  numeric three-part versions and SHA512 integrity. Every resolved runtime
  edge must satisfy its npm version or range, including shared transitive
  dependencies. A local candidate tarball request must match the locked file
  resolution; verify its bytes separately. Unknown trees block.
* Both hashes are lowercase SHA256 of compact UTF-8 `JSON.stringify` with object
  keys recursively sorted before serialization (default JS string order), no
  newline. This normalization applies **only** to these two fingerprints.

The custodian freezes independently measured `version`, `catalog` and
`dependencies` in `shipping` and `intended` before sealing. A separate observer
remeasures the actual target for `observed`. Never derive expectations from
that observation. On nonzero exit, missing evidence or drift, stop. Check the
target export, installed versions and lock paths/integrities, then compare
instructions, descriptions, annotations and schemas on **both** surfaces.
Explain every difference before registering a new cohort; preserve failed
attempts. If the producer regresses, revert the offline change and hold release
until independent proof is available.

## Custody and encoding

1. A separate custodian reviews and freezes the prior cohort summaries (including
   failures), identities, applicable cells, exceptions and drawn attempts **before**
   collecting observations. Keep both snapshots and their hashes outside this
   repository, separate from the observed evidence. Register a fresh cohort for a
   phase or artifact change. Do not edit away unsuccessful or interrupted trials.
2. The release reviewer supplies `JOURNEY_INVENTORY_SHA256` and
   `JOURNEY_HISTORY_SHA256` in the process environment **from those independent
   records**, not by hashing the submission. Both are mandatory. The initial
   reviewed history is `[]` **only once**, not once per scope (SHA256
   `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945`).
   Serialize cohort reviews: append every closed cohort before sealing the
   next inventory, even when switching scopes. Reject stale or forked seals.
   No receipt or trial is stored or fetched by this command; it cannot detect
   a custodian omitting records from the independently approved history.
3. Send `{inventory, history, observed, observations}` on stdin, maximum 16 MiB,
   UTF-8 compact `JSON.stringify` output, optional surrounding whitespace.
   No extra or duplicate keys. Every object digest below is lowercase SHA256 of
   the UTF-8 `JSON.stringify` bytes of that object alone, preserving key order,
   without a newline. Do not reorder sealed objects. Use opaque aliases matching
   `[a-z][a-z0-9-]{0,63}` for IDs, never personal identifiers. Times are UTC ISO
   timestamps with seconds, optionally three fractional digits, ending in `Z`.

## Example input

This JavaScript constructs one illustrative input using synthetic values. It **must
fail** (hosted draw in candidate phase, one task, expired window, no external seals). See
[`test/release-journeys.mjs`](../test/release-journeys.mjs) for full offline
fixtures. Only the four projected registration fields come from the Ops draw;
do not include actor or grader text.

```js
import { createHash } from "node:crypto";
const shipping = {
  commit: "a".repeat(40), version: "0.1.0", tarball: "1".repeat(64),
  dependencies: "2".repeat(64), catalog: "3".repeat(64), gateway: "b".repeat(40),
  pins: { plugin: "0.1.0", gateway: "0.1.0", portal: "0.1.0" },
  registry: { name: "io.github.varity-labs/varity-mcp", package: "@varity-labs/mcp",
    version: "0.1.0", integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` },
};
const intended = { ...shipping, commit: "c".repeat(40), version: "0.2.0",
  tarball: "4".repeat(64), registry: null };
const registration = {
  schema: "journey-pre-registration/3", scenario_id: "p7b-free-mcp-hosted-2940f9c2",
  drawn_at: "2026-12-28T17:00:00Z",
  tuple: { persona: "P7", tier: "free", entry_point: "mcp-hosted" },
};
const binding = {
  id: "run-one", scenario_id: registration.scenario_id, surface: "claude",
  visit: "first", phase: "candidate",
  artifact: createHash("sha256").update(JSON.stringify(intended)).digest("hex"),
  client: "claude-web", version: "1.2.3", operator: "walker", grader: "reviewer",
  actor: "human", humanOnly: false,
};
const inventory = {
  phase: "candidate", shipping, intended, lastAccepted: null, custodian: "keeper",
  sealedAt: "2026-12-28T17:01:00Z", expiresAt: "2026-12-28T17:04:00Z",
  attempts: [{ binding, registration, tasks: ["T1"] }], exceptions: [],
};
const observations = [{
  binding, at: "2026-12-28T17:03:00Z", source: "real-client", evidence: "5".repeat(64),
  status: "passed", failure: null,
  steps: [{ task: "T1", observed: 1, seq: 6, elapsedMs: 2000, costMicros: 0,
    retries: 0, approvals: 1, switches: 1, prompts: 1, actions: 2, tools: 1,
    clarity: true, plainLanguage: true, recovery: "none" }],
}];
console.log(JSON.stringify({ inventory, history: [], observed: intended, observations }));
```

In real submissions `observed` and each observation's `binding` come from
independent inspection, not by copying expected fields as in this illustration.

## Record rules

* **Identity:** `shipping` is the published baseline; `lastAccepted` is the latest
  accepted history identity **in the requested scope**, explicitly `null` only
  if none in that scope. `intended` and
  `observed` must agree exactly. Use 40 lowercase hex for source and serving
  gateway commits; 64 for tarball, locked dependency and tool catalog SHA256s.
  Versions are exact `major.minor.patch` (1–8 digits per part, no padding).
  Candidate registry is `null`; deployed consumer pins may still be older.
  Published requires the latest accepted candidate's source, version, bytes,
  dependencies and catalog, all three pins at that version, and the illustrated
  registry identifiers, matching version and npm SHA512 integrity (base64).
  Verify integrity against the accepted pack independently.
* **Attempts:** 1–10,000. Each Ops `journey-pre-registration/3` projection must
  have been drawn by `sealedAt`; keep the original hypothesis and abandonment
  criteria separately. Use the actual lowercase persona-variant, tier, entry
  point and eight-hex suffix in `scenario_id`. One distinct scenario, attempt
  ID and transcript digest per trial, including across history. Bind the digest
  of the whole intended identity, client/version, distinct operator, grader and
  custodian, and `actor` (`human` or `model`). `humanOnly` must flag any human
  requirement, including a fresh-browser consent even on return, card entry,
  top-up or paid checkout. Reserve first T2, T8, P6 native review and P7 native
  mobile trials for humans. A model must still use the real client.
* **Coverage:** `mcp-stdio` → `bare`; `plugin` → `full` or `standalone`;
  `mcp-hosted` → `claude` or `chatgpt`. Hosted client names end in `-web` or
  `-mobile` on the matching surface. Local clients: `cursor`, `vscode`,
  `vscode-insiders`, `windsurf`, `claude-code`, `claude-desktop`, `codex`,
  `opencode`. Cross each surface with P1–P7, `brand-new`/`free`/`paid`,
  `first`/`returning` and T0–T10/E1–E10. Each attempt plans 1–21 unique tasks.
  For each surface/persona/tier/visit require three distinct successful trials
  each containing the applicable core path T1 → T2 → T3 → T4 → T10 in order.
  Never pool fragments across registrations. Each other task needs one success;
  no failed trials. One unreachable task needs one
  `{cell:"bare:P1:brand-new:first:E10", reason:"device-incompatible",
  reviewer:"examiner", evidence:<unique SHA256>}` in the sealed inventory.
  Other reasons: `unsupported-client`, `tier-ineligible`. Reviewer cannot be
  custodian, operator or grader. No wildcards, overlap, all-exempt surface or
  exemptions for missing access or missing evidence.
* **Observations:** exactly one per attempt (maximum 10,000), identical binding,
  `sealedAt < at <= now < expiresAt`. One step per planned task in the sealed
  order, including non-core tasks. Evidence is
  the SHA256 reference to the independently retained record, including literal
  copy, prompts/actions, step timing, outcomes and failure owner file:line.
  Counts are integers 0–100,000 and elapsed time 1–86,400,000 ms. `costMicros`
  is the incremental charge attributable to this step (0–1,000,000,000
  micro-USD), not the account balance change or unrelated running costs.
  E1–E10 require an independently verified numeric zero. Keep any actual charge
  as a failure even after recovery or refund. Never substitute zero for unknown
  or missing evidence; record the gap and keep the attempt in the denominator.
  `observed` friction 0–3 and
  SEQ 1–7 both control: only observed ≤1 and SEQ ≥5 pass. `clarity` attests
  time to live, cost before commitment, first-time success and secret safety;
  `plainLanguage` attests the METHOD language check. Both must be true. Error
  tasks require `recovery:"verified"` (next step, no loss or unexpected charge);
  other tasks also permit `"none"`.
* **Outcomes:** `passed` requires `failure:null`. `failed`, `rescued`,
  `abandoned`, `missing-proof` and `blocked` require e.g.
  `{stage:"T4",owner:"adapter",recovery:"open"}` (`verified` after recovery).
  All block the current cohort. Only evidenced `blocked` before start with
  zero steps counts separately. Missing observations stay in the denominator.
* **History:** oldest first, up to 1,000 `{phase, artifact, accepted, closedAt,
  attempts}` cohorts closed by sealing time, each with 1–10,000
  `{id, scenario_id, evidence, status, failure}` summaries. `artifact` is that
  cohort's identity digest. `accepted` is a boolean from independent review,
  never true with failures. Missing-proof evidence may be null. Open recoveries
  still block; verified prior failures stay counted. Check attempt IDs, scenario
  IDs and transcript digests globally. Only the matching candidate/published
  pair determines predecessor credit. No prior success supplies current coverage.

The report contains only fixed labels, field names and counts. `intentional`
compares shipping to intended; `drift` compares intended to observed. Exit 1 on
any unmet gate, malformed record or missing seal. If this evaluator regresses,
revert it and retain the original records and manual gates. Never waive a gate.
