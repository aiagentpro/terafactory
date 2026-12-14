// Credentialed integration test for the Fargate runner (
// FR-RUNNER-01..02) against a real AWS account. Runs only with
// TERA_IT_FARGATE set to a JSON runner.fargate policy — {region, profile?,
// cluster, task_definition (family:revision), container, subnets,
// security_groups, bucket} — for resources prepared as design.md §11.7
// describes: a Fargate task definition whose image is
// factory/runner/kubernetes/Dockerfile built with AWS_CLI=true and pinned by
// digest, a task role that can read and write the bucket prefix, private
// subnets, and security groups that allow no egress. Skipped otherwise.
//
//   TERA_IT_FARGATE='{"region":"eu-west-1",…}' npm run test:integration

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { fargateRunner } from "../../cli/src/runtime/runner/fargate.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { fixtureRepo } from "../examples/fixture-repo.ts";

const RAW = process.env.TERA_IT_FARGATE;
const skip = RAW ? false : "set TERA_IT_FARGATE to a runner.fargate policy JSON for a prepared AWS account to run";
const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");

describe("Fargate runner on a real AWS account (integration, KT-91)", { skip }, () => {
  it("runs a session and a gate as Fargate tasks, brings the change back, and keeps the task off the network", { timeout: 30 * 60_000 }, async () => {
    const policy: RunnerConfig = {
      by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [] }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] },
      fargate: { prefix: "terafactory-it", subnets: [], security_groups: [], ...(JSON.parse(RAW!) as Partial<RunnerConfig["fargate"]>) },
    };
    const f = fixtureRepo(PROJECT);
    try {
      mkdirSync(join(f.root, ".tera-it"), { recursive: true });
      copyFileSync(FAKE_CODEX, join(f.root, ".tera-it", "agent.mjs"));
      const workflow = join(f.root, "WORKFLOW.md");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", "agent:\n  commands:\n    codex: node .tera-it/agent.mjs\ntracker:\n"));
      spawnSync("git", ["add", "-A"], { cwd: f.root });
      spawnSync("git", ["commit", "-qm", "agent"], { cwd: f.root });
      const runner = fargateRunner(f.root, policy, process.env, { turnTimeoutMs: 20 * 60_000 });
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      writeFileSync(join(f.root, "prompt.md"), "Build it WRITE_BUILT");
      const result = await runner.client!(ws, "codex").run("CERT-1", ws.path, join(f.root, "prompt.md"), `sha256:${"0".repeat(64)}`);
      assert.equal(result.exit_code, 0, JSON.stringify(result));
      assert.equal(readFileSync(join(ws.path, "built.txt"), "utf8"), "ok\n");
      const probe = await runner.exec(ws, "grep -qx ok built.txt && echo gate=pass; (wget -q -T 5 -O- http://1.1.1.1 >/dev/null 2>&1 && echo net=open) || echo net=closed", ws.path, 20 * 60_000, process.env);
      assert.equal(probe.exitCode, 0, probe.output);
      assert.match(probe.output, /gate=pass/);
      assert.match(probe.output, /net=closed/, "the task's security groups allow no egress");
      runner.destroy(ws);
    } finally {
      f.cleanup();
    }
  });
});
