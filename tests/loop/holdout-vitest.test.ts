// found on a consumer-project ticket: every holdout criterion read "unmet"
// because vitest's include is `src/**` and printed, in colour, "No test files
// found": nothing had run, and the builder was sent back four times for it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ranNoTests } from "../../cli/src/loop/inspection.ts";
import { collectsHoldout, HOLDOUT_VITEST_CONFIG } from "../../cli/src/loop/holdout-vitest.ts";
import { stripAnsi } from "../../cli/src/evidence/ansi.ts";

const ESC = String.fromCharCode(27);

describe("a coloured run of no test is a run of no test", () => {
  it("is read through vitest's colour codes, with or without the escape", () => {
    assert.equal(ranNoTests(1, `${ESC}[31mNo test files found, exiting with code 1\n${ESC}[39m`), true);
    assert.equal(ranNoTests(1, "[31mNo test files found, exiting with code 1\n[39m"), true, "the escape dropped on the way");
  });
  it("is not a failing assertion that merely mentions it", () => {
    assert.equal(ranNoTests(1, `${ESC}[31mAssertionError: expected 1 to be 2${ESC}[39m`), false);
  });
  it("strips the sequences a terminal paints", () => {
    assert.equal(stripAnsi(`${ESC}[1m${ESC}[46m RUN ${ESC}[49m${ESC}[22m v4`), " RUN  v4");
  });
});

describe("vitest collects the holdout folder the project's include leaves out", () => {
  const dir = mkdtempSync(join(tmpdir(), "holdout-vitest-"));
  const fresh = (): string => { const d = mkdtempSync(join(dir, "w-")); return d; };

  it("adds the project's own config plus holdout/ to the include, and names it on the command", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "vitest.config.ts"), "export default {};\n");
    const run = collectsHoldout("npx vitest run {file}", cwd);
    assert.equal(run, `npx vitest run --config ${HOLDOUT_VITEST_CONFIG} {file}`);
    const written = readFileSync(join(cwd, HOLDOUT_VITEST_CONFIG), "utf8");
    assert.match(written, /import base from '\.\/vitest\.config\.ts'/);
    assert.match(written, /mergeConfig\(resolved, \{ test: \{ include: \["holdout\/\*\*\//);
  });
  it("falls back to the vite config when there is no vitest one", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "vite.config.mjs"), "export default {};\n");
    collectsHoldout("pnpm exec vitest run {file}", cwd);
    assert.match(readFileSync(join(cwd, HOLDOUT_VITEST_CONFIG), "utf8"), /from '\.\/vite\.config\.mjs'/);
  });
  it("leaves alone a command that is not vitest, names its own config, or has no project config", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "vitest.config.ts"), "export default {};\n");
    assert.equal(collectsHoldout("npx jest {file}", cwd), "npx jest {file}");
    assert.equal(collectsHoldout("npx vitest run -c ci.config.ts {file}", cwd), "npx vitest run -c ci.config.ts {file}");
    assert.equal(existsSync(join(cwd, HOLDOUT_VITEST_CONFIG)), false);
    const bare = fresh();
    assert.equal(collectsHoldout("npx vitest run {file}", bare), "npx vitest run {file}", "vitest's default include takes holdout/");
  });

  it("cleans up", () => rmSync(dir, { recursive: true, force: true }));
});
