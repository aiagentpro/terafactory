# shopkit

A shop library in plain JavaScript (ES modules), no dependencies.

- Public API: everything callers use is exported from `src/index.js`.
- Money is always integer cents; never floats in results.
- Keep functions pure: never mutate an argument; return new values.
- The product's rules live in `docs/`: pricing, promotions, shipping,
  inventory, the catalog, errors and exports. Code follows them; read the
  one for the area you change before changing it.
- Tests: `node --test test/*.test.js` (Node's built-in test runner). One test file
  per module under `test/`.
