// (W9-PROV-001, FR-PROV-01, design.md §9.10): every attempt leaves a
// session provenance record from what the runner observed; the certified
// attempt's record digest is bound into the certificate; the signed record
// page reads it back, and a record edited after signing no longer matches.
// Handshake shapes are the ones codex-cli 0.154 and claude-agent-acp 0.81.2
// returned on 2026-09-27.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { reportedByCodex } from "../../cli/src/harness/codex-client.ts";
import { reportedByAcp } from "../../cli/src/harness/acp-client.ts";
import { agentDefaults, latestProvenance, modelMismatch, toolCallSummary } from "../../cli/src/provenance/record.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { SessionProvenanceRecord as Provenance } from "../../cli/src/types/generated/provenance.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { recordDetail } from "../../cli/src/floor/history.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

describe("what the agent reports at the handshake (KT-84)", () => {
  it("reads Codex's version from initialize's userAgent and its model from the thread", () => {
    const init = { userAgent: "terafactory/0.154.0 (Mac OS 15.7.5; arm64) vscode/1.117.0 (terafactory; 0.1.0)", codexHome: "/h", platformFamily: "unix" };
    const thread = { id: "t1", modelProvider: "openai", model: "gpt-6-astra", reasoningEffort: "ultra" };
    assert.deepEqual(reportedByCodex(init, thread), { agent_version: "0.154.0", model: { provider: "openai", name: "gpt-6-astra", reasoning_effort: "ultra" } });
    assert.deepEqual(reportedByCodex({}, { id: "t1" }), {}, "nothing reported, nothing recorded");
  });

  it("reads an ACP agent's agentInfo and the session's model option, and guesses no provider", () => {
    const init = { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/claude-agent-acp", title: "Claude Agent", version: "0.81.2" } };
    const session = { sessionId: "s1", configOptions: [{ id: "mode", category: "mode", currentValue: "auto" }, { id: "model", category: "model", currentValue: "opus" }] };
    assert.deepEqual(reportedByAcp(init, session), { agent_version: "@agentclientprotocol/claude-agent-acp@0.81.2", model: { name: "opus" } });
    assert.deepEqual(reportedByAcp(init, { models: { currentModelId: "sonnet" } }).model, { name: "sonnet" });
    assert.deepEqual(reportedByAcp({}, undefined), {});
  });

  it("counts tool calls and policy refusals from both clients' transcripts", () => {
    const transcript = [
      "[thread/start] worktree=/w", "[approval:command] npm test -> accept", "[command] npm test status=completed exit=0",
      "[file-change] src/a.ts", "[approval:file] /etc/passwd -> decline (outside_worktree)",
      "[tool-call] Read src/a.ts", "[permission] Edit src/a.ts -> cancelled", "[agent] done",
    ].join("\n");
    assert.deepEqual(toolCallSummary(transcript), { count: 3, by_kind: { command: 1, file_change: 1, tool_call: 1 }, blocked_by_policy: 2 });
  });

  it("names a model or effort the attempt ran on that policy did not ask for, and nothing when it matched or none was asked (KT-229)", () => {
    const r = (m: Partial<Provenance>) => m as Provenance;
    assert.deepEqual(modelMismatch(r({ model_asked: { name: "sonnet", reasoning_effort: "high" }, model: { name: "opus", reasoning_effort: "high" } })), { asked: "model sonnet at reasoning effort high", ran: "model opus at reasoning effort high" });
    assert.deepEqual(modelMismatch(r({ model_asked: { reasoning_effort: "medium" } })), { asked: "reasoning effort medium", ran: "an unreported model" }, "an effort the agent never reported is not proof it was used");
    assert.equal(modelMismatch(r({ model_asked: { reasoning_effort: "medium" }, model: { name: "gpt-6", reasoning_effort: "medium" } })), null);
    assert.equal(modelMismatch(r({ model: { name: "opus" } })), null);
  });

  it("reads each agent's own default from its newest attempt that asked for no model (KT-229)", () => {
    const runs = mkdtempSync(join(tmpdir(), "tera-defaults-"));
    try {
      const put = (run: string, agent: string, model: object, asked: object | null, at: number) => {
        const dir = join(runs, run, "attempts", "SHOP-1", "1");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `provenance-attempt-${at}.json`);
        writeFileSync(path, JSON.stringify({ agent: { id: agent }, model, ...(asked ? { model_asked: asked } : {}) }));
        utimesSync(path, at, at);
      };
      put("r1", "claude-code", { name: "opus" }, null, 1000);
      put("r2", "claude-code", { name: "opus[1m]", reasoning_effort: "xhigh" }, null, 2000);
      put("r3", "claude-code", { name: "sonnet" }, { name: "sonnet" }, 3000);
      assert.deepEqual(agentDefaults(runs), { "claude-code": { name: "opus[1m]", reasoning_effort: "xhigh" } }, "the newest run on its own default; a run policy chose says nothing about it");
      assert.deepEqual(agentDefaults(join(runs, "absent")), {});
    } finally {
      rmSync(runs, { recursive: true, force: true });
    }
  });
});

