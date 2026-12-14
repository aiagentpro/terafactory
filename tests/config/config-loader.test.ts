import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadConfig, ConfigLoadError } from "../../cli/src/config/config-loader.ts";
import { modelFor } from "../../cli/src/config/checks.ts";

const TERAFACTORY_ROOT = resolve(import.meta.dirname, "..", "..");

const MINIMAL = `
project:
  name: demo
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: none
`;

describe("loadConfig", () => {
  let cwd: string;
  before(() => { cwd = mkdtempSync(join(tmpdir(), "tera-config-")); });
  after(() => { rmSync(cwd, { recursive: true, force: true }); });

  it("applies loop defaults when factory is omitted", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL);
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.equal(cfg.factory.harness, "none");
    assert.equal(cfg.factory.autonomy, "medium");
    assert.equal(cfg.factory.max_attempts, 3);
    assert.equal(cfg.factory.runner, "local");
    assert.equal(cfg.factory.budget.usd_per_ticket, 10);
    assert.equal(cfg.telemetry.share, false);
    assert.deepEqual(cfg.context.providers, []);
    assert.deepEqual(cfg.context.guidance, { file_chars: 32_000, total_chars: 96_000 }, "a brownfield CLAUDE.md arrives whole by default (KT-402)");
    assert.deepEqual(cfg.project.commands, {}, "no check until the project names one");
    assert.equal(cfg.project.tracker_issue_types.epic, "Epic");
  });

  it("reads named checks: a command, or { run, report } (ADR-066)", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL.replace(/^project:\n/m, `project:
  commands:
    lint: "make lint"
    backend-tests:
      run: "make test-unit"
      report: { format: junit-xml, path: reports/unit.xml }
`));
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.deepEqual(cfg.project.commands, { lint: { run: "make lint" }, "backend-tests": { run: "make test-unit", report: { format: "junit-xml", path: "reports/unit.xml" } } });
  });

  it("refuses a check name the gate id cannot carry, and a report with no format", async () => {
    for (const bad of [`    "Lint Me": "make lint"\n`, `    unit: { run: "npm test", report: { path: out.xml } }\n`]) {
      writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL.replace(/^project:\n/m, `project:\n  commands:\n${bad}`));
      await assert.rejects(loadConfig(cwd, TERAFACTORY_ROOT), ConfigLoadError);
    }
  });

  it("migrates the fixed kinds' shared test report onto the check that wrote it, and drops empty commands", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL.replace(/^project:\n/m, `project:
  commands:
    install: "npm ci"
    build: ""
    test_unit: "npm test"
    test_e2e: ""
    test_output_format: junit-xml
    test_output_path: test-results.xml
`));
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.deepEqual(cfg.project.commands, { install: { run: "npm ci" }, test_unit: { run: "npm test", report: { format: "junit-xml", path: "test-results.xml" } } });
  });

  it("merges a partial factory block and budget", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + `factory:
  harness: codex
  max_attempts: 5
  budget:
    usd_per_ticket: 2.5
`);
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.equal(cfg.factory.harness, "codex");
    assert.equal(cfg.factory.max_attempts, 5);
    assert.equal(cfg.factory.budget.usd_per_ticket, 2.5);
    assert.equal(cfg.factory.budget.tokens_per_ticket, 2_000_000);
  });

  it("rejects the retired policy block with a typed error", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + "policy:\n  chain: {}\n");
    await assert.rejects(() => loadConfig(cwd, TERAFACTORY_ROOT), ConfigLoadError);
  });

  it("applies defaults for the new certify/release/evidence/audit/runner blocks (W1-CONTRACT-004, -006, -012)", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL);
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.equal(cfg.certify.on_inconclusive, "not_certified");
    assert.equal(cfg.certify.on_not_run, "not_certified");
    assert.equal(cfg.certify.freshness_ttl_s, 86_400);
    assert.equal(cfg.release.on_inconclusive_health, "rollback");
    assert.deepEqual(cfg.release.health, []);
    assert.equal(cfg.evidence.commit, false);
    assert.equal(cfg.audit.retention_days, 365);
    assert.deepEqual(cfg.runner.by_ticket_class, {});
    assert.equal(cfg.factory.halt_scope, "unit");
    assert.deepEqual(cfg.factory.worktree.mirror_ignored_paths, ["node_modules", ".venv", "target", "vendor"]);
  });

  it("reads a fully-populated certify/release block (FR-CERT-01, FR-RELEASE-03)", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + `certify:
  trusted_policy_ref: "refs/heads/main:agentic.config.yaml"
  required_gates: ["ci.unit_tests", "security.sast"]
  on_inconclusive: not_certified
  refuse_unsigned: true
release:
  health:
    - signal_id: error_rate
      adapter: observability
      threshold: 0.02
      window_s: 300
  on_inconclusive_health: halt
`);
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.equal(cfg.certify.trusted_policy_ref, "refs/heads/main:agentic.config.yaml");
    assert.deepEqual(cfg.certify.required_gates, ["ci.unit_tests", "security.sast"]);
    assert.equal(cfg.certify.on_inconclusive, "not_certified");
    assert.equal(cfg.certify.refuse_unsigned, true);
    assert.equal(cfg.release.health[0]!.signal_id, "error_rate");
    assert.equal(cfg.release.on_inconclusive_health, "halt");
  });

  it("defaults an environment's approval mode to auto and honors an explicit override (§10.1)", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), `
project:
  name: demo
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: none
  environments:
    - name: staging
      promote_from: dev
    - name: prod
      promote_from: staging
      mode: two_person
`);
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.equal(cfg.project.environments[0]!.mode, "auto");
    assert.equal(cfg.project.environments[1]!.mode, "two_person");
  });

  it("merges partial tracker_issue_types over defaults", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + `  tracker_issue_types:
    epic: Workstream
`.replace(/^  /gm, "  "));
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.equal(cfg.project.tracker_issue_types.epic, "Workstream");
    assert.equal(cfg.project.tracker_issue_types.story, "Story");
  });

  it("reads each agent's model and effort as policy, a station's own over it, and none when unset (KT-229)", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + `factory:
  models:
    codex: { reasoning_effort: medium }
    claude-code: { model: sonnet, reasoning_effort: high }
  stations:
    schema_version: 1
    inspector: { harness: claude-code, test_command: "sh {file}", model: opus }
`);
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.deepEqual(cfg.factory.models, { codex: { reasoning_effort: "medium" }, "claude-code": { model: "sonnet", reasoning_effort: "high" } });
    assert.deepEqual(modelFor(cfg, undefined, "codex"), { reasoning_effort: "medium" });
    assert.deepEqual(modelFor(cfg, cfg.factory.stations.find((x) => x.role === "inspector"), "claude-code"), { model: "opus", reasoning_effort: "high" }, "the station's model, the agent's effort");
    assert.equal(modelFor(cfg, undefined, "cline"), undefined, "an agent policy leaves alone runs on its own default");
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL);
    assert.deepEqual((await loadConfig(cwd, TERAFACTORY_ROOT)).factory.models, {});
  });

  it("reads agent-and-model candidates, each keyed by what it asks for with policy's model folded in, and refuses one naming no agent (KT-229 AC5)", async () => {
    writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + `factory:
  harness: auto
  models:
    codex: { reasoning_effort: medium }
routing:
  candidates: [codex, codex@gpt-5.5, claude-code@sonnet, "claude-code@opus[1m]:max"]
`);
    const cfg = await loadConfig(cwd, TERAFACTORY_ROOT);
    assert.deepEqual(cfg.routing.keys, { codex: "codex:medium", "codex@gpt-5.5": "codex@gpt-5.5:medium", "claude-code@sonnet": "claude-code@sonnet", "claude-code@opus[1m]:max": "claude-code@opus[1m]:max" });
    for (const bad of ["gpt-5", "codex@", "codex@gpt 5"]) {
      writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + `routing:\n  candidates: ["${bad}"]\n`);
      await assert.rejects(loadConfig(cwd, TERAFACTORY_ROOT), ConfigLoadError, bad);
    }
  });

  it("refuses a model policy for an agent it does not know, or a value with room for a flag", async () => {
    for (const bad of ["    gpt: { model: x }\n", "    codex: { model: \"--yolo x\" }\n", "    codex: { temperature: 2 }\n"]) {
      writeFileSync(join(cwd, "agentic.config.yaml"), MINIMAL + `factory:\n  models:\n${bad}`);
      await assert.rejects(loadConfig(cwd, TERAFACTORY_ROOT), ConfigLoadError);
    }
  });
});
