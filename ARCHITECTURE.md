# `@varity-labs/mcp` Architecture

Status: current implementation map
Scope: stable ownership, interfaces, adapters, state, security, failures, and tests

This repository is the public stdio MCP adapter for Varity, and the server
factory and remote toolset that the hosted MCP mount (the gateway) builds on. Cross-repository
concept ownership is routed by `engineering:architecture/CHANGE-IMPACT.md`;
source and tests here own the package's executable behavior. Live versions,
pricing, deployment state, and supported capability come from their executable
owners rather than copied prose.

## Ownership

This repository owns:

- the MCP tool, compatibility resource, and prompt interface presented to local
  AI coding clients;
- the server factory `createVarityServer({credentialProvider?, toolset?})`
  (package export `@varity-labs/mcp/server`) and the remote toolset, its tool
  allow-list, annotations, `instructions`, explain-only billing copy and the
  deployment card (MCP Apps) resource;
- stdio process composition and JSON-RPC channel custody;
- translation from validated MCP inputs to the deploy-key-authenticated public
  Varity interface, or (migration preview only) a local `varitykit` command;
- consistent structured success/error responses;
- secret-safe telemetry through standard OpenTelemetry exporters and optional
  Better Stack error ingestion;
- bounded local helpers for builds, dependencies, browser opening, development
  servers, migration, and repository creation.

It does not own:

