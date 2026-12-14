// A runner the detectors imply is only a guess until a test written under
// `holdout/` has run through it: the inspector's files are collected by the
// project's own test configuration, and a project can leave the folder out
// (a consumer project's vitest include). The canary is the smallest test
// each runner takes, written in the folder the inspector writes to and run
// by the command the inspection runs.

/** The file one runner's canary is written to, relative to the runner's folder, and what it holds. */
export interface CanarySpec {
  readonly path: string;
  readonly content: string;
}

// No imports where the runner has globals, so the file runs under either module system the project uses.
const BY_RUNNER: Readonly<Record<string, CanarySpec>> = {
  vitest: { path: "holdout/tera-canary.test.ts", content: "import { expect, test } from 'vitest';\ntest('tera canary', () => { expect(1).toBe(1); });\n" },
  jest: { path: "holdout/tera-canary.test.js", content: "test('tera canary', () => { expect(1).toBe(1); });\n" },
  mocha: { path: "holdout/tera-canary.test.js", content: "it('tera canary', function () { if (1 !== 1) throw new Error('canary'); });\n" },
  "node:test": { path: "holdout/tera-canary.test.mjs", content: "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('tera canary', () => { assert.equal(1, 1); });\n" },
  pytest: { path: "holdout/test_tera_canary.py", content: "def test_tera_canary():\n    assert 1 == 1\n" },
};

/** The canary for `runner` (a name `runnerOf` gives), or null for a runner this does not know how to prove. */
export function canaryFor(runner: string): CanarySpec | null {
  return Object.hasOwn(BY_RUNNER, runner) ? BY_RUNNER[runner]! : null;
}
