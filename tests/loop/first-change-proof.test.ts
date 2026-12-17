// ADR-112: while a project's own checks are not applied, each change is held
// to the inspector's proofs its criteria name and the integrity check, by
// terafactory's own rule; on an empty base the hidden tests run with fixed
// commands, and a TypeScript project testing with Node's runner runs them with
// types stripped; certification then requires those checks, not nothing.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { firstChangeCiCheck, proofGates } from "../../cli/src/loop/first-change.ts";
import { detectHoldoutRunners, FIRST_CHANGE_RUNNERS } from "../../cli/src/loop/holdout-runners.ts";
import { decide } from "../../cli/src/certify/decision-table.ts";
import { certifyResolved } from "../../cli/src/certify/certify.ts";

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" }).stdout.trim();
const policy = (required: string[], inspector = true) => ({ certify: { required_gates: required }, factory: { stations: [{ role: "builder" }, ...(inspector ? [{ role: "inspector" }] : [])] } }) as never;
const CRITERIA = [{ check: "holdout.acceptance" }, { check: "holdout.rule" }, { check: "holdout.rule" }];

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "tera-first-proof-"));
  for (const [f, text] of Object.entries(files)) writeFileSync(join(root, f), text);
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "c0");
  return root;
}

describe("a new project's first change, certified on the inspector's proofs (ADR-112)", () => {
  it("holds every change to the integrity check and the inspector's proofs its criteria name, until the project's own checks are applied", () => {
    assert.deepEqual(proofGates(policy([]), CRITERIA), ["test.integrity", "holdout.acceptance", "holdout.rule"]);
    assert.deepEqual(proofGates(policy([]), [{ check: "holdout.rule" }]), ["test.integrity", "holdout.rule"], "only the proofs the criteria name");
    assert.equal(proofGates(policy(["command.test"]), CRITERIA), null, "the project's own checks once applied");
    assert.equal(proofGates(policy([], false), CRITERIA), null, "nothing inspects: nothing independent to hold it to");
    assert.equal(proofGates(policy([]), [{ check: "NOT_ASSESSED" }]), null);
    assert.equal(firstChangeCiCheck(policy([])), "holdout.rule", "the CI criterion is proven by an inspector's rule");
    assert.equal(firstChangeCiCheck(policy([], false)), "NOT_ASSESSED");
  });

  it("runs hidden tests with terafactory's own commands on a base with no stack, and the stack's own once there is one", () => {
    const empty = repo({ "README.md": "# Leads\n" });
    const node = repo({ "package.json": JSON.stringify({ name: "x", devDependencies: { vitest: "1.0.0" }, scripts: { test: "vitest" } }) });
    try {
      assert.deepEqual(detectHoldoutRunners(empty, "HEAD").map((r) => r.command?.run), FIRST_CHANGE_RUNNERS.map((r) => r.command?.run));
      assert.deepEqual(FIRST_CHANGE_RUNNERS.map((r) => r.command?.run), ["node --test {file}", "python3 -m pytest {file}"]);
      assert.ok(!detectHoldoutRunners(node, "HEAD").some((r) => r.command?.run === "node --test {file}"), "a project's own runner once it has one");
      const ts = repo({ "tsconfig.json": "{}", "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/*.test.ts" } }) });
      try {
        assert.deepEqual(detectHoldoutRunners(ts, "HEAD").map((r) => r.command?.run), ["node --experimental-strip-types --disable-warning=ExperimentalWarning --test {file}"], "Node's runner, with flags before --test, on TypeScript");
      } finally {
        rmSync(ts, { recursive: true, force: true });
      }
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(node, { recursive: true, force: true });
    }
  });

  it("is certified only when those checks pass: never on nothing required", () => {
    const criteria = [{ ac_id: "AC1", priority: "must" as const, check: "holdout.acceptance", outcome: "PASS" as const, basis: "test" as const }];
    const base = { criteria, policy: { on_inconclusive: "not_certified" as const, on_not_run: "not_certified" as const } };
    const passed = decide({ ...base, required: new Map([["test.integrity", "PASS"], ["holdout.acceptance", "PASS"]]) } as never);
    assert.equal(passed.verdict, "CERTIFIED");
    const notRun = decide({ ...base, required: new Map([["test.integrity", "PASS"], ["holdout.acceptance", "NOT_RUN"]]) } as never);
    assert.notEqual(notRun.verdict, "CERTIFIED");
    assert.ok(!notRun.reasons.some((r) => r.kind === "no_required_gates"));
  });

  it("names those checks as required on the first change's certificate, from the rule, while the policy requires none", async () => {
    const config = "project:\n  name: t\n  languages: [javascript]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: none\n";
    const root = repo({ "agentic.config.yaml": config });
    try {
      const commit = git(root, "rev-parse", "HEAD");
      const subject = { commit, tree: git(root, "rev-parse", "HEAD^{tree}"), base: commit };
      const opts = { repoRoot: root, policyRef: "refs/heads/main:agentic.config.yaml", verifierIdentity: "terafactory@test" };
      const held = await certifyResolved(subject, { ...opts, proofGates: ["test.integrity", "holdout.acceptance"] });
      assert.deepEqual(held.certificate.checks.required.map((c) => [c.gate_id, c.outcome]), [["test.integrity", "NOT_RUN"], ["holdout.acceptance", "NOT_RUN"]]);
      assert.notEqual(held.certificate.verdict, "CERTIFIED", "fails closed with the checks not run");
      assert.equal(held.certificate.project_checks, "none_required", "the certificate says no project check was required");
      const plain = await certifyResolved(subject, opts);
      assert.deepEqual(plain.certificate.checks.required, [], "without the rule, the policy's own (none)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("carries no such statement when the policy requires a check of the project's own", async () => {
    const config = "project:\n  name: t\n  languages: [javascript]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    unit: \"true\"\nfactory:\n  harness: none\ncertify:\n  required_gates: [command.unit]\n";
    const root = repo({ "agentic.config.yaml": config });
    try {
      const commit = git(root, "rev-parse", "HEAD");
      const subject = { commit, tree: git(root, "rev-parse", "HEAD^{tree}"), base: commit };
      const result = await certifyResolved(subject, { repoRoot: root, policyRef: "refs/heads/main:agentic.config.yaml", verifierIdentity: "terafactory@test" });
      assert.equal(result.certificate.project_checks, undefined);
      assert.notEqual(result.certificate.verdict, "CERTIFIED", "its check has not run: fail closed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
