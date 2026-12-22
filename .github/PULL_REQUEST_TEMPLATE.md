## Summary

<!-- What user or operator outcome changes? -->

## Architecture

When ownership, interfaces, state, credential custody, transport topology or
failure semantics change, update `ARCHITECTURE.md` in this PR. Guidance:
varity-engineering `CONTRIBUTING.md`.

## Verification

- [ ] `npm run check:architecture`
- [ ] `npm run build`
- [ ] `npm test`
- [ ] User-facing tool descriptions and responses match workspace positioning
      and pricing canon, if applicable
- [ ] No secret, private environment value, provider credential, or customer
      data appears in the diff or test output
