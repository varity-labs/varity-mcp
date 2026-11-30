# Domain docs

This package serves stdio and exports the `createVarityServer` factory; the gateway owns the hosted HTTP transport and OAuth mount (`AGENTS.md`).

Use the existing `ARCHITECTURE.md` ownership map and the code routes below.
Cross-repository decisions: `engineering:architecture/DECISIONS.md`; topology: `engineering:architecture/likec4/`. Resolve repository IDs through `engineering:repos.yaml`.

- `src/index.ts`: stdio entrypoint.
- `src/server.ts`: `createVarityServer` tool/resource/prompt composition.
- `src/utils/public-api.ts`: owner-scoped public client for every Cloud read and mutation.
- `src/utils/cli-bridge.ts`: `varitykit` runner for the migration preview only.
- `src/utils/responses.ts`: shared tool-result interface.

If `CONTEXT.md` or `CONTEXT-MAP.md` exists, read relevant terms and use its vocabulary. Missing glossaries are not defects: continue without scaffolding them. Record only resolved domain terms lazily, keep implementation in code, reuse existing decision locations, and surface conflicts with accepted decisions explicitly.
