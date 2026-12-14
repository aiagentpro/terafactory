// Credentialed end-to-end run on GitHub (FR-VERIFY-01, FR-EXEC-05,
// W2/W3). Runs only when TERA_IT_GH_E2E_REPO (owner/repo of a throwaway
// repository shaped like the reference project, with a GitHub Actions job
// named `ci`) is set and `gh` is authenticated; skipped otherwise. A
// scripted agent writes a small change; the loop pushes it, opens the PR,
// waits for the PR's CI, ingests it as evidence next to the command gates,
// certifies, publishes terafactory/certify on the commit and merges the PR
// through the merge queue only because it is CERTIFIED. With
// TERA_IT_GH_E2E_SIGNING_KEY (the private key `terafactory signing init`
// made for the sandbox) the certificate must also be signed and verify
//.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const repoSlug = process.env.TERA_IT_GH_E2E_REPO;
const skip = !repoSlug ? "set TERA_IT_GH_E2E_REPO (owner/repo) to run" : false;
const signingKey = process.env.TERA_IT_GH_E2E_SIGNING_KEY;
// Cloning, npm install, the PR's CI run and the merge: generous, CI alone can take minutes.
const RUN_TIMEOUT_MS = 30 * 60_000;

function sh(cwd: string, cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** The key stays outside the repository; a clone points at it from its git-ignored .env, as signing init does. */
function pointAtSigningKey(repo: string): void {
  if (signingKey) writeFileSync(join(repo, ".env"), `TERA_SIGNING_SSH_KEY=${signingKey}\n`);
}

/** Writes one module and its test, as a working agent would; the loop commits them. `meanwhile` runs during the turn. */
function scriptedAgent(tag: string, meanwhile?: () => void): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, d) => {
      meanwhile?.();
      writeFileSync(join(w, "src", `${tag}.ts`), `export const ${tag.replace(/-/g, "_")} = (a: number, b: number): number => a + b;\n`);
      writeFileSync(join(w, "test", `${tag}.test.ts`), `import { test } from "node:test";\nimport { strict as assert } from "node:assert";\nimport { ${tag.replace(/-/g, "_")} as add } from "../src/${tag}.ts";\n\ntest("adds", () => assert.equal(add(2, 3), 5));\n`);
      return none.run(u, w, p, d);
    },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

