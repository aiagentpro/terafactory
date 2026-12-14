// Integration test for the Kubernetes runner (FR-RUNNER-01..02)
// against a real cluster. Runs only with TERA_IT_K8S_CONTEXT (a kube
// context whose network plugin enforces NetworkPolicy, e.g. kind) and
// TERA_IT_K8S_IMAGE (factory/runner/kubernetes/Dockerfile built from this
// checkout, pushed where the cluster can pull it, by digest). It works in a
// throwaway namespace it deletes at the end.
//
//   TERA_IT_K8S_CONTEXT=kind-tera-it TERA_IT_K8S_IMAGE=localhost:5001/tera-session@sha256:… npm run test:integration

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { kubernetesRunner } from "../../cli/src/runtime/runner/kubernetes.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const CONTEXT = process.env.TERA_IT_K8S_CONTEXT;
const IMAGE = process.env.TERA_IT_K8S_IMAGE;
const skip = CONTEXT && IMAGE ? false : "set TERA_IT_K8S_CONTEXT and TERA_IT_K8S_IMAGE to run";
const NAMESPACE = `tera-it-${Date.now().toString(36)}`;
const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const kubectl = (...args: string[]) => spawnSync("kubectl", ["--context", CONTEXT!, ...args], { encoding: "utf8" });
const policy = (k: Partial<RunnerConfig["kubernetes"]> = {}): RunnerConfig => ({
  by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [] }, github_actions: { workflow: "terafactory-session.yml" },
  kubernetes: { context: CONTEXT!, namespace: NAMESPACE, image: IMAGE!, egress_cidrs: [], ...k }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" },
});
const connectProbe = (host: string) => `node -e "const s=require('net').connect(80,'${host}');s.on('connect',()=>{console.log('${host}=open');process.exit(0)});s.on('error',()=>{console.log('${host}=closed');process.exit(0)});setTimeout(()=>{console.log('${host}=closed');process.exit(0)},5000)"`;

/** The certifiable project, its agent a fake Codex inside the workspace (the image has node, the workspace has the agent). */
function project(runner?: "kubernetes"): ReturnType<typeof fixtureRepo> {
  const f = fixtureRepo(PROJECT);
  mkdirSync(join(f.root, ".tera-it"), { recursive: true });
  copyFileSync(FAKE_CODEX, join(f.root, ".tera-it", "agent.mjs"));
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it WRITE_BUILT\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = join(f.root, "agentic.config.yaml");
  const runnerPolicy = `runner:\n  kubernetes:\n    context: ${CONTEXT}\n    namespace: ${NAMESPACE}\n    image: ${IMAGE}\n`;
  writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none\n", `  harness: codex\n${runner ? `  runner: ${runner}\n` : ""}`) + (runner ? runnerPolicy : ""));
  const workflow = join(f.root, "WORKFLOW.md");
  writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", "agent:\n  commands:\n    codex: node .tera-it/agent.mjs\ntracker:\n"));
  spawnSync("git", ["add", "-A"], { cwd: f.root });
  spawnSync("git", ["commit", "-qm", "setup"], { cwd: f.root });
  return f;
}

describe("Kubernetes runner on a real cluster (integration, KT-91)", { skip }, () => {
  before(() => {
    assert.equal(kubectl("create", "namespace", NAMESPACE).status, 0);
    assert.equal(kubectl("-n", NAMESPACE, "create", "secret", "generic", "agent-env", "--from-literal=TERA_IT_TOKEN=from-the-secret").status, 0);
  });
  after(() => kubectl("delete", "namespace", NAMESPACE, "--wait=false"));

  it("runs a unit through the loop in a pod and certifies it", { timeout: 15 * 60_000 }, async () => {
    const f = project("kubernetes");
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying", JSON.stringify(unit));
      if (unit.kind === "verifying") assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });
      assert.match(spawnSync("git", ["show", "tera/CERT-1:built.txt"], { cwd: f.root, encoding: "utf8" }).stdout, /^ok$/m, "the agent's edit in the pod is the unit's commit");
      const runs = join(runtimeDir(f.root), "runs");
      const d = join(runs, readdirSync(runs)[0]!, "attempts", "CERT-1", "1");
      const record = JSON.parse(readFileSync(join(d, readdirSync(d).find((x) => x.startsWith("provenance-attempt-"))!), "utf8")) as { runner: { kind: string; image_digest: string } };
      assert.deepEqual([record.runner.kind, record.runner.image_digest], ["kubernetes", IMAGE!.slice(IMAGE!.indexOf("@") + 1)]);
      assert.equal(kubectl("-n", NAMESPACE, "get", "pod,networkpolicy", "-l", "tera.unit", "-o", "name").stdout.trim(), "", "nothing the unit started is left");
    } finally {
      f.cleanup();
    }
  });

  it("gives the session no token, no host, no root, no writable image, only its Secret, and no network", { timeout: 10 * 60_000 }, async () => {
    const f = project();
    try {
      const runner = kubernetesRunner(f.root, policy({ env_secret: "agent-env" }), { ...process.env, TERA_IT_HOST_ONLY: "host-value" });
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      const probe = await runner.exec(ws, [
        "echo uid=$(id -u)", "test -e /var/run/secrets/kubernetes.io/serviceaccount && echo token=present || echo token=absent",
        "touch /usr/probe 2>/dev/null && echo rootfs=writable || echo rootfs=read-only", "echo secret=$TERA_IT_TOKEN", "echo host=${TERA_IT_HOST_ONLY:-absent}",
        connectProbe("1.1.1.1"),
      ].join("; "), ws.path, 5 * 60_000, process.env);
      assert.equal(probe.exitCode, 0, probe.output);
      for (const line of ["uid=1000", "token=absent", "rootfs=read-only", "secret=from-the-secret", "host=absent", "1.1.1.1=closed"]) assert.match(probe.output, new RegExp(line.replace(/\./g, "\\.")), probe.output);
      assert.equal(JSON.parse(kubectl("-n", NAMESPACE, "get", "pod", ws.id, "-o", "json").stdout).spec.containers[0].image, IMAGE);
      runner.destroy(ws);
      assert.equal(kubectl("-n", NAMESPACE, "get", "pod,networkpolicy", "-l", `tera.unit=${ws.id}`, "-o", "name").stdout.trim(), "");
    } finally {
      f.cleanup();
    }
  });

  it("lets the pod reach only the CIDRs policy lists", { timeout: 10 * 60_000 }, async () => {
    const f = project();
    try {
      const runner = kubernetesRunner(f.root, policy({ egress_cidrs: ["1.1.1.1/32"] }));
      const ws = runner.prepare("CERT-2", "main", "tera/CERT-2", false);
      const probe = await runner.exec(ws, `${connectProbe("1.1.1.1")}; ${connectProbe("1.0.0.1")}`, ws.path, 5 * 60_000, process.env);
      assert.match(probe.output, /1\.1\.1\.1=open/, probe.output);
      assert.match(probe.output, /1\.0\.0\.1=closed/, "the same service on an address not listed stays out of reach");
      runner.destroy(ws);
    } finally {
      f.cleanup();
    }
  });
});
