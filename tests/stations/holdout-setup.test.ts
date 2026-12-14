// (FR-INSPECT-01, design.md §9.12): holdout tests run in a fresh
// copy of the commit, which has none of the project's dependencies. The
// inspector's setup command (default: the project's install check) runs once
// in each copy before its tests; a setup that fails leaves the tests
// INCONCLUSIVE, never FAIL, and rules are still judged.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { evidenceOf, scripted, stationProject, writeFiles } from "./helpers.ts";

type Criterion = { ac_id: string; outcome: string; reason?: string; base?: string };
const criteriaOf = (r: Record<string, unknown>) => (r.summary as { criteria: Criterion[] }).criteria;
const KANBAN = "## Ready\n- [SET-1] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n  AC-2: given the code, when it ships, then nothing calls legacy_call (check: holdout.rule).\n\n## Done\n";
const RULE = JSON.stringify({ schema_version: 1, ac_id: "AC-2", must_be: "absent", pattern: "legacy_call", paths: ["src/**"] });

describe("the holdout copy's setup (KT-250)", () => {
  it("runs once in each copy before its tests, so a test that needs what it installs can pass", async () => {
    // The setup stands for an install: the test fails without what it writes.
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" }, inspector: "      setup_command: echo installed > deps.txt\n" });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "test -f deps.txt && grep -qx yes extra.txt\n", "holdout/AC-2.rule.json": RULE })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n", "src/app.sh": "echo ok\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      assert.deepEqual(criteriaOf(evidenceOf(f.root, "holdout.acceptance")[0]!).map((c) => [c.ac_id, c.outcome, c.base]), [["AC-1", "PASS", "FAIL"]]);
    } finally {
      f.cleanup();
    }
  });

  it("tries a setup that failed once again before leaving any test untested (ADR-095)", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n", "setup.sh": "test -f .tried || { touch .tried; exit 3; }\necho installed > deps.txt\n" }, inspector: "      setup_command: sh setup.sh\n" });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "test -f deps.txt && grep -qx yes extra.txt\n", "holdout/AC-2.rule.json": RULE })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n", "src/app.sh": "echo ok\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.deepEqual(criteriaOf(evidenceOf(f.root, "holdout.acceptance")[0]!).map((c) => [c.ac_id, c.outcome]), [["AC-1", "PASS"]], "the registry's blip did not leave the proof untested");
    } finally {
      f.cleanup();
    }
  });

  it("runs a test whose program the setup put on the path in the setup's own shell (ADR-095)", async () => {
    // As a setup that activates a virtualenv: the program is found only in the shell that ran it.
    const setup = "mkdir -p tb\nprintf '#!/bin/sh\\nexit 0\\n' > tb/needs-setup\nchmod +x tb/needs-setup\nPATH=\"$PWD/tb:$PATH\"\nexport PATH\n";
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n", "setup.sh": setup }, inspector: "      setup_command: . ./setup.sh\n" });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "needs-setup && grep -qx yes extra.txt\n", "holdout/AC-2.rule.json": RULE })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n", "src/app.sh": "echo ok\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.deepEqual(criteriaOf(evidenceOf(f.root, "holdout.acceptance")[0]!).map((c) => [c.ac_id, c.outcome, c.reason]), [["AC-1", "PASS", undefined]], "never tool_missing");
    } finally {
      f.cleanup();
    }
  });

  it("leaves the tests INCONCLUSIVE setup_failed when the setup fails, and still judges the rules", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" }, maxAttempts: 1, inspector: "      setup_command: echo cannot reach the registry && exit 3\n" });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n", "holdout/AC-2.rule.json": RULE })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n", "src/app.sh": "echo ok\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const [test] = evidenceOf(f.root, "holdout.acceptance");
      assert.deepEqual(criteriaOf(test!).map((c) => [c.ac_id, c.outcome, c.reason]), [["AC-1", "INCONCLUSIVE", "setup_failed"]], "the environment failed, not the change");
      assert.match((criteriaOf(test!)[0] as { observed?: string }).observed ?? "", /cannot reach the registry/, "with what the setup said");
      const [rule] = evidenceOf(f.root, "holdout.rule");
      assert.deepEqual(criteriaOf(rule!).map((c) => [c.ac_id, c.outcome]), [["AC-2", "PASS"]]);
    } finally {
      f.cleanup();
    }
  });

  it("says a hold whose required hidden tests could not be set up is the sandbox's, offering Check again first (KT-752)", async () => {
    // As on QA's demo-test: the hidden tests are required, so their gate is a reason of its own beside each criterion's.
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" }, maxAttempts: 1, inspector: "      setup_command: echo pytest not found && exit 127\n" });
    try {
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, holdout.acceptance]"));
      spawnSync("git", ["commit", "-q", "-am", "the hidden tests are required"], { cwd: f.root });
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n", "holdout/AC-2.rule.json": RULE })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n", "src/app.sh": "echo ok\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const halt = haltOf(f.root);
      assert.equal(halt["halt_code"], "not_certified");
      assert.equal(halt["checks_unrun"], true, "nothing in the change was shown wrong");
      assert.equal((halt["recovery_actions"] as string[])[0], "repair_environment", "checking again comes before correcting the ticket");
    } finally {
      f.cleanup();
    }
  });
});

