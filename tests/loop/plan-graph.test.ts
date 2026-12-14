// W4-PLAN-004, FR-PLAN-03. The same plan and repository state
// always produce the same graph: topological order, digest and — fed to
// the real scheduler — frontier and admissions, whatever order the plan
// lists its children, files and dependencies in.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

import { buildPlanGraph, expandPredictedFiles, globToRegExp, RepoFilesError, toSchedulableUnits, trackedFiles } from "../../cli/src/loop/plan-graph.ts";
import { computeSchedule } from "../../cli/src/loop/scheduler.ts";
import type { UnitPlan } from "../../cli/src/types/generated/unit-plan.ts";

type Child = UnitPlan["children"][number];

function child(ref: string, files: string[], dependsOn: string[] = [], level: "low" | "medium" | "high" = "low"): Child {
  return {
    ref,
    title: ref,
    acceptance_criteria: [{ ac_id: `${ref}-1`, given: "g", when: "w", then: "t", priority: "must", check: "test.unit", check_ref: ref }],
    predicted_files: files as [string, ...string[]],
    ...(dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
    risk: { level },
  };
}

function planOf(children: Child[]): UnitPlan {
  return { schema_version: 1, parent: "DEMO-1", children: children as [Child, Child, ...Child[]] };
}

const REPO_FILES = ["src/auth/login.ts", "src/auth/session.ts", "src/billing/invoice.ts", "src/billing/tax/rates.ts", "docs/readme.md"].sort();

function children(): Child[] {
  return [
    child("auth", ["src/auth/*.ts"]),
    child("session-ui", ["src/ui/session.tsx", "src/auth/session.ts"], ["auth"], "medium"),
    child("billing", ["src/billing/**"]),
    child("tax", ["src/billing/tax/rates.ts"], [], "high"),
    child("docs", ["docs/readme.md"]),
  ];
}

function shuffled(): Child[] {
  return [...children()].reverse().map((c) => ({ ...c, predicted_files: [...c.predicted_files].reverse() as [string, ...string[]], ...(c.depends_on ? { depends_on: [...c.depends_on].reverse() } : {}) }));
}

function schedule(plan: UnitPlan) {
  const graph = buildPlanGraph(plan, REPO_FILES);
  return computeSchedule({ units: toSchedulableUnits(graph, "codex"), wipCounts: { perStation: {}, perHarness: {} }, wipLimits: {}, maxConcurrent: 2 });
}

describe("buildPlanGraph — deterministic for the same plan and repository state (FR-PLAN-03)", () => {
  it("building twice, in any input order, yields the identical graph, topological order and digest", () => {
    const a = buildPlanGraph(planOf(children()), REPO_FILES);
    const b = buildPlanGraph(planOf(children()), REPO_FILES);
    const c = buildPlanGraph(planOf(shuffled()), [...REPO_FILES].reverse());
    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
    assert.match(a.digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(a.cyclesDetected, false);
  });

  it("the scheduler's frontier and admissions over the graph are identical too", () => {
    assert.deepEqual(schedule(planOf(shuffled())), schedule(planOf(children())));
  });

  it("expands globs against the repository into conflict edges, and a depends_on pair gets no redundant conflict edge", () => {
    const g = buildPlanGraph(planOf(children()), REPO_FILES);
    assert.deepEqual(g.nodes.find((n) => n.id === "auth")!.files, ["src/auth/login.ts", "src/auth/session.ts"]);
    assert.deepEqual(g.nodes.find((n) => n.id === "billing")!.files, ["src/billing/invoice.ts", "src/billing/tax/rates.ts"]);
    assert.deepEqual(
      g.edges.map((e) => [e.type, e.from, e.to, e.files ?? []]),
      [
        ["depends_on", "session-ui", "auth", []],
        ["file_touch_conflict", "billing", "tax", ["src/billing/tax/rates.ts"]],
      ],
    );
    assert.ok(g.topologicalOrder.indexOf("auth") < g.topologicalOrder.indexOf("session-ui"));
    assert.ok(g.topologicalOrder.indexOf("billing") < g.topologicalOrder.indexOf("tax"));
  });

  it("is a function of repository state: a new tracked file under a glob changes the graph", () => {
    const before = buildPlanGraph(planOf(children()), REPO_FILES);
    const after = buildPlanGraph(planOf([...children(), child("ui", ["src/ui/*.tsx"])]), [...REPO_FILES, "src/ui/session.tsx"]);
    assert.notEqual(after.digest, before.digest);
    assert.ok(after.edges.some((e) => e.type === "file_touch_conflict" && e.from === "session-ui" && e.to === "ui"));
  });

  it("reports a dependency cycle deterministically", () => {
    const cyclic = [child("a", ["x.ts"], ["b"]), child("b", ["y.ts"], ["a"]), child("c", ["z.ts"])];
    const one = buildPlanGraph(planOf(cyclic), []);
    const two = buildPlanGraph(planOf([...cyclic].reverse()), []);
    assert.equal(one.cyclesDetected, true);
    assert.deepEqual(one.remaining, ["a", "b"]);
    assert.deepEqual(two, one);
  });
});

describe("predicted-file expansion", () => {
  it("globs: ** spans directories, * and ? stay in one segment", () => {
    assert.ok(globToRegExp("src/**/*.ts").test("src/a/b/c.ts"));
    assert.ok(globToRegExp("src/**/*.ts").test("src/c.ts"));
    assert.ok(!globToRegExp("src/*.ts").test("src/a/c.ts"));
    assert.ok(globToRegExp("src/?.ts").test("src/a.ts"));
    assert.ok(!globToRegExp("src/?.ts").test("src/ab.ts"));
    assert.ok(!globToRegExp("src/a.ts").test("src/aXts"), "dots are literal");
  });

  it("keeps literal paths (new files) and globs that match nothing, drops ./ and duplicates, sorts", () => {
    assert.deepEqual(expandPredictedFiles(["./src/new.ts", "src/auth/*.ts", "src/none/*.ts", "src/auth/login.ts"], REPO_FILES), ["src/auth/login.ts", "src/auth/session.ts", "src/new.ts", "src/none/*.ts"]);
  });

  it("reads the tracked files at a revision from a real repository, sorted", () => {
    const repo = mkdtempSync(join(tmpdir(), "tera-graph-"));
    try {
      const git = (...a: string[]) => assert.equal(spawnSync("git", a, { cwd: repo }).status, 0);
      git("init", "-q", "-b", "main");
      git("config", "user.email", "ci@test");
      git("config", "user.name", "CI");
      for (const f of ["src/b.ts", "src/a.ts", "README.md"]) {
        mkdirSync(dirname(join(repo, f)), { recursive: true });
        writeFileSync(join(repo, f), "x\n");
      }
      git("add", ".");
      git("commit", "-q", "-m", "c0");
      writeFileSync(join(repo, "untracked.ts"), "x\n");
      assert.deepEqual(trackedFiles(repo), ["README.md", "src/a.ts", "src/b.ts"]);
      assert.throws(() => trackedFiles(repo, "no-such-rev"), RepoFilesError);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
