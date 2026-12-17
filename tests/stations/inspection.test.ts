// (FR-INSPECT-01, FR-EXEC-03, FR-REVIEW-01, ADR-065
// §9.12): an inspector session writes holdout acceptance tests from the
// ticket alone, in its own worktree on the base revision; the
// holdout.acceptance gate runs them on a copy of each attempt's commit; a
// failure reaches the builder as the criterion and what was observed, never
// the test; with no criteria the inspector drafts them; its output is
// evidence, never the verdict. Real git, the none adapters, scripted agents.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { policyDigestOf, runOnce } from "../../cli/src/loop/orchestrator.ts";
import { ControlError, recoverNow, type ControlDeps } from "../../cli/src/services/control.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { resolveTrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { erroringProofs, observedOutput, raisedInProof, renderInstructions } from "../../cli/src/loop/inspection.ts";
import { testFailure } from "../../cli/src/loop/test-failure.ts";
import { spec } from "../../cli/src/floor/unit-detail.ts";
import { approveDraftedCriteria, draftedCriteria } from "../../cli/src/services/approve-criteria.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
// In every holdout test; must never reach the builder.
const MARKER = "HOLDOUT-SOURCE-MARKER-7f3a";
const HOLDOUT_TEST = `# ${MARKER}\necho "extra.txt says: $(cat extra.txt 2>&1)"\ngrep -qx yes extra.txt\n`;
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

/** An agent that runs `turns[n-1]` on its n-th turn and keeps every prompt it was handed. */
function scripted(turns: readonly ((worktree: string) => void)[]): HarnessClient & { readonly prompts: string[]; readonly worktrees: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  const worktrees: string[] = [];
  const turn = (promptPath: string) => {
    prompts.push(readFileSync(promptPath, "utf8"));
    turns[Math.min(prompts.length, turns.length) - 1]!(worktrees.at(-1)!);
  };
  return {
    prompts, worktrees,
    run: async (unitId, w, promptPath, digest) => {
      worktrees.push(w);
      turn(promptPath);
      return none.run(unitId, w, promptPath, digest);
    },
    resume: async (id, promptPath) => {
      turn(promptPath);
      return none.resume(id, promptPath);
    },
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

const writeFiles = (files: Record<string, string>) => (worktree: string) => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(worktree, path, ".."), { recursive: true });
    writeFileSync(join(worktree, path), body);
  }
};

function project(kanban: string, extraConfig = ""): ReturnType<typeof fixtureRepo> {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), kanban);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8")
    .replace("  max_attempts: 2\n", "  max_attempts: 3\n  stations:\n    schema_version: 1\n    inspector:\n      harness: codex\n      test_command: sh {file}\n")
    + extraConfig);
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

