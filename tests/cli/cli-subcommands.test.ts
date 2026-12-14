// Covers the adapter/skill/resolve-skill/record-outcome CLI subcommands —
// unrelated to the W1 harness client (cli/src/harness/CONTRACT.md); the two
// share the word "harness" by coincidence, not by concept.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CLI = resolve(__dirname, "../../cli/bin/terafactory.mjs");

function writeMinimalConfig(cwd: string, withBmadSkills = false): void {
  const skillsBlock = withBmadSkills
    ? `\nskills:\n  bmad:\n    version: "6.6.0"\n    install_path: "_bmad"\n`
    : "";
  writeFileSync(
    join(cwd, "agentic.config.yaml"),
    `project:
  name: "harness-test"
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: github
${skillsBlock}`,
  );
  writeFileSync(join(cwd, "AGENTS.md"), "# AGENTS.md\n");
  writeFileSync(
    join(cwd, "AGENTS.memory.md"),
    "## Decisions\n## Patterns\n## Anti-patterns\n## Profile drift\n## Release outcomes\n## Run outcomes\n",
  );
}

// Stand up a minimal _bmad/.claude/skills/<dir>/SKILL.md install for tests.
function makeFakeBmadInstall(cwd: string, skillDirs: readonly string[]): void {
  const skillsRoot = join(cwd, "_bmad", ".claude", "skills");
  mkdirSync(skillsRoot, { recursive: true });
  for (const dir of skillDirs) {
    const dirPath = join(skillsRoot, dir);
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(join(dirPath, "SKILL.md"), `---\nname: ${dir}\ndescription: test\n---\n`);
  }
}

describe("terafactory adapter — harness-mode pass-through", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-harness-adapter-"));
    writeMinimalConfig(cwd);
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("invokes a tracker=none operation and returns its JSON", () => {
    const result = spawnSync(
      CLI,
      ["adapter", "tracker", "tera_tracker_add_comment", "ABC-1", "hello from harness"],
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, `exit ${result.status}; stderr: ${result.stderr}`);
    const json = JSON.parse(result.stdout.trim());
    assert.equal(json.ok, true);
    assert.equal(json.operation, "add_comment");
    assert.equal(json.issue_key, "ABC-1");
  });

  it("returns the not_configured response from a deploy=none read", () => {
    const result = spawnSync(
      CLI,
      ["adapter", "deploy", "tera_deploy_health_check", "prod"],
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0);
    const json = JSON.parse(result.stdout.trim());
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
  });

  it("rejects unknown categories with a clear error", () => {
    const result = spawnSync(CLI, ["adapter", "invalid", "fn"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 64);
    assert.match(result.stderr, /unknown category/);
  });

  it("prints help on --help", () => {
    const result = spawnSync(CLI, ["adapter", "--help"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /adapter — call an adapter function/);
  });
});

describe("terafactory skill — unified resolver from CLI", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-harness-skill-"));
    writeMinimalConfig(cwd, true);
    makeFakeBmadInstall(cwd, [
      "bmad-testarch-trace",
      "bmad-agent-analyst",
      "bmad-tea",
    ]);
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("resolves a bare logical name from a declared bmad install", () => {
    const result = spawnSync(CLI, ["skill", "trace"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.match(result.stdout.trim(), /bmad-testarch-trace/);
  });

  it("resolves a namespaced name (bmad:analyst)", () => {
    const result = spawnSync(CLI, ["skill", "bmad:analyst"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.match(result.stdout.trim(), /bmad-agent-analyst/);
  });

  it("fails for an unknown logical name", () => {
    const result = spawnSync(CLI, ["skill", "nonexistent-skill"], { cwd, encoding: "utf8" });
    assert.notEqual(result.status, 0);
  });

  it("accepts the legacy resolve-skill alias", () => {
    const result = spawnSync(CLI, ["resolve-skill", "trace"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.match(result.stdout.trim(), /bmad-testarch-trace/);
  });

  it("prints help on --help", () => {
    const result = spawnSync(CLI, ["skill", "--help"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /resolve a logical skill name/);
  });
});

describe("terafactory record-outcome — write memory delta from harness", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-harness-record-"));
    writeMinimalConfig(cwd);
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("appends a Run-outcomes entry to AGENTS.memory.md", () => {
    const result = spawnSync(
      CLI,
      [
        "record-outcome",
        "--workflow",
        "build",
        "--trace",
        "harness-test-001",
        "--outcome",
        "PASS",
        "--date",
        "2026-04-29",
        "--duration-minutes",
        "12.5",
        "--tokens",
        "240000",
        "--notes",
        "Driven by Claude Code in harness mode.",
      ],
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /recorded: build — 2026-04-29 — harness-test-001/);

    const memContent = readFileSync(join(cwd, "AGENTS.memory.md"), "utf8");
    assert.match(memContent, /harness-test-001/);
    assert.match(memContent, /Outcome: PASS/);
    assert.match(memContent, /Driven by Claude Code/);
  });

  it("rejects missing required flags", () => {
    const result = spawnSync(
      CLI,
      ["record-outcome", "--workflow", "build"],
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 64);
    assert.match(result.stderr, /required/);
  });

  it("prints help on --help", () => {
    const result = spawnSync(CLI, ["record-outcome", "--help"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /record-outcome — write/);
  });
});