/** The project's last unit.halted payload. */
function haltOf(root: string): Record<string, unknown> {
  const runs = join(runtimeDir(root), "runs");
  const halts = readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")).filter((e) => e.type === "unit.halted").map((e) => e.payload as Record<string, unknown>));
  return halts.at(-1)!;
}

describe("the holdout copy's setup across attempts (KT-251)", () => {
  it("installs once while the dependency files are unchanged, and again when one changes", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "tera-setup-")), "setups.log");
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n", "package.json": "{}\n" }, maxAttempts: 3, inspector: `      setup_command: echo installed >> ${log}\n` });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n", "holdout/AC-2.rule.json": RULE })]);
      // Attempt 1 misses AC-1; attempt 2 changes a dependency file and still misses; attempt 3 gets it right.
      const builder = scripted([
        writeFiles({ "built.txt": "ok\n", "src/app.sh": "echo ok\n" }),
        writeFiles({ "built.txt": "ok\n", "package.json": "{ \"dependencies\": { \"left-pad\": \"1.3.0\" } }\n" }),
        writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" }),
      ]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      const setups = evidenceOf(f.root, "holdout.acceptance").map((r) => (r.summary as { setup?: { reused: boolean } }).setup?.reused);
      assert.deepEqual(setups, [false, false, true], "installed, installed again for the new dependency, then reused");
      // The change's copy installed for attempts 1 and 2, the base's once; attempt 3 ran none. Attempt 2 missed AC-1 word
      // for word as attempt 1 did, so the inspector rechecked its proof once, on the base copy kept for the unit (QA 2026-10-16).
      assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 3);
    } finally {
      f.cleanup();
    }
  });
});

describe("a hidden test in a stack no sandbox carries yet (KT-762)", () => {
  it("is left unrun as the machine's, with the stack named, never run by the guessed test_unit check, and the hold offers Check again", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" }, maxAttempts: 1, testCommand: null });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.scala": "class Ac1 { assert(true) }\n", "holdout/AC-2.rule.json": RULE })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n", "src/app.sh": "echo ok\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const [test] = evidenceOf(f.root, "holdout.acceptance");
      assert.deepEqual(criteriaOf(test!).map((c) => [c.ac_id, c.outcome, c.reason]), [["AC-1", "INCONCLUSIVE", "stack_unsupported"]]);
      assert.match((criteriaOf(test!)[0] as { observed?: string }).observed ?? "", /cannot run Scala tests in its sandbox yet/);
      const halt = haltOf(f.root);
      assert.equal(halt["checks_unrun"], true, "nothing in the change was shown wrong");
      assert.equal((halt["recovery_actions"] as string[])[0], "repair_environment");
    } finally {
      f.cleanup();
    }
  });
});

