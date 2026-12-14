// (ADR-092, W2, W3): attempts run only the tests covering their
// change; the whole suite runs once on the revision certified, in the local
// merge queue, or on the last attempt where there is none. A narrow pass
// never certifies, and the evidence and the certificate say which run was
// which. Real git, the none adapters, a scripted agent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
const CHECK = "test ! -e built.txt || grep -qx ok built.txt";

function agent(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

/** The certifiable fixture with its one check narrowable, and auto-merge (through the local merge queue) on or off. */
function project(autoMerge: boolean) {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] First\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = readFileSync(join(f.root, "agentic.config.yaml"), "utf8")
    .replace(`    test_unit: "${CHECK}"`, `    test_unit:\n      run: "${CHECK}"\n      narrow: "echo related {files}; ${CHECK}"`)
    .replace("  max_attempts: 2", `  max_attempts: 2${autoMerge ? "\n  auto_merge: true" : ""}`);
  writeFileSync(join(f.root, "agentic.config.yaml"), config);
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

function events(root: string, type: string): Record<string, unknown>[] {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>));
}

/** The unit's runs of the narrowable check, oldest first: their scope, outcome, command and the commit they ran on. */
function testRuns(root: string) {
  return new EvidenceStore({ repoRoot: root }).listForUnit("CERT-1").filter((r) => r.gate_id === "command.test_unit").map((r) => ({ scope: r.scope, outcome: r.outcome, command: r.producer.command, commit: r.subject.commit }));
}

function certificate(root: string): Certificate {
  const dir = join(root, ".terafactory", "certificates");
  assert.ok(existsSync(dir), "a certificate was written");
  const file = readdirSync(dir, { recursive: true }).map(String).find((f) => f.endsWith(".json") && !f.endsWith(".intoto.json"));
  return JSON.parse(readFileSync(join(dir, file!), "utf8")) as Certificate;
}

describe("narrow checks while attempting, the whole suite once before certification (KT-468)", () => {
  it("with the local merge queue: the attempt runs only what covers its change, the queue runs the whole check on the merged revision and certifies on it", async () => {
    const f = project(true);
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      assert.deepEqual(dispatched.map((d) => [d.identifier, d.kind, d.kind === "verifying" ? d.certification : null]), [["CERT-1", "verifying", { kind: "decided", verdict: "CERTIFIED" }]]);
      const runs = testRuns(f.root);
      assert.deepEqual(runs.map((r) => [r.scope, r.outcome]), [["narrow", "PASS"], ["full", "PASS"]], "narrow once while attempting, whole once in the queue");
      assert.equal(runs[0]!.command, `echo related 'built.txt'; ${CHECK}`, "the narrow run named the files the attempt changed");
      assert.equal(runs[1]!.command, CHECK);
      const merged = events(f.root, "merge.merged");
      assert.equal(runs[1]!.commit, merged[0]!["commit"], "the whole run is on the revision merged");
      assert.ok(events(f.root, "gate.invalidated").some((e) => e["gate_id"] === "command.test_unit" && ["narrow_run", "base_changed"].includes(String(e["reason"]))));
      const cert = certificate(f.root);
      assert.equal(cert.verdict, "CERTIFIED");
      assert.deepEqual(cert.checks.required.map((c) => [c.gate_id, c.outcome, c.scope]), [["command.test_unit", "PASS", "full"]], "the certificate rests on the whole run, and says so");
    } finally {
      f.cleanup();
    }
  });

  it("without a merge queue: the attempt about to pass runs its narrowed check whole, and the unit is certified on that run", async () => {
    const f = project(false);
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      assert.deepEqual(dispatched[0]!.kind === "verifying" ? dispatched[0]!.certification : dispatched[0], { kind: "decided", verdict: "CERTIFIED" });
      const runs = testRuns(f.root);
      assert.deepEqual(runs.map((r) => [r.scope, r.outcome]), [["narrow", "PASS"], ["full", "PASS"]], "narrow first, then whole, once");
      assert.equal(runs[0]!.commit, runs[1]!.commit, "both on the attempt's own commit");
      assert.deepEqual(events(f.root, "merge.merged"), []);
      const cert = certificate(f.root);
      assert.equal(cert.subject.commit, runs[1]!.commit);
      assert.deepEqual(cert.checks.required.map((c) => [c.gate_id, c.scope]), [["command.test_unit", "full"]]);
    } finally {
      f.cleanup();
    }
  });

  it("sends a narrow failure back to the agent without running the whole suite, and runs it whole once the attempt passes", async () => {
    const f = project(false);
    try {
      const none = new NoneHarnessClient();
      const prompts: string[] = [];
      let worktree = "";
      // The first attempt breaks the file the check reads; the second, given the failure, fixes it.
      const fixing: HarnessClient = {
        run: async (u, w, p, d) => { worktree = w; writeFileSync(join(w, "built.txt"), "broken\n"); return none.run(u, w, p, d); },
        resume: async (i, p) => { prompts.push(readFileSync(p, "utf8")); writeFileSync(join(worktree, "built.txt"), "ok\n"); return none.resume(i, p); },
        stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: fixing });
      assert.deepEqual(dispatched[0]!.kind === "verifying" ? dispatched[0]!.certification : dispatched[0], { kind: "decided", verdict: "CERTIFIED" });
      assert.deepEqual(testRuns(f.root).map((r) => [r.scope, r.outcome]), [["narrow", "FAIL"], ["narrow", "PASS"], ["full", "PASS"]], "the failing attempt ran only the narrow check");
      assert.match(prompts[0] ?? "", /command\.test_unit failed \(`echo related 'built\.txt'/, "the failure the agent reads is the narrow run's");
    } finally {
      f.cleanup();
    }
  });
});
