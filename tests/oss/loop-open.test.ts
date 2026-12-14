import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import type { CommandGateOptions } from "../../cli/src/evidence/command-gate.ts";
import { extensions, ExtensionRegistry } from "../../cli/src/extension/registry.ts";
import { gateProducer } from "../../cli/src/loop/gate-producer.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const config = await loadConfigFromText("project:\n  name: t\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n", REPO_ROOT);
const policy: TrustedPolicy = { ref: "refs/heads/main:agentic.config.yaml", commit: "c", digest: "d", config };
const common = {} as CommandGateOptions;

test("with nothing registered the loop runs as the open edition", async () => {
  const issue = { description: "d", labels: [] as string[] };
  assert.deepEqual(extensions.ticket({ unitId: "T-1", repoRoot: "/r", workspacePath: "/w", issue, config, ask: async () => ({ ok: false, detail: "none" }) }), { prompt: {}, state: {} });
  assert.deepEqual(extensions.pairedRoots("/r", config), []);
  assert.deepEqual(extensions.derive("/w", config), []);
  assert.equal(extensions.criteria(config, null), null);
  assert.deepEqual(extensions.criteria(config, []), []);
  assert.equal(extensions.scenarios({ repoRoot: "/r", config, description: "d" }), undefined);
  assert.deepEqual(extensions.reportFields([]), {});
  assert.deepEqual(extensions.gateIds(policy), []);
  assert.deepEqual(await extensions.rerunGate(policy, "ext.impact", common, {}), []);
  assert.equal(extensions.holds({ identifier: "T-1", description: "d" }, config), false);
  assert.equal(gateProducer(policy, "ext.impact"), "host");
});

test("a gate family's own rerun is used for a stale record, and its run otherwise", async () => {
  const calls: string[] = [];
  const r = new ExtensionRegistry();
  r.register({ id: "a", gates: { owns: (_p, id) => id === "a.one", ids: () => ["a.one"], run: async () => { calls.push("run"); return []; }, rerun: async () => { calls.push("rerun"); return []; } } });
  r.register({ id: "b", gates: { owns: (_p, id) => id === "b.one", ids: () => ["b.one"], run: async () => { calls.push("b-run"); return []; } } });
  await r.rerunGate(policy, "a.one", common, {});
  await r.rerunGate(policy, "b.one", common, {});
  assert.deepEqual(calls, ["rerun", "b-run"]);
});

test("each extension's criteria hook is applied in turn and its unavailable providers are reported", async () => {
  const r = new ExtensionRegistry();
  r.register({ id: "a", criteria: (_c, cs) => (cs ?? []).map((c) => ({ ...c, then: `${c.then}+a` })), unit: async () => ({ unavailable: [{ id: "g", reason: "graph_missing" }] }) });
  const marked = r.criteria(config, [{ ac_id: "AC-1", given: "g", when: "w", then: "t", check: "x", priority: "must" }]);
  assert.equal(marked![0]!.then, "t+a");
  const got = await r.unit({ unitId: "T-1", repoRoot: "/r", workspacePath: "/w", issue: { description: "", labels: [] }, env: {} });
  assert.deepEqual(got.unavailable, [{ id: "g", reason: "graph_missing" }]);
});
