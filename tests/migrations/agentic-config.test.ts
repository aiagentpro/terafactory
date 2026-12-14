// agentic.config.yaml migration (ADR-066): the fixed command kinds'
// shared test report moves onto the check that wrote it; a config already
// in named checks is untouched.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import { migrate, needsMigration } from "../../cli/src/migrations/agentic-config/fixed-commands-to-checks.ts";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures", "migrations", "agentic-config");
const read = (file: string): unknown => parseYaml(readFileSync(join(FIXTURES, file), "utf8"));

describe("agentic.config.yaml: fixed command kinds to named checks", () => {
  it("turns a config setup wrote before named checks into its named-check form", () => {
    const old = read("fixed-commands.yaml");
    assert.equal(needsMigration(old), true);
    assert.deepEqual(migrate(old), read("named-checks.yaml"));
  });

  it("does not modify its input, and leaves a named-check config as it is", () => {
    const old = read("fixed-commands.yaml");
    const before = JSON.stringify(old);
    migrate(old);
    assert.equal(JSON.stringify(old), before);
    const current = read("named-checks.yaml");
    assert.equal(needsMigration(current), false);
    assert.equal(migrate(current), current);
  });

  it("with no report format, keeps every command as a plain check", () => {
    const old = { project: { commands: { test_unit: "npm test", test_output_format: "none", test_output_path: "x.xml" } } };
    assert.deepEqual(migrate(old), { project: { commands: { test_unit: "npm test" } } });
  });

  it("puts the report on the first kind that wrote it when there is no unit test command", () => {
    const old = { project: { commands: { test_unit: "", test_e2e: "npx playwright test", test_output_format: "junit-xml" } } };
    assert.deepEqual(migrate(old), { project: { commands: { test_e2e: { run: "npx playwright test", report: { format: "junit-xml", path: "test-results.xml" } } } } });
  });
});
