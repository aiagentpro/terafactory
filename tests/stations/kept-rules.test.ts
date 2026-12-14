// (FR-INSPECT-01, ADR-070, ADR-071, design.md §9.12): a rule may
// guard what the change must keep. It holds before and after, so red-green
// cannot apply; it is marked kept in the evidence, the certificate and the
// report, and never counts as proof of the change. A rule that declares
// keeps but did not hold before describes a change and is refused.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { buildReport, renderReportMarkdown } from "../../cli/src/certify/report.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [KEEP-1] Drop the old call\n  AC-1: given the code, when it ships, then nothing calls legacy_call (check: holdout.rule).\n  AC-2: given the code, when it ships, then the install script stays (check: holdout.rule).\n\n## Done\n";
const rule = (acId: string, body: Record<string, unknown>) => JSON.stringify({ schema_version: 1, ac_id: acId, ...body });
const DROP = rule("AC-1", { must_be: "absent", pattern: "legacy_call", paths: ["src/**"] });
const BUILT = { "built.txt": "ok\n", "src/app.sh": "echo ok\n" };

type Criterion = { ac_id: string; outcome: string; base?: string; reason?: string; kept?: boolean };
const criteriaOf = (root: string) => (evidenceOf(root, "holdout.rule").at(-1)!.summary as { criteria: Criterion[] }).criteria;

describe("rules that guard what the change keeps (KT-257)", () => {
  it("passes a keeps rule that held before and after, marked kept in the evidence, the certificate and the report", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n", "scripts/install.sh": "echo install\n" } });
    try {
      const keep = rule("AC-2", { must_be: "present", pattern: "install", paths: ["scripts/install.sh"], keeps: true });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles(BUILT)]), inspectorHarness: scripted([writeFiles({ "holdout/AC-1.rule.json": DROP, "holdout/AC-2.rule.json": keep })]) });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      assert.deepEqual(criteriaOf(f.root).map((c) => [c.ac_id, c.outcome, c.base, c.kept]), [["AC-1", "PASS", "FAIL", undefined], ["AC-2", "PASS", "PASS", true]]);

      const certDir = join(f.root, ".terafactory", "certificates");
      const [commit] = readdirSync(certDir);
      const cert = JSON.parse(readFileSync(join(certDir, commit!, readdirSync(join(certDir, commit!)).find((n) => n.endsWith(".json") && !n.endsWith(".intoto.json"))!), "utf8")) as { acceptance_criteria: { ac_id: string; basis?: string }[] };
      assert.deepEqual(cert.acceptance_criteria.map((c) => [c.ac_id, c.basis]), [["AC-1", "test"], ["AC-2", "kept"]]);

      const events = eventsOf(f.root);
      const report = buildReport(f.root, join(runtimeDir(f.root), "runs", events[0]!.run_id), "KEEP-1", events);
      assert.deepEqual(report.criteria.map((c) => [c.ac_id, c.status]), [["AC-1", "proven"], ["AC-2", "kept"]]);
      assert.match(renderReportMarkdown(report), /\| \*\*AC-2\*\*.* \| must \| .* \| kept \(held before and after the change\)/);
      assert.deepEqual(report.left, [], "a kept criterion is nothing left for a person");
    } finally {
      f.cleanup();
    }
  });

  it("refuses a keeps rule that did not hold before the change: it describes a change, so the criterion is judged INCONCLUSIVE and the unit goes on (KT-503, KT-511)", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" }, maxAttempts: 1 });
    try {
      const keep = rule("AC-2", { must_be: "present", pattern: "install", paths: ["scripts/install.sh"], keeps: true });
      const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": DROP, "holdout/AC-2.rule.json": keep })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ ...BUILT, "scripts/install.sh": "echo install\n" })]), inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified");
      assert.match(inspector.prompts[1]!, /holdout\/AC-2\.rule\.json is a keep, but it does not hold before the change/);
    } finally {
      f.cleanup();
    }
  });

  it("never sends the builder a keeps rule that held neither before nor after the change (AW-100)", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" }, maxAttempts: 2 });
    try {
      // The testbed's AW-100: "no migration changes" written as text the migrations never held.
      const keep = rule("AC-2", { must_be: "present", pattern: "never_written", paths: ["scripts/**"], keeps: true });
      const builder = scripted([writeFiles(BUILT)]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: scripted([writeFiles({ "holdout/AC-1.rule.json": DROP, "holdout/AC-2.rule.json": keep })]) });
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified", "the inspector's broken keep is judged on its own and never sent to the builder (KT-503, KT-511)");
      assert.equal(builder.prompts.length, 1, "no attempt was spent chasing it");
    } finally {
      f.cleanup();
    }
  });

  it("judges a test-proven criterion the inspector lists in keeps.json as a keep: kept when it holds before and after, failed when the change breaks it (AW-102)", async () => {
    const TESTS_KANBAN = "## Ready\n- [KEEP-2] Add a field\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n  AC-2: given a build, when it finishes, then the install script stays (check: holdout.acceptance).\n\n## Done\n";
    const inspection = { "holdout/AC-1.test.sh": "grep -q ok built.txt\n", "holdout/AC-2.test.sh": "test -f scripts/install.sh\n", "holdout/keeps.json": JSON.stringify(["AC-2"]) };
    const acceptance = (root: string) => (evidenceOf(root, "holdout.acceptance").at(-1)!.summary as { criteria: Criterion[] }).criteria;
    for (const [build, expected] of [
      [{ "built.txt": "ok\n" }, ["AC-2", "PASS", "PASS", true]],
      [{ "built.txt": "ok\n", "scripts/install.sh": null }, ["AC-2", "FAIL", undefined, undefined]],
    ] as const) {
      const f = stationProject(TESTS_KANBAN, { files: { "scripts/install.sh": "echo install\n" }, maxAttempts: 1 });
      try {
        const builder = (w: string) => { for (const [path, body] of Object.entries(build)) body === null ? rmSync(join(w, path)) : writeFiles({ [path]: body })(w); };
        await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([builder]), inspectorHarness: scripted([writeFiles(inspection)]) });
        const c = acceptance(f.root).find((c) => c.ac_id === "AC-2")!;
        assert.deepEqual([c.ac_id, c.outcome, c.base, c.kept], expected);
      } finally {
        f.cleanup();
      }
    }
  });

  it("still fails a keeps rule the change breaks", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n", "scripts/install.sh": "echo install\n" }, maxAttempts: 1 });
    try {
      const keep = rule("AC-2", { must_be: "present", pattern: "install", paths: ["scripts/install.sh"], keeps: true });
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ ...BUILT, "scripts/install.sh": "echo gone\n" })]), inspectorHarness: scripted([writeFiles({ "holdout/AC-1.rule.json": DROP, "holdout/AC-2.rule.json": keep })]) });
      assert.deepEqual(criteriaOf(f.root).filter((c) => c.ac_id === "AC-2").map((c) => [c.outcome, c.kept]), [["FAIL", undefined]]);
    } finally {
      f.cleanup();
    }
  });
});
