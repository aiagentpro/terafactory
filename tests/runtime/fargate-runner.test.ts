// (FR-RUNNER-01..02, design.md §11.7): the Fargate runner, end to end
// through the loop with an `aws` that plays ECS and S3 (tests/runtime/
// fake-aws.mjs runs the task's container script here, with the real
// `terafactory session`). What the runner asks AWS for is asserted exactly:
// a pinned revision and image, private subnets with no public IP, security
// groups without open egress, the workspace and result only through the
// bucket. What it cannot honour is runner_policy_unsupported. A credentialed
// test against a real AWS account is tests/integration/fargate-runner.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { fargateRunner } from "../../cli/src/runtime/runner/fargate.ts";
import { RunnerUnsupportedError } from "../../cli/src/runtime/runner/runner.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_AWS = resolve(import.meta.dirname, "fake-aws.mjs");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const IMAGE = `123456789012.dkr.ecr.eu-west-1.amazonaws.com/tera-session@sha256:${"d".repeat(64)}`;
const TASKDEF = { taskDefinition: { requiresCompatibilities: ["FARGATE"], networkMode: "awsvpc", taskRoleArn: "arn:aws:iam::123456789012:role/tera-session", containerDefinitions: [{ name: "session", image: IMAGE }] } };
const CLOSED_SG = { SecurityGroups: [{ GroupId: "sg-1", IpPermissionsEgress: [{ IpProtocol: "tcp", IpRanges: [{ CidrIp: "10.0.0.0/8" }] }] }] };

function fakeAws(over: Record<string, string> = {}) {
  const state = mkdtempSync(join(tmpdir(), "tera-fake-aws-"));
  const bin = join(state, "bin");
  spawnSync("mkdir", ["-p", bin]);
  writeFileSync(join(bin, "aws"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AWS}" "$@"\n`);
  writeFileSync(join(bin, "terafactory"), `#!/bin/sh\nexec "${process.execPath}" "${join(REPO_ROOT, "cli", "bin", "terafactory.mjs")}" "$@"\n`);
  chmodSync(join(bin, "aws"), 0o755);
  chmodSync(join(bin, "terafactory"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_AWS_STATE: state, FAKE_AWS_PATH: `${bin}:${process.env.PATH}`, FAKE_AWS_TASKDEF: JSON.stringify(TASKDEF), FAKE_AWS_SGS: JSON.stringify(CLOSED_SG), ...over };
  const calls = () => readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  return { state, bin, env, calls };
}
const policy = (fg: Partial<RunnerConfig["fargate"]> = {}): RunnerConfig => ({
  by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [] }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] },
  fargate: { region: "eu-west-1", cluster: "tera", task_definition: "tera-session:7", container: "session", subnets: ["subnet-a"], security_groups: ["sg-1"], bucket: "tera-work", prefix: "terafactory", ...fg },
});
const refuses = (fn: () => unknown, why: RegExp) => assert.throws(fn, (e: unknown) => e instanceof RunnerUnsupportedError && e.failure_mode === "runner_policy_unsupported" && why.test(e.message));

describe("the Fargate runner (KT-91)", () => {
  it("refuses what it cannot honour: no credentials, an unpinned revision or image, open egress, missing policy", () => {
    const aws = (over: Record<string, string> = {}) => fakeAws(over).env;
    refuses(() => fargateRunner("/repo", policy({ task_definition: "tera-session" }), aws()), /must name a revision/);
    refuses(() => fargateRunner("/repo", policy({ subnets: [] }), aws()), /needs subnets/);
    refuses(() => fargateRunner("/repo", policy(), aws({ FAKE_AWS_NO_CREDS: "1" })), /no AWS credentials/);
    refuses(() => fargateRunner("/repo", policy(), aws({ FAKE_AWS_TASKDEF: JSON.stringify({ taskDefinition: { ...TASKDEF.taskDefinition, containerDefinitions: [{ name: "session", image: "tera-session:latest" }] } }) })), /pinned by digest/);
    refuses(() => fargateRunner("/repo", policy(), aws({ FAKE_AWS_SGS: JSON.stringify({ SecurityGroups: [{ GroupId: "sg-open", IpPermissionsEgress: [{ IpProtocol: "-1", IpRanges: [{ CidrIp: "0.0.0.0/0" }] }] }] }) })), /sg-open allows all egress/);
    refuses(() => fargateRunner("/repo", policy(), aws({ FAKE_AWS_TASKDEF: JSON.stringify({ taskDefinition: { ...TASKDEF.taskDefinition, taskRoleArn: undefined } }) })), /no task role/);
  });

  it("runs the session and the gate as Fargate tasks through the bucket, and certifies", async () => {
    const f = fixtureRepo(PROJECT);
    const aws = fakeAws();
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it WRITE_BUILT\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none\n", "  harness: codex\n  runner: fargate\n")
        + "runner:\n  fargate:\n    region: eu-west-1\n    cluster: tera\n    task_definition: tera-session:7\n    container: session\n    subnets: [subnet-a]\n    security_groups: [sg-1]\n    bucket: tera-work\n");
      const workflow = join(f.root, "WORKFLOW.md");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", `agent:\n  commands:\n    codex: ${process.execPath} ${FAKE_CODEX}\ntracker:\n`));
      spawnSync("git", ["add", "-A"], { cwd: f.root });
      spawnSync("git", ["commit", "-qm", "fargate"], { cwd: f.root });

      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, env: aws.env });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying", JSON.stringify(unit));
      if (unit.kind === "verifying") assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });
      assert.match(spawnSync("git", ["show", "tera/CERT-1:built.txt"], { cwd: f.root, encoding: "utf8" }).stdout, /^ok$/m);

      const runs = aws.calls().filter((c) => c.includes("run-task"));
      assert.equal(runs.length, 2, "the session, then the gate");
      for (const c of runs) {
        const arg = (n: string) => c[c.indexOf(n) + 1]!;
        assert.equal(arg("--task-definition"), "tera-session:7");
        assert.deepEqual(JSON.parse(arg("--network-configuration")), { awsvpcConfiguration: { subnets: ["subnet-a"], securityGroups: ["sg-1"], assignPublicIp: "DISABLED" } });
        const env = (JSON.parse(arg("--overrides")) as { containerOverrides: { environment: { name: string; value: string }[] }[] }).containerOverrides[0]!.environment;
        assert.ok(env.every((e) => !/secret|token|key/i.test(e.name)), "no credential travels in the task's overrides");
        assert.match(env.find((e) => e.name === "TERA_IN")!.value, /^s3:\/\/tera-work\/terafactory\/tera-cert-1\//);
      }
      const objects = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? objects(join(dir, e.name)) : [join(dir, e.name)])) : []);
      assert.deepEqual(objects(join(aws.state, "s3")), [], "the bucket keeps nothing after the unit");
      const runsDir = join(runtimeDir(f.root), "runs");
      const d = join(runsDir, readdirSync(runsDir)[0]!, "attempts", "CERT-1", "1");
      const record = JSON.parse(readFileSync(join(d, readdirSync(d).find((x) => x.startsWith("provenance-attempt-"))!), "utf8")) as { runner: { kind: string; image_digest: string } };
      assert.deepEqual([record.runner.kind, record.runner.image_digest], ["fargate", `sha256:${"d".repeat(64)}`]);
      assert.ok(existsSync(join(d, "transcript")));
    } finally {
      f.cleanup();
    }
  });
});
