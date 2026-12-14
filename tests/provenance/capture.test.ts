// (FR-PROV-02): a change made outside the loop gets honest provenance.
// `partial` names an agent only from what is plainly stated — a co-author
// trailer, terafactory's own author, the PR body's marker, or the agent's
// own hook — and `unknown` when nothing names one. Never inferred from
// style, never fabricated: no tool calls or cost are stated. A change the
// loop made keeps its complete record.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { captureExternalProvenance } from "../../cli/src/provenance/capture.ts";
import { contractValidator } from "../../cli/src/schema/contracts.ts";
import { runCertifyCommand } from "../../cli/src/cli/certify.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

function repo(): { root: string; base: string; commit: (msg: string, author?: string) => string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-capture-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "dev@example.com");
  git(root, "config", "user.name", "Dev");
  writeFileSync(join(root, "a.txt"), "a\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  const base = git(root, "rev-parse", "HEAD");
  let n = 0;
  return {
    root, base,
    commit: (msg, author) => {
      writeFileSync(join(root, `f${++n}.txt`), `${n}\n`);
      git(root, "add", "-A");
      git(root, ...(author ? ["-c", `user.name=${author}`] : []), "commit", "-q", "-m", msg);
      return git(root, "rev-parse", "HEAD");
    },
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("provenance for a change made outside the loop (KT-85)", () => {
  it("is unknown when nothing names an agent, and states only what git can show", () => {
    const r = repo();
    try {
      const head = r.commit("Add f1\n\nWritten with care, like claude would.");
      const { record, sources } = captureExternalProvenance({ repoRoot: r.root, subject: { commit: head, base: r.base } });
      assert.equal(record.completeness, "unknown", "style never names an agent");
      assert.equal(record.agent, undefined);
      assert.deepEqual(sources, []);
      assert.deepEqual(record.execution.files_written, ["f1.txt"]);
      assert.equal(record.execution.commits[0]!.sha, head);
      assert.equal(record.execution.tool_calls, undefined, "tool calls cannot be recovered, so none are stated");
      assert.equal(record.execution.cost, undefined, "cost cannot be recovered, so none is stated");
      assert.equal(contractValidator().check("provenance.schema.yaml", record).ok, true);
    } finally {
      r.done();
    }
  });

  it("is partial with the agent a co-author trailer or terafactory's own author names", () => {
    const r = repo();
    try {
      const trailer = r.commit("Add f1\n\nCo-authored-by: Claude <noreply@anthropic.com>");
      const t = captureExternalProvenance({ repoRoot: r.root, subject: { commit: trailer, base: r.base } });
      assert.deepEqual([t.record.completeness, t.record.agent?.id, t.sources], ["partial", "claude-code", ["co_author_trailer"]]);
      const own = r.commit("Add f2", "codex (terafactory)");
      const o = captureExternalProvenance({ repoRoot: r.root, subject: { commit: own, base: trailer } });
      assert.deepEqual([o.record.completeness, o.record.agent?.id, o.sources], ["partial", "codex", ["terafactory_author"]]);
    } finally {
      r.done();
    }
  });

  it("reads the PR body's marker and the agent's own hook, and names no agent when two are named", () => {
    const r = repo();
    try {
      const head = r.commit("Add f1");
      const pr = captureExternalProvenance({ repoRoot: r.root, subject: { commit: head, base: r.base }, pr: { number: 7, body: "Summary\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)" } });
      assert.deepEqual([pr.record.completeness, pr.record.agent?.id, pr.record.unit_id, pr.sources], ["partial", "claude-code", "pr-7", ["pr_body_marker"]]);
      const hook = captureExternalProvenance({ repoRoot: r.root, subject: { commit: head, base: r.base }, hookAgents: ["opencode"] });
      assert.deepEqual([hook.record.agent?.id, hook.sources], ["opencode", ["agent_hook"]]);
      const two = r.commit("Add f2\n\nCo-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Codex <codex@example.com>");
      const both = captureExternalProvenance({ repoRoot: r.root, subject: { commit: two, base: head } });
      assert.equal(both.record.completeness, "unknown");
      assert.equal(both.record.agent, undefined, "which of two made the change cannot be told");
    } finally {
      r.done();
    }
  });

  it("still requires tool calls and cost on a complete record", () => {
    const r = repo();
    try {
      const head = r.commit("Add f1");
      const { record } = captureExternalProvenance({ repoRoot: r.root, subject: { commit: head, base: r.base } });
      assert.equal(contractValidator().check("provenance.schema.yaml", { ...record, completeness: "complete" }).ok, false);
    } finally {
      r.done();
    }
  });
});

describe("certify binds the right provenance (KT-85)", () => {
  const quiet = async <T,>(fn: () => Promise<T>): Promise<{ value: T; out: string }> => {
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => (out.push(String(c)), true)) as typeof process.stdout.write;
    try {
      return { value: await fn(), out: out.join("") };
    } finally {
      process.stdout.write = write;
    }
  };

  it("labels a change made outside the loop partial, and one the loop made complete", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");
      // Outside the loop: a person and Claude on a branch.
      git(f.root, "checkout", "-q", "-b", "outside");
      writeFileSync(join(f.root, "built.txt"), "ok\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "Build it by hand\n\nCo-authored-by: Claude <noreply@anthropic.com>");
      const outside = git(f.root, "rev-parse", "HEAD");
      const ext = await quiet(() => runCertifyCommand(["--subject", outside, "--policy-ref", "main:agentic.config.yaml", "--json"], f.root));
      const extJson = JSON.parse(ext.out) as { certificate: { provenance?: { completeness: string } }; provenance_capture?: { agent: string; path: string } };
      assert.equal(extJson.certificate.provenance?.completeness, "partial");
      assert.equal(extJson.provenance_capture?.agent, "claude-code");
      assert.match(readFileSync(join(f.root, extJson.provenance_capture!.path), "utf8"), /"completeness":"partial"/);

      // Through the loop: its own complete record is bound, never a reconstruction.
      git(f.root, "checkout", "-q", "main");
      const none = new NoneHarnessClient();
      const agent: HarnessClient = { run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); }, resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i) };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      const loopCommit = git(f.root, "rev-parse", "tera/CERT-1");
      const own = await quiet(() => runCertifyCommand(["--subject", loopCommit, "--policy-ref", "main:agentic.config.yaml", "--json"], f.root));
      const ownJson = JSON.parse(own.out) as { certificate: { provenance?: { completeness: string } }; provenance_capture?: unknown };
      assert.equal(ownJson.certificate.provenance?.completeness, "complete");
      assert.equal(ownJson.provenance_capture, undefined);
    } finally {
      f.cleanup();
    }
  });
});

describe("hook output as a provenance source (KT-85)", () => {
  it("takes the agent from harness.hook / harness.activity actors only", async () => {
    const { agentsInHookEvents } = await import("../../cli/src/cli/certify.ts");
    const log = [
      { type: "harness.hook", actor: { kind: "harness", id: "claude-code" } },
      { type: "harness.activity", actor: { kind: "harness", id: "claude-code" } },
      { type: "unit.state_changed", actor: { kind: "harness", id: "codex" } },
      { type: "harness.hook", actor: { kind: "operator", id: "codex" } },
      { type: "harness.hook", actor: { kind: "harness", id: "copilot" } },
    ].map((e) => JSON.stringify(e)).join("\n");
    assert.deepEqual(agentsInHookEvents(log), ["claude-code"]);
  });
});
