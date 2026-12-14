// found on a real ticket: a required CI check whose workflow runs only
// for some paths never reported on a change that touched none, and the unit
// halted checks_unavailable with the change already passing. Such a check is
// not applicable to a change that does not start it; an unknown change
// starts everything, so nothing is excused on a guess.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { evaluate, type EvaluationPolicy } from "../../cli/src/certify/certifier.ts";
import { notTriggered, pathFilteredGates, pathPatternMatches, triggers } from "../../cli/src/evidence/ci-path-filter.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { detectChecks } from "../../cli/src/services/detect-checks.ts";
import { BASE, COMMIT, POLICY_DIGEST, TREE, draft, tempRepo } from "./helpers.ts";

const TYPES_WORKFLOW = `name: Generated types freshness (PR)
on:
  pull_request:
    branches: [dev, qa]
    paths:
      - "frontend/src/integrations/supabase/types.ts"
      - "scripts/check-types-drift.sh"
jobs:
  check:
    name: Committed types match the live target tier
    runs-on: ubuntu-latest
    steps:
      - run: echo checking
`;
const PLAIN_WORKFLOW = `name: CI
on:
  pull_request:
jobs:
  unit:
    name: Unit tests
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`;

const project = (files: Record<string, string>): { root: string; done: () => void } => {
  const root = mkdtempSync(join(tmpdir(), "path-filter-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, ".github", "workflows", name), text);
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
};

describe("a workflow path pattern, as GitHub reads one", () => {
  it("matches * within a folder and ** across them", () => {
    assert.equal(pathPatternMatches("src/*.ts", "src/a.ts"), true);
    assert.equal(pathPatternMatches("src/*.ts", "src/deep/a.ts"), false);
    assert.equal(pathPatternMatches("src/**", "src/deep/a.ts"), true);
    assert.equal(pathPatternMatches("**/types.ts", "types.ts"), true);
    assert.equal(pathPatternMatches("**/types.ts", "a/b/types.ts"), true);
    assert.equal(pathPatternMatches("a?.ts", "ab.ts"), true);
    assert.equal(pathPatternMatches("docs/*.md", "docs/a.mdx"), false);
  });
  it("takes a file back out with a ! pattern, in order", () => {
    const filter = { paths: ["src/**", "!src/gen/**"], ignore: [] };
    assert.equal(triggers(filter, ["src/a.ts"]), true);
    assert.equal(triggers(filter, ["src/gen/a.ts"]), false);
  });
  it("paths-ignore starts the workflow unless every file is ignored", () => {
    const filter = { paths: [], ignore: ["docs/**", "*.md"] };
    assert.equal(triggers(filter, ["docs/a.md", "README.md"]), false);
    assert.equal(triggers(filter, ["docs/a.md", "src/a.ts"]), true);
  });
});

describe("a required check the change does not start is not applicable (KT-471)", () => {
  it("names the path-filtered gate when the change touches none of its paths", () => {
    const p = project({ "types-drift-pr.yml": TYPES_WORKFLOW, "ci.yml": PLAIN_WORKFLOW });
    try {
      assert.deepEqual(pathFilteredGates(p.root).map((g) => g.gate), ["Committed types match the live target tier"]);
      const required = ["Committed types match the live target tier", "Unit tests"];
      assert.deepEqual(notTriggered(p.root, required, ["frontend/src/pages/ReadinessDashboard.tsx"]), ["Committed types match the live target tier"]);
      assert.deepEqual(notTriggered(p.root, required, ["frontend/src/integrations/supabase/types.ts"]), []);
    } finally {
      p.done();
    }
  });
  it("excuses nothing when the changed files are not known, or the gate is not required", () => {
    const p = project({ "types-drift-pr.yml": TYPES_WORKFLOW });
    try {
      assert.deepEqual(notTriggered(p.root, ["Committed types match the live target tier"], undefined), []);
      assert.deepEqual(notTriggered(p.root, ["Unit tests"], ["a.ts"]), []);
    } finally {
      p.done();
    }
  });
  it("names the gate of a workflow whose trigger leaves out the pull request's base branch", () => {
    const p = project({ "release.yml": "on:\n  pull_request:\n    branches: [release/**]\njobs:\n  release-check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n" });
    try {
      assert.deepEqual(notTriggered(p.root, ["release-check"], ["a.ts"], "dev"), ["release-check"]);
      assert.deepEqual(notTriggered(p.root, ["release-check"], ["a.ts"], "release/1.2"), []);
      assert.deepEqual(notTriggered(p.root, ["release-check"], ["a.ts"], undefined), [], "a base not given excuses nothing");
    } finally {
      p.done();
    }
  });
  it("is proposed as a required gate at setup when its workflow only skips some paths (paths-ignore), since most changes start it", () => {
    const ignoring = PLAIN_WORKFLOW.replace("  pull_request:\n", "  pull_request:\n    paths-ignore:\n      - \"docs/**\"\n");
    const p = project({ "types-drift-pr.yml": TYPES_WORKFLOW, "ci.yml": ignoring });
    try {
      assert.deepEqual(detectChecks(p.root).ci_jobs.map((j) => j.gate), ["Unit tests"]);
    } finally {
      p.done();
    }
  });
  it("is not proposed as a required gate at setup", () => {
    const p = project({ "types-drift-pr.yml": TYPES_WORKFLOW, "ci.yml": PLAIN_WORKFLOW });
    try {
      assert.deepEqual(detectChecks(p.root).ci_jobs.map((j) => j.gate), ["Unit tests"]);
    } finally {
      p.done();
    }
  });
});

describe("the certifier does not require a gate that is not applicable (KT-471)", () => {
  const policy: EvaluationPolicy = {
    ref: "refs/remotes/origin/main:agentic.config.yaml", digest: POLICY_DIGEST,
    certify: { required_gates: ["test.unit", "Committed types match the live target tier"], on_inconclusive: "fail", on_not_run: "fail" },
  };
  const subject = { commit: COMMIT, tree: TREE, base: BASE };
  it("fails closed on the missing gate until the change is shown not to start it", () => {
    const repo = tempRepo();
    try {
      new EvidenceStore({ repoRoot: repo }).write(draft({ gate_id: "test.unit" }));
      const store = new EvidenceStore({ repoRoot: repo });
      const now = new Date("2026-09-25T12:00:00.000Z");
      const strict = evaluate({ store, subject, policy, now });
      assert.equal(strict.required.find((r) => r.gate_id === "Committed types match the live target tier")!.outcome, "NOT_RUN");
      assert.notEqual(strict.decision.verdict, "CERTIFIED");
      const excused = evaluate({ store, subject, policy, now, notApplicableGates: ["Committed types match the live target tier"] });
      assert.deepEqual(excused.required.map((r) => r.gate_id), ["test.unit"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
