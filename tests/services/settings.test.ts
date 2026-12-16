// (ADR-063, FR-CERT-01): the Settings page's
// service. Values come from agentic.config.yaml; a save edits only its lines,
// is validated as the loader validates, refuses what cannot work on this
// machine or off the default branch, and is committed naming who saved it.
// Connection saves carry the same trailers (docs/improvements-plan.md D5).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { agentReadinessHere, agentStatus, describeSettings, isolationInForce, MAX_TICKETS_AT_ONCE, MAX_USD_PER_TICKET, recommendedLocal, saveSettings, SECURITY_SCANNERS, SettingsError, suggestChecks, withChecks, type SettingsDeps } from "../../cli/src/services/settings.ts";
import { parse as parseYaml } from "yaml";
import { setSecret } from "../../cli/src/services/project-secrets.ts";
import { rulesFromProtection } from "../../cli/src/services/merge-rules.ts";
import { writeNarrative } from "../../cli/src/services/narrative.ts";
import { detectChecks, nodeTestReportCommand } from "../../cli/src/services/detect-checks.ts";
import { saveConnection } from "../../cli/src/services/connections.ts";
import { randomBytes } from "node:crypto";
import { agentReadiness } from "../../cli/src/harness/readiness.ts";
import { chooseAgentStep, noAgentKeySaved, saveCredential } from "../../cli/src/secrets/credential-store.ts";
import { CLAUDE_CODE_ACP_COMMAND } from "../../cli/src/harness/acp-client.ts";
import type { AgentReadiness } from "../../cli/src/harness/readiness.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const CONFIG = `# The team's policy; comments stay where they are.
project:
  name: t
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: none
  commands:
    test_unit: "npm test"  # the unit suite
    lint: "npm run lint"
factory:
  harness: codex
  max_attempts: 3
certify:
  required_gates: [command.test_unit]
