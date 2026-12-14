// (FR-RUNNER-01..02, design.md §11.7): the Kubernetes runner's policy
// without a cluster. A fake `kubectl` records every call and manifest, so
// what the runner asks the cluster for is asserted exactly: a pinned image;
// no service-account token, host volumes or service links; a non-root user,
// a read-only root filesystem and no capabilities; a NetworkPolicy that
// allows no egress, or only the listed CIDRs and DNS; the policy's Secret as
// the only credentials. What it cannot honour — an unpinned image, no rights,
// a policy the cluster never enforces — is runner_policy_unsupported. The
// real-cluster test is tests/integration/kubernetes-runner.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { kubernetesRunner } from "../../cli/src/runtime/runner/kubernetes.ts";
import { RunnerUnsupportedError } from "../../cli/src/runtime/runner/runner.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";
import { fixtureRepo } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE = resolve(import.meta.dirname, "fake-kubectl.mjs");
const IMAGE = `registry.example.test/tera-session@sha256:${"c".repeat(64)}`;

function fake(env: Record<string, string> = {}) {
  const state = mkdtempSync(join(tmpdir(), "tera-fake-kube-"));
  const bin = join(state, "kubectl");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o755);
  const read = (f: string) => (existsSync(join(state, f)) ? readFileSync(join(state, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { kubectl: bin, env: { ...process.env, FAKE_KUBE_STATE: state, ...env }, calls: () => read("calls.jsonl") as string[][], applied: () => read("applied.jsonl") as { items: Record<string, unknown>[] }[] };
}
const policy = (k: Partial<RunnerConfig["kubernetes"]> = {}): RunnerConfig => ({
  by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [] }, github_actions: { workflow: "terafactory-session.yml" },
  kubernetes: { context: "prod", namespace: "factory", image: IMAGE, egress_cidrs: [], ...k }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" },
});
const refuses = (fn: () => unknown, why: RegExp) => assert.throws(fn, (e: unknown) => e instanceof RunnerUnsupportedError && e.failure_mode === "runner_policy_unsupported" && why.test(e.message));

describe("the Kubernetes runner's policy (KT-91)", () => {
  it("refuses an unpinned image and a namespace it has no rights in", () => {
    const f = fake();
    refuses(() => kubernetesRunner("/repo", policy({ image: "tera-session:latest" }), f.env, { kubectl: f.kubectl }), /pinned by digest/);
    const denied = fake({ FAKE_KUBE_CAN: "no" });
    refuses(() => kubernetesRunner("/repo", policy(), denied.env, { kubectl: denied.kubectl }), /may not create pods in namespace factory/);
  });

  it("asks for a locked-down pod and a NetworkPolicy with no egress, in the named context and namespace", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fake();
    try {
      const runner = kubernetesRunner(repo.root, policy({ env_secret: "agent-env", memory: "2Gi" }), f.env, { kubectl: f.kubectl });
      const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
      assert.deepEqual([ws.kind, ws.id, ws.image], ["kubernetes", "tera-cert-1", IMAGE]);
      const [list] = f.applied();
      const pod = list!.items.find((i) => i.kind === "Pod") as { spec: Record<string, unknown> & { containers: Record<string, unknown>[]; volumes: { emptyDir?: unknown; hostPath?: unknown }[] } };
      const np = list!.items.find((i) => i.kind === "NetworkPolicy") as { spec: { policyTypes: string[]; egress: unknown[]; ingress: unknown[]; podSelector: unknown } };
      assert.equal(pod.spec.automountServiceAccountToken, false);
      assert.equal(pod.spec.enableServiceLinks, false);
      assert.deepEqual(pod.spec.securityContext, { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } });
      const c = pod.spec.containers[0]!;
      assert.equal(c.image, IMAGE);
      assert.deepEqual(c.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
      assert.deepEqual(c.envFrom, [{ secretRef: { name: "agent-env" } }]);
      assert.deepEqual(c.resources, { limits: { memory: "2Gi" } });
      assert.ok(pod.spec.volumes.every((v) => v.emptyDir && !v.hostPath), "no host volume");
      assert.deepEqual(np.spec, { podSelector: { matchLabels: { "tera.unit": "tera-cert-1" } }, policyTypes: ["Ingress", "Egress"], ingress: [], egress: [] });
      for (const call of f.calls()) assert.deepEqual(call.slice(0, 4), ["--context", "prod", "--namespace", "factory"]);
      assert.ok(f.calls().some((c2) => c2.includes("exec") && c2.join(" ").includes("KUBERNETES_SERVICE_HOST")), "enforcement is checked before any session");
      runner.destroy(ws);
      assert.ok(f.calls().some((c2) => c2.includes("delete") && c2.includes("tera.unit=tera-cert-1")));
    } finally {
      repo.cleanup();
    }
  });

  it("allows only the listed CIDRs, and DNS so names resolve to them", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fake();
    try {
      const runner = kubernetesRunner(repo.root, policy({ egress_cidrs: ["203.0.113.0/24"] }), f.env, { kubectl: f.kubectl });
      runner.destroy(runner.prepare("CERT-1", "main", "tera/CERT-1", false));
      const np = f.applied()[0]!.items.find((i) => i.kind === "NetworkPolicy") as { spec: { egress: { to: unknown[]; ports?: unknown[] }[] } };
      assert.deepEqual(np.spec.egress[0], { to: [{ ipBlock: { cidr: "203.0.113.0/24" } }] });
      assert.deepEqual(np.spec.egress[1]!.ports, [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }]);
    } finally {
      repo.cleanup();
    }
  });

  it("refuses a cluster that never enforces the NetworkPolicy, and leaves nothing behind", () => {
    const repo = fixtureRepo(PROJECT);
    const f = fake({ FAKE_KUBE_EGRESS: "open" });
    try {
      const runner = kubernetesRunner(repo.root, policy(), f.env, { kubectl: f.kubectl, policyTimeoutMs: 3_000 });
      refuses(() => runner.prepare("CERT-1", "main", "tera/CERT-1", false), /does not enforce the unit's NetworkPolicy/);
      assert.ok(f.calls().some((c) => c.includes("delete")));
      assert.equal(existsSync(join(repo.root, ".terafactory", "runtime", "worktrees", "CERT-1")), false);
    } finally {
      repo.cleanup();
    }
  });
});
