// Credentialed integration test for the GitHub Actions runner (
// FR-RUNNER-01..02) against a real repository. Runs only with
// TERA_IT_GH_RUNNER_REPO=<owner/repo> and `gh` signed in with rights to push
// and dispatch there; skipped otherwise. It installs
// .github/workflows/terafactory-session.yml on the default branch if it is
// missing or stale, then does everything else on a throwaway tera/<unit>
// branch it deletes at the end: a real agent session in an Actions job
// (the fake Codex agent, which edits the worktree), the change carried back as
// a patch, a gate run as a job, and proof the job's token cannot push.
//
//   TERA_IT_GH_RUNNER_REPO=aiagentpro/terafactory-e2e-sandbox npm run test:integration

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { githubActionsRunner } from "../../cli/src/runtime/runner/github-actions.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const SLUG = process.env.TERA_IT_GH_RUNNER_REPO;
const skip = SLUG ? false : "set TERA_IT_GH_RUNNER_REPO=<owner/repo> (gh signed in, push + actions rights) to run";
const WORKFLOW_PATH = ".github/workflows/terafactory-session.yml";
const SHIPPED = join(REPO_ROOT, "factory", "runner", "github-actions", "terafactory-session.yml");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const CERTIFIABLE_WORKFLOW = resolve(import.meta.dirname, "../fixtures/loop/certifiable/WORKFLOW.md");
const run = (cwd: string, cmd: string, ...args: string[]) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

describe("GitHub Actions runner on a real repository (integration, KT-90)", { skip }, () => {
  it("runs a session and gates as Actions jobs whose token cannot write, and brings the agent's change back", { timeout: 30 * 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-it-gha-"));
    const clone = join(dir, "repo");
    const unit = `SBX-GHA-${Date.now().toString(36)}`;
    const branch = `tera/${unit}`;
    try {
      run(dir, "gh", "repo", "clone", SLUG!, clone, "--", "-q");
      run(clone, "git", "remote", "set-head", "origin", "--auto");
      const main = run(clone, "git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD").replace("origin/", "");
      // The one change to the default branch: the workflow, as shipped.
      mkdirSync(join(clone, ".github", "workflows"), { recursive: true });
      const installed = existsSync(join(clone, WORKFLOW_PATH)) ? readFileSync(join(clone, WORKFLOW_PATH), "utf8") : "";
      if (installed !== readFileSync(SHIPPED, "utf8")) {
        copyFileSync(SHIPPED, join(clone, WORKFLOW_PATH));
        run(clone, "git", "add", WORKFLOW_PATH);
        run(clone, "git", "-c", "user.name=terafactory", "-c", "user.email=terafactory@users.noreply.github.com", "commit", "-qm", "ci: terafactory's GitHub Actions runner workflow (KT-90)");
        run(clone, "git", "push", "-q", "origin", main);
      }

      const policy: RunnerConfig = { by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [] }, github_actions: { workflow: "terafactory-session.yml", cli: "file:./.tera-it/cli.tgz" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } };
      const runner = githubActionsRunner(clone, policy, process.env, { turnTimeoutMs: 20 * 60_000, pollMs: 10_000, findRunMs: 180_000 });
      const ws = runner.prepare(unit, main, branch, false);

      // The unit's branch carries what this test's job needs: the CLI under test, the fake agent, a WORKFLOW.md naming it.
      mkdirSync(join(ws.path, ".tera-it"), { recursive: true });
      run(REPO_ROOT, "npm", "pack", "--silent", "--pack-destination", join(ws.path, ".tera-it"));
      const tgz = readdirSync(join(ws.path, ".tera-it")).find((f) => f.endsWith(".tgz"))!;
      copyFileSync(join(ws.path, ".tera-it", tgz), join(ws.path, ".tera-it", "cli.tgz"));
      rmSync(join(ws.path, ".tera-it", tgz));
      copyFileSync(FAKE_CODEX, join(ws.path, ".tera-it", "agent.mjs"));
      writeFileSync(join(ws.path, "WORKFLOW.md"), readFileSync(CERTIFIABLE_WORKFLOW, "utf8").replace("tracker:\n", "agent:\n  commands:\n    codex: node .tera-it/agent.mjs\ntracker:\n"));
      run(ws.path, "git", "add", "-f", ".tera-it", "WORKFLOW.md");
      run(ws.path, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "integration fixture");
      const before = run(ws.path, "git", "rev-parse", "HEAD");

      writeFileSync(join(dir, "prompt.md"), "Build it WRITE_BUILT");
      const client = runner.client!(ws, "codex");
      const result = await client.run(unit, ws.path, join(dir, "prompt.md"), `sha256:${"0".repeat(64)}`);
      assert.equal(result.exit_code, 0, JSON.stringify(result));
      assert.equal(readFileSync(join(ws.path, "built.txt"), "utf8"), "ok\n", "the agent's edit in the job is in the unit's worktree here");
      assert.ok(existsSync(join(dir, "transcript")), "the job's transcript came back");
      const remote = run(clone, "git", "ls-remote", "origin", `refs/heads/${branch}`).split(/\s/)[0];
      assert.equal(remote, before, "the job pushed nothing: the branch is what the loop published");

      run(ws.path, "git", "add", "built.txt");
      run(ws.path, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "attempt 1");
      const gate = await runner.exec(ws, "grep -qx ok built.txt", ws.path, 20 * 60_000, process.env);
      assert.deepEqual([gate.exitCode, gate.timedOut], [0, false], gate.output);
      const probe = `tera-probe-${unit.toLowerCase()}`;
      const push = await runner.exec(ws, `git push origin HEAD:refs/heads/${probe}`, ws.path, 20 * 60_000, process.env);
      assert.notEqual(push.exitCode, 0, `the job's token must not write: ${push.output}`);
      assert.equal(spawnSync("git", ["ls-remote", "--exit-code", "origin", `refs/heads/${probe}`], { cwd: clone }).status, 2, "no branch was created");
      runner.destroy(ws);
    } finally {
      spawnSync("git", ["push", "-q", "origin", "--delete", branch], { cwd: clone });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