`;
const WHO = { id: "priya", roles: ["admin" as const, "engineering_lead" as const] };
const ready = (agent: string): AgentReadiness => ({ agent, installed: true, signedIn: true, ready: true, version: "1.0" });
const DEPS: SettingsDeps = { readiness: ready, runnerBin: () => true };

// The WORKFLOW.md init writes names Claude Code's command, so switching to it is factory.harness alone.
const WORKFLOW = `---\nagent:\n  commands:\n    claude-code: ${CLAUDE_CODE_ACP_COMMAND}\ntracker:\n  active_states: [Ready]\n---\nWork.\n`;

function repo(workflow = WORKFLOW) {
  const root = mkdtempSync(join(tmpdir(), "tera-settings-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ci@test");
  git("config", "user.name", "CI");
  writeFileSync(join(root, "agentic.config.yaml"), CONFIG);
  writeFileSync(join(root, "WORKFLOW.md"), workflow);
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const refused = async (p: Promise<unknown>, mode: SettingsError["failure_mode"], why: RegExp) =>
  assert.rejects(p, (e: unknown) => e instanceof SettingsError && e.failure_mode === mode && why.test(e.message));

describe("Settings (KT-174)", () => {
  it("says the isolation level in force: the configured runner and runtime, as a server's sandbox places them (KT-462, ADR-092)", async () => {
    const r = repo();
    try {
      const config = await loadConfig(r.root, ROOT);
      const env = {};
      assert.equal(isolationInForce(r.root, config, env).level, "none");
      const docker = (runtime?: string) => ({ ...config, factory: { ...config.factory, runner: "docker" as const }, runner: { ...config.runner, docker: { ...config.runner.docker, ...(runtime ? { runtime } : {}) } } });
      assert.deepEqual(isolationInForce(r.root, docker(), env), { level: "container", why: "Sessions run each in its own container, which shares the host's kernel." });
      assert.equal(isolationInForce(r.root, docker("io.containerd.kata.v2"), env).level, "vm");
      assert.deepEqual(isolationInForce(r.root, config, { TERA_SERVER_SANDBOX: JSON.stringify({ runtime: "runsc" }) }), { level: "gvisor", why: "Sessions run each in its own gVisor sandbox: a user-space kernel between the agent and the host." }, "a server's sandbox moves a local runner into gVisor");
    } finally {
      r.cleanup();
    }
  });

  it("shows the values in force, the project's checks, and which agents and runners can work here", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), { readiness: (a) => (a === "codex" ? ready(a) : { agent: a, installed: false, ready: false, fix: "Install Claude Code" }), runnerBin: (b) => b === "git" });
      assert.deepEqual(view.values, { harness: "codex", candidates: view.values.candidates, runner: "local", inspector: { enabled: true, harness: "codex" }, require_independent_inspection: false, checks: [{ name: "test_unit", run: "npm test" }, { name: "lint", run: "npm run lint" }], required_gates: ["command.test_unit"], max_attempts: 3, ci_wait_minutes: 90, max_concurrent: 5, usd_per_ticket: 10, auto_merge: false, policy_changes: "pull_request", models: {}, packs: {}, security: { sast: "none", secrets: "none", deps: "none", fail_at: "high", allowed_licences: [] }, security_exceptions: [] });
      assert.deepEqual([view.inspector_proposal, view.inspector_independence, view.inspector_default], [{ harness: "codex", independence: "different_session" }, "different_session", true], "only codex is ready: every project is inspected, by a second session of its builder until another vendor is chosen (ADR-083)");
      assert.deepEqual([view.inspector_runners_source, view.inspector_runners.map((x) => [x.stack, x.run])], ["repository", [["JavaScript (a new project)", "node --test {file}"], ["Python (a new project)", "python3 -m pytest {file}"]]], "no stack in this repository yet: terafactory's own runners, said as such (ADR-112)");
      assert.deepEqual(view.agent_defaults, {}, "no run yet, no default seen");
      assert.deepEqual(view.options.gates, ["command.lint", "command.test_unit"]);
      assert.ok(view.options.harness.includes("none"), "a new project's none is a choice the page can show");
      assert.deepEqual(view.agents.map((a) => [a.agent, a.ready]), [["claude-code", false], ["codex", true], ["opencode", false]]);
      assert.deepEqual(view.runners.filter((x) => x.ready).map((x) => x.runner), ["local"]);
      assert.deepEqual([view.base, view.can_commit], ["main", true]);
      assert.deepEqual([view.merge_rules, view.merge_rules_words], [null, null], "the host was not asked: nothing shown beside the switch");
      assert.deepEqual(view.repository_facts, [], "no container, deploy or example-environment file: nothing to say (KT-401)");
      assert.equal(view.narrative, null, "no narrative is kept yet (KT-406)");
      assert.deepEqual(view.isolation, { level: "none", why: "Sessions run on this machine, under the permission tiers, with no sandbox." }, "the local runner: no sandbox, said with why (KT-462)");
      writeNarrative(r.root, "### What it is\n\nA demo.", { date: "2026-10-10", base: "abc123abc123", by: "the survey" });
      assert.deepEqual(describeSettings(r.root, await loadConfig(r.root, ROOT), { readiness: (a) => ready(a), runnerBin: () => true }).narrative, { date: "2026-10-10", base: "abc123abc123", by: "the survey" });
      // The branch's rules beside the switch, read by the caller.
      const rules = rulesFromProtection("main", { required_pull_request_reviews: { required_approving_review_count: 1 } }, null);
      const withRules = describeSettings(r.root, await loadConfig(r.root, ROOT), { readiness: (a) => ready(a), runnerBin: () => true, mergeRules: rules });
      assert.equal(withRules.merge_rules, rules);
      assert.equal(withRules.merge_rules_words, "main requires 1 approving review: a person merges each certified change, and the certificate is on the pull request.");
    } finally {
      r.cleanup();
    }
  });

  it("saves only the lines that change, keeps comments, and commits on main naming who saved", async () => {
    const r = repo();
    try {
      const saved = await saveSettings(r.root, ROOT, { harness: "claude-code", max_attempts: 5, required_gates: ["command.test_unit", "command.lint"] }, WHO, DEPS);
      assert.deepEqual([...saved.changed].sort(), ["harness", "max_attempts", "required_gates"]);
      assert.equal(saved.committed, true);
      const text = readFileSync(join(r.root, "agentic.config.yaml"), "utf8");
      assert.match(text, /^# The team's policy; comments stay where they are\./);
      assert.match(text, /test_unit: "npm test"  # the unit suite/);
      assert.match(text, /  harness: claude-code\n/);
      assert.match(text, /  max_attempts: 5\n/, "a number stays a number");
      const message = r.git("log", "-1", "--format=%B").stdout;
      assert.match(message, /^Change factory settings: harness, required_gates, max_attempts \(terafactory floor\)\n\nTera-Operator: priya\nTera-Roles: admin, engineering_lead/);
      assert.equal(r.git("status", "--porcelain").stdout.trim(), "", "nothing left uncommitted");
      assert.deepEqual(await saveSettings(r.root, ROOT, { harness: "claude-code" }, WHO, DEPS), { changed: [], committed: false }, "the same values again change nothing");
      assert.equal((await loadConfig(r.root, ROOT)).factory.harness, "claude-code", "the loader reads what was saved");
    } finally {
      r.cleanup();
    }
  });

  // (ADR-117): hosted projects never edit agentic.config.yaml, so the scanners are chosen here or nowhere.
  it("shows and saves each security gate's scanner and severity, refuses one the schema does not offer, and says whose account a scanner on one runs on", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      assert.deepEqual(view.values.security, { sast: "none", secrets: "none", deps: "none", fail_at: "high", allowed_licences: [] }, "off until chosen");
      const schema = parseYaml(readFileSync(join(ROOT, "factory/schema/agentic.config.schema.yaml"), "utf8")) as { properties: { security: { properties: Record<string, { enum?: string[] }> } } };
      for (const key of ["sast", "secrets", "deps"] as const) assert.deepEqual([...view.security_options[key]], schema.properties.security.properties[key]!.enum, `${key}: what the schema allows`);
      assert.deepEqual(SECURITY_SCANNERS.sast, ["none", "terafactory", "semgrep", "snyk", "sonar"]);
      assert.deepEqual(SECURITY_SCANNERS.deps, ["none", "trivy", "snyk"], "Snyk on an account (KT-778)");
      const saved = await saveSettings(r.root, ROOT, { security: { sast: "terafactory", secrets: "gitleaks", deps: "trivy", fail_at: "medium" }, required_gates: ["command.test_unit", "security.sast", "security.secrets"] }, WHO, DEPS);
      assert.deepEqual([...saved.changed].sort(), ["required_gates", "security"]);
      const config = await loadConfig(r.root, ROOT);
      assert.deepEqual([config.security.sast, config.security.secrets, config.security.deps, config.security.fail_at], ["terafactory", "gitleaks", "trivy", "medium"]);
      assert.deepEqual(config.certify.required_gates, ["command.test_unit", "security.sast", "security.secrets"]);
      assert.match(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /test_unit: "npm test"  # the unit suite/, "the rest of the file as it was");
      await assert.rejects(saveSettings(r.root, ROOT, { security: { sast: "trufflehog", secrets: "gitleaks", deps: "trivy", fail_at: "high" } }, WHO, DEPS), (e: unknown) => e instanceof SettingsError && e.failure_mode === "settings.invalid" && /sast is one of none, terafactory, semgrep, snyk, sonar/.test(e.message));
      assert.deepEqual(view.security_accounts["semgrep"], { label: "Semgrep", yours: false, platform: false, credentials: ["SEMGREP_APP_TOKEN"] });
      assert.deepEqual(view.security_accounts["sonar"]!.credentials, ["SONAR_HOST_URL", "SONAR_TOKEN"], "SonarQube Cloud's organization is asked for, never required (KT-779)");
      await saveSettings(r.root, ROOT, { security: { sast: "terafactory", secrets: "gitleaks", deps: "trivy", fail_at: "medium", allowed_licences: ["MIT", "Apache-2.0"] } }, WHO, DEPS);
      assert.deepEqual((await loadConfig(r.root, ROOT)).security.allowed_licences, ["MIT", "Apache-2.0"], "the licences a dependency may be under (KT-776)");
      await assert.rejects(saveSettings(r.root, ROOT, { security: { sast: "terafactory", secrets: "gitleaks", deps: "trivy", fail_at: "medium", allowed_licences: ["MIT; rm -rf /"] } }, WHO, DEPS), /is not an SPDX licence id/);
      await saveSettings(r.root, ROOT, { security: { sast: "terafactory", secrets: "gitleaks", deps: "trivy", fail_at: "medium", allowed_licences: [] } }, WHO, DEPS);
      assert.deepEqual((await loadConfig(r.root, ROOT)).security.allowed_licences, [], "cleared: any licence, none looked up");
      const exception = { fingerprint: "a".repeat(32), rule: "opengrep/js-sql-string-concat", file: "src/db.ts", reason: "parameterised below", by: "priya", at: "2026-11-05T12:00:00Z" };
      await saveSettings(r.root, ROOT, { security_exceptions: [exception] }, WHO, DEPS);
      assert.deepEqual((await loadConfig(r.root, ROOT)).security.exceptions, [exception], "a finding let stand (KT-773)");
      assert.match(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /test_unit: "npm test"  # the unit suite/, "written line by line: the rest of the file as it was");
      await saveSettings(r.root, ROOT, { security_exceptions: [] }, WHO, DEPS);
      assert.doesNotMatch(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /exceptions/, "the last one removed takes the key with it");
      setSecret(r.root, "SEMGREP_APP_TOKEN", "stub-token", { id: "priya" });
      assert.equal(describeSettings(r.root, config, DEPS).security_accounts["semgrep"]!.yours, true, "the client's own once the project holds its token");
    } finally {
      r.cleanup();
    }
  });

  it("proposes the other vendor's inspector when two agents are ready, and saves the independence switch (KT-248)", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      assert.deepEqual(view.inspector_proposal, { harness: "claude-code", independence: "different_vendor" }, "codex builds; Claude Code is ready and from another vendor");
      assert.equal(view.values.require_independent_inspection, false, "nothing is turned on without the person's choice");
      // No command is asked for: a blank one is no override, and the runners are detected from the repository (ADR-083).
      const blank = await saveSettings(r.root, ROOT, { inspector: { enabled: true, harness: "claude-code", test_command: "  " } }, WHO, DEPS);
      assert.deepEqual(blank.changed, ["inspector"]);
      assert.doesNotMatch(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /test_command/);
      const saved = await saveSettings(r.root, ROOT, { inspector: { enabled: true, harness: "claude-code", test_command: "sh {file}" }, require_independent_inspection: true }, WHO, DEPS);
      assert.deepEqual([...saved.changed].sort(), ["inspector", "require_independent_inspection"]);
      const config = await loadConfig(r.root, ROOT);
      assert.equal(config.certify.require_independent_inspection, true);
      assert.equal(config.certify.criteria_proof, "independent", "strict verification is one choice that sets both (KT-512)");
      assert.equal(describeSettings(r.root, config, DEPS).inspector_independence, "different_vendor", "what the certificate will record with this pair");
    } finally {
      r.cleanup();
    }
  });

  it("sets how many tickets run at once, committed naming who, and refuses a value outside 1 to 16 (KT-227)", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), { ...DEPS, machine: () => ({ recommended: 4 }) });
      assert.deepEqual([view.values.max_concurrent, view.concurrency], [5, { recommended_local: 4, max: MAX_TICKETS_AT_ONCE }], "a new project builds five at once");
      const saved = await saveSettings(r.root, ROOT, { max_concurrent: 3 }, WHO, DEPS);
      assert.deepEqual(saved, { changed: ["max_concurrent"], committed: true });
      assert.match(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /  max_concurrent: 3\n/);
      assert.match(r.git("log", "-1", "--format=%B").stdout, /^Change factory settings: max_concurrent \(terafactory floor\)\n\nTera-Operator: priya/);
      assert.equal((await loadConfig(r.root, ROOT)).factory.max_concurrent, 3, "the loop reads it at its next poll");
      for (const bad of [0, 17, 2.5]) {
        await assert.rejects(saveSettings(r.root, ROOT, { max_concurrent: bad }, WHO, DEPS), (e: unknown) => e instanceof SettingsError && e.failure_mode === "settings.invalid" && /from 1 to 16/.test(e.message), String(bad));
      }
    } finally {
      r.cleanup();
    }
  });

  it("sets what one ticket may spend under factory.budget, and refuses nothing, less or more than the most (KT-380)", async () => {
    const r = repo();
    try {
      assert.deepEqual(await saveSettings(r.root, ROOT, { usd_per_ticket: 25 }, WHO, DEPS), { changed: ["usd_per_ticket"], committed: true });
      assert.equal((await loadConfig(r.root, ROOT)).factory.budget.usd_per_ticket, 25);
      for (const bad of [0, -1, MAX_USD_PER_TICKET + 1]) {
        await assert.rejects(saveSettings(r.root, ROOT, { usd_per_ticket: bad }, WHO, DEPS), (e: unknown) => e instanceof SettingsError && e.failure_mode === "settings.invalid" && /spend per ticket/.test(e.message), String(bad));
      }
    } finally {
      r.cleanup();
    }
  });

  it("sets a run's time, token and cost guards under factory.budget, whole numbers above zero (KT-513)", async () => {
    const r = repo();
    try {
      assert.deepEqual([...(await saveSettings(r.root, ROOT, { max_runtime_minutes: 360, max_tokens_per_run: 3_000_000, max_cost_usd_per_run: 40 }, WHO, DEPS)).changed].sort(), ["max_cost_usd_per_run", "max_runtime_minutes", "max_tokens_per_run"]);
      const budget = (await loadConfig(r.root, ROOT)).factory.budget;
      assert.deepEqual([budget.max_runtime_minutes, budget.max_tokens_per_run, budget.max_cost_usd_per_run], [360, 3_000_000, 40]);
      for (const bad of [0, -5, 1.5]) {
        await assert.rejects(saveSettings(r.root, ROOT, { max_runtime_minutes: bad }, WHO, DEPS), (e: unknown) => e instanceof SettingsError && e.failure_mode === "settings.invalid" && /whole number above 0/.test(e.message));
      }
    } finally {
      r.cleanup();
    }
  });

  it("pins a pack whose retention minimum is above the project's, raising the project's to it (KT-386, FR-REG-04)", { skip: !existsSync(join(ROOT, "packs", "ai-change-management", "pack.yaml")) && "the regulatory packs are Enterprise-only (ADR-121)" }, async () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, "agentic.config.yaml"), `${readFileSync(join(r.root, "agentic.config.yaml"), "utf8")}audit:\n  retention_days: 365\nevidence:\n  retention_days: 90\n`);
      r.git("commit", "-qam", "retention as setup writes it");
      await saveSettings(r.root, ROOT, { packs: { "ai-change-management": {} } }, WHO, DEPS);
      const text = readFileSync(join(r.root, "agentic.config.yaml"), "utf8");
      assert.match(text, /audit:\n  retention_days: 455\n/);
      assert.match(text, /evidence:\n  retention_days: 455\n/);
      assert.deepEqual((await loadConfig(r.root, ROOT)).packs.map((p) => p.id), ["ai-change-management"]);
    } finally {
      r.cleanup();
    }
  });

  it("recommends tickets at once from the machine's cores and memory, at least one and at most 16", () => {
    const GB = 1024 ** 3;
    assert.equal(recommendedLocal(10, 16 * GB), 4, "memory bounds a 10-core, 16 GB laptop to four");
    assert.equal(recommendedLocal(8, 64 * GB), 4, "cores bound it to four");
    assert.equal(recommendedLocal(1, 2 * GB), 1, "never below one");
    assert.equal(recommendedLocal(128, 1024 * GB), 16, "never above what is proven");
  });

  it("a save from the page, which sends every value, changes only the lines whose value changed", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      await saveSettings(r.root, ROOT, { ...view.values, harness: "claude-code" }, WHO, DEPS);
      assert.equal(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), CONFIG.replace("  harness: codex\n", "  harness: claude-code\n"), "comments, alignment and lists left as they were");
    } finally {
      r.cleanup();
    }
  });

  it("suggests the checks a Node project's package.json shows, only those with no check of that name (KT-184)", () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, "package.json"), JSON.stringify({ scripts: { test: "node --test", typecheck: "tsc --noEmit", lint: "eslint .", build: "tsc" } }));
      const node = "node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml";
      assert.deepEqual(suggestChecks([], detectChecks(r.root)), [
        { name: "install", run: "npm install --no-audit --no-fund" }, { name: "build", run: "npm run build" }, { name: "type_check", run: "npm run typecheck" }, { name: "lint", run: "npm run lint" },
        { name: "test_unit", run: node, report: { format: "junit-xml", path: "test-results.xml" } },
      ], "a node --test script comes back writing its report (KT-187)");
      assert.deepEqual(suggestChecks([{ name: "test_unit", run: "pnpm vitest" }, { name: "lint", run: "x" }], detectChecks(r.root)).map((c) => c.name), ["install", "build", "type_check"], "a check already there is left alone");
      rmSync(join(r.root, "package.json"));
      assert.deepEqual(suggestChecks([], detectChecks(r.root)), [], "no package.json, nothing to suggest");
    } finally {
      r.cleanup();
    }
  });

  it("adds checks and requires them in one save, each a line of its own, keeping the others' comments (KT-184)", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      const saved = await saveSettings(r.root, ROOT, { ...view.values, checks: [...view.values.checks, { name: "install", run: "npm ci" }, { name: "type_check", run: "npm run typecheck" }], required_gates: ["command.test_unit", "command.type_check"] }, WHO, DEPS);
      assert.deepEqual([...saved.changed].sort(), ["checks", "required_gates"]);
      const text = readFileSync(join(r.root, "agentic.config.yaml"), "utf8");
      assert.equal(text, CONFIG.replace('    lint: "npm run lint"\n', '    lint: "npm run lint"\n    install: "npm ci"\n    type_check: "npm run typecheck"\n').replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, command.type_check]"));
      const config = await loadConfig(r.root, ROOT);
      assert.deepEqual([config.project.commands["install"], config.project.commands["type_check"]], [{ run: "npm ci" }, { run: "npm run typecheck" }]);
      assert.match(r.git("log", "-1", "--format=%B").stdout, /Tera-Operator: priya/);
    } finally {
      r.cleanup();
    }
  });

  it("gives a check its per-test report, renames and removes checks, and keeps the required checks named (KT-187)", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      const report = { format: "junit-xml" as const, path: "reports/unit.xml" };
      await saveSettings(r.root, ROOT, { ...view.values, checks: [{ name: "unit", run: "npm test", report }], required_gates: ["command.unit"] }, WHO, DEPS);
      const config = await loadConfig(r.root, ROOT);
      assert.deepEqual(config.project.commands, { unit: { run: "npm test", report } }, "test_unit renamed to unit with its report; lint removed");
      assert.deepEqual(config.certify.required_gates, ["command.unit"]);
      assert.match(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /^factory:\n  harness: codex\n/m, "the rest of the file is left as it was");
    } finally {
      r.cleanup();
    }
  });

  it("refuses a check it must not write: a bad or repeated name, an empty command or one hiding text, a report outside the repository, a required check that is gone", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      const save = (checks: unknown, required = view.values.required_gates) => saveSettings(r.root, ROOT, { checks: checks as never, required_gates: required }, WHO, DEPS);
      await refused(save([{ name: "Unit Tests", run: "npm test" }]), "settings.invalid", /not a check name/);
      await refused(save([{ name: "test_unit", run: "a" }, { name: "test_unit", run: "b" }]), "settings.invalid", /two checks named test_unit/);
      await refused(save([{ name: "test_unit", run: "npm test\0rm -rf ." }]), "settings.invalid", /test_unit check needs its command/);
      await refused(save([{ name: "test_unit", run: "  " }]), "settings.invalid", /needs its command/);
      for (const path of ["../outside.xml", "", "/tmp/x.xml"]) await refused(save([{ name: "test_unit", run: "npm test", report: { format: "junit-xml", path } }]), "settings.invalid", /inside the repository/);
      await refused(save([{ name: "test_unit", run: "npm test", report: { format: "xml", path: "x.xml" } }]), "settings.invalid", /must be one of/);
      await refused(save([{ name: "lint", run: "npm run lint" }]), "settings.invalid", /command\.test_unit is required but there is no check named test_unit/);
      assert.equal(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), CONFIG, "nothing written");
    } finally {
      r.cleanup();
    }
  });

  it("keeps a check's services through a save, and refuses a service it could not probe safely (KT-199)", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      const needs = [{ name: "postgres", host: "localhost", port: 5433 }, { name: "redis", host: "localhost", port: 6380 }];
      await saveSettings(r.root, ROOT, { ...view.values, checks: [{ name: "test_unit", run: "npm test", needs }, { name: "lint", run: "npm run lint" }] }, WHO, DEPS);
      const saved = await loadConfig(r.root, ROOT);
      assert.deepEqual(saved.project.commands["test_unit"], { run: "npm test", needs });
      const again = describeSettings(r.root, saved, DEPS);
      await saveSettings(r.root, ROOT, { ...again.values, max_attempts: 4 }, WHO, DEPS);
      assert.deepEqual((await loadConfig(r.root, ROOT)).project.commands["test_unit"]?.needs, needs, "a save of something else keeps them");
      const bad = (need: unknown) => saveSettings(r.root, ROOT, { checks: [{ name: "test_unit", run: "npm test", needs: [need] as never }, { name: "lint", run: "npm run lint" }] }, WHO, DEPS);
      await refused(bad({ name: "db", host: "x; rm -rf /", port: 5432 }), "settings.invalid", /host must be a host name/);
      await refused(bad({ name: "db", host: "localhost", port: 0 }), "settings.invalid", /port must be a number from 1 to 65535/);
      await refused(bad({ name: "", host: "localhost", port: 5432 }), "settings.invalid", /needs a name/);
    } finally {
      r.cleanup();
    }
  });

  it("saves a check that runs a CI job's steps as a block the page shows whole, and edits it again", async () => {
    const r = repo();
    try {
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      const job = "set -e\ncd dashboard\npnpm install --frozen-lockfile\npnpm lint";
      await saveSettings(r.root, ROOT, { ...view.values, checks: [...view.values.checks, { name: "dashboard", run: job }] }, WHO, DEPS);
      assert.equal((await loadConfig(r.root, ROOT)).project.commands["dashboard"]?.run, job);
      assert.match(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /test_unit: "npm test"  # the unit suite/, "the other checks' lines are left alone");
      const again = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      await saveSettings(r.root, ROOT, { ...again.values, checks: again.values.checks.map((c) => (c.name === "dashboard" ? { ...c, run: `${job}\npnpm type-check` } : c)) }, WHO, DEPS);
      assert.equal((await loadConfig(r.root, ROOT)).project.commands["dashboard"]?.run, `${job}\npnpm type-check`);
    } finally {
      r.cleanup();
    }
  });

  it("keeps a check's steps, and each service's image, while the page leaves its script as it was (KT-208, KT-200)", () => {
    const text = [
      "project:", "  name: t", "  commands:", "    backend:", "      steps:", "        - { name: install, run: poetry install, setup: true }", "        - { name: typecheck, run: mypy ., dir: api }",
      "      env: { APP_ENV: test }", "      needs:", "        - { name: db, host: localhost, port: 5433, image: \"postgres:16\", container_port: 5432 }", "",
    ].join("\n");
    const shown = "poetry install\n(cd \"api\" && mypy .)";
    const kept = withChecks(text, [{ name: "backend", run: shown, needs: [{ name: "db", host: "localhost", port: 5433, image: "postgres:16", container_port: 5432 }] }]);
    assert.equal(kept, text, "nothing the page did not change is rewritten");
    const edited = withChecks(text, [{ name: "backend", run: "make check" }]);
    assert.match(edited, /backend: make check/, "an edited script replaces the steps");
  });

  it("writes a check's narrow command and keeps it while the page, which does not show it, edits the script (KT-468)", () => {
    const written = withChecks("project:\n  name: t\n  commands: {}\n", [{ name: "unit", run: "npm test", narrow: "npx vitest related --run {files}" }]);
    assert.equal(written, "project:\n  name: t\n  commands:\n    unit:\n      run: npm test\n      narrow: npx vitest related --run {files}\n");
    assert.match(withChecks(written, [{ name: "unit", run: "npm run test:ci" }]), /run: npm run test:ci\n {6}narrow: npx vitest related --run \{files\}/);
  });

  it("writes checks into a new project's empty commands as a block", () => {
    const text = "project:\n  name: t\n  commands: {}\n";
    assert.equal(withChecks(text, [{ name: "lint", run: "npm run lint" }, { name: "unit", run: "npm test", report: { format: "junit-xml", path: "t.xml" } }]),
      "project:\n  name: t\n  commands:\n    lint: npm run lint\n    unit:\n      run: npm test\n      report:\n        format: junit-xml\n        path: t.xml\n");
  });

  it("builds a node --test command that also writes a JUnit report, and leaves anything else alone (KT-187)", () => {
    const FLAGS = "--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml";
    assert.equal(nodeTestReportCommand("node --test"), `node --test ${FLAGS}`);
    assert.equal(nodeTestReportCommand("node --import tsx --test --test-reporter=spec test/*.test.ts"), `node --import tsx --test ${FLAGS} test/*.test.ts`, "its own reporter goes; ours come before the files");
    assert.equal(nodeTestReportCommand("node --test --test-reporter tap --test-reporter-destination out.tap test/"), `node --test ${FLAGS} test/`);
    for (const other of ["jest", "vitest run", "node --test && echo done", "node --test 'test/*.js'", "npm run unit"]) assert.equal(nodeTestReportCommand(other), undefined, other);
  });

  it("suggests a node --test project's unit check with its report, where it came from, and nothing once it is there (KT-187)", async () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, "package.json"), JSON.stringify({ scripts: { test: "node --test --test-reporter=spec" } }));
      const view = describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS);
      const node = "node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml";
      assert.deepEqual(view.suggested_checks, [{ name: "install", run: "npm install --no-audit --no-fund" }], "test_unit is already a check; only the missing one is offered");
      assert.equal(view.suggested_from, "package.json");
      await saveSettings(r.root, ROOT, { ...view.values, checks: [{ name: "test_unit", run: node, report: { format: "junit-xml", path: "test-results.xml" } }, { name: "lint", run: "npm run lint" }] }, WHO, DEPS);
      const config = await loadConfig(r.root, ROOT);
      assert.deepEqual(config.project.commands["test_unit"], { run: node, report: { format: "junit-xml", path: "test-results.xml" } });
    } finally {
      r.cleanup();
    }
  });

  it("switches merging certified work on and off (KT-186)", async () => {
    const r = repo();
    try {
      await saveSettings(r.root, ROOT, { auto_merge: true }, WHO, DEPS);
      assert.equal((await loadConfig(r.root, ROOT)).factory.auto_merge, true);
      assert.match(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /  auto_merge: true\n/, "a boolean, not a string");
      assert.match(r.git("log", "-1", "--format=%B").stdout, /^Change factory settings: auto_merge \(terafactory floor\)\n\nTera-Operator: priya/);
      await saveSettings(r.root, ROOT, { auto_merge: false }, WHO, DEPS);
      assert.equal((await loadConfig(r.root, ROOT)).factory.auto_merge, false);
    } finally {
      r.cleanup();
    }
  });

  it("sets each agent's model and effort, changes one, and removes what is cleared, leaving no empty block (KT-229)", async () => {
    const r = repo();
    try {
      await saveSettings(r.root, ROOT, { models: { codex: { reasoning_effort: "medium" }, "claude-code": { model: "sonnet", reasoning_effort: "high" } } }, WHO, DEPS);
      assert.deepEqual((await loadConfig(r.root, ROOT)).factory.models, { codex: { reasoning_effort: "medium" }, "claude-code": { model: "sonnet", reasoning_effort: "high" } });
      assert.match(r.git("log", "-1", "--format=%B").stdout, /^Change factory settings: models \(terafactory floor\)/);
      await saveSettings(r.root, ROOT, { models: { codex: { reasoning_effort: "low" }, "claude-code": { model: "sonnet", reasoning_effort: "" } } }, WHO, DEPS);
      assert.deepEqual((await loadConfig(r.root, ROOT)).factory.models, { codex: { reasoning_effort: "low" }, "claude-code": { model: "sonnet" } });
      await saveSettings(r.root, ROOT, { models: {} }, WHO, DEPS);
      assert.equal(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), CONFIG, "every model cleared: the file as it was");
    } finally {
      r.cleanup();
    }
  });

  it("saves an agent-and-model candidate for auto, and refuses one naming no agent (KT-229 AC5)", async () => {
    const r = repo();
    try {
      await saveSettings(r.root, ROOT, { harness: "auto", candidates: ["codex", "claude-code@sonnet"] }, WHO, DEPS);
      assert.deepEqual((await loadConfig(r.root, ROOT)).routing.candidates, ["codex", "claude-code@sonnet"]);
      await assert.rejects(saveSettings(r.root, ROOT, { candidates: ["codex", "gpt@x"] }, WHO, DEPS));
      assert.deepEqual((await loadConfig(r.root, ROOT)).routing.candidates, ["codex", "claude-code@sonnet"], "the refused save changed nothing");
    } finally {
      r.cleanup();
    }
  });

  it("refuses to save a model the agent's list does not have, leaving the file as it was (KT-229)", async () => {
    const r = repo();
    try {
      const catalogs = () => ({ codex: { ok: true as const, read_at: "", catalog: { models: [{ id: "gpt-5.5", label: "GPT-5.5", efforts: ["low"] }], efforts: [{ id: "low", label: "low" }] } } });
      await refused(saveSettings(r.root, ROOT, { models: { codex: { model: "gpt-4" } } }, WHO, { ...DEPS, catalogs }), "settings.invalid", /codex does not offer the model "gpt-4"/);
      assert.equal(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), CONFIG);
      await saveSettings(r.root, ROOT, { models: { codex: { model: "gpt-5.5", reasoning_effort: "low" } } }, WHO, { ...DEPS, catalogs });
      assert.deepEqual((await loadConfig(r.root, ROOT)).factory.models, { codex: { model: "gpt-5.5", reasoning_effort: "low" } });
    } finally {
      r.cleanup();
    }
  });

  it("on a server refuses an agent in use with no named model, so the vendor's default never bills the company's key", async () => {
    const r = repo();
    try {
      const server = { ...DEPS, server: true };
      assert.equal(describeSettings(r.root, await loadConfig(r.root, ROOT), server).model_required, true);
      assert.equal(describeSettings(r.root, await loadConfig(r.root, ROOT), DEPS).model_required, false, "on a person's machine Agent default stays");
      await refused(saveSettings(r.root, ROOT, { max_attempts: 4 }, WHO, server), "settings.invalid", /choose a model for codex/);
      await refused(saveSettings(r.root, ROOT, { models: { codex: { reasoning_effort: "low" } } }, WHO, server), "settings.invalid", /choose a model for codex/);
      assert.equal(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), CONFIG);
      await saveSettings(r.root, ROOT, { models: { codex: { model: "gpt-5.5" } } }, WHO, server);
      assert.deepEqual((await loadConfig(r.root, ROOT)).factory.models, { codex: { model: "gpt-5.5" } });
      await saveSettings(r.root, ROOT, { max_attempts: 4 }, WHO, DEPS);
    } finally {
      r.cleanup();
    }
  });

  it("on a server offers no none for the agent and refuses saving it, so no ticket is built by no agent (KT-369)", async () => {
    const r = repo();
    try {
      const server = { ...DEPS, server: true };
      assert.ok(!describeSettings(r.root, await loadConfig(r.root, ROOT), server).options.harness.includes("none"));
      await refused(saveSettings(r.root, ROOT, { harness: "none" }, WHO, server), "settings.invalid", /choose an agent: on a server every ticket is built by one/);
      assert.equal(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), CONFIG);
    } finally {
      r.cleanup();
    }
  });

  it("turns the inspector station on with its agent and test command, and off again", async () => {
    const r = repo();
    try {
      await saveSettings(r.root, ROOT, { inspector: { enabled: true, harness: "claude-code", test_command: "npx vitest run {file}" } }, WHO, DEPS);
      const on = (await loadConfig(r.root, ROOT)).factory.stations.find((s) => s.role === "inspector");
      assert.deepEqual([on?.harness, on?.test_command], ["claude-code", "npx vitest run {file}"]);
      await saveSettings(r.root, ROOT, { inspector: { enabled: false } }, WHO, DEPS);
      assert.equal((await loadConfig(r.root, ROOT)).factory.stations.some((s) => s.role === "inspector"), false);
      assert.match(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /inspector:\n\s+harness: none/, "off is written, since every project is inspected unless it says so (ADR-083)");
    } finally {
      r.cleanup();
    }
  });

  it("refuses what cannot work, with the reason, and leaves the file as it was", async () => {
    const r = repo();
    try {
      await refused(saveSettings(r.root, ROOT, { harness: "auto", candidates: [] }, WHO, DEPS), "settings.invalid", /at least one candidate/);
      await refused(saveSettings(r.root, ROOT, { inspector: { enabled: true, harness: "none" } }, WHO, DEPS), "settings.invalid", /needs an agent/);
      await refused(saveSettings(r.root, ROOT, { runner: "nowhere" as never }, WHO, DEPS), "settings.invalid", /schema validation/);
      await refused(saveSettings(r.root, ROOT, { harness: "claude-code" }, WHO, { ...DEPS, readiness: (a) => ({ agent: a, installed: true, signedIn: false, ready: false, fix: "Sign in: claude auth login" }) }), "settings.not_ready", /claude-code cannot work on this machine yet: Sign in: claude auth login/);
      await refused(saveSettings(r.root, ROOT, { runner: "docker" }, WHO, { ...DEPS, runnerBin: (b) => b !== "docker" }), "settings.not_ready", /docker runner needs docker/);
      assert.equal(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), CONFIG, "a refused save writes nothing");
      r.git("checkout", "-q", "-b", "feature");
      await refused(saveSettings(r.root, ROOT, { harness: "claude-code" }, WHO, DEPS), "settings.not_committable", /policy branch cut from main; check out main or the open tera\/policy- branch/);
    } finally {
      r.cleanup();
    }
  });

  it("starts Claude Code with no WORKFLOW.md command, on the adapter version terafactory ships (KT-361)", async () => {
    const r = repo("---\ntracker:\n  active_states: [Ready]\n---\nWork.\n");
    try {
      assert.equal((await saveSettings(r.root, ROOT, { harness: "claude-code" }, WHO, DEPS)).committed, true);
      assert.equal((await loadConfig(r.root, ROOT)).factory.harness, "claude-code");
    } finally {
      r.cleanup();
    }
  });

  it("a connection save names who made it in its commit too (D5)", () => {
    const r = repo();
    try {
      saveConnection(r.root, { category: "git_host", impl: "github", env: { GH_TOKEN: "ghp-synthetic" } }, WHO, { whoAmI: () => ({ login: "octo" }), env: {} });
      assert.match(r.git("log", "-1", "--format=%B").stdout, /Tera-Operator: priya\nTera-Roles: admin, engineering_lead/);
    } finally {
      r.cleanup();
    }
  });
});

describe("agent readiness on a server (KT-359)", () => {
  const installed = (a: string) => (a === "kimi-code" ? { installed: false } : { installed: true, version: "1.0.0" });
  const signedIn = (a: string): AgentReadiness => ({ agent: a, installed: true, signedIn: false, ready: false, fix: "Sign in: claude auth login", fix_command: "claude auth login" });
  const probes = { installed, signedIn };
  const server = { TERA_SERVER_DATA: "/data" };
  it("is the saved credential there, never a sign-in to the server's own CLI", () => {
    const r = mkdtempSync(join(tmpdir(), "tera-ready-"));
    try {
      assert.deepEqual(agentReadinessHere(r, "claude-code", server, probes), { agent: "claude-code", installed: true, version: "1.0.0", credential: "missing", ready: false, fix: "Set claude-code up on the Agents page with its API key or cloud account" });
      assert.equal(agentReadinessHere(r, "claude-code", { ...server, ANTHROPIC_API_KEY: "TEST_ONLY" }, probes).ready, true, "a company key set for the server serves Claude Code");
      const opencode = agentReadinessHere(r, "opencode", server, probes);
      assert.deepEqual([opencode.ready, opencode.credential], [true, "missing"], "OpenCode runs its free models without one");
      assert.match(opencode.runs_on ?? "", /^its free models, with no key/, "and says so, rather than looking ready like a keyed agent (KT-658)");
      assert.deepEqual(agentReadinessHere(r, "kimi-code", server, probes), { agent: "kimi-code", installed: false, ready: false, fix: "kimi-code is not in this server's image; whoever runs the server adds it" });
      assert.equal(agentReadinessHere(r, "claude-code", {}, probes).fix_command, "claude auth login", "on a person's machine, its sign-in as before");
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  });
});

describe("what gives a project an agent (KT-658)", () => {
  it("names the model key first on a server with none saved, since Settings refuses an agent without one", () => {
    const r = mkdtempSync(join(tmpdir(), "tera-step-"));
    try {
      const env = { TERA_SERVER_DATA: r, HOME: join(r, "home"), TERA_CREDENTIALS_KEY: randomBytes(32).toString("base64") };
      assert.equal(noAgentKeySaved(r, env), true);
      assert.equal(chooseAgentStep(r, env), "set it up on the Agents page: choose the agent and paste its model key");
      saveCredential(r, "claude-code", { kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: "TEST_ONLY" }, saved_at: "2026-10-28T00:00:00Z", saved_by: "test" }, env);
      assert.equal(noAgentKeySaved(r, env), false);
      assert.equal(chooseAgentStep(r, env), "set it up on the Agents page, which uses the key your organization saved", "with a key saved, only the choice is left");
      assert.equal(chooseAgentStep(r, { HOME: join(r, "home") }), "choose one in Settings", "on a person's machine the agent signs in with its own tool");
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  });
});

describe("agent readiness (KT-174)", () => {
  const exec = (answers: Record<string, { status: number | null; stdout: string }>) => (bin: string, args: readonly string[]) => answers[`${bin} ${args.join(" ")}`] ?? { status: null, stdout: "" };
  it("reads the vendors' own status commands", () => {
    assert.deepEqual(agentReadiness("codex", exec({ "codex --version": { status: 0, stdout: "codex-cli 0.154.0\n" }, "codex login status": { status: 0, stdout: "Logged in using ChatGPT\n" } }), undefined, {}), { agent: "codex", installed: true, version: "codex-cli 0.154.0", signedIn: true, ready: true });
    assert.deepEqual(agentReadiness("claude-code", exec({ "claude --version": { status: 0, stdout: "2.1.283 (Claude Code)" }, "claude auth status": { status: 0, stdout: '{ "loggedIn": false }' } }), undefined, {}), { agent: "claude-code", installed: true, version: "2.1.283 (Claude Code)", signedIn: false, ready: false, fix: "Sign in: claude auth login", fix_command: "claude auth login" });
    const missing = agentReadiness("codex", exec({}));
    assert.deepEqual([missing.installed, missing.ready], [false, false]);
    assert.match(missing.fix!, /Install Codex/);
    assert.equal(missing.fix_command, "npm install -g @openai/codex", "the command alone, for Settings to copy (KT-287)");
    assert.equal(agentReadiness("none").ready, true);
  });
  it("is ready on a key in the environment with no sign-in, saying which, and never carries the value (W15)", () => {
    const secret = "TEST_ONLY_sk-ant-never-shown";
    const claude = exec({ "claude --version": { status: 0, stdout: "2.1.283 (Claude Code)" }, "claude auth status": { status: 0, stdout: '{ "loggedIn": false }' } });
    const codex = exec({ "codex --version": { status: 0, stdout: "codex-cli 0.154.0\n" }, "codex login status": { status: 1, stdout: "Not logged in\n" } });
    const byKey = agentReadiness("claude-code", claude, undefined, { ANTHROPIC_API_KEY: secret });
    assert.deepEqual([byKey.ready, byKey.signedIn, byKey.runs_on, byKey.fix], [true, false, "an Anthropic API key in the environment", undefined]);
    assert.equal(agentReadiness("claude-code", claude, undefined, { CLAUDE_CODE_USE_BEDROCK: "1" }).runs_on, "an Amazon Bedrock in the environment");
    assert.equal(agentReadiness("codex", codex, undefined, { OPENAI_API_KEY: secret }).ready, true);
    assert.equal(agentReadiness("codex", codex, undefined, { AZURE_OPENAI_BASE_URL: "https://x.openai.azure.com/openai/v1", AZURE_OPENAI_API_KEY: secret }).ready, true);
    assert.equal(agentReadiness("codex", codex, undefined, { AZURE_OPENAI_API_KEY: secret }).ready, false, "a key with no endpoint is not a credential");
    assert.equal(agentReadiness("claude-code", claude, undefined, { OPENAI_API_KEY: secret, ANTHROPIC_API_KEY: "" }).ready, false, "another agent's key, or an empty one, does not count");
    assert.equal(agentReadiness("claude-code", claude, undefined, {}).fix, "Sign in: claude auth login");
    for (const r of [byKey, agentReadiness("codex", codex, undefined, { OPENAI_API_KEY: secret })]) assert.ok(!JSON.stringify(r).includes(secret), "no key value in the answer");
  });
  it("is ready locally on a credential saved on Connections, and a Team Server still refuses Codex with none saved (W15)", () => {
    const r = mkdtempSync(join(tmpdir(), "tera-ready-here-"));
    const empty = mkdtempSync(join(tmpdir(), "tera-ready-srv-"));
    try {
      const notSignedIn = { signedIn: () => ({ agent: "codex", installed: true, version: "1", signedIn: false, ready: false, fix: "Sign in: codex login" }) };
      const local = { HOME: r, TERA_CREDENTIALS_KEY: randomBytes(32).toString("base64") };
      const here = agentReadinessHere(r, "codex", local, notSignedIn);
      assert.deepEqual([here.ready, here.fix], [false, "Sign in: codex login"]);
      saveCredential(r, "codex", { kind: "openai_api_key", values: { OPENAI_API_KEY: "TEST_ONLY" }, saved_at: "2026-10-28T00:00:00Z", saved_by: "test" }, local);
      const kept = agentReadinessHere(r, "codex", local, notSignedIn);
      assert.deepEqual([kept.ready, kept.credential, kept.runs_on, kept.fix], [true, "saved", "the credential saved on Connections", undefined]);
      assert.ok(!JSON.stringify(kept).includes("TEST_ONLY"));
      const server = { TERA_SERVER_DATA: empty, OPENAI_API_KEY: "TEST_ONLY", TERA_CREDENTIALS_KEY: randomBytes(32).toString("base64") };
      const refused = agentReadinessHere(empty, "codex", server, { installed: () => ({ installed: true, version: "1" }) });
      assert.deepEqual([refused.ready, refused.credential], [false, "missing"], "the environment's key does not serve Codex on a server");
    } finally {
      rmSync(r, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });
  it("checks one agent Settings offers again, and refuses any other name before running anything (KT-287)", () => {
    const asked: string[] = [];
    const readiness = (a: string): AgentReadiness => { asked.push(a); return { agent: a, installed: true, signedIn: true, ready: true, version: "1.0.0" }; };
    assert.deepEqual(agentStatus("/project", "opencode", { readiness }), { agent: "opencode", installed: true, signedIn: true, ready: true, version: "1.0.0" });
    assert.throws(() => agentStatus("/project", "rm -rf /", { readiness }), (e: unknown) => e instanceof SettingsError && e.failure_mode === "settings.invalid");
    assert.throws(() => agentStatus("/project", "none", { readiness }), SettingsError, "none is not an agent to check");
    assert.deepEqual(asked, ["opencode"]);
  });
});
