// (FR-STATION-01, ADR-065): stations are configuration. Without a
// block the factory has the implicit builder and nothing else; a block adds an
// inspector; every bad station is a typed config error before the line runs.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadConfig, ConfigLoadError } from "../../cli/src/config/config-loader.ts";
import { StationConfigError } from "../../cli/src/config/stations.ts";

const TERAFACTORY_ROOT = resolve(import.meta.dirname, "..", "..");
const MINIMAL = `
project:
  name: demo
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: none
factory:
  harness: codex
  autonomy: medium
`;

describe("factory.stations (KT-163)", () => {
  let cwd: string;
  before(() => { cwd = mkdtempSync(join(tmpdir(), "tera-stations-")); });
  after(() => { rmSync(cwd, { recursive: true, force: true }); });
  const load = async (stations: string) => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + stations);
    return loadConfig(cwd, TERAFACTORY_ROOT);
  };
  const refused = async (stations: string, reason: string) => {
    await assert.rejects(load(stations), (err: unknown) => {
      assert.ok(err instanceof StationConfigError, String(err));
      assert.ok(err instanceof ConfigLoadError);
      assert.equal(err.failure_mode, "config.station_invalid");
      assert.equal(err.reason, reason, err.message);
      return true;
    });
  };

  it("has the implicit builder without a block, filled by factory.harness and instructed by WORKFLOW.md, and the implicit inspector every project gets (ADR-083)", async () => {
    const cfg = await load("");
    assert.deepEqual(cfg.factory.stations[0], { id: "builder", role: "builder", harness: "codex", skill: null, autonomy: "medium", allowed_commands: cfg.factory.allowed_commands, write_scope: ["."], output: "change", test_command: null });
    const inspector = cfg.factory.stations[1]!;
    assert.deepEqual([cfg.factory.stations.length, inspector.id, inspector.harness, inspector.implicit, inspector.output, inspector.write_scope, inspector.test_command], [2, "inspector", "codex", true, "holdout_tests", ["holdout/"], null], "the builder's own agent in a separate session, with no command to declare");
  });

  it("turns inspection off with harness: none, follows the first candidate under auto, and has none when nothing builds (ADR-083)", async () => {
    assert.deepEqual((await load("  stations:\n    schema_version: 1\n    inspector:\n      harness: none\n")).factory.stations.map((s) => s.id), ["builder"]);
    const auto = await load("  stations:\n    schema_version: 1\nrouting:\n  candidates: [claude-code, codex]\n");
    assert.deepEqual(auto.factory.stations.map((s) => [s.id, s.harness]), [["builder", "codex"], ["inspector", "codex"]], "stations: {} declares no inspector, so the implicit one follows the builder");
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL.replace("  harness: codex\n", "  harness: auto\n") + "routing:\n  candidates: [claude-code, codex]\n");
    const routed = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.deepEqual(routed.factory.stations.map((s) => [s.id, s.harness]), [["builder", "auto"], ["inspector", "claude-code"]], "under auto the inspector is the first candidate, fixed so its independence can be judged");
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL.replace("  harness: codex\n", "  harness: none\n"));
    assert.deepEqual((await loadConfig(cwd, TERAFACTORY_ROOT)).factory.stations.map((s) => s.id), ["builder"], "nothing builds, nothing is inspected");
  });

  it("adds an inspector with the shipped skill and a holdout-only write scope", async () => {
    const cfg = await load("  stations:\n    schema_version: 1\n    inspector:\n      harness: claude-code\n      autonomy: low\n");
    assert.deepEqual(cfg.factory.stations.map((s) => s.id), ["builder", "inspector"]);
    const inspector = cfg.factory.stations[1]!;
    assert.equal(inspector.harness, "claude-code");
    assert.equal(inspector.autonomy, "low");
    assert.equal(inspector.output, "holdout_tests");
    assert.deepEqual(inspector.write_scope, ["holdout/"]);
    assert.equal(inspector.skill, join(TERAFACTORY_ROOT, "factory", "skills", "acceptance-tests"));
  });

  it("takes the consumer's own inspector skill (ADR-073)", async () => {
    mkdirSync(join(cwd, "skills", "inspect"), { recursive: true });
    writeFileSync(join(cwd, "skills", "inspect", "SKILL.md"), "---\nname: inspect\ndescription: Our holdout tests.\n---\n\nWrite holdout tests.\n");
    const cfg = await load("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      skill: skills/inspect\n");
    assert.equal(cfg.factory.stations[1]!.skill, join(cwd, "skills", "inspect"));
  });

  it("refuses a station keyed by a role terafactory does not run", async () => {
    await assert.rejects(load("  stations:\n    schema_version: 1\n    reviewer:\n      harness: codex\n"), ConfigLoadError);
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      role: reviewer\n      harness: codex\n", "unknown_role");
  });

  it("refuses a skill that does not exist, or whose SKILL.md does not name its folder or describe itself", async () => {
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      skill: nowhere\n", "missing_skill");
    mkdirSync(join(cwd, "skills", "misnamed"), { recursive: true });
    writeFileSync(join(cwd, "skills", "misnamed", "SKILL.md"), "---\nname: other\ndescription: x\n---\nbody\n");
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      skill: skills/misnamed\n", "missing_skill");
  });

  it("refuses a write scope outside the station's workspace", async () => {
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      write_scope: [../elsewhere]\n", "write_scope_outside_workspace");
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      write_scope: [/etc]\n", "write_scope_outside_workspace");
  });

  it("refuses a bypass-all permission, as an autonomy or a command", async () => {
    await assert.rejects(load("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      autonomy: yolo\n"), ConfigLoadError);
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      allowed_commands: [\"claude --dangerously-skip-permissions\"]\n", "bypass_permission");
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      test_commands:\n        - files: \"holdout/*.test.ts\"\n          run: \"npx --yolo vitest run {file}\"\n", "bypass_permission");
  });

  it("refuses builder instructions (they are WORKFLOW.md), a mismatched output and an inspector without an agent", async () => {
    await refused("  stations:\n    schema_version: 1\n    builder:\n      skill: skills/inspect\n", "invalid");
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      output: change\n", "invalid");
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      autonomy: low\n", "invalid");
    await refused("  stations:\n    schema_version: 1\n    inspector:\n      harness: auto\n", "invalid");
  });

  it("requires the block's schema_version", async () => {
    await assert.rejects(load("  stations:\n    inspector:\n      harness: codex\n"), ConfigLoadError);
  });
});

describe("a station's own agent client (KT-163)", () => {
  it("builds the inspector's client from its harness, and names the station when its command is missing", async () => {
    const { harnessFor, OrchestratorConfigError } = await import("../../cli/src/loop/orchestrator.ts");
    const { CodexAppServerClient } = await import("../../cli/src/harness/codex-client.ts");
    const cwd = mkdtempSync(join(tmpdir(), "tera-station-client-"));
    try {
      // Claude Code runs the adapter terafactory ships; cline still needs the project's own command.
      writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + "  stations:\n    schema_version: 1\n    inspector:\n      harness: cline\n");
      const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
      const workflow: Parameters<typeof harnessFor>[1] = { config: {}, promptTemplate: "" };
      assert.ok(harnessFor(cfg, workflow, cwd) instanceof CodexAppServerClient, "the builder stays factory.harness");
      assert.throws(() => harnessFor(cfg, workflow, cwd, undefined, cfg.factory.stations[1]), (err: unknown) => err instanceof OrchestratorConfigError && /station inspector's harness cline needs WORKFLOW\.md agent\.commands\.cline/.test(err.message));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
