// (FR-PLAN-02, FR-VERIFY-01, NFR-INSTALL-01, ADR-070, ADR-071):
// doctor says who proves acceptance criteria and whether each required check
// can prove a test a criterion names, before any unit depends on it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { criteriaProofChecks } from "../../cli/src/cli/doctor.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { draft } from "../evidence/helpers.ts";
import { proofOffer, proofProblem } from "../../cli/src/services/criteria-draft.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

/** The certifiable fixture with its config edited by `edit`, and its doctor checks on criteria. */
async function checksFor(edit: (config: string) => string, before?: (root: string) => void) {
  const f = fixtureRepo(PROJECT);
  try {
    const path = join(f.root, "agentic.config.yaml");
    writeFileSync(path, edit(readFileSync(path, "utf8")));
    before?.(f.root);
    return criteriaProofChecks(f.root, await loadConfig(f.root, REPO_ROOT));
  } finally {
    f.cleanup();
  }
}

const INSPECTOR = (c: string) => c.replace("  max_attempts: 2\n", "  max_attempts: 2\n  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n");
const REPORTED = (c: string) => c.replace(/test_unit: "(.*)"\n/, (_m, run: string) => `test_unit:\n      run: "${run}"\n      report: { format: junit-xml, path: report.xml }\n`);
const byName = (checks: readonly { name: string; ok: boolean; detail?: string }[]) => Object.fromEntries(checks.map((c) => [c.name, c]));

describe("doctor on how criteria are proven (KT-238)", () => {
  it("says criteria are self-certified without an inspector, and that a check with no report cannot prove a named test", async () => {
    const checks = byName(await checksFor((c) => c));
    assert.deepEqual(checks["criteria proof"], { name: "criteria proof", ok: true, detail: "no inspector: criteria are proven by the builder's own named tests (self-certified); declare factory.stations.inspector for independent proof" });
    assert.equal(checks["command.test_unit test report"]!.ok, true);
    assert.match(checks["command.test_unit test report"]!.detail!, /cannot prove a criterion that names one of its tests; declare project\.commands\.test_unit\.report/);
    assert.deepEqual(checks["a check that can prove a criterion"], { name: "a check that can prove a criterion", ok: false, detail: "no required check writes a per-test report and no inspector is declared, so no criterion that names a test can be proven: declare a check's report, or an inspector" });
  });

  it("fails independent proof with no inspector, and passes it with one, where a missing report no longer matters", async () => {
    const independent = (c: string) => c.replace("  required_gates: [command.test_unit]", "  required_gates: [command.test_unit]\n  criteria_proof: independent");
    assert.equal(byName(await checksFor(independent))["criteria proof"]!.ok, false);
    const inspected = byName(await checksFor((c) => INSPECTOR(independent(c))));
    assert.deepEqual(inspected["criteria proof"], { name: "criteria proof", ok: true, detail: "an independent inspector proves criteria with holdout tests and rules (each inspection stops after 45 minutes or 200 tool calls)" }, "with its budget: the builder's turn time, 45 minutes by default (KT-247, ADR-092)");
    assert.equal(inspected["a check that can prove a criterion"], undefined);
  });

  it("names the path a declared report was expected at when the check's last run did not write it", async () => {
    const notRun = byName(await checksFor(REPORTED));
    assert.deepEqual(notRun["command.test_unit test report (junit-xml)"], { name: "command.test_unit test report (junit-xml)", ok: true, detail: "not run yet" });
    const missing = byName(await checksFor(REPORTED, (root) => {
      new EvidenceStore({ repoRoot: root }).write(draft({ gate_id: "command.test_unit", summary: { tests: { format: "junit-xml", status: "missing", detail: "no file" } } }));
    }));
    assert.deepEqual(missing["command.test_unit test report (junit-xml)"], { name: "command.test_unit test report (junit-xml)", ok: false, detail: "its last run wrote no report at report.xml: make the check write it there, or correct the path" });
    const written = byName(await checksFor(REPORTED, (root) => {
      new EvidenceStore({ repoRoot: root }).write(draft({ gate_id: "command.test_unit", summary: { tests: { format: "junit-xml", status: "parsed", results: [] } } }));
    }));
    assert.deepEqual(written["command.test_unit test report (junit-xml)"], { name: "command.test_unit test report (junit-xml)", ok: true });
  });
});

describe("the proof a project offers (KT-238)", () => {
  async function offerFor(edit: (config: string) => string) {
    const f = fixtureRepo(PROJECT);
    try {
      const path = join(f.root, "agentic.config.yaml");
      writeFileSync(path, edit(readFileSync(path, "utf8")));
      return proofOffer(await loadConfig(f.root, REPO_ROOT));
    } finally {
      f.cleanup();
    }
  }

  it("reads the required checks, those that report each test, and whether an inspector is declared", async () => {
    assert.deepEqual(await offerFor((c) => c), { checks: ["command.test_unit"], reported: [], inspected: false });
    assert.deepEqual(await offerFor((c) => INSPECTOR(REPORTED(c))), { checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: true });
  });

  it("refuses a named test the check cannot report on, and takes the check alone", async () => {
    const offer = await offerFor((c) => c);
    assert.match(proofProblem("Criterion 1", "command.test_unit", "adds", offer)!, /writes no test report/);
    assert.equal(proofProblem("Criterion 1", "command.test_unit", undefined, offer), undefined);
    assert.equal(proofProblem("Criterion 1", "command.test_unit", "adds", await offerFor(REPORTED)), undefined);
  });
});