- the hosted HTTP mount (route, OAuth resource-server behaviour, token
  verification, rate limits: the gateway's `routes/hosted-mcp.ts`), an OAuth
  service, or a container release;
- workload planning, hosting selection, deployment execution, route activation,
  cleanup, or remediation policy;
- durable deployment/release state, credentials, billing ledgers, profile
  catalogs, pricing policy, or copied deployment guidance;
- direct provider, static-storage, database-proxy, credential-proxy, or billing
  integrations.

## Context and call flow

```mermaid
flowchart LR
  CLIENT[Local MCP client] -->|stdio JSON-RPC| SERVER[MCP composition]
  SERVER --> TOOLS[Tools, resource router, prompts]
  TOOLS --> PUBLIC[Public-interface adapter] --> CONTROL[Varity public control plane]
  TOOLS --> CLI[CLI bridge] --> VK[varitykit migrate preview]
  TOOLS --> LOCAL[Local filesystem and processes]
  SERVER --> TELEMETRY[Secret-safe telemetry] --> OTLP[Configured OTLP/error endpoints]
```

Deployment-lifecycle mutations (deploy, template deploy, delete, redeploy) and
the template catalog reach the downstream control plane through the
public-interface client; only the migration preview runs `varitykit`. Local build, dependency, browser, development-server, and
repository helpers remain local adapters, as the routing table below records.
MCP output is a projection of downstream truth: process exit can prove command
acceptance, but only a durable run or owner-scoped status read can prove later
lifecycle state.

## Runtime modules and interfaces

| Module | Interface and invariant | Implementation | Verification |
|---|---|---|---|
| Entrypoint | stdio only; stdout contains JSON-RPC only; unknown/retired transport flags fail closed | `src/index.ts` | `test/runtime-version.mjs`, `test/logger-stdio-channel.mjs` (see Verification for Node coverage) |
| MCP composition | `createVarityServer(options)`: `toolset: "local"` (default) is the complete stdio surface; `"remote"` is the hosted surface. Every tool callback runs in its server's call context (credential provider, transport, client identity) through `AsyncLocalStorage`, so concurrent servers in one process never share a credential | `src/server.ts` | `test/tool-annotations.mjs`, `test/remote-toolset.mjs` plus package startup tests |
| Toolsets | `local`: all 30 tools, the compatibility resource and prompts, and the stdio rules (`src/toolsets/instructions.ts`: deploy the user's folder with `varity_deploy` and its absolute `path`, then `varity_deploy_status`; on `UPLOAD_UNAVAILABLE` offer Chat and Build; connect with `varity_login`, no key in chat; at most 512 characters, no other host named) as MCP `instructions`. `remote`: exactly 12 tools (search_docs, cost_calculator, balance, list_templates, template_info, deploy_template, deploy, deploy_status, deploy_logs, redeploy, delete_deployment, show_deployment), the deployment card resource and self-contained `instructions` (the tool order, no key in chat, Chat and Build first without a public GitHub repository; at most 512 characters, none of the stdio folder rules); no filesystem, process, credential or machine tool; `varity_deploy` takes `repo_url` or `image` only (no `path`; `files` waits for the upload interface); `varity_deploy_status` runs no server-side HTTP probe of deployment URLs (the hosted server would fetch arbitrary URLs), so remotely liveness is the served status | `src/toolsets/local.ts`, `src/toolsets/remote.ts` | `test/remote-toolset.mjs`; `npm run check:architecture` refuses a static module graph from `src/toolsets/remote.ts` reaching `node:fs`, `node:child_process`, `node:os` or the CLI bridge (`test/architecture-remote-graph.mjs`). This guards what remote tools can call; the `./server` export still loads the local modules through `src/server.ts` without registering them |
| Deployment card | `ui://varity/deployment-card.html`, `text/html;profile=mcp-app`, empty CSP origin lists; attached only to the read-only `varity_show_deployment`; shows the served price, status steps, URL and failure reason; Refresh calls `varity_show_deployment` again, Open sends only an http(s) URL to the host's `ui/open-link`; accepts messages only from its parent frame and pins the host origin from the `ui/initialize` answer; never deploys and has no billing link | `src/apps/`, `src/tools/show-deployment.ts` | `test/deployment-card.mjs` |
| Tools | Zod-validated input and shared structured responses; no provider or orchestration policy; each tool or tool family is defined and registered by an exported `register*` function in a file under `src/tools/` (the deploy tool `varity_deploy` is defined in `src/tools/deploy.ts`; template and agent tools in `agent.ts`); files with no `register*` function, such as `pack.ts`, are helpers | `src/tools/` | per-adapter and regression tests under `test/` |
| Compatibility resource | `varity://deploy/reference` remains stable but routes mutable facts to live docs/tools | `src/resources/index.ts` | cleanup contract and architecture checks |
| CLI bridge | argv arrays, bounded timeouts/output, normalized environment; `varitykit` is invoked only by the migration preview | `src/utils/cli-bridge.ts` | `test/cli-bridge-env.mjs`, `test/migrate-custody.mjs` |
| Public-interface client | the one HTTP client for every Cloud read and lifecycle mutation (deploy, template catalog and deploy, delete, redeploy, env, run status, machines); the bearer comes from the current call's credential provider: stdio uses the deploy-key order `VARITY_DEPLOY_KEY`, `~/.varitykit/config.json`, `VARITY_API_KEY` (`src/utils/config.ts`, loaded lazily so the remote graph reads no file); a remote server uses only its provider, and null is `NOT_AUTHENTICATED` with no env or file fallback; `User-Agent: varity-mcp/<version> (<client>/<client version>; transport=<stdio\|streamable_http>[; dist=<slug>])` from the client's `initialize` identity, bounded to `[A-Za-z0-9._-]{1,64}` tokens, where `dist` is `VARITY_DISTRIBUTION` on stdio when it matches `^[a-z0-9-]{1,32}$` and is dropped otherwise; `source: "mcp"` on create; a per-call `Idempotency-Key` on deploy, template deploy and redeploy; bounded timeout, normalized errors; no copied pricing or lifecycle state | `src/utils/public-api.ts` | `test/public-api-client.mjs`, `test/idempotent-create.mjs`, `test/client-attribution.mjs`, `test/deploy-key-resolution.mjs`, `test/public-api-budget.mjs`, `test/lifecycle-outcomes.mjs`, `test/billing-refusals.mjs`, `test/agent-journey-contract.mjs`, status/log tests |
| Local GitHub helper | credentials come from process environment or `gh`; clean remote URL; normal non-force push | `src/tools/create-repo.ts` | cleanup contract plus Git behavior review |
| Runtime telemetry | opt-in spans/logs/metrics/errors; protected inputs and stdout excluded | `src/telemetry.ts`, `src/runtime-shutdown.ts`, `src/utils/logger.ts` | telemetry, logger, and shutdown tests |

The CLI bridge and public-interface client are separate adapters because their
callers need different downstream interfaces: the migration preview transforms
a local checkout, which no public route does. Every tool advertises a title and
all four MCP hints (readOnly, destructive, idempotent, openWorld) explicitly;
`test/tool-annotations.mjs` holds the binding table.

## Tool routing

The registry is `src/toolsets/local.ts` (stdio, 30 tools) and `src/toolsets/remote.ts` (hosted, 12 tools); each tool's description is its public contract and the module below owns its rules, limits and refusal codes. Every row goes through the public-interface client (`src/utils/public-api.ts`); the gateway and deploy-api stay authoritative.

| Behavior | Tools | Owner module | Upstream | Rule kept here |
|---|---|---|---|---|
| Deploy a repo or image | `varity_deploy` | `src/tools/deploy.ts`, `deploy-price.ts`, `deploy-copy.ts` | `GET /api/deployments/<name>`, `POST /api/deployments` | Price and replace consent come before any create; only a served 404 `deployment_not_found` creates, any other unread answer sends nothing |
| Deploy a folder by upload (stdio) | `varity_deploy` | `src/tools/pack.ts`, `src/utils/source-archive.ts` | `POST /api/deployments/sources`, `PUT <upload_url>` | Explicit `path` only; secret paths stay local; the key goes only to a `/api/` upload URL |
| Deploy a folder as a private copy (stdio) | `varity_deploy` | `src/tools/deploy-private-copy.ts` | `/api/github/hosted-repositories`, `/api/github/changes`, `/v1/deployment-approvals` | Caps and deadlines are checked before any call; a same-name live app needs replace consent |
| Status, logs, card | `varity_deploy_status`, `varity_deploy_logs`, `varity_show_deployment` (hosted) | `src/tools/deploy-status.ts`, `deploy-logs.ts`, `show-deployment.ts` | `GET /api/deployments/:id`, `/:id/logs`, `/runs/:id`, `/runs/:id/logs` | An unobserved value stays `null`/`"unavailable"`, never 0 |
| Delete and redeploy | `varity_delete_deployment`, `varity_redeploy` | `src/tools/delete-deployment.ts`, `redeploy.ts` | `DELETE /api/deployments/:id`, `POST .../redeploy` | A private copy's deletion is queued first; a copy that is not listed or not read is named in the answer (`source_copy`), and a failure to queue never blocks the delete |
| CPU and GPU VMs | `varity_machines_*` | `src/tools/machines.ts` | `POST /api/pricing/machine-quote`, `/api/machines` | Delete waits for `billing.state` `stopped` |
| Templates | `varity_list_templates`, `varity_template_info`, `varity_deploy_template` (+ 3 `*_agent` aliases) | `src/tools/agent.ts`, `env-file.ts` | `/api/templates`, `/api/templates/:id/deploy` | Private templates are refused; required env comes from the project's `.env` |
| App settings and domains (stdio) | `varity_set_env`, `varity_domain_*` | `src/tools/set-env.ts`, `domain.ts`, `src/utils/redact.ts` | `PATCH /api/deployments/:id/env`, `/api/deployments/:id/domain` | Values never pass through chat or output (`withoutValues`) |
| Price and balance | `varity_cost_calculator`, `varity_balance` | `src/tools/cost-calculator.ts`, `balance.ts` | `GET /api/pricing`, `GET /api/credits/balance` | Served fields and words, USD only; a failed read is unavailable |
| Docs, migration, local tools | `varity_search_docs`, `varity_migrate`, build/install/browser/dev server/create repo, login/logout/doctor | `src/tools/search-docs.ts`, `migrate.ts`, the matching `src/tools/*.ts` | `llms-full.txt`, `varitykit`, local processes | Local tools act on the invoking user's machine and credentials |

## Transport, auth, and trust

The package's own process has one transport: stdio. The MCP process runs under
the invoking user and may act on explicitly supplied local paths. Varity operations use the
deploy key resolved by `src/utils/config.ts`: env `VARITY_DEPLOY_KEY`, then the
CLI sign-in file `~/.varitykit/config.json` (`deploy_key`, then `api_key`), then
the legacy env `VARITY_API_KEY`, which the public AI Gateway docs use for the
inference key. `varity_doctor` reports which source supplied the key, never the
key; for the sign-in file it says "signed in (source: sign-in file)".

**Browser sign-in (PLAN N3, IF-OAUTH).** `varity_login` is the public client
`varity-mcp-local` of the Varity authorization server (issuer
`https://varity.app`, endpoints `/api/oauth/*`, owned by credential-proxy behind
the gateway); `src/utils/oauth-login.ts` speaks the protocol and
`src/tools/login.ts` owns the session. It first requires RFC 8414 metadata
naming exactly that issuer with PKCE `S256`, and, because the gateway serves
that metadata statically, a grant-less `POST /api/oauth/token` answered with an
RFC 6749 error (400/401) rather than 404; otherwise it stops with a plain
"isn't available right now, so nothing was changed" and opens nothing. The
browser opens without a shell (`rundll32 url.dll,FileProtocolHandler` on
Windows, `open`, `xdg-open`). Concurrent calls share one start. By
default it runs authorization code + PKCE S256 through a **single-use loopback
listener** on `127.0.0.1:<random port>/callback`: the only network listener this
process ever opens, alive only during a sign-in (at most the server's 600 s
request lifetime), unref'd, ignoring callbacks with another `state`, closed
after the first matching answer, and checking `iss` (RFC 9207). Headless (SSH,
CI, Linux without a display) it uses the RFC 8628 device flow, polling at the
served interval (+5 s on `slow_down`; transient 429/5xx keep polling). One
in-process sign-in exists at a time: a call waits at most 120 s (progress
notifications when the client sends a progress token) and then answers
`pending`; the next call resumes the same sign-in. The token endpoint returns
an ordinary `vk_` deploy key and `key_id`; it is saved the moment it arrives,
so the running process uses it at once with no restart, and never appears in
a tool result. A browser-minted key it replaces is revoked with itself as the
bearer; a minted key that cannot be saved is revoked. `varity_logout` calls
`POST /api/keys/current/revoke` with the saved key and deletes it locally only
after a 2xx, or after a 401/403 that the API confirms (the key no longer
works); any other outcome (404 while sign-out is not live, 5xx, no answer)
keeps the key and says so. It also ends any in-flight sign-in, and names a key
that still connects the computer (environment, or the legacy `api_key`).
Environment keys and `api_key` are never written or revoked.

**One writer.** `updateSignIn` in `src/utils/config.ts` is the only code that
writes `~/.varitykit/config.json`: it merges `deploy_key`/`deploy_key_id` into
the existing fields, writes a new file created 0600 with `O_CREAT|O_EXCL`,
fsyncs it and renames it over the old one in a 0700 directory, then fsyncs the
directory. It refuses (leaving the file untouched) a file it cannot parse as a
JSON object and a symlinked file or directory. It never writes the legacy
`api_key`, which stays read only. There is no cross-process lock: a concurrent
varitykit write can win, but the rename means neither leaves a torn file.

**stdout is the JSON-RPC channel.** Diagnostics go to stderr through the
central logger or `console.error`. A single unrelated stdout byte can corrupt
the client protocol.

The hosted MCP is served by the gateway, not by this process: the gateway
mounts `createVarityServer({ toolset: "remote", credentialProvider })` behind
its own Streamable HTTP route and OAuth resource-server checks, and passes a
provider that returns the grant-bound upstream key. This package owns the
remote toolset and the factory; the gateway owns the HTTP mount, token
verification, rate limits and its release. The remote toolset registers no
filesystem, process or credential tool, and its copy names no local setup,
billing link or purchase step. The retired in-package HTTP mode, OAuth
proxying, in-memory sessions, the runtime container and GHCR release aliases
stay absent; apart from the sign-in loopback listener above, adding a network listener to this process remains a
cross-repository security/topology change.

`varity_create_repo` never accepts a credential as MCP input. It reads
`GITHUB_TOKEN`/`GH_TOKEN` or `gh auth token`, passes the credential to Git only
through ephemeral environment-backed configuration, pushes without changing
the caller's Git configuration, stages only the selected project path, and
never force-pushes. Its returned `repo_url` is the handoff to `varity_deploy`.

Telemetry is opt-in. Standard `OTEL_EXPORTER_OTLP_*` configuration controls
OTLP export and `BETTERSTACK_MCP_DSN` controls optional error capture. Telemetry
failure cannot replace a tool result or change transport behavior. Request
arguments, credentials, arbitrary paths, results, and unbounded identifiers are
excluded from telemetry attributes and error events.

## State and data

The MCP owns no durable deployment, release, pricing, or billing state.

| State | Location | Custody |
|---|---|---|
| Deploy key/config | environment or `~/.varitykit/config.json` | host-local secret; never return or log; the file is written only by `updateSignIn` (0600, atomic) |
| In-flight sign-in | process memory (`src/tools/login.ts`) | one at a time: PKCE verifier, state or device code and the loopback listener; never returned except the user code and sign-in URL; gone when it completes, expires (600 s) or the process exits |
| Call context (remote) | `AsyncLocalStorage` per tool call | the hosted mount's credential provider and client identity for one call only; nothing is stored between calls |
| GitHub credential | process environment or GitHub CLI | read for one operation; never place in MCP input, Git argv, or `.git/config` |
| Upload route answer | per-server memory (`registerDeployTool`, `src/tools/deploy.ts`) | `unknown` until an upload attempt: `available` after an archive upload succeeds, `unavailable` after the route answers off; chooses remedy copy, and once `unavailable` a folder goes straight to the private copy |
| Docs sections | process memory | expires after five minutes; refresh failure returns no stale authority |
| Local dev-server registry | `~/.varitykit/dev-servers.json` | host-local helper state, not platform truth |
| Telemetry buffers | process memory in OpenTelemetry SDKs | flushed on stdio close, signals, or fatal startup |
| Deployment/release/log/billing truth | downstream Varity control plane | read or mutated only through the two adapters above |

The compatibility resource contains only live-owner routes. It must not regain
copied prices, quotas, supported-stack lists, topology, availability promises,
or release state.

## Failure semantics

- CLI command failures return normalized stdout, stderr, and an exit code;
  tools convert that result into the shared MCP error shape.
- Deploy, template deploy and redeploy send an `Idempotency-Key` generated per
  call, never derived from the request. A 504 `deploy_acceptance_unconfirmed`
  is resent exactly once with the same key; any other failure, or a second
  504, is returned unchanged.
- No tool creates something paid without consent. `askBeforePaying`
  (`src/utils/ask-user.ts`) is the one gate of `varity_deploy`,
  `varity_deploy_template`, `varity_deploy_agent` and `varity_machines_create`,
  before the first create or upload request. A client with form elicitation
  always asks the user the served price, when billing starts and what is held,
  also with `confirm: true`. The user has 240 s, which the deadlines of a folder
  deploy do not count. A call that the client ends withdraws the question, and
  `sendRequest` refuses its paid requests (`paid`), so a late yes sends nothing;
  a request already sent is not recalled. `withProgress` sends progress every 10
  s to a client that gave a progress token. An unanswered question sends nothing
  (`QUESTION_NOT_ANSWERED`). Any other client gets `confirmation_required` with
  that text and sends nothing until `confirm: true` comes together with every
  agreed price of that answer (`agreed_monthly_max_usd`,
  `agreed_smallest_plan_usd`; for a machine `agreed_hourly_usd` and
  `agreed_hold_usd`), each exactly the price now; anything else is asked again.
  Without a served price nothing is sent. The server cannot see whether a person
  or the assistant itself answered: only the tool texts say to ask the person.
- The price comes from the API each time. A new app reads `GET /api/pricing`
  (`src/tools/deploy-price.ts`: smallest and largest plan with the asked
  storage, and the account's static-site price for code); the accepted answer
  returns it as `price`. `confirm_replace: true` agrees only to replace a live
  app, by a deploy or a template; it needs the new version's price as
  `agreed_monthly_max_usd` (0 when free) and, for code, that of a larger plan it
  can need (`agreed_largest_plan_usd`). A price that rose asks again, one that
  fell does not. An unserved one answers `PRICE_UNAVAILABLE`. An app that never
  went live (`durable_only`) is asked about as a new app after a failed first
  deploy; during one the answer is `DEPLOY_IN_PROGRESS`. A template uses its
  catalog `pricing.monthlyUsd`, and one question covers it and the `.env` names.
  A machine uses its own quote: `authorization_usd` is both the hold and the
  minimum charge once it has started, and only a delete ends billing. The
  gateway locks an app's price again at each start, so `varity_set_env` and
  `varity_redeploy` read the app first (`restartTerms`): when the app, its price
  or its billing state is not read, nothing is sent (`APP_NOT_READ`), and a new
  price or a stopped billing is asked about with its price. The
  $0.01 minimum of a deleted paid app is the one amount written in the code (no
  route serves it).
- A restart that stops the app says so before the user confirms (`restartStop`,
  from the served `resource_profile.attached_resources`): an app with an
  attached database stops for a short time and keeps its data; a settings change
  gets the careful sentence. For a replacement (`replaceStop`) the platform
  refuses a version that leaves out the stored data (409
  `persistent_data_would_be_lost`); Redis stores nothing, so the question says
  that the new version runs without it. `varity_set_env` always asks;
  `varity_redeploy` only for such a sentence, a new price or stopped billing.
- No deploy or template replaces a live app name without consent: the
  `replaceConsent` gate (after the local caps, before the first request) asks
  through `askBeforePaying`, once per call. It reads the app under the gateway's
  own name; only a served 404 `deployment_not_found` is a first deploy that
  creates, never a bare `not_found`. Any other unread answer deploys and charges
  nothing; a 429/503 keeps its code and wait. Binding table:
  `test/deploy-replace-consent.mjs`.
- Deployment-family success means command acceptance. Tools project only a
  valid durable run reference and an explicitly reported public URL; they never
  manufacture deployment IDs, terminal status, or liveness.
- Migration is preview-only for URL input. Its `finally` cleanup removes the
  exact temporary clone on every completion/failure path; apply/deploy requests
  fail closed with the user-controlled-checkout workflow.
- The public-interface adapter aborts bounded reads and preserves downstream
  code/message/action fields, except: a 402/503 whose code is one of the closed
  billing codes served in `credit_policy.errorCodes` (`GET /api/pricing`)
  keeps its code and gets MCP copy in USD wording (an unreadable list leaves
  the error unchanged); in the remote toolset that copy only explains (no
  link and no purchase verb: the account is funded outside the chat), any
  remote 402 gets it even when the list is unreadable, and any other remote
  402/503 text carrying a link or purchase step is replaced; `invalid_api_key` gets the portal's "deploy key" term
  and its settings URL (remotely: reconnect the connector); and a served action naming a raw HTTP route is dropped
  so the tool's own tool-naming action applies. Transport failures become
  `VARITY_API_UNREACHABLE`.
- Every tool input is a strict object: an undeclared argument is refused with
  the tool's accepted argument names (`strictToolInputs` in `src/server.ts`).
- Public URL liveness probes are observations for the current status response;
  they do not mutate canonical deployment state.
- User-controlled values remain argv entries or encoded URL components, never
  shell fragments.
- Repository pushes are normal fast-forward-safe pushes. Divergence is an error
  for the user to inspect; the MCP never overwrites remote history.
- Telemetry failure emits a bounded stderr diagnostic and cannot change the MCP
  result. Shutdown retains telemetry custody even when transport close fails.

## Verification

Required checks:

```bash
npm run check:architecture
npm run build
npm test
git diff --check
```

CI runs only on pull requests. The required Node 22 job, `build-test`, runs
the full build and `npm test`, which includes `test/runtime-version.mjs`.
The advisory Node 24 job, `runtime-node-24`, builds the package and
runs only that test against the stdio entrypoint. Both jobs install the exact
reviewed lock with npm audits disabled, even when the environment enables
audits. The runtime test verifies the MCP
initialize response reports the exact package version and that retired network
transport arguments fail closed.

Release gate for the private copy (R1): A version whose tool text, instructions or README promises the private copy is published only after the gateway's hosted-repository route serves deploy keys in production (`VARITY_HOSTED_REPOS_DEPLOY_KEYS_ENABLED=true`) and its live acceptance has passed: deploy a small folder with a real deploy key, a cross-owner request answers 403, then delete the deployment and observe the copy deleted. `scripts/prepublish-guard.cjs` (run by `prepublishOnly`) refuses to publish a package that promises the private copy (a non-empty `FOLDER_RULE` in `dist/tools/deploy-copy.js`, stdio `SERVER_RULES`, or the README outside the delete tool's cleanup sentence; it fails closed when it cannot read them) unless the committed receipt `acceptance/r1-live.json` is valid (`scripts/r1-receipt.cjs`, `test/prepublish-guard.mjs`): `gateway_version`, `flag`, `observed_at`, `result` `"passed"`, `package_version` (equal to `package.json` `version`), `tarball_sha256` (the guard packs the build it is about to publish and refuses another sha256, so the live test, the receipt and the publish need the same Node and npm versions) and `evidence` `{path, sha256}` of a redacted acceptance transcript under `acceptance/`, which is not in the package `files`. This repository is public, so the guard refuses evidence that holds a deploy key, owner id, email, bearer token or GitHub token. Turning uploads on requires a plugin re-review and release (varity-plugin#5) of the S5 copy.

Publication is a hand publish by the release owner; no workflow publishes the
package, so a tag push publishes nothing. From a fresh clone checked out at the
exact release commit: `node scripts/check-release-custody.cjs`, then
`npm ci --no-audit --no-fund && npm run build && npm test && npm pack --dry-run`,
then `npm publish`, then `mcp-publisher` for the MCP Registry.
`scripts/check-release-custody.cjs` reads the clean candidate's exact Git commit
and queries the matching remote `mcp-v<package version>` tag, including its
peeled target. An absent tag or a tag at the same source is allowed;
conflicting, malformed or unreadable tag custody refuses publication.
`test/release-custody.mjs` covers the guard, and `test/server-json.mjs` keeps
`server.json` versions equal to the package version. A hand publish carries no
npm provenance, so the GitHub Release records the npm `dist.integrity`.
Publish with plain `npm publish` from the clean clone at the release commit; never `--ignore-scripts` (or `ignore-scripts=true` in any npmrc or env), never a tarball, never `yarn npm publish`: each skips `prepublishOnly` and with it this gate.

High-value coverage includes CLI environment normalization, stderr-only logging,
public URL liveness classification, log completeness/freshness, lifecycle
acceptance semantics, public-interface timeout policy, telemetry correlation and
protected-input exclusion, real synthetic OTLP construction, shutdown flushing,
and tool annotation discovery. Replace consent, the served-only
`deployment_not_found` refusal and the hosted copy case are covered by
`test/deploy-replace-consent.mjs`, `test/deploy-upload.mjs` and
`test/agent-journey-contract.mjs`. Missing behavior should be added behind the two
existing adapters rather than through a second implementation.

## Change navigation

- Tool schema/response change: update the owning `src/tools/*` module, public
  README surface, regression tests, and this map if semantics changed.
- CLI command/timeout/output change: update `src/utils/cli-bridge.ts` and adapter
  tests; keep command policy out of individual callers.
- Public route/auth/error change: update `src/utils/public-api.ts` and its
  contract tests with the owning public API/docs surfaces.
- Resource/prompt change: preserve stable MCP names while routing mutable facts
  to live owners.
- Transport, credential custody, telemetry, durable state, pricing policy, or
  orchestration change: update this map and route cross-repository impact through
  the control repository before implementation.
