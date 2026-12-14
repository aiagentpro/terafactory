// Integration test for the container runner (FR-RUNNER-01..02)
// against a real Docker daemon. Runs only with TERA_IT_DOCKER_IMAGE set to a
// digest-pinned image that has node and sh (e.g. node:22-alpine@sha256:…);
// the egress case also needs internet access. Skipped otherwise.
//
//   TERA_IT_DOCKER_IMAGE=node@sha256:<digest> npm run test:integration

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { dockerRunner } from "../../cli/src/runtime/runner/docker.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";
import { fixtureRepo } from "../examples/fixture-repo.ts";

const IMAGE = process.env.TERA_IT_DOCKER_IMAGE;
const skip = IMAGE ? false : "set TERA_IT_DOCKER_IMAGE to a digest-pinned image with node to run";
const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const policy = (docker: Partial<RunnerConfig["docker"]>): RunnerConfig => ({ by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { image: IMAGE!, env: [], egress: [], ...docker }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } });
const labelled = (id: string) => spawnSync("docker", ["ps", "-aq", "--filter", `label=tera.unit=${id}`], { encoding: "utf8" }).stdout.trim();

describe("container runner on a real daemon (integration, KT-89)", { skip }, () => {
  it("runs gates in the container with no host secrets and no network, writing only the worktree", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const runner = dockerRunner(repo.root, policy({ env: ["TERA_IT_ALLOWED"] }));
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const env = { ...process.env, TERA_IT_ALLOWED: "passed-in", TERA_IT_SECRET: "host-only-value" };
      const probe = await runner.exec(ws, [
        "echo uid=$(id -u)", "echo allowed=$TERA_IT_ALLOWED", "echo secret=${TERA_IT_SECRET:-absent}",
        "test -e /Users && echo host-home=visible || echo host-home=absent", "echo ok > built.txt",
        "(wget -q -T 5 -O- http://example.com >/dev/null 2>&1 && echo net=open) || echo net=closed",
      ].join("; "), ws.path, 120_000, env);
      assert.equal(probe.exitCode, 0, probe.output);
      assert.match(probe.output, new RegExp(`uid=${process.getuid!()}`));
      assert.match(probe.output, /allowed=passed-in/);
      assert.match(probe.output, /secret=absent/, "a host variable policy does not name never reaches the container");
      assert.match(probe.output, /host-home=absent/);
      assert.match(probe.output, /net=closed/);
      spawnSync("git", ["add", "built.txt"], { cwd: ws.path });
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "built in the container"], { cwd: ws.path });
      assert.match(runner.collect(ws).diff, /\+ok/, "what the container wrote is the unit's change on the host");
      runner.destroy(ws);
      assert.equal(labelled(ws.id), "", "nothing the unit started is left");
    } finally {
      repo.cleanup();
    }
  });

  it("runs an agent session in the container over the same protocol", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const runner = dockerRunner(repo.root, policy({}));
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      // The agent must be inside the mount: the image has node, the worktree has the agent.
      writeFileSync(join(ws.path, "agent.mjs"), (await import("node:fs")).readFileSync(FAKE_CODEX));
      writeFileSync(join(ws.path, "prompt.md"), "Build it");
      const client = new CodexAppServerClient({ command: "node agent.mjs", policy: { autonomy: "medium", allowedCommands: [] }, consumerRoot: repo.root, launch: (_unit, command) => runner.launch(ws, command) });
      const result = await client.run("CERT-1", ws.path, join(ws.path, "prompt.md"), "sha256:0");
      assert.equal(result.exit_code, 0);
      assert.equal(result.terminal_state, "completed");
      runner.destroy(ws);
      assert.equal(labelled(ws.id), "");
    } finally {
      repo.cleanup();
    }
  });

  it("lets the container reach only allowlisted hosts, through the egress proxy", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      const runner = dockerRunner(repo.root, policy({ egress: ["example.com"], proxy_image: IMAGE! }));
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const fetch = (url: string) => runner.exec(ws, `wget -q -T 10 -O- ${url} >/dev/null 2>&1 && echo reached || echo refused`, ws.path, 60_000, process.env);
      assert.match((await fetch("http://example.com")).output, /reached/);
      assert.match((await fetch("http://example.org")).output, /refused/, "not on the allowlist");
      runner.destroy(ws);
      assert.equal(labelled(ws.id), "");
      assert.equal(spawnSync("docker", ["network", "inspect", `${ws.id}-net`]).status === 0, false, "the unit's network is gone");
    } finally {
      repo.cleanup();
    }
  });
});
