// The block editor changes only the lines it must, so a config a person
// wrote by hand and commented stays theirs.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { parse } from "yaml";

import { setYamlBlock, setYamlPath, YamlEditError } from "../../cli/src/config/yaml-edit.ts";

const BASE = `# header
project:
  name: x   # the name
  languages: [ts]
certify:
  required_gates: [command.t]
`;

// What `terafactory install` writes: an empty map with a comment after it (ACQA onboarding smoke, a consumer project).
const FRESH = `project:
  name: "mp"
  commands: {}                    # run through \`terafactory run-command <name>\`
certify:
  required_gates: []              # replaces the hardcoded required set
`;

describe("an empty map with a trailing comment gains children (a fresh install's commands: {})", () => {
  it("setYamlBlock writes a check under project.commands", () => {
    const next = setYamlBlock(FRESH, ["project", "commands", "test_unit"], { run: "npm test" });
    assert.deepEqual((parse(next) as { project: { commands: unknown } }).project.commands, { test_unit: { run: "npm test" } });
    assert.match(next, /certify:\n {2}required_gates: \[\] {14}# replaces the hardcoded required set/, "the rest stays as written");
  });

  it("setYamlPath sets a scalar under it too", () => {
    const next = setYamlPath(FRESH, ["project", "commands", "lint"], "npm run lint");
    assert.deepEqual((parse(next) as { project: { commands: unknown } }).project.commands, { lint: "npm run lint" });
  });
});

describe("setYamlBlock edits one key's lines and nothing else", () => {
  it("adds a missing nested block at the end, leaving every existing line byte for byte", () => {
    const next = setYamlBlock(BASE, ["runner", "environment"], { schema_version: 1, workspaces: [{ dir: ".", stack: "py" }] });
    assert.ok(next.startsWith(BASE));
    assert.deepEqual((parse(next) as { runner: unknown }).runner, { environment: { schema_version: 1, workspaces: [{ dir: ".", stack: "py" }] } });
  });

  it("replaces an existing key's whole block and keeps its neighbours", () => {
    const first = setYamlBlock(BASE, ["runner", "environment"], { schema_version: 1, system_packages: ["a", "b"] });
    const second = setYamlBlock(`${first}other: 1\n`, ["runner", "environment"], { schema_version: 1 });
    assert.deepEqual(parse(second), { ...(parse(BASE) as object), runner: { environment: { schema_version: 1 } }, other: 1 });
    assert.match(second, /name: x {3}# the name/);
  });

  it("adds a key under a parent that exists, at the parent's end, and turns an empty flow map into a block", () => {
    const withCommands = "project:\n  name: x\n  commands: {}\ncertify:\n  required_gates: []\n";
    const next = setYamlBlock(withCommands, ["project", "commands", "test_unit"], { run: "make test", report: { format: "junit-xml", path: "r.xml" } });
    assert.deepEqual((parse(next) as { project: { commands: unknown } }).project.commands, { test_unit: { run: "make test", report: { format: "junit-xml", path: "r.xml" } } });
    assert.match(next, /certify:\n {2}required_gates: \[\]/);
  });

  it("sets a scalar block too, and refuses a parent that is a scalar", () => {
    assert.deepEqual(parse(setYamlBlock("a:\n  b: 1\n", ["a", "c"], "x")), { a: { b: 1, c: "x" } });
    assert.throws(() => setYamlBlock("a: 5\n", ["a", "b"], { x: 1 }), YamlEditError);
  });
});
