// end to end: a ticket's acceptance criteria reach the certifier,
// and each one is proven only by the test it names in the run's JUnit
// report. A green suite without the named test is not certified; the agent
// is told which test is missing and can fix it on the next attempt; a
// ticket with no criteria is held when policy says so. Real git, the none
// adapters, a scripted agent writing the report its "tests" produce.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { qaView } from "../../cli/src/floor/persona.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
const junit = (...names: string[]) => `<testsuites><testsuite name="sum">${names.map((n) => `<testcase name="${n}"/>`).join("")}</testsuite></testsuites>`;

/** Writes the tests each attempt "ran"; `names(unit, attempt)` decides which. Records every prompt it was given, retries included. */
function agent(names: (unit: string, attempt: number) => string[]): HarnessClient & { prompts: Map<string, string[]> } {
  const none = new NoneHarnessClient();
  const prompts = new Map<string, string[]>();
  const worktrees = new Map<string, { unit: string; worktree: string }>();
  const attempt = (unit: string, worktree: string, promptPath: string): void => {
    const seen = [...(prompts.get(unit) ?? []), readFileSync(promptPath, "utf8")];
    prompts.set(unit, seen);
    writeFileSync(join(worktree, "tests.xml"), junit(...names(unit, seen.length)));
  };
  return {
    prompts,
    run: async (u, w, p, d) => {
      attempt(u, w, p);
      const result = await none.run(u, w, p, d);
      worktrees.set(result.session_id ?? u, { unit: u, worktree: w });
      return result;
    },
    resume: async (i, p) => {
      const at = worktrees.get(i)!;
      attempt(at.unit, at.worktree, p);
      return none.resume(i, p);
    },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

function project(kanban: string, criteriaMissing: "fail" | "allow" = "allow") {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), kanban);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\ntest-results.xml\n");
  const config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8")
    .replace('    test_unit: "test ! -e built.txt || grep -qx ok built.txt"', '    test_unit: "cp tests.xml test-results.xml"\n    test_output_format: junit-xml\n    test_output_path: test-results.xml')
    .replace("  required_gates: [command.test_unit]", `  required_gates: [command.test_unit]\n  criteria_missing: ${criteriaMissing}`);
  writeFileSync(join(f.root, "agentic.config.yaml"), config);
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

function certificates(root: string): Record<string, unknown>[] {
  const dir = join(root, ".terafactory", "certificates");
  if (!existsSync(dir)) return [];
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith(".json") && !n.endsWith(".intoto.json") ? [join(d, n)] : []));
  return walk(dir).map((p) => JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>);
}

const AC = (id: string, test: string) => `  ${id}: given two numbers, when they are summed, then the total is right (check: command.test_unit::${test}).`;

describe("acceptance criteria proven by the tests they name (KT-158)", () => {
  it("certifies a unit whose named test passed, and records the test on the certificate and in the QA view", async () => {
    const f = project(`## Ready\n- [CERT-1] Sum\n${AC("CERT-1-AC1", "adds up")}\n\n## Done\n`);
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent(() => ["adds up", "handles zero"]) });
      assert.deepEqual(dispatched.map((d) => [d.identifier, d.kind === "verifying" ? d.certification : d.kind]), [["CERT-1", { kind: "decided", verdict: "CERTIFIED" }]]);
      const [cert] = certificates(f.root);
      assert.deepEqual(cert!["acceptance_criteria"], [{ ac_id: "CERT-1-AC1", check: "command.test_unit", check_ref: "adds up", basis: "test", outcome: "PASS" }]);
      const qa = qaView(f.root, projectFactoryState(loadFactoryEvents(f.root), { now: new Date() }), ["engineering_lead"], () => ({}), () => undefined);
      assert.deepEqual(qa.units[0]!.rows.map((r) => [r.ac_id, r.check, r.test, r.result]), [["CERT-1-AC1", "command.test_unit", "adds up", "PASS"]]);
      assert.equal(qa.units[0]!.sign_off, "passed");
    } finally {
      f.cleanup();
    }
  });

  it("tells the agent which named test is missing from a green suite, and certifies once it is there", async () => {
    const f = project(`## Ready\n- [CERT-2] Sum\n${AC("CERT-2-AC1", "adds up")}\n\n## Done\n`);
    try {
      const a = agent((_u, attempt) => (attempt === 1 ? ["adds numbers"] : ["adds up"]));
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.deepEqual(dispatched.map((d) => (d.kind === "verifying" ? d.certification : d.kind)), [{ kind: "decided", verdict: "CERTIFIED" }]);
      const prompts = a.prompts.get([...a.prompts.keys()][0]!)!;
      assert.equal(prompts.length, 2, "the first attempt's green suite did not prove the criterion");
      assert.match(prompts[1]!, /CERT-2-AC1: no test named "adds up" ran in command\.test_unit/);
    } finally {
      f.cleanup();
    }
  });

  it("never certifies a unit whose named test stays missing, and the QA view says Test not found", async () => {
    const f = project(`## Ready\n- [CERT-3] Sum\n${AC("CERT-3-AC1", "adds up")}\n\n## Done\n`);
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent(() => ["something else"]) });
      assert.equal(dispatched[0]!.kind, "halted");
      assert.equal(certificates(f.root).filter((c) => c["verdict"] === "CERTIFIED").length, 0);
      const qa = qaView(f.root, projectFactoryState(loadFactoryEvents(f.root), { now: new Date() }), ["engineering_lead"], () => ({}), () => undefined);
      assert.deepEqual(qa.units[0]!.rows.map((r) => [r.test, r.result, r.detail]), [["adds up", "FAIL", "test_not_found"]]);
      assert.equal(qa.units[0]!.sign_off, "failed");
    } finally {
      f.cleanup();
    }
  });

  it("holds a ticket with no criteria when policy says criteria_missing: fail, and certifies it on gates when allow", async () => {
    const held = project("## Ready\n- [CERT-4] Sum\n\n## Done\n", "fail");
    const allowed = project("## Ready\n- [CERT-5] Sum\n\n## Done\n", "allow");
    try {
      const h = await runOnce({ repoRoot: held.root, terafactoryRoot: REPO_ROOT, harness: agent(() => ["adds up"]) });
      // Held means halted not_certified with the verdict named, so the ticket has a recovery.
      assert.deepEqual(h.dispatched.map((d) => (d.kind === "halted" ? [d.reason, /came back NOT_CERTIFIED/.test(d.detail)] : d.kind)), [["not_certified", true]]);
      const a = await runOnce({ repoRoot: allowed.root, terafactoryRoot: REPO_ROOT, harness: agent(() => ["adds up"]) });
      assert.deepEqual(a.dispatched.map((d) => (d.kind === "verifying" ? d.certification : d.kind)), [{ kind: "decided", verdict: "CERTIFIED" }]);
    } finally {
      held.cleanup();
      allowed.cleanup();
    }
  });
});
