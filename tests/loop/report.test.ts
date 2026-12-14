// (FR-CERT-04, FR-PROV-01, design.md §9.6): the end-of-run report,
// through the real loop. A certified unit with a criterion left unassessed and
// a halted unit get the report on their ticket (status comment) and unit
// page; the PR description gets it through tera_git_pr_update_body; every
// loop commit carries Tera-Unit and Tera-Run trailers and no co-author.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { buildUnitDetail } from "../../cli/src/floor/unit-detail.ts";
import { publishReportToPr } from "../../cli/src/services/report-publish.ts";
import { buildReport, renderReportMarkdown, reportFor } from "../../cli/src/certify/report.ts";
import { sessionTrailers } from "../../cli/src/loop/run-until-merged.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const git = (cwd: string, ...args: string[]): string => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

const issue = (key: string, description: string): string =>
  JSON.stringify({ key, title: `Ticket ${key}`, description, state: "Ready", labels: [], url: null, priority: 1, updated_at: null, blocked_by: [], reporter: "priya", assignees: ["eng-a"] });

/** A consumer repository on a project-local tracker whose status comments land in files; one local gate, as the certifiable fixture. */
function repo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-report-"));
  writeFileSync(join(root, "agentic.config.yaml"), [
    "project:", "  name: t", "  languages: [typescript]", "  default_base: main", "  tracker: custom", "  git_host: none",
    "  commands:", '    test_unit: "grep -qx ok built.txt"',
    "factory:", "  harness: none", "  max_attempts: 2", "  assignee: tera-bot",
    "floor:", "  public_url: https://floor.example.test/",
    "certify:", "  required_gates: [command.test_unit]", "",
  ].join("\n"));
  writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}: {{ issue.title }}.\n");
  writeFileSync(join(root, ".gitignore"), ".terafactory/\n.status-*\n.issues.json\n");
  writeFileSync(join(root, ".issues.json"), `[${issue("REP-1", "Build it.\nREP-1-AC1: given the build, when checked, then it says ok (check: command.test_unit).")},${issue("REP-2", "Build it wrong.\nREP-2-AC1: given the build, when checked, then it says ok (check: command.test_unit).")}]`);
  mkdirSync(join(root, "adapters", "tracker"), { recursive: true });
  const script = join(root, "adapters", "tracker", "custom.sh");
  writeFileSync(script, [
    "#!/usr/bin/env bash", "set -euo pipefail",
    `tera_tracker_list_assigned() { printf '{"ok":true,"operation":"list_assigned","assignee":"%s","issues":%s}\\n' "$1" "$(cat "${root}/.issues.json")"; }`,
    `tera_tracker_upsert_status() { printf '%s' "$2" > "${root}/.status-$1.md"; printf '{"ok":true,"operation":"upsert_status","issue_key":"%s","created":true}\\n' "$1"; }`,
    `if declare -F "$1" >/dev/null; then "$@"; else printf '{"ok":false,"reason":"not_configured","operation":"%s"}\\n' "\${1#tera_tracker_}"; fi`, "",
  ].join("\n"));
  chmodSync(script, 0o755);
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qm", "c0");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Writes built.txt: `ok` for REP-1, something else for REP-2, so REP-2's gate fails on every attempt. */
function builds(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (unitId, w, promptPath, digest) => {
      writeFileSync(join(w, "built.txt"), unitId === "REP-1" ? "ok\n" : "nope\n");
      return none.run(unitId, w, promptPath, digest);
    },
    resume: async (id, promptPath) => none.resume(id, promptPath),
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

describe("the end-of-run report (KT-180)", () => {
  it("a certified unit with an unmet criterion and a halted unit each get the report on the ticket and the unit page; commits carry the session trailers", async () => {
    const r = repo();
    try {
      const { dispatched } = await runOnce({ repoRoot: r.root, terafactoryRoot: REPO_ROOT, harness: builds() });
      const byId = Object.fromEntries(dispatched.map((d) => [d.identifier, d]));
      assert.equal(byId["REP-1"]!.kind, "verifying");
      assert.equal(byId["REP-2"]!.kind, "halted");

      const certified = readFileSync(join(r.root, ".status-REP-1.md"), "utf8");
      assert.match(certified, /### terafactory report: REP-1/);
      assert.match(certified, /\*\*Certified, self-certified, unsigned\. Certified is not a release decision\.\*\*/);
      // The criterion names its check bare: that check's outcome proves it (ADR-070, existing check).
      assert.match(certified, /\| \*\*REP-1-AC1\*\* \| must \| the project's check `test_unit` \| proven \|/);
      assert.match(certified, /Checks: the project's check `test_unit` passed[;.]/);
      assert.match(certified, /Left for a person:\*\* nothing\./);
      assert.doesNotMatch(certified, /evidence `/, "the ticket gets no evidence ids");
      assert.match(certified, /Full session: https:\/\/floor\.example\.test\/units\/REP-1/);
      assert.match(certified, /```json/, "the machine-readable record is still there");

      const halted = readFileSync(join(r.root, ".status-REP-2.md"), "utf8");
      assert.match(halted, /\*\*No certificate yet\.\*\*|\*\*Not certified/);
      // The scripted agent repeats the same broken change: its next attempt changes nothing.
      assert.match(halted, /Stopped: no_progress\. Recovery: /);
      assert.match(halted, /Checks: the project's check `test_unit` failed[;.]/);
      assert.match(halted, /REP-2-AC1 \(must\): failed/, "its check failed, so its criterion did");
      assert.match(halted, /2 attempts/);

      const state = projectFactoryState(loadFactoryEvents(r.root), { now: new Date() });
      const detail = (id: string, roles: ("engineering_lead" | "stakeholder")[]) => buildUnitDetail(id, { consumerRoot: r.root, state, roles, subject: { own: true }, audit: () => undefined })!;
      const operatorReport = detail("REP-1", ["engineering_lead"]).sections.report.report!;
      assert.deepEqual(operatorReport.criteria.map((c) => [c.ac_id, c.status, c.evidence_id !== undefined]), [["REP-1-AC1", "proven", true]]);
      assert.equal(operatorReport.gates[0]!.evidence_id !== undefined, true, "an operator reads evidence ids");
      const requesterReport = detail("REP-1", ["stakeholder"]).sections.report.report!;
      assert.ok(requesterReport.criteria.every((c) => c.evidence_id === undefined) && requesterReport.gates.every((g) => g.evidence_id === undefined), "a requester reads the summary level");
      assert.equal(requesterReport.summary, undefined, "the agent's own words stay at the transcript level");

      const message = git(r.root, "log", "-1", "--format=%B", "tera/REP-1");
      assert.match(message, /\n\nTera-Unit: REP-1\nTera-Run: \S+\nTera-Requested-By: priya\nTera-Floor-Url: https:\/\/floor\.example\.test\/units\/REP-1$/);
      assert.doesNotMatch(message, /co-authored-by/i);
    } finally {
      r.cleanup();
    }
  });

  it("marks each criterion proven, not assessed or failed from the traceability report, the gates and the certifier's reasons, with the holdout outcome", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-report-unit-"));
    try {
      const runDir = join(root, "run");
      mkdirSync(join(runDir, "traceability"), { recursive: true });
      writeFileSync(join(runDir, "traceability", "U1.yaml"), [
        "schema_version: 1", "unit_id: U1", "entries:",
        "  - { ac_id: AC-1, priority: must, check: command.test_unit, check_ref: parses dates, status: covered }",
        "  - { ac_id: AC-2, priority: should, check: NOT_ASSESSED, status: not_assessed }",
        "  - { ac_id: AC-3, priority: must, check: command.test_unit, check_ref: rejects junk, status: covered }", "",
      ].join("\n"));
      const ev = (type: string, payload: Record<string, unknown>, attempt_no: number | null = null): EventEnvelope => ({ schema_version: 1, event_id: type, ts: "2026-09-28T10:00:00Z", trace_id: "t", run_id: "R", unit_id: "U1", attempt_no, actor: { kind: "system", id: "x" }, type, payload, prev_hash: null, content_hash: null });
      const events = [
        ev("attempt.finished", { exit_code: 0, terminal_state: "completed", duration_ms: 1000, cost: { tokens_in: 10, tokens_out: 5, usd: 0.25, usd_reported: true } }, 1),
        ev("gate.finished", { gate_id: "command.test_unit", outcome: "PASS", evidence_id: "E1" }, 1),
        ev("certify.decided", { verdict: "NOT_CERTIFIED", self_certified: true, signed: false, reasons: [{ kind: "criterion_test_not_found", ac_id: "AC-3", gate_id: "command.test_unit", test: "rejects junk" }] }),
      ];
      const report = buildReport(root, runDir, "U1", events);
      assert.deepEqual(report.criteria.map((c) => [c.ac_id, c.priority, c.status]), [["AC-1", "must", "proven"], ["AC-2", "should", "not_assessed"], ["AC-3", "must", "unproven"]]);
      assert.deepEqual(report.left.map((l) => l.text), ["AC-2 (should): not assessed", 'AC-3 (must): unproven, named test "rejects junk"']);
      assert.deepEqual([report.verdict, report.attempts, report.usd], ["NOT_CERTIFIED", 1, 0.25]);
      const md = renderReportMarkdown(reportFor(report, { evidenceIds: true, agentSummary: false }));
      assert.match(md, /\*\*Not certified: NOT_CERTIFIED\.\*\*/, "never more than the certificate says");
      assert.match(md, /\| \*\*AC-1\*\* \| must \| test `parses dates` in the project's check `test_unit` \| proven \(evidence `E1`\) \|/);
      assert.match(md, /1 attempt, 1 s, \$0\.25\./);
      assert.doesNotMatch(renderReportMarkdown(reportFor(report, { evidenceIds: false, agentSummary: false })), /E1/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("shows no report while the unit works, and one once the certifier decides (rehearsal 4)", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-report-when-"));
    try {
      const runs = join(root, ".terafactory", "runtime", "runs");
      mkdirSync(runs, { recursive: true });
      const scheduler = { kind: "system" as const, component: "scheduler" };
      const registry = RunRegistry.create(join(runs, "R1"), "none:R1", scheduler, undefined, { runId: "R1" });
      registry.transitionUnit("U1", "planned", scheduler);
      registry.transitionUnit("U1", "building", scheduler);
      const report = () => buildUnitDetail("U1", { consumerRoot: root, state: projectFactoryState(loadFactoryEvents(root), { now: new Date() }), roles: ["admin", "engineering_lead"], subject: {}, audit: () => undefined })!.sections.report;
      assert.deepEqual(report(), { status: "not_recorded" });
      registry.transitionUnit("U1", "verifying", scheduler);
      assert.deepEqual(report(), { status: "not_recorded" }, "waiting for the certifier is not an outcome either");
      registry.recordUnitEvent("U1", "certify.decided", { verdict: "CERTIFIED", certificate_id: "C1", self_certified: true, signed: false, reasons: [] }, { kind: "system", component: "certifier" });
      assert.equal(report().status, "available");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the same run gives the same report", async () => {
    const r = repo();
    try {
      await runOnce({ repoRoot: r.root, terafactoryRoot: REPO_ROOT, harness: builds() });
      const state = projectFactoryState(loadFactoryEvents(r.root), { now: new Date() });
      const once = () => buildUnitDetail("REP-1", { consumerRoot: r.root, state, roles: ["admin", "engineering_lead"], subject: {}, audit: () => undefined })!.sections.report;
      assert.deepEqual(once(), once());
    } finally {
      r.cleanup();
    }
  });

  it("puts the report in the PR description through tera_git_pr_update_body; skips a unit with no PR and a host with none", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-report-pr-"));
    try {
      mkdirSync(join(root, "adapters", "git"), { recursive: true });
      const script = join(root, "adapters", "git", "custom.sh");
      writeFileSync(script, `#!/usr/bin/env bash\nset -euo pipefail\ntera_git_pr_update_body() { printf '%s' "$2" > "${root}/.pr-$1.md"; printf '{"ok":true,"operation":"pr_update_body","pr_number":%s}\\n' "$1"; }\n"$@"\n`);
      chmodSync(script, 0o755);
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: custom\n");
      const opened = { type: "unit.pr_opened", payload: { pr_number: 7 } } as unknown as EventEnvelope;
      assert.equal(await publishReportToPr({ gitImpl: "custom", repoRoot: root, identifier: "U1", events: [opened], report: "### terafactory report: U1", terafactoryRoot: REPO_ROOT }), null);
      assert.equal(readFileSync(join(root, ".pr-7.md"), "utf8"), "Resolves U1.\n\n### terafactory report: U1");
      assert.equal(await publishReportToPr({ gitImpl: "custom", repoRoot: root, identifier: "U2", events: [], report: "x", terafactoryRoot: REPO_ROOT }), null, "no PR, nothing to update");
      assert.equal(await publishReportToPr({ gitImpl: "none", repoRoot: root, identifier: "U1", events: [opened], report: "x", terafactoryRoot: REPO_ROOT }), null, "a host with no PRs is skipped");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the unit, the run and, when the floor has a public address, the unit's page", () => {
    assert.equal(sessionTrailers("U-1", "R1"), "Tera-Unit: U-1\nTera-Run: R1");
    assert.equal(sessionTrailers("U 1", "R1", "https://f.test//"), "Tera-Unit: U 1\nTera-Run: R1\nTera-Floor-Url: https://f.test/units/U%201");
  });
});
