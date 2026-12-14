// (ADR-066 D8): a check that already fails on the unit's base is not
// the change's fault. Local verification runs a failing check once on the
// base commit and compares: failures the base shows too are not sent to the
// agent, and a unit whose only failures are pre-existing halts
// baseline_failing instead of spending attempts. Real git, real shell.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { baselineOf, compareWithBase } from "../../cli/src/loop/baseline.ts";
import { combineSteps, localGates } from "../../cli/src/loop/verify.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import type { EvidenceRecord } from "../../cli/src/types/generated/evidence-record.ts";
import type { AcceptanceCriterion } from "../../cli/src/types/generated/unit-plan.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const WRITER = { kind: "system" as const, component: "scheduler" };
// A check whose per-test report fails test "a" when a.bad exists and test "b" when b.bad does.
const REPORTING = `printf '<testsuite>' > r.xml; for t in a b; do if [ -e $t.bad ]; then printf '<testcase name="%s"><failure/></testcase>' $t >> r.xml; else printf '<testcase name="%s"/>' $t >> r.xml; fi; done; printf '</testsuite>' >> r.xml; [ ! -e a.bad ] && [ ! -e b.bad ]`;

function repo(baseFiles: readonly string[], unitFiles: { readonly add?: readonly string[]; readonly remove?: readonly string[] }) {
  const root = mkdtempSync(join(tmpdir(), "tera-baseline-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ci@test");
  git("config", "user.name", "CI");
  writeFileSync(join(root, ".gitignore"), ".terafactory/\nr.xml\n");
  for (const f of baseFiles) writeFileSync(join(root, f), "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD").stdout.trim();
  git("checkout", "-q", "-b", "tera/U-1");
  for (const f of unitFiles.add ?? []) writeFileSync(join(root, f), "x\n");
  for (const f of unitFiles.remove ?? []) git("rm", "-q", f);
  writeFileSync(join(root, "change.txt"), "the unit's change\n");
  git("add", "-A");
  git("commit", "-q", "-m", "unit");
  return { root, base, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function verifyUnit(root: string, base: string, check: string, fixesBaseline?: readonly string[], criteria?: readonly AcceptanceCriterion[]) {
  const config = await loadConfigFromText(`project:\n  name: t\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    unit:\n      run: ${JSON.stringify(check)}\n      report: { format: junit-xml, path: r.xml }\ncertify:\n  required_gates: [command.unit]\n`, REPO_ROOT);
  const runDir = mkdtempSync(join(tmpdir(), "tera-baseline-run-"));
  const registry = RunRegistry.create(runDir, "tracker:kanban:U-1", WRITER);
  registry.transitionUnit("U-1", "planned", WRITER);
  registry.transitionUnit("U-1", "building", WRITER);
  const step = localGates({ policy: { ref: "refs/heads/main:agentic.config.yaml", commit: base, digest: "sha256:" + "1".repeat(64), config }, consumerRoot: root, worktree: root, registry, unitId: "U-1", attemptsBefore: 0, gateTimeoutMs: 20_000, ...(fixesBaseline ? { fixesBaseline } : {}), ...(criteria ? { criteria } : {}) })!;
  try {
    return await step(1);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

/** Verifies U-1 with a check of steps: a type check reading errors from errors.txt, then tests writing a report. */
async function verifySteps(root: string, base: string) {
  const typecheck = "while IFS= read -r l; do echo \"$l\"; done < errors.txt; test ! -s errors.txt";
  const config = await loadConfigFromText(`project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    unit:\n      steps:\n        - { name: typecheck, run: ${JSON.stringify(typecheck)} }\n        - { name: tests, run: ${JSON.stringify(REPORTING)} }\n      report: { format: junit-xml, path: r.xml }\ncertify:\n  required_gates: [command.unit]\n`, REPO_ROOT);
  const runDir = mkdtempSync(join(tmpdir(), "tera-baseline-run-"));
  const registry = RunRegistry.create(runDir, "tracker:kanban:U-1", WRITER);
  registry.transitionUnit("U-1", "planned", WRITER);
  registry.transitionUnit("U-1", "building", WRITER);
  try {
    return await localGates({ policy: { ref: "refs/heads/main:agentic.config.yaml", commit: base, digest: "sha256:" + "1".repeat(64), config }, consumerRoot: root, worktree: root, registry, unitId: "U-1", attemptsBefore: 0, gateTimeoutMs: 20_000 })!(1);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

/** A repository whose base has `baseErrors` in errors.txt and whose unit branch has `unitErrors` (and breaks test a when asked). */
function typedRepo(baseErrors: string, unitErrors: string, breakTest = false) {
  const r = repo([], breakTest ? { add: ["a.bad"] } : {});
  const git = (...args: string[]) => spawnSync("git", args, { cwd: r.root, encoding: "utf8" });
  git("checkout", "-q", r.base);
  writeFileSync(join(r.root, "errors.txt"), baseErrors);
  git("add", "-A");
  git("commit", "-q", "-m", "base errors");
  const base = git("rev-parse", "HEAD").stdout.trim();
  git("checkout", "-q", "tera/U-1");
  git("rebase", "-q", base);
  writeFileSync(join(r.root, "errors.txt"), unitErrors);
  git("add", "-A");
  git("commit", "-q", "-m", "unit errors");
  return { ...r, base };
}

describe("a type check the base fails does not hide the change's own results (KT-208, ADR-066 D10)", () => {
  const OLD = "api/analytics.py:10: error: Incompatible types in assignment  [assignment]\n";
  const MOVED = "api/analytics.py:24: error: Incompatible types in assignment  [assignment]\n";
  const NEW = "api/new.py:3: error: Name 'y' is not defined  [name-defined]\n";

  it("halts baseline_failing when the only failures are the base's type errors, though they moved and the tests ran", async () => {
    const r = typedRepo(OLD, MOVED);
    try {
      const out = await verifySteps(r.root, r.base);
      assert.equal(out.kind, "baseline", JSON.stringify(out));
    } finally {
      r.cleanup();
    }
  });

  it("sends a new type error, and a test the change broke, to the agent", async () => {
    const typed = typedRepo(OLD, OLD + NEW);
    const tested = typedRepo(OLD, OLD, true);
    try {
      const a = await verifySteps(typed.root, typed.base);
      assert.equal(a.kind, "failed");
      assert.match(a.kind === "failed" ? a.feedback : "", /Name 'y' is not defined/);
      const b = await verifySteps(tested.root, tested.base);
      assert.equal(b.kind, "failed", "the tests ran after the red type check, and one fails only with the change");
    } finally {
      typed.cleanup();
      tested.cleanup();
    }
  });
});

describe("a check that already fails on the base is not the change's (KT-200, ADR-066 D8)", () => {
  it("never excuses what the unit's own criteria name: the named test red on the base, or a check named whole (KT-213)", async () => {
    const r = repo(["a.bad"], {});
    const ac = (check_ref?: string): AcceptanceCriterion => ({ ac_id: "U-1-AC1", given: "g", when: "w", then: "t", priority: "must", check: "command.unit", ...(check_ref ? { check_ref } : {}) });
    try {
      const test = await verifyUnit(r.root, r.base, REPORTING, undefined, [ac("a")]);
      assert.equal(test.kind, "failed", "test a is what the ticket asks for, though main fails it too");
      const whole = await verifyUnit(r.root, r.base, REPORTING, undefined, [ac()]);
      assert.equal(whole.kind, "failed");
      const other = await verifyUnit(r.root, r.base, REPORTING, undefined, [ac("b")]);
      assert.equal(other.kind, "baseline", "test a is still the base's when the ticket names only b");
    } finally {
      r.cleanup();
    }
  });

  it("but it is the fix's own: a unit filed to fix the gate gets the base's failure as its feedback (KT-201 D1)", async () => {
    const r = repo(["a.bad"], {});
    try {
      const out = await verifyUnit(r.root, r.base, REPORTING, ["command.unit"]);
      assert.equal(out.kind, "failed");
      assert.deepEqual(out.kind === "failed" ? out.gates : [], ["command.unit"]);
    } finally {
      r.cleanup();
    }
  });

  it("halts baseline_failing, without asking the agent, when the change breaks nothing the base did not", async () => {
    const r = repo(["a.bad"], {});
    try {
      const out = await verifyUnit(r.root, r.base, REPORTING);
      assert.equal(out.kind, "baseline");
      assert.match(out.kind === "baseline" ? out.detail : "", new RegExp(`command\\.unit fails the same way on the base ${r.base.slice(0, 12)} \\(a\\): fix it on the default branch as its own ticket, or stop requiring it in Settings`));
      assert.equal(readdirSync(join(runtimeDir(r.root), "baselines", r.base)).length, 1, "the base's result is kept for the next unit on the same base");
    } finally {
      r.cleanup();
    }
  });

  it("sends only what the change broke, and says what the base already fails", async () => {
    const r = repo(["a.bad"], { add: ["b.bad"] });
    try {
      const out = await verifyUnit(r.root, r.base, REPORTING);
      assert.equal(out.kind, "failed");
      assert.match(out.kind === "failed" ? out.feedback : "", /These tests fail only with your change; fix them: b\.\nThese fail on the base branch too and are not yours to fix: a\./);
    } finally {
      r.cleanup();
    }
  });

  it("sends a failure the base does not have to the agent as its own", async () => {
    const r = repo([], { add: ["a.bad"] });
    try {
      const out = await verifyUnit(r.root, r.base, REPORTING);
      assert.equal(out.kind, "failed");
      assert.doesNotMatch(out.kind === "failed" ? out.feedback : "", /not yours to fix/);
    } finally {
      r.cleanup();
    }
  });

  it("without per-test reports cannot tell two failures apart: a check failing on the base as well is not sent", () => {
    const record = { summary: { exit_code: 1 } } as unknown as EvidenceRecord;
    assert.deepEqual(compareWithBase(record, { outcome: "FAIL" }), { kind: "preexisting" });
    assert.deepEqual(compareWithBase(record, { outcome: "PASS" }), { kind: "own" });
    assert.deepEqual(compareWithBase(record, { outcome: "UNKNOWN" }), { kind: "own" }, "a base that could not be run is no excuse");
  });

  it("does not keep a base result it could not judge, and removes its worktree", async () => {
    const r = repo([], {});
    try {
      assert.deepEqual(await baselineOf(r.root, r.base, "command.unit", { run: "sleep 5" }, 200, process.env), { outcome: "UNKNOWN" });
      const dir = join(runtimeDir(r.root), "baselines", r.base);
      assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".json")), [], "timed out: tried again next time");
      assert.deepEqual(readdirSync(dir), [], "the throwaway worktree is gone");
      assert.equal(existsSync(join(r.root, ".git", "worktrees")) ? readdirSync(join(r.root, ".git", "worktrees")).length : 0, 0, "and unregistered");
    } finally {
      r.cleanup();
    }
  });

  it("lets the change's own failures in another step go to the agent before a red base stops the unit", async () => {
    const both = combineSteps([async () => ({ kind: "baseline", detail: "command.unit fails on the base", gates: ["command.unit"] }), async () => ({ kind: "failed", feedback: "holdout failed", gates: ["holdout.acceptance"] })])!;
    assert.deepEqual(await both(1), { kind: "failed", feedback: "holdout failed", gates: ["holdout.acceptance"] });
    const only = combineSteps([async () => ({ kind: "baseline", detail: "command.unit fails on the base", gates: ["command.unit"] }), async () => ({ kind: "passed" })])!;
    assert.deepEqual(await only(1), { kind: "baseline", detail: "command.unit fails on the base", gates: ["command.unit"] });
  });
});
