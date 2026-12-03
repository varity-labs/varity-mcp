# varity-mcp — agent entrypoint (`@varity-labs/mcp`)

Workflow, gates, merge and release: `varity-ops/agents/CANON.md` §0 and §8 (not
restated here). Concept owners: `engineering:architecture/CHANGE-IMPACT.md`. Map:
[ARCHITECTURE.md](ARCHITECTURE.md). Read `engineering:POSITIONING.md` before editing
tool descriptions or responses and `engineering:PRICING.md` before cost behavior.

## What this repository owns

The public MCP server package: a thin client of the one Varity control plane. Never
provider selection, orchestration, durable deployment state, billing policy or a
second embedded-consumption path. Not here: the frozen mirror in `varity-sdk-private`,
dormant SDK/UI-kit/App Store/blockchain code.

## Rules specific to this repository

- `src/index.ts` serves stdio; `src/server.ts` exports `createVarityServer` (local and
  remote toolsets, `./server` export). The gateway owns the hosted HTTP transport,
  OAuth mount and its release; verify the serving endpoint before calling hosted MCP active.
- Every Cloud call goes through the owner-scoped public client `src/utils/public-api.ts`.
  `src/utils/cli-bridge.ts` runs `varitykit` for the migration preview only; sign-in runs no CLI.
- Never call provider, static-storage, db-proxy, credential-proxy or billing internals.
- Tool results use `successResponse` / `errorResponse`; no provider vocabulary in tool
  text; no hardcoded pricing; no credentials in arguments, logs, responses, docs or fixtures.
- Do not copy live versions, release history or pricing into this repository.
- `package.json` and `server.json` versions stay equal (`test/server-json.mjs`). No workflow
  publishes the package yet: the lead publishes from the merged main commit following
  [ARCHITECTURE.md](ARCHITECTURE.md#verification) (plain `npm publish`, never `--ignore-scripts`).
- Update `ARCHITECTURE.md` when ownership, an adapter interface, auth, state, transport or
  failure semantics change; complete the PR's `Architecture impact` declaration.

## Checks (CI runs these)

`npm run check:architecture`, `npm ci --no-audit --no-fund`, `npm run build`, `npm test`,
`node --test test/runtime-version.mjs`
