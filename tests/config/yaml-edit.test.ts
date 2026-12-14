// Minimal-diff YAML edits: setting one key changes only
// that line; comments, spacing and flow styles elsewhere are untouched; a
// key absent is added under its section; a nested block is refused.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { deleteYamlPath, setYamlPath, setYamlValue, YamlEditError } from "../../cli/src/config/yaml-edit.ts";

const TEXT = `# project config
project:
  name: "demo"
  languages: [typescript]
  tracker: none   # kanban.md

factory:
  harness: none            # the none runner
  members:
    - { id: operator, roles: [admin, engineering_lead] }
`;

describe("setYamlValue", () => {
  it("replaces one scalar, keeping its comment and every other line byte for byte", () => {
    const out = setYamlValue(TEXT, "project", "tracker", "jira");
    const changed = out.split("\n").filter((l, i) => l !== TEXT.split("\n")[i]);
    assert.deepEqual(changed, ["  tracker: jira   # kanban.md"], "the comment keeps its column");
  });

  it("adds a missing key at the end of its section, and a missing section at the end of the file", () => {
    const withKey = setYamlValue(TEXT, "project", "tracker_key", "KAN");
    assert.match(withKey, /  tracker: none   # kanban\.md\n  tracker_key: KAN\n\nfactory:/);
    const withSection = setYamlValue(TEXT, "signing", "provider", "ssh");
    assert.ok(withSection.endsWith("signing:\n  provider: ssh\n"));
    assert.ok(withSection.startsWith(TEXT.trimEnd()), "nothing above changes");
  });

  it("quotes what would otherwise read as something else, and writes flow lists", () => {
    assert.match(setYamlValue(TEXT, "factory", "assignee", "000000:tera-bot"), /assignee: "000000:tera-bot"/);
    assert.match(setYamlValue(TEXT, "factory", "assignee", "yes"), /assignee: "yes"/);
    assert.match(setYamlValue("tracker:\n  path: kanban.md\n", "tracker", "backlog_states", ["Backlog", "To Do"]), /backlog_states: \[Backlog, "To Do"\]/);
  });

  it("replaces a list a writer broke over several lines, or a block list, with the list it is given, keeping what follows", () => {
    const broken = "certify:\n  required_gates:\n    [\n      command.a,\n      command.b\n    ] # replaces the hardcoded required set\n  on_inconclusive: not_certified\n";
    assert.equal(setYamlValue(broken, "certify", "required_gates", ["code-tests"]), "certify:\n  required_gates: [code-tests]\n  on_inconclusive: not_certified\n");
    const block = "certify:\n  required_gates:\n    - command.a\n    - command.b\n  on_inconclusive: not_certified\n";
    assert.equal(setYamlValue(block, "certify", "required_gates", ["code-tests"]), "certify:\n  required_gates: [code-tests]\n  on_inconclusive: not_certified\n");
    assert.throws(() => setYamlValue(block, "certify", "required_gates", "x"), YamlEditError, "a scalar never replaces a list");
  });

  it("refuses to overwrite a nested block", () => {
    assert.throws(() => setYamlValue(TEXT, "factory", "members", "x"), YamlEditError);
  });
});

describe("setYamlPath (KT-184)", () => {
  const CONFIG = `project:
  name: "demo"
  commands:                       # run through terafactory run-command
    install:             ""
    test_unit:           ""        # the unit suite
  tracker: none
factory:
  harness: none
`;

  it("replaces a key two maps deep, keeping its alignment, its comment and every other line", () => {
    const out = setYamlPath(CONFIG, ["project", "commands", "test_unit"], "npm test");
    const changed = out.split("\n").filter((l, i) => l !== CONFIG.split("\n")[i]);
    assert.deepEqual(changed, ['    test_unit:           "npm test"  # the unit suite']);
  });

  it("adds a missing key at the end of its map, and missing parent maps", () => {
    const withKey = setYamlPath(CONFIG, ["project", "commands", "lint"], "npm run lint");
    assert.match(withKey, /test_unit: {11}""        # the unit suite\n    lint: "npm run lint"\n  tracker: none/);
    const withParent = setYamlPath("project:\n  name: demo\n", ["project", "commands", "install"], "npm ci");
    assert.equal(withParent, "project:\n  name: demo\n  commands:\n    install: \"npm ci\"\n");
  });

  it("refuses a parent that is not a map", () => {
    assert.throws(() => setYamlPath(CONFIG, ["project", "tracker", "x"], "y"), YamlEditError);
  });

describe("deleteYamlPath (KT-229)", () => {
  const TEXT = "# policy\nfactory:\n  harness: codex  # the builder\n  models:\n    codex: { reasoning_effort: medium }\n    claude-code:\n      model: sonnet\n\ncertify:\n  required_gates: [command.test]\n";
  it("removes one key and its block, and nothing else", () => {
    assert.equal(deleteYamlPath(TEXT, ["factory", "models", "claude-code"]), TEXT.replace("    claude-code:\n      model: sonnet\n", ""));
    assert.equal(deleteYamlPath(TEXT, ["factory", "models", "codex"]), TEXT.replace("    codex: { reasoning_effort: medium }\n", ""));
  });
  it("removes a parent the removal leaves empty, and leaves an absent key's text as it was", () => {
    const one = deleteYamlPath(TEXT, ["factory", "models", "claude-code", "model"]);
    assert.equal(one, TEXT.replace("    claude-code:\n      model: sonnet\n", ""));
    assert.equal(deleteYamlPath(deleteYamlPath(TEXT, ["factory", "models", "codex"]), ["factory", "models", "claude-code"]), TEXT.replace(/  models:\n[\s\S]*sonnet\n/, ""));
    assert.equal(deleteYamlPath(TEXT, ["factory", "models", "cline"]), TEXT);
    assert.equal(deleteYamlPath(TEXT, ["project", "commands"]), TEXT);
  });
});
});
