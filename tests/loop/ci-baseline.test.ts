// (ADR-066 D8) on the repository's own CI: which of a PR's failing
// checks the base fails as well, from the base's own runs or, for a merge
// commit, from the pull request merged as it when its head is the same code.
// Real git for the commits and trees; a fixture adapter for the host.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { failingOnBase } from "../../cli/src/loop/ci-baseline.ts";

const FIXTURES = resolve(import.meta.dirname, "fixtures");

/** A clone whose origin/dev is a merge commit of a pull request branch, and a unit branch on top of it. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "tera-ci-baseline-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();
  git("init", "-q", "-b", "dev");
  git("config", "user.email", "ci@test");
  git("config", "user.name", "CI");
  writeFileSync(join(root, "app.py"), "x = 1\n");
  git("add", "-A");
  git("commit", "-q", "-m", "start");
  git("checkout", "-q", "-b", "setup");
  writeFileSync(join(root, "agentic.config.yaml"), "project: {}\n");
  git("add", "-A");
  git("commit", "-q", "-m", "set up");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "dev");
  git("merge", "-q", "--no-ff", "-m", "Merge pull request #2", "setup");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/dev", base);
  git("checkout", "-q", "-b", "tera/AW-9");
  writeFileSync(join(root, "docs.md"), "archived\n");
  git("add", "-A");
  git("commit", "-q", "-m", "unit");
  return { root, head, headTree: git("rev-parse", `${head}^{tree}`), base, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const run = (name: string, conclusion: string) => ({ id: 1, name, head_sha: "x", status: "completed", conclusion, started_at: null, completed_at: "2026-09-29T15:00:00Z", details_url: null, html_url: null, app: "github-actions" });

async function ask(r: ReturnType<typeof repo>, runsBySha: Record<string, unknown>, pullBySha: Record<string, unknown>, failing: readonly string[], detail: { steps?: Record<string, unknown>; logs?: Record<string, string> } = {}) {
  return failingOnBase({ repoRoot: r.root, gitHost: "basecheck", baseRef: "origin/dev", terafactoryRoot: FIXTURES, env: { ...process.env, FAKE_RUNS_BY_SHA: JSON.stringify(runsBySha), FAKE_PULL_BY_SHA: JSON.stringify(pullBySha), FAKE_STEPS_BY_ID: JSON.stringify(detail.steps ?? {}), FAKE_LOG_BY_ID: JSON.stringify(detail.logs ?? {}) } }, failing);
}

describe("a PR's failing CI checks that its base fails as well (KT-200, ADR-066 D8)", () => {
  it("reads a merge commit's result from the pull request merged as it, when that head is the same code", async () => {
    const r = repo();
    try {
      const runs = { [r.head]: [run("python-checks", "failure"), run("dashboard-checks", "success")] };
      assert.deepEqual(await ask(r, runs, { [r.base]: { head_sha: r.head, head_tree: r.git("rev-parse", `${r.base}^{tree}`) } }, ["python-checks", "dashboard-checks"]), ["python-checks"], "the base fails python-checks; dashboard-checks is the change's");
    } finally {
      r.cleanup();
    }
  });

  it("uses the base's own runs when it has them", async () => {
    const r = repo();
    try {
      assert.deepEqual(await ask(r, { [r.base]: [run("python-checks", "failure")] }, {}, ["python-checks"]), ["python-checks"]);
    } finally {
      r.cleanup();
    }
  });

  it("excuses nothing when the base's result cannot be found or is not the same code", async () => {
    const r = repo();
    try {
      const runs = { [r.head]: [run("python-checks", "failure")] };
      assert.deepEqual(await ask(r, runs, {}, ["python-checks"]), [], "no run and no merged pull request");
      assert.deepEqual(await ask(r, runs, { [r.base]: { head_sha: r.head, head_tree: "0".repeat(40) } }, ["python-checks"]), [], "a merged head with other code does not stand for the base");
      assert.deepEqual(await ask(r, { [r.base]: [run("python-checks", "success")] }, {}, ["python-checks"]), [], "the base passes: the failure is the change's");
    } finally {
      r.cleanup();
    }
  });
});

describe("a failing CI check compared with the base's run of it, step by step and error by error (KT-208, ADR-066 D10)", () => {
  const T = "2026-09-29T15:33:05.6947852Z ";
  const OLD = `${T}api/routes/analytics.py:12: error: Incompatible types in assignment  [assignment]`;
  const MOVED = `${T}api/routes/analytics.py:30: error: Incompatible types in assignment  [assignment]`;
  const NEW = `${T}api/new.py:3: error: Name 'y' is not defined  [name-defined]`;
  const steps = (typecheck: string, tests: string) => [{ name: "Set up job", conclusion: "success" }, { name: "Type check", conclusion: typecheck }, { name: "Tests", conclusion: tests }];
  const withRun = (id: number) => ({ ...run("python-checks", "failure"), id });

  it("excuses the check when every failure is the base's, though its errors moved", async () => {
    const r = repo();
    try {
      const unitHead = r.git("rev-parse", "HEAD");
      const runs = { [r.base]: [withRun(1)], [unitHead]: [withRun(2)] };
      const detail = { steps: { 1: steps("failure", "success"), 2: steps("failure", "success") }, logs: { 1: `${OLD}\n`, 2: `${MOVED}\n` } };
      assert.deepEqual(await ask(r, runs, {}, ["python-checks"], detail), ["python-checks"]);
    } finally {
      r.cleanup();
    }
  });

  it("keeps it the change's when it adds an error or fails a step the base passed", async () => {
    const r = repo();
    try {
      const unitHead = r.git("rev-parse", "HEAD");
      const runs = { [r.base]: [withRun(1)], [unitHead]: [withRun(2)] };
      const newError = { steps: { 1: steps("failure", "success"), 2: steps("failure", "success") }, logs: { 1: `${OLD}\n`, 2: `${OLD}\n${NEW}\n` } };
      assert.deepEqual(await ask(r, runs, {}, ["python-checks"], newError), [], "a new type error is the change's");
      const brokeTests = { steps: { 1: steps("failure", "success"), 2: steps("failure", "failure") }, logs: { 1: `${OLD}\n`, 2: `${OLD}\n` } };
      assert.deepEqual(await ask(r, runs, {}, ["python-checks"], brokeTests), [], "the tests step passed on the base and fails with the change");
    } finally {
      r.cleanup();
    }
  });
});