function events(root: string) {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")));
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.name === ".git" ? [] : e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

function holdoutRecords(root: string): Record<string, unknown>[] {
  return filesUnder(join(root, ".terafactory", "evidence"))
    .filter((p) => p.endsWith(".yaml") && p.includes("holdout.acceptance"))
    .map((p) => parseYaml(readFileSync(p, "utf8")) as Record<string, unknown>)
    .sort((a, b) => (a.attempt_no as number) - (b.attempt_no as number));
}

describe("the inspector's holdout tests (KT-164)", () => {
  it("fails the builder's attempt on an unmet criterion, feeds back the criterion and what was observed, and never shows it the test", async () => {
    const f = project("## Ready\n- [CERT-1] Build it\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n\n## Done\n");
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": HOLDOUT_TEST, "src/sneaky.ts": "export {};\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" }), writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying");
      if (unit.kind === "verifying") {
        assert.equal(unit.attempts, 2);
        assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });
      }

      // (1) Its own worktree on the base revision, handed the ticket and criteria only.
      assert.notEqual(inspector.worktrees[0], builder.worktrees[0]);
      assert.equal(existsSync(inspector.worktrees[0]!), false, "the inspector's worktree is gone once it finished");
      assert.match(inspector.prompts[0]!, /AC-1 \(must; write a test\): given a build, when it finishes, then extra\.txt says yes/);
      assert.match(inspector.prompts[0]!, /holdout\/AC-1\.test\.ts/);
      const finished = events(f.root).find((e) => e.type === "inspection.finished");
      const { duration_ms, ...payload } = finished!.payload as { duration_ms: number };
      assert.deepEqual(payload, { station: "inspector", agent: "codex", result: "written", tests: ["AC-1"], drafted_criteria: false, out_of_scope: ["src/sneaky.ts"], cost: { tokens_in: 0, tokens_out: 0, usd: 0 } }, "its cost too, with no source: the agent reported no dollars and the rate card prices none");
      assert.equal(typeof duration_ms, "number", "how long it took, for the unit's time per stage (KT-251)");
      const runDir = join(runtimeDir(f.root), "runs", unit.runId);
      assert.equal(readFileSync(join(runDir, "holdout", "CERT-1", "files", "holdout", "AC-1.test.sh"), "utf8"), HOLDOUT_TEST);
      assert.equal(existsSync(join(runDir, "holdout", "CERT-1", "files", "src")), false, "what it wrote outside its scope is discarded");

      // (2) The builder never sees the tests: not in its prompts, its worktree or its transcripts.
      for (const p of builder.prompts) assert.ok(!p.includes(MARKER) && !p.includes("grep -qx yes extra.txt"), p);
      for (const file of [...filesUnder(builder.worktrees[0]!), ...filesUnder(join(runDir, "attempts"))]) {
        assert.ok(!readFileSync(file, "utf8").includes(MARKER), `${file} holds a holdout test`);
      }
      assert.equal(existsSync(join(builder.worktrees[0]!, "holdout")), false);

      // (3) Each attempt's commit is checked; the failure goes back as the criterion and what was observed.
      assert.match(builder.prompts[1]!, /independent inspection found unmet/);
      assert.match(builder.prompts[1]!, /AC-1: given a build, when it finishes, then extra\.txt says yes\./);
      assert.match(builder.prompts[1]!, /extra\.txt says: cat: extra\.txt: No such file or directory/);
      const records = holdoutRecords(f.root);
      assert.deepEqual(records.map((r) => r.outcome), ["FAIL", "PASS"]);
      assert.equal(records[0]!.station, "inspector");
      assert.deepEqual((records[1]!.summary as { tests: unknown }).tests, { format: "none", status: "parsed", results: [{ name: "AC-1", outcome: "PASS" }] });
      assert.deepEqual(events(f.root).filter((e) => e.type === "gate.finished" && (e.payload as { gate_id: string }).gate_id === "holdout.acceptance").map((e) => (e.payload as { outcome: string }).outcome), ["FAIL", "PASS"]);
    } finally {
      f.cleanup();
    }
  });

  it("drafts criteria for a ticket that states none, approves them as drafted as intake does, and holds the unit to them (KT-395, ADR-097)", async () => {
    const f = project("## Ready\n- [CERT-1] Build it\n\n## Done\n");
    try {
      const drafted = JSON.stringify([{ ac_id: "AC-1", given: "a build", when: "it finishes", then: "extra.txt says yes", priority: "must" }]);
      const inspector = scripted([writeFiles({ "holdout/criteria.json": drafted, "holdout/AC-1.test.sh": HOLDOUT_TEST })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" }), writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const unit = dispatched[0]!;
      // Approved as drafted, as criteria drafted before a ticket is taken in are: the failure goes back to the builder and the second attempt meets it.
      assert.equal(unit.kind, "verifying");
      if (unit.kind === "verifying") assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });
      assert.equal(draftedCriteria(f.root, unit.runId, "CERT-1")?.approved_by, "terafactory");
      assert.match(builder.prompts[1]!, /extra\.txt says yes/, "the drafted criterion's failure goes back to the builder");
      assert.match(inspector.prompts[0]!, /Not yet in terafactory.s form\. Whatever the ticket says done means, in its own words above, becomes your holdout\/criteria\.json first/);
      assert.ok(!builder.prompts[0]!.includes("extra.txt says yes"), "the builder does not write, or get, criteria up front");
      const s = spec(join(runtimeDir(f.root), "runs", unit.runId), "CERT-1");
      assert.equal(s.status, "available");
      if (s.status === "available") assert.deepEqual(s.criteria, [{ ac_id: "AC-1", priority: "must", check: "holdout.acceptance", check_ref: "AC-1", status: "covered", drafted_by: "inspector" }]);
      assert.equal((events(f.root).find((e) => e.type === "inspection.finished")?.payload as { drafted_criteria: boolean }).drafted_criteria, true);
      // A person may still approve on the floor: it is already approved, by the factory.
      assert.match(approveDraftedCriteria(f.root, { id: "po", roles: ["product_owner"], provider: "local" }, "CERT-1").outcome, /^already approved by terafactory/);
    } finally {
      f.cleanup();
    }
  });

  it("sends the builder a failure of a criterion put into form from the ticket's own words, before anyone approves the form (ADR-095)", async () => {
    const f = project("## Ready\n- [CERT-1] Build it\n  Acceptance criteria\n  - extra.txt says yes\n\n## Done\n");
    try {
      const drafted = JSON.stringify([{ ac_id: "AC-1", given: "a build", when: "it finishes", then: "extra.txt says yes", priority: "must", covers: [1] }]);
      const inspector = scripted([writeFiles({ "holdout/criteria.json": drafted, "holdout/AC-1.test.sh": HOLDOUT_TEST })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" }), writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(builder.prompts.length, 2, "the ticket said it: its failure is the builder's to fix, approved form or not");
      assert.match(builder.prompts[1]!, /extra\.txt says yes/);
      assert.deepEqual(holdoutRecords(f.root).map((r) => r.outcome), ["FAIL", "PASS"]);
    } finally {
      f.cleanup();
    }
  });

  it("certifies a change on criteria the inspector drafted, approved as drafted as intake approves them (KT-417, ADR-097)", async () => {
    const f = project("## Ready\n- [CERT-1] Build it\n\n## Done\n");
    try {
      const drafted = JSON.stringify([{ ac_id: "AC-1", given: "a build", when: "it finishes", then: "extra.txt says yes", priority: "must" }]);
      const inspector = scripted([writeFiles({ "holdout/criteria.json": drafted, "holdout/AC-1.test.sh": HOLDOUT_TEST })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      const unit = (await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector })).dispatched[0]!;
      assert.equal(unit.kind === "verifying" && unit.certification.kind === "decided" && unit.certification.verdict, "CERTIFIED");
      assert.deepEqual(holdoutRecords(f.root).map((r) => [r.outcome, (r.summary as { criteria: { reason?: string }[] }).criteria.map((c) => c.reason ?? null)]), [["PASS", [null]]]);
      assert.equal(builder.prompts.length, 1);
    } finally {
      f.cleanup();
    }
  });

  it("is evidence, never the verdict: a failed inspection leaves the gate NOT_RUN, which only policy weighs", async () => {
    const none = new NoneHarnessClient();
    const broken: HarnessClient = { run: async () => { throw Object.assign(new Error("agent exited"), { failure_mode: "harness_unavailable" }); }, resume: (id, p) => none.resume(id, p), stop: (id) => none.stop(id), events: (id) => none.events(id) };
    const builder = () => scripted([writeFiles({ "built.txt": "ok\n" })]);
    const kanban = "## Ready\n- [CERT-1] Build it\n  AC-1: given a build, when it finishes, then built.txt says ok (check: command.test_unit).\n\n## Done\n";

    const optional = project(kanban);
    try {
      const { dispatched } = await runOnce({ repoRoot: optional.root, terafactoryRoot: REPO_ROOT, harness: builder(), inspectorHarness: broken });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying");
      if (unit.kind === "verifying") assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" }, "an optional holdout gate that did not run does not block");
      assert.deepEqual(holdoutRecords(optional.root).map((r) => [r.outcome, (r.summary as { reason: string }).reason]), [["NOT_RUN", "inspection_failed"]]);
      const finished = events(optional.root).find((e) => e.type === "inspection.finished")?.payload as { result: string; failure_mode: string };
      assert.deepEqual([finished.result, finished.failure_mode], ["failed", "harness_unavailable"]);
    } finally {
      optional.cleanup();
    }

    const required = project(kanban, "");
    try {
      const config = join(required.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, holdout.acceptance]\n  on_not_run: fail"));
      git(required.root, "commit", "-qam", "require holdout");
      const { dispatched } = await runOnce({ repoRoot: required.root, terafactoryRoot: REPO_ROOT, harness: builder(), inspectorHarness: broken });
      const unit = dispatched[0]!;
      // Policy that requires the holdout gate holds a unit whose inspection did not run: it halts not_certified.
      assert.equal(unit.kind === "halted" && unit.reason, "not_certified");
      // A recovery makes the inspection again: the failed one is never reused, and the builder is not sent back for it (testbed AW-106).
      writeFileSync(config, readFileSync(config, "utf8").replace("  on_not_run: fail", "  on_not_run: fail\n  freshness_ttl_s: 3600"));
      git(required.root, "commit", "-qam", "change policy");
      assert.equal(await recoverNow(required.root, "CERT-1", "change_policy", { id: "op", roles: ["admin", "engineering_lead"], provider: "local" }, { currentPolicyDigest: async () => "sha256:changed", currentTicket: async () => null, environmentHealthy: async () => true } satisfies ControlDeps), "policy_changed_reverified");
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx ok built.txt\n" })]);
      await runOnce({ repoRoot: required.root, terafactoryRoot: REPO_ROOT, harness: builder(), inspectorHarness: inspector });
      assert.deepEqual(events(required.root).filter((e) => e.type === "inspection.finished").map((e) => (e.payload as { result: string }).result), ["failed", "written"]);
    } finally {
      required.cleanup();
    }
  });

  // QA (acme-site): SHOPDEMO-4 stopped on a gate that should never have been required; the lead took it out of the required gates and Change policy said the policy was unchanged, as it read the factory's policy alone.
  it("is recovered by Change policy once the project's required gates are corrected, though the factory's own policy is the same", async () => {
    const none = new NoneHarnessClient();
    const broken: HarnessClient = { run: async () => { throw Object.assign(new Error("agent exited"), { failure_mode: "harness_unavailable" }); }, resume: (id, p) => none.resume(id, p), stop: (id) => none.stop(id), events: (id) => none.events(id) };
    const f = project("## Ready\n- [CERT-1] Build it\n  AC-1: given a build, when it finishes, then built.txt says ok (check: command.test_unit).\n\n## Done\n", "");
    try {
      const config = join(f.root, "agentic.config.yaml");
      const strict = readFileSync(config, "utf8").replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, holdout.acceptance]\n  on_not_run: fail");
      writeFileSync(config, strict);
      git(f.root, "commit", "-qam", "require holdout");
      const unit = (await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: broken })).dispatched[0]!;
      assert.equal(unit.kind === "halted" && unit.reason, "not_certified");
      const branch = git(f.root, "rev-parse", "--abbrev-ref", "HEAD");
      const deps: ControlDeps = {
        currentPolicyDigest: async () => policyDigestOf(await loadConfig(f.root, REPO_ROOT)),
        currentCertifyPolicyDigest: async () => (await resolveTrustedPolicy({ repoRoot: f.root, localBaseBranch: branch, terafactoryRoot: REPO_ROOT })).digest,
        currentTicket: async () => null,
        environmentHealthy: async () => true,
      };
      const op = { id: "op", roles: ["admin", "engineering_lead"], provider: "local" } as const;
      const factoryBefore = await deps.currentPolicyDigest();
      await assert.rejects(recoverNow(f.root, "CERT-1", "change_policy", op, deps), (e: unknown) => e instanceof ControlError && e.failure_mode === "recovery_no_relevant_change", "nothing changed yet");
      writeFileSync(config, strict.replace("required_gates: [command.test_unit, holdout.acceptance]", "required_gates: [command.test_unit]"));
      git(f.root, "commit", "-qam", "holdout no longer required");
      assert.equal(await deps.currentPolicyDigest(), factoryBefore, "the factory's own policy is the same");
      assert.equal(await recoverNow(f.root, "CERT-1", "change_policy", op, deps), "policy_changed_reverified");
      const again = (await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: broken })).dispatched[0]!;
      assert.equal(again.kind === "verifying" && again.certification.kind === "decided" && again.certification.verdict, "CERTIFIED", "re-verified under the corrected gates");
    } finally {
      f.cleanup();
    }
  });
});

