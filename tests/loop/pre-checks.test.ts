// (W2, W3, design.md §9.2): a CI job the policy requires, whose local
// form setup wrote to project.commands under the job's name, runs on every
// attempt before anything is pushed. Its failure goes back to the agent at
// once, so CI never fails first on what the attempt could have seen (a lint
// error, on QA's ACQA-124); CI's own run still certifies, so the local run is
// recorded as not required. Real git, the none adapters, a scripted agent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { preCheckIds } from "../../cli/src/evidence/command-gate.ts";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { MACHINE_CAUSE } from "../../cli/src/memory/consolidator.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
// The CI job's local form: green on main (no built.txt), red on a change that writes anything but "ok".
const LINT = "test ! -e built.txt || grep -qx ok built.txt";

/** The certifiable fixture whose policy also requires the CI job `lint`, with its local form under the same name. */
function project() {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] First\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8")
    .replace(/test_unit: ".*"/, `test_unit: "true"\n    lint: "${LINT}"`)
    .replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, lint]");
  writeFileSync(join(f.root, "agentic.config.yaml"), config);
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

function events(root: string, type: string): Record<string, unknown>[] {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>));
}

/** An agent whose one attempt leaves a change every check passes. */
function passing(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

const policy = (commands: Record<string, unknown>, required: string[]) => ({ config: { project: { commands }, certify: { required_gates: required } } }) as unknown as TrustedPolicy;

describe("CI's jobs run as pre-checks on every attempt, before anything is pushed (KT-484)", () => {
  it("names as pre-checks the required CI jobs that have a local form, and no others", () => {
    assert.deepEqual(preCheckIds(policy({ lint: "make lint", "python-checks": "make test", docs: "make docs" }, ["lint", "python-checks", "build", "test.integrity"])), ["command.lint", "command.python-checks"], "a job with no local form (build) and a gate that is no job are left out; a check no gate requires is not a pre-check");
    assert.deepEqual(preCheckIds(policy({ lint: "make lint" }, ["command.lint", "lint"])), [], "a local check already required as command.<name> runs as that, once");
    assert.deepEqual(preCheckIds(policy({}, ["lint"])), []);
  });

  it("sends a pre-check's failure back to the agent before the change is pushed, and records it as not required", async () => {
    const f = project();
    try {
      const none = new NoneHarnessClient();
      const prompts: string[] = [];
      let worktree = "";
      // The first attempt leaves what the job fails on; the second, told of it, fixes it.
      const fixing: HarnessClient = {
        run: async (u, w, p, d) => { worktree = w; writeFileSync(join(w, "built.txt"), "UP017 Use datetime.UTC\n"); return none.run(u, w, p, d); },
        resume: async (i, p) => { prompts.push(readFileSync(p, "utf8")); writeFileSync(join(worktree, "built.txt"), "ok\n"); return none.resume(i, p); },
        stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: fixing });
      const runs = new EvidenceStore({ repoRoot: f.root }).listForUnit("CERT-1").filter((r) => r.gate_id === "command.lint");
      assert.deepEqual(runs.map((r) => [r.outcome, r.required, r.producer.command]), [["FAIL", false, LINT], ["PASS", false, LINT]], "the job's local form ran on both attempts, never as a required gate");
      assert.match(prompts[0] ?? "", /command\.lint failed/, "the agent read the job's failure on its next attempt");
      const feedback = events(f.root, "attempt.feedback");
      assert.deepEqual(feedback.map((e) => [e["reason"], e["failed"]]), [["gates_failed", ["command.lint"]]], "the failure came back from the attempt's own checks, not from CI");
      assert.ok(!events(f.root, "gate.finished").some((e) => e["gate_id"] === "lint"), "CI's job is not run here under its own name: CI's run of it is the one that certifies");
    } finally {
      f.cleanup();
    }
  });

  it("halts nothing when a pre-check cannot run where the attempt runs: CI's run of the job still decides (KT-488)", async () => {
    const f = project();
    try {
      // The job's database is not there: nothing listens on port 1, and no image is declared to start one.
      const config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8")
        .replace(`lint: "${LINT}"`, `lint:\n      run: "${LINT}"\n      needs: [{ name: db, host: 127.0.0.1, port: 1 }]`);
      writeFileSync(join(f.root, "agentic.config.yaml"), config);
      git(f.root, "commit", "-q", "-am", "the job needs a database");
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: passing() });
      const runs = new EvidenceStore({ repoRoot: f.root }).listForUnit("CERT-1").filter((r) => r.gate_id === "command.lint");
      assert.deepEqual(runs.map((r) => [r.outcome, r.required, r.summary?.["reason"]]), [["INCONCLUSIVE", false, "environment_unavailable"]], "the pre-check was tried and could not run");
      // The fixture has no CI, so the job's own run never comes: certification, not the pre-check, is what stops the unit.
      assert.deepEqual(events(f.root, "unit.halted").map((e) => e["halt_code"]), ["not_certified"], "an advisory check's missing database is no reason to stop the ticket");
    } finally {
      f.cleanup();
    }
  });

  it("goes on to certification, fail closed with the check INCONCLUSIVE, when a required check's tool is not installed in the sandbox (ADR-095)", async () => {
    const f = project();
    try {
      const config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8").replace(/test_unit: "true"/, `test_unit: "tera-no-such-tool --version"`);
      writeFileSync(join(f.root, "agentic.config.yaml"), config);
      git(f.root, "commit", "-q", "-am", "the unit tests need a tool nobody installed");
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: passing() });
      const runs = new EvidenceStore({ repoRoot: f.root }).listForUnit("CERT-1").filter((r) => r.gate_id === "command.test_unit");
      assert.deepEqual(runs.map((r) => [r.outcome, r.required, r.summary?.["missing_tools"]]), [["INCONCLUSIVE", true, ["tera-no-such-tool"]]]);
      assert.deepEqual(events(f.root, "unit.halted").map((e) => e["halt_code"]), ["not_certified"], "the unit reaches certification instead of stopping for the environment");
    } finally {
      f.cleanup();
    }
  });

  it("says a change held only because its check could not run is the sandbox's, offering Check again first, and never a real failure (KT-724)", async () => {
    const halt = async (testUnit: string): Promise<Record<string, unknown> & { memory: string }> => {
      const f = project();
      try {
        const config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8").replace(/test_unit: "true"/, `test_unit: "${testUnit}"`).replace("required_gates: [command.test_unit, lint]", "required_gates: [command.test_unit]");
        writeFileSync(join(f.root, "agentic.config.yaml"), config);
        git(f.root, "commit", "-q", "-am", "the unit tests");
        await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: passing() });
        return { ...events(f.root, "unit.halted").at(-1)!, memory: readFileSync(join(f.root, "AGENTS.memory.md"), "utf8") };
      } finally {
        f.cleanup();
      }
    };
    const unrun = await halt("tera-no-such-tool --version");
    assert.equal(unrun["halt_code"], "not_certified");
    assert.equal(unrun["checks_unrun"], true);
    assert.equal((unrun["recovery_actions"] as string[])[0], "repair_environment", "checking again comes before correcting the ticket");
    const failed = await halt("exit 1");
    assert.equal(failed["checks_unrun"], undefined, "a check that ran and failed is the change's");
    assert.notEqual((failed["recovery_actions"] as string[] | undefined)?.[0], "repair_environment");
    assert.ok(unrun.memory.includes(MACHINE_CAUSE), "its learning says the machine stopped it, so it is never taught (KT-727)");
    assert.ok(!failed.memory.includes(MACHINE_CAUSE));
  });

  it("still halts on a required check whose database does not answer (KT-199, KT-488 AC2)", async () => {
    const f = project();
    try {
      const config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8")
        .replace(/test_unit: "true"/, `test_unit:\n      run: "true"\n      needs: [{ name: db, host: 127.0.0.1, port: 1 }]`);
      writeFileSync(join(f.root, "agentic.config.yaml"), config);
      git(f.root, "commit", "-q", "-am", "the unit tests need a database");
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: passing() });
      assert.deepEqual(events(f.root, "unit.halted").map((e) => [e["halt_code"], e["gate"]]), [["environment_unavailable", "command.test_unit"]]);
    } finally {
      f.cleanup();
    }
  });
});
