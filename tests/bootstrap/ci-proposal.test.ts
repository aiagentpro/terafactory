// (ADR-090 D6): on the platform setup proposes the CI change that
// uploads each job's test report instead of making it. The Environment page
// offers it as one pull request a person may open, cut in a throwaway
// worktree so the platform's checkout is never moved; once the default
// branch's CI uploads the reports, it offers the settings that read them.
// Certification never reads a report the CI does not upload.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { proposeRepositoryChange } from "../../cli/src/services/repository-change.ts";
import { readCiProposal, reportsUploadedAt, writeCiProposal } from "../../cli/src/services/ci-proposal.ts";
import { findingsFrom, readFindings, seedCiProposalFinding } from "../../cli/src/bootstrap/findings.ts";
import { configWithChange } from "../../cli/src/bootstrap/apply.ts";
import { runBootstrap } from "../../cli/src/bootstrap/loop.ts";
import { shippedSkillDir } from "../../cli/src/stations/skill.ts";
import { makeProject, repo } from "./helpers.ts";

const FAKE_ADAPTERS = resolve(import.meta.dirname, "../loop/fixtures");
const WHO = { id: "priya", roles: ["engineering_lead" as const] };
const CI = "jobs:\n  ci:\n    steps:\n      - run: npm test\n";
const UPLOADED = `${CI}      - uses: actions/upload-artifact@v4\n        with:\n          name: terafactory-report-ci\n          path: report.xml\n`;
const REPORTS = { ci: { artifact: "terafactory-report-ci", file: "report.xml", format: "junit-xml" as const } };

function project() {
  const work = mkdtempSync(join(tmpdir(), "tera-ci-proposal-"));
  const origin = join(work, "origin.git");
  const root = join(work, "checkout");
  const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
  git(work, "init", "-q", "--bare", "-b", "main", origin);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "ci@test");
  git(root, "config", "user.name", "CI");
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: web\n  default_base: main\n  git_host: fake\n");
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), CI);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "origin", "main");
  return { work, root, origin, git, cleanup: () => rmSync(work, { recursive: true, force: true }) };
}

describe("the CI change setup proposes on the platform (KT-435, ADR-090)", () => {
  it("opens one pull request from a throwaway worktree, never moving or touching the checkout", async () => {
    const p = project();
    try {
      const head = p.git(p.root, "rev-parse", "HEAD").stdout;
      const r = await proposeRepositoryChange(p.root, "ci-report", { ".github/workflows/ci.yml": UPLOADED }, "terafactory: upload the test reports", "body", WHO, { terafactoryRoot: FAKE_ADAPTERS, env: { ...process.env, FAKE_REAL_PUSH: "1", FAKE_NEW_PR_NUMBER: "7", FAKE_NEW_PR_URL: "https://git.test/pr/7" }, now: () => new Date("2026-10-11T10:00:00Z") });
      assert.deepEqual(r, { kind: "pull_request", branch: "tera/ci-report-20261011-100000", number: 7, url: "https://git.test/pr/7" });
      assert.equal(p.git(p.origin, "show", "tera/ci-report-20261011-100000:.github/workflows/ci.yml").stdout, UPLOADED, "the branch on the host holds the change");
      assert.match(p.git(p.origin, "log", "-1", "--format=%B", "tera/ci-report-20261011-100000").stdout, /Tera-Operator: priya/);
      assert.deepEqual([p.git(p.root, "branch", "--show-current").stdout.trim(), p.git(p.root, "rev-parse", "HEAD").stdout, p.git(p.root, "status", "--porcelain").stdout], ["main", head, ""]);
      assert.equal(p.git(p.root, "branch", "--list", "tera/*").stdout.trim(), "", "no branch left behind in the checkout");
      assert.equal(p.git(p.root, "worktree", "list").stdout.trim().split("\n").length, 1);
    } finally {
      p.cleanup();
    }
  });

  it("says why when no git host can open it", async () => {
    const p = project();
    try {
      writeFileSync(join(p.root, "agentic.config.yaml"), "project:\n  name: web\n  default_base: main\n  git_host: none\n");
      const r = await proposeRepositoryChange(p.root, "ci-report", { ".github/workflows/ci.yml": UPLOADED }, "t", "b", WHO);
      assert.deepEqual(r, { kind: "not_opened", detail: "no git host is connected to open a pull request" });
    } finally {
      p.cleanup();
    }
  });

  it("is a finding to open as a pull request, then, once the default branch uploads the reports, one to read them", async () => {
    const fx = repo(makeProject("echo '3 passed'"));
    const green = await runBootstrap({ root: fx.root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000 } }).finally(() => fx.cleanup());
    const p = project();
    try {
      writeCiProposal(p.root, { ".github/workflows/ci.yml": UPLOADED }, REPORTS);
      const proposal = readCiProposal(p.root)!;
      assert.equal(reportsUploadedAt(p.root, "main", proposal), false);
      const ctx = { configChecks: ["test"], detectedHoldout: new Set<string>(), now: new Date("2026-10-11T10:00:00Z") };
      const open = findingsFrom(green, { ...ctx, ciProposal: { proposal, uploaded: false } }).find((f) => f.kind === "ci_report_upload")!;
      assert.equal(open.fix.change?.kind, "open_ci_pull_request");
      assert.match(open.detail, /terafactory does not change your repository by itself/);
      writeFileSync(join(p.root, ".github", "workflows", "ci.yml"), UPLOADED);
      p.git(p.root, "commit", "-qam", "merge the upload");
      assert.equal(reportsUploadedAt(p.root, "main", proposal), true);
      const read = findingsFrom(green, { ...ctx, ciProposal: { proposal, uploaded: true } }).find((f) => f.kind === "ci_report_upload")!;
      assert.deepEqual(read.fix.change, { kind: "set_ci_reports", reports: REPORTS });
      assert.notEqual(read.fingerprint, open.fingerprint, "the second takes the first's place");
      const config = configWithChange("certify:\n  required_gates: [ci]\n", read.fix.change as Extract<NonNullable<typeof read.fix.change>, { kind: "set_ci_reports" }>);
      assert.match(config, /ci_reports:\n\s+ci:\n\s+artifact: terafactory-report-ci\n\s+file: report\.xml\n\s+format: junit-xml/);
      seedCiProposalFinding(p.root, proposal, new Date());
      seedCiProposalFinding(p.root, proposal, new Date());
      assert.equal(readFindings(p.root).findings.filter((f) => f.kind === "ci_report_upload").length, 1, "seeded once");
      assert.equal(readFileSync(join(p.root, ".github", "workflows", "ci.yml"), "utf8"), UPLOADED);
    } finally {
      p.cleanup();
    }
  });
});