function certificates(root: string): { cert: Record<string, unknown> }[] {
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith(".json") && !n.endsWith(".intoto.json") ? [join(d, n)] : []));
  return walk(join(root, ".terafactory", "certificates")).map((p) => ({ cert: JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown> }));
}

describe("the session provenance record through the loop (KT-84)", () => {
  it("writes one record per attempt, binds the certified attempt's digest, and the record page reads it back", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");
      const none = new NoneHarnessClient();
      const agent: HarnessClient = {
        run: async (u, w, p, d) => {
          writeFileSync(join(w, "built.txt"), "ok\n");
          const r = await none.run(u, w, p, d);
          return { ...r, agent_version: "0.154.0", model: { provider: "openai", name: "gpt-6-astra" }, files_written: ["built.txt"], cost: { tokens_in: 1200, tokens_out: 300, usd: 0 } };
        },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.deepEqual(dispatched.map((d) => (d.kind === "verifying" ? d.certification : d.kind)), [{ kind: "decided", verdict: "CERTIFIED" }]);
      const runId = dispatched[0]!.runId;
      const runDir = join(runtimeDir(f.root), "runs", runId);

      const latest = latestProvenance(runDir, "CERT-1")!;
      const p = latest.record;
      assert.equal(p.completeness, "complete");
      assert.deepEqual(p.model, { provider: "openai", name: "gpt-6-astra" });
      assert.equal(p.agent?.version, "0.154.0");
      assert.equal(p.runner?.kind, "local");
      assert.equal(p.runner?.isolation, "none", "the local runner's session ran with no sandbox, and its record says so (KT-462)");
      assert.match(p.inputs?.prompt_digest ?? "", /^sha256:[0-9a-f]{64}$/);
      assert.match(p.inputs?.workflow_digest ?? "", /^sha256:[0-9a-f]{64}$/);
      assert.deepEqual(p.execution.files_written, ["built.txt"]);
      assert.equal(p.execution.commits.length, 1, "the loop's attempt commit is on the record");
      assert.equal(p.execution.cost?.tokens_in, 1200);

      const cert = certificates(f.root)[0]!.cert;
      assert.deepEqual(cert["provenance"], { completeness: "complete", record_digest: latest.digest });
      assert.equal(p.inputs?.policy_digest, (cert["policy"] as { digest: string }).digest, "the record and the certificate name the same policy");

      const state = projectFactoryState(loadFactoryEvents(f.root), { now: new Date() });
      const read = async () => {
        const r = await recordDetail({ consumerRoot: f.root, state, events: loadFactoryEvents(f.root), roles: ["admin", "engineering_lead"], subjectOf: () => ({}), now: new Date() }, String(cert["certificate_id"]));
        assert.equal(r.kind, "ok");
        return Object.fromEntries((r.kind === "ok" ? r.detail.provenance ?? [] : []).map((row) => [row.field, row.value]));
      };
      const rows = await read();
      assert.equal(rows["Agent version"], "0.154.0");
      assert.equal(rows["Model"], "gpt-6-astra, from openai");
      assert.equal(rows["Runner"], "local");
      assert.equal(rows["Human interventions"], "None");
      assert.match(String(rows["Cost"]), /^1,500 tokens, \d+ s of agent time$/);
      assert.match(String(rows["Provenance record"]), /^complete, sha256:[0-9a-f]{64}$/);

      // One changed byte in the record breaks the binding the certificate signed.
      const file = join(runDir, "attempts", "CERT-1", readdirSync(join(runDir, "attempts", "CERT-1"))[0]!, `provenance-attempt-${p.attempt_no}.json`);
      writeFileSync(file, readFileSync(file, "utf8").replace('"gpt-6-astra"', '"gpt-6-astrb"'));
      const tampered = await read();
      assert.match(String(tampered["Provenance record"]), /no longer matches this certificate/);
      assert.equal(tampered["Model"], null, "a record that does not match is not shown as the change's provenance");
    } finally {
      f.cleanup();
    }
  });
});
