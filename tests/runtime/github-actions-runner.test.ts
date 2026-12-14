// (FR-RUNNER-01..02, design.md §11.7): the GitHub Actions runner,
// end to end through the loop with a `gh` that plays Actions faithfully
// (tests/runtime/fake-gh.mjs runs the workflow's steps in a fresh clone of the
// pushed branch, with the real `terafactory session`). The agent's change
// comes back as a patch and the loop commits and pushes it; the gates run as
// runs too; the job never writes to the repository; what the runner cannot
// honour HALTs. The workflow shipped for consumers grants its token read only.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, haltLogCodes, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_GH = resolve(import.meta.dirname, "fake-gh.mjs");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

/** A project on `runner: github-actions` with a bare origin, and a PATH whose `gh` is the fake. */
function actionsProject(runnerBlock: string, extraEnv: Record<string, string> = {}) {
  const f = fixtureRepo(PROJECT);
  const origin = mkdtempSync(join(tmpdir(), "tera-gha-origin-"));
  const state = mkdtempSync(join(tmpdir(), "tera-gha-state-"));
  const bin = mkdtempSync(join(tmpdir(), "tera-gha-bin-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GH}" "$@"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it WRITE_BUILT\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none\n", "  harness: codex\n  runner: github-actions\n") + runnerBlock);
  const workflow = join(f.root, "WORKFLOW.md");
  writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", `agent:\n  commands:\n    codex: ${process.execPath} ${FAKE_CODEX}\ntracker:\n`));
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  spawnSync("git", ["init", "-q", "--bare", origin]);
  git(f.root, "remote", "add", "origin", origin);
  git(f.root, "push", "-q", "origin", "main");
  git(f.root, "fetch", "-q", "origin");
  git(f.root, "remote", "set-head", "origin", "main");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: state, FAKE_GH_ORIGIN: origin, FAKE_GH_CLI: join(REPO_ROOT, "cli", "bin", "terafactory.mjs"), ...extraEnv };
  const calls = (): string[][] => (existsSync(join(state, "calls.jsonl")) ? readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []);
  return { f, origin, env, calls };
}

const PINNED = "runner:\n  github_actions:\n    cli: \"@terafactory/terafactory@0.1.0-alpha.4\"\n";

describe("the GitHub Actions runner (KT-90)", () => {
  it("runs the session and the gates as workflow runs, carries the change back as a patch, and certifies", async () => {
    const p = actionsProject(PINNED);
    try {
      const { dispatched } = await runOnce({ repoRoot: p.f.root, terafactoryRoot: REPO_ROOT, env: p.env });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying", JSON.stringify(unit));
      if (unit.kind === "verifying") assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });

      const dispatches = p.calls().filter((c) => c[0] === "workflow" && c[1] === "run");
      const field = (c: string[], k: string) => c.find((a, i) => c[i - 1] === "-f" && a.startsWith(`${k}=`))?.slice(k.length + 1);
      assert.deepEqual(dispatches.map((c) => field(c, "mode")), ["session", "exec"], "the agent's session, then the required gate");
      for (const c of dispatches) {
        assert.equal(field(c, "branch"), "tera/CERT-1", "every run is on the unit's own branch");
        assert.deepEqual(c.slice(2, 5), ["terafactory-session.yml", "--ref", "main"]);
      }
      assert.equal(field(dispatches[0]!, "cli"), "@terafactory/terafactory@0.1.0-alpha.4");
      assert.equal(field(dispatches[1]!, "command"), "test ! -e built.txt || grep -qx ok built.txt");

      // The agent's edit in the job is the unit's commit here, and the loop published it — the job wrote nothing.
      assert.match(git(p.f.root, "show", "tera/CERT-1:built.txt"), /^ok$/);
      assert.equal(git(p.origin, "rev-parse", "refs/heads/tera/CERT-1"), git(p.f.root, "rev-parse", "tera/CERT-1"));
      const runs = join(runtimeDir(p.f.root), "runs");
      const record = readdirSync(runs).flatMap((r) => {
        const d = join(runs, r, "attempts", "CERT-1", "1");
        return existsSync(d) ? readdirSync(d).filter((x) => x.startsWith("provenance-attempt-")).map((x) => JSON.parse(readFileSync(join(d, x), "utf8")) as { runner: { kind: string } }) : [];
      })[0]!;
      assert.equal(record.runner.kind, "github-actions");
      assert.ok(existsSync(join(runs, readdirSync(runs)[0]!, "attempts", "CERT-1", "1", "transcript")), "the job's transcript comes back with the result");
    } finally {
      p.f.cleanup();
    }
  });

  it("HALTs runner_policy_unsupported for an unpinned CLI or a workflow that is not installed, before any run", async () => {
    for (const [block, extra, why] of [
      ["runner:\n  github_actions:\n    cli: \"@terafactory/terafactory@^0.1.0\"\n", {}, /must pin the CLI/],
      [PINNED, { FAKE_GH_NO_WORKFLOW: "1" }, /copy factory\/runner\/github-actions\/terafactory-session\.yml/],
    ] as const) {
      const p = actionsProject(block, extra);
      try {
        const { dispatched } = await runOnce({ repoRoot: p.f.root, terafactoryRoot: REPO_ROOT, env: p.env });
        const unit = dispatched[0]!;
        assert.equal(unit.kind, "halted");
        if (unit.kind === "halted") {
          assert.equal(unit.reason, "runner_policy_unsupported");
          assert.match(unit.detail, why);
        }
        assert.deepEqual(haltLogCodes(p.f.root), ["runner_policy_unsupported"]);
        assert.equal(p.calls().some((c) => c[0] === "workflow"), false, "nothing was dispatched");
      } finally {
        p.f.cleanup();
      }
    }
  });

  it("ships a workflow whose token only reads, pinned to action commits, that never keeps credentials", () => {
    const wf = parseYaml(readFileSync(join(REPO_ROOT, "factory", "runner", "github-actions", "terafactory-session.yml"), "utf8")) as {
      permissions: Record<string, string>; jobs: { session: { steps: { uses?: string; with?: Record<string, unknown> }[] } };
    };
    assert.deepEqual(wf.permissions, { contents: "read" });
    const steps = wf.jobs.session.steps;
    for (const s of steps.filter((x) => x.uses)) assert.match(s.uses!, /@[0-9a-f]{40}$/, `${s.uses} is pinned to a commit`);
    assert.equal(steps[0]!.with?.["persist-credentials"], false);
    assert.equal(steps[0]!.with?.["ref"], "${{ inputs.branch }}");
  });
});