describe("what the builder and inspector are shown (KT-164)", () => {
  it("observed output drops every line that quotes the test or names its file", () => {
    const source = ["assert.equal(total(cart), 42, 'totals the cart')", "import { total } from '../src/cart.ts'"];
    const output = [
      "not ok 1 - holdout/AC-1.test.ts",
      "  assert.equal(total(cart), 42, 'totals the cart')",
      "  expected: 42",
      "  actual: 40",
      "  at AC-1.test.ts:3:8",
    ].join("\n");
    assert.equal(observedOutput(output, source, "holdout/AC-1.test.ts"), "  expected: 42\n  actual: 40");
  });

  it("shows what was expected and what came back before a runner's stack frames and totals (KT-250)", () => {
    const output = ["not ok 1 - merges", "  error: |-", "    Expected values to be strictly deep-equal:", "    + actual - expected", "    + { title: 'old' }", "    - { title: 'new' }", "  stack: |-", "    Test.runInAsyncScope (node:async_hooks:206:9)", "# tests 1", "# fail 1"].join("\n");
    assert.equal(observedOutput(output, [], "holdout/AC-1.test.ts"), "  error: |-\n    Expected values to be strictly deep-equal:\n    + actual - expected\n    + { title: 'old' }\n    - { title: 'new' }");
    assert.equal(observedOutput("npm ERR! network unreachable\nexit 3", [], ""), "npm ERR! network unreachable\nexit 3", "with no file to hide, nothing is dropped for naming one");
  });

  it("leads with what raised and where in the project's code, never the test's own lines (KT-393)", () => {
    const output = ["    | Traceback (most recent call last):", "    |   File \"/w/api/main.py\", line 52, in lifespan", "    | TypeError: 'NoneType' object is not callable", "    |     teardown.throw(exception)", "    |     teardown.throw(exception)", "FAILED holdout/AC-1_test.py::test_list - ExceptionGroup: unhandled errors in a TaskGroup (1 sub-exception)", "  | ExceptionGroup: unhandled errors in a TaskGroup (1 sub-exception)"].join("\n");
    const shown = observedOutput(output, ["patch(\"asyncio.create_task\")"], "holdout/AC-1_test.py", testFailure(output, "/w"));
    assert.match(shown, /^It raised TypeError: 'NoneType' object is not callable\nIn the project's code: api\/main\.py:52 in lifespan\n\n/);
    assert.doesNotMatch(shown, /AC-1_test\.py|create_task/);
  });

  it("names a proof that errors the same way before and after the change as the inspector's to revise, and leaves an assertion to the builder (KT-394)", () => {
    const inspection = { kind: "written" as const, filesDir: "/x", tests: { "AC-1": "holdout/AC-1_test.py", "AC-2": "holdout/AC-2_test.py" }, criteria: [], drafted: false };
    const error = testFailure("E   TypeError: 'NoneType' object is not callable\nFAILED x::y - TypeError: 'NoneType' object is not callable")!;
    const assertion = testFailure("E   assert 3 == 4\nFAILED x::z - assert 3 == 4")!;
    const runs = [
      { ac_id: "AC-1", gate: "holdout.acceptance" as const, outcome: "FAIL" as const, failure: error, base_failure: error },
      { ac_id: "AC-2", gate: "holdout.acceptance" as const, outcome: "FAIL" as const, failure: assertion, base_failure: assertion },
    ];
    assert.equal(erroringProofs(inspection as never, runs as never), "- holdout/AC-1_test.py (AC-1) fails the same way before and after the change, before it checks anything: It raised TypeError: 'NoneType' object is not callable");
    assert.equal(erroringProofs(inspection as never, [{ ...runs[0]!, base_failure: assertion }] as never), "", "an error only after the change is the builder's");
  });

  it("names an error raised in the proof's own code for the inspector to look at first, and leaves one raised in the project's code to the builder (boutique #20)", () => {
    const inspection = { kind: "written" as const, filesDir: "/x", tests: { "AC-4": "src/currencyservice/holdout/AC-4.test.js" }, criteria: [], drafted: false };
    const own = { kind: "error" as const, type: "TypeError", message: "out.codes is not iterable", frames: ["src/currencyservice/holdout/AC-4.test.js:31 in TestContext.<anonymous>"] };
    const project = { ...own, message: "Cannot read properties of undefined (reading 'sort')", frames: ["src/currencyservice/holdout/AC-4.test.js:20 in TestContext.<anonymous>", "src/currencyservice/server.js:131 in getSortedCurrencyCodes"] };
    assert.ok(raisedInProof(own, "src/currencyservice/holdout/AC-4.test.js") && !raisedInProof(project, "src/currencyservice/holdout/AC-4.test.js"));
    const text = erroringProofs(inspection as never, [{ ac_id: "AC-4", gate: "holdout.acceptance", outcome: "FAIL", failure: own, base_failure: { ...own, type: "AssertionError", kind: "assertion" } }] as never);
    assert.match(text, /^- src\/currencyservice\/holdout\/AC-4\.test\.js \(AC-4\) raised an error in its own code, not in an assertion: .*out\.codes is not iterable.*If the change's answer caused it, the proof is right: keep it/);
    assert.equal(erroringProofs(inspection as never, [{ ac_id: "AC-4", gate: "holdout.acceptance", outcome: "FAIL", failure: project }] as never), "", "an error in the project's code is the change's");
  });

  it("the inspector's prompt carries the ticket and criteria and nothing else of the unit", () => {
    const issue = { id: "1", identifier: "CERT-1", title: "Build it", description: "Make it build.", state: "Ready", labels: [], priority: null, blocked_by: [], branch_name: null, url: null, created_at: null, updated_at: null };
    const skill = { name: "t", description: "t", body: "{{ unit_id }}|{{ title }}|{{ ticket }}|{{ criteria }}|{{ first_ac_id }}|{{ unknown }}", references: [{ file: "ref.md", text: "for {{ unit_id }}" }], digest: "sha256:abc" };
    const text = renderInstructions(skill, issue as never, [{ ac_id: "AC-9", given: "g", when: "w", then: "t", priority: "should", check: "NOT_ASSESSED" }]);
    assert.equal(text, "<!-- standard work: skill t sha256:abc -->\n\nCERT-1|Build it|Build it\n\nMake it build.|- AC-9 (should; write a test): given g, when w, then t|AC-9|{{ unknown }}\n\n## Reference: ref\n\nfor CERT-1\n", "the skill's name and digest, its body and each reference, filled in");
    assert.ok(statSync(resolve(REPO_ROOT, "factory/skills/acceptance-tests/SKILL.md")).isFile());
  });
});

import { readsAsKeep } from "../../cli/src/loop/keep-criteria.ts";

describe("which criteria read as a keep", () => {
  const c = (then: string) => ({ given: "the export", when: "it runs", then });
  it("no-regression words are a hint; a change is not", () => {
    for (const then of ["the output stays the same", "the output is unchanged", "it still works as before", "existing callers continue to work", "there is no regression", "it does not break the install", "it keeps working"]) assert.equal(readsAsKeep(c(then)), true, then);
    for (const then of ["the output includes a new total", "built.txt says ok", "an error names the field", "the new flag is accepted"]) assert.equal(readsAsKeep(c(then)), false, then);
  });
});
