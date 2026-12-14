# shopkit

A small shop library in plain JavaScript (ES modules), no dependencies.

- Public API: everything callers use is exported from `src/index.js`.
- Money is always integer cents; never floats in results.
- Tests: `node --test test/*.test.js` (Node's built-in test runner). One test file per module under `test/`.
- Keep functions pure: never mutate an argument.