describe("GitHub end to end: PR, CI as evidence, merge on CERTIFIED (integration)", { skip }, () => {
  it("opens the PR, certifies it from CI and command-gate evidence, publishes the verdict and merges it", { timeout: RUN_TIMEOUT_MS }, async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-it-gh-e2e-"));
    const tag = `e2e-${Date.now().toString(36)}`;
    try {
      sh(root, "gh", ["repo", "clone", repoSlug!, "repo", "--", "-q"]);
      const repo = join(root, "repo");
      sh(repo, "git", ["config", "user.email", "ci@test"]);
      sh(repo, "git", ["config", "user.name", "CI"]);
      // The ticket lives in the working copy's kanban.md; the committed policy on main is what certifies it.
      const key = `SBX-${Date.now() % 100000}`;
      writeFileSync(join(repo, "kanban.md"), `## Ready\n- [${key}] Add ${tag}\n\n## Done\n`);
      pointAtSigningKey(repo);

      const { dispatched } = await runOnce({ repoRoot: repo, terafactoryRoot: REPO_ROOT, harness: scriptedAgent(tag) });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying", JSON.stringify(unit));
      assert.deepEqual(unit.kind === "verifying" ? unit.certification : null, { kind: "decided", verdict: "CERTIFIED" });
      assert.ok(unit.kind === "verifying" && unit.merged, "the certified PR was merged");

      const state = projectFactoryState(loadFactoryEvents(repo), { now: new Date() }).units[key]!;
      assert.equal(state.state, "certified");
      assert.ok(state.gates?.["ci"]?.outcome === "PASS", "the PR's CI run is evidence");
      assert.ok(state.gates?.["command.test_unit"]?.outcome === "PASS");
      const pr = state.pr!;
      assert.match(pr.url ?? "", /^https:\/\/github\.com\/.+\/pull\/\d+$/, "the floor links the PR");

      const view = JSON.parse(sh(repo, "gh", ["pr", "view", String(pr.number), "--json", "state,headRefOid"])) as { state: string; headRefOid: string };
      assert.equal(view.state, "MERGED");
      const statuses = sh(repo, "gh", ["api", `repos/${repoSlug}/commits/${view.headRefOid}/status`, "--jq", '[.statuses[] | select(.context == "terafactory/certify") | .state] | first // ""']);
      const runs = sh(repo, "gh", ["api", `repos/${repoSlug}/commits/${view.headRefOid}/check-runs`, "--jq", '[.check_runs[] | select(.name == "terafactory/certify") | .conclusion] | first // ""']);
      assert.ok(statuses === "success" || runs === "success", `terafactory/certify is published on the PR head (status ${statuses || "none"}, check run ${runs || "none"})`);
      if (signingKey) {
        assert.equal(state.signed, true, "the certificate is signed");
        const description = sh(repo, "gh", ["api", `repos/${repoSlug}/commits/${view.headRefOid}/status`, "--jq", '[.statuses[] | select(.context == "terafactory/certify") | .description] | first // ""']);
        assert.match(description, /· signed \(/, `the published verdict says signed: ${description}`);
        const certificate = join(repo, ".terafactory", "certificates", view.headRefOid, `${state.certificate_id}.json`);
        const verify = spawnSync("node", [join(REPO_ROOT, "cli/bin/terafactory.mjs"), "certify", "verify", certificate], { cwd: repo, encoding: "utf8" });
        assert.equal(verify.status, 0, verify.stdout + verify.stderr);
        assert.match(verify.stdout, /VERIFIED — CERTIFIED/);
      }
      assert.match(readFileSync(join(repo, "kanban.md"), "utf8"), new RegExp(key));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rebases onto a main that moved on GitHub meanwhile, re-runs CI on the rebased commit, certifies it and merges", { timeout: RUN_TIMEOUT_MS }, async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-it-gh-e2e-"));
    const tag = `e2e-${Date.now().toString(36)}`;
    try {
      sh(root, "gh", ["repo", "clone", repoSlug!, "repo", "--", "-q"]);
      sh(root, "gh", ["repo", "clone", repoSlug!, "teammate", "--", "-q"]);
      const repo = join(root, "repo");
      const teammate = join(root, "teammate");
      for (const r of [repo, teammate]) {
        sh(r, "git", ["config", "user.email", "ci@test"]);
        sh(r, "git", ["config", "user.name", "CI"]);
      }
      const key = `SBX-${Date.now() % 100000}`;
      writeFileSync(join(repo, "kanban.md"), `## Ready\n- [${key}] Add ${tag}\n\n## Done\n`);
      pointAtSigningKey(repo);
      // A teammate's change lands on GitHub's main while the agent works.
      const landTeammateChange = () => {
        writeFileSync(join(teammate, `teammate-${tag}.md`), "a change that landed meanwhile\n");
        sh(teammate, "git", ["add", "-A"]);
        sh(teammate, "git", ["commit", "-q", "-m", `teammate change during ${key}`]);
        sh(teammate, "git", ["push", "-q", "origin", "main"]);
      };

      const { dispatched } = await runOnce({ repoRoot: repo, terafactoryRoot: REPO_ROOT, harness: scriptedAgent(tag, landTeammateChange) });
      const unit = dispatched[0]!;
      assert.deepEqual(unit.kind === "verifying" ? unit.certification : unit, { kind: "decided", verdict: "CERTIFIED" });

      const state = projectFactoryState(loadFactoryEvents(repo), { now: new Date() }).units[key]!;
      const pr = state.pr!;
      const view = JSON.parse(sh(repo, "gh", ["pr", "view", String(pr.number), "--json", "state,headRefOid"])) as { state: string; headRefOid: string };
      assert.equal(view.state, "MERGED");
      const parents = sh(repo, "gh", ["api", `repos/${repoSlug}/commits/${view.headRefOid}`, "--jq", ".parents[0].sha"]);
      assert.equal(parents, sh(teammate, "git", ["rev-parse", "HEAD"]), "the merged head was rebased onto the teammate's change");
      const ci = sh(repo, "gh", ["api", `repos/${repoSlug}/commits/${view.headRefOid}/check-runs`, "--jq", '[.check_runs[] | select(.name == "ci") | .conclusion] | first // ""']);
      assert.equal(ci, "success", "CI re-ran on the rebased commit before it was certified");
      assert.equal(state.revision?.commit, view.headRefOid, "the certified revision is the one GitHub merged");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
