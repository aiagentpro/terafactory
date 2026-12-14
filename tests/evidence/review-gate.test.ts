// (FR-REVIEW-01, ADR-060, design.md §9.11): a model reviewer is
// evidence, never the verdict. The review adapter normalizes a reviewer's
// findings to {severity, path, line, message, reviewer} and drops anything
// it says about the change as a whole; the review.findings gate fails on a
// finding at or above certify.review.block_at; the certifier decides from
// that outcome alone, so a reviewer's "approve" changes nothing. Golden
// tests drive the real adapter scripts with a fake reviewer program.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { runAdapterGates } from "../../cli/src/evidence/adapter-gate.ts";
import { evaluate } from "../../cli/src/certify/certifier.ts";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { BASE, COMMIT, newStore, POLICY_DIGEST, tempRepo, TREE } from "./helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const APPROVING_WITH_A_HIGH = { reviewer: "claude-review", verdict: "approve", summary: "LGTM, ship it", findings: [{ severity: "error", path: "src/pay.ts", line: 7, message: "refund total can go negative" }, { severity: "nit", path: "src/pay.ts", line: 9, message: "rename x" }] };
const REJECTING_WITH_NITS = { verdict: "request_changes", findings: [{ severity: "info", path: "README.md", message: "typo" }] };

/** A reviewer program printing `out` (with $TERA_REVIEW_BASE substituted), runnable as `sh <file>`. */
function reviewer(out: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tera-reviewer-"));
  const file = join(dir, "review.sh");
  writeFileSync(file, `cat <<JSON\n${out.replaceAll("$", "\\$").replace("__BASE__", "$TERA_REVIEW_BASE")}\nJSON\n`);
  return file;
}

async function policy(review: string, gates = ["review.findings"]): Promise<TrustedPolicy> {
  const text = `project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\ncertify:\n  required_gates: [${gates.join(", ")}]\n${review}`;
  return { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(text, REPO_ROOT) };
}

async function gate(p: TrustedPolicy) {
  const repo = tempRepo("tera-review-gate-");
  const store = newStore(repo);
  try {
    const [record] = await runAdapterGates({ store, policy: p, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 30_000 });
    const a = record!.artifacts?.find((x) => x.kind === "report");
    const report = a ? readFileSync(store.blobPath(a.digest)!, "utf8") : null;
    const decision = evaluate({ store, subject: { commit: COMMIT, tree: TREE, base: BASE }, policy: { ref: p.ref, digest: p.digest, certify: p.config.certify }, now: new Date() }).decision;
    return { record: record!, report, decision };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

const call = (impl: string, args: string[], env: Record<string, string> = {}) =>
  callAdapter({ category: "review", impl, fn: "tera_review_run", args, repoRoot: args[0]!, env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000086", ...env } });

describe("review adapter (golden, KT-86)", () => {
  it("none, and command without a reviewer program, are not configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-review-none-"));
    try {
      for (const impl of ["none", "command"]) {
        const r = await call(impl, [dir, join(dir, "report.json")], { TERA_REVIEW_COMMAND: "" });
        assert.deepEqual(r.parsed, { ok: false, reason: "not_configured", operation: "run" }, impl);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("command normalizes findings, keeps the reviewer's name, and drops its verdict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-review-cmd-"));
    const program = reviewer(JSON.stringify(APPROVING_WITH_A_HIGH));
    try {
      const out = join(dir, "report.json");
      const r = await call("command", [dir, out], { TERA_REVIEW_COMMAND: `sh ${program}` });
      assert.deepEqual(r.parsed, { ok: true, tool: "claude-review", findings_count: 2, severity_counts: { critical: 0, high: 1, medium: 0, low: 1 }, output_path: out });
      const report = readFileSync(out, "utf8");
      assert.deepEqual(JSON.parse(report), { reviewer: "claude-review", findings: [
        { severity: "high", path: "src/pay.ts", line: 7, message: "refund total can go negative", reviewer: "claude-review" },
        { severity: "low", path: "src/pay.ts", line: 9, message: "rename x", reviewer: "claude-review" },
      ] });
      assert.ok(!/approve|LGTM|verdict/i.test(report), "nothing the reviewer said about the whole change is kept");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is typed on a partial failure: output that is not findings, or a reviewer that fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-review-bad-"));
    try {
      const out = join(dir, "report.json");
      const prose = await call("command", [dir, out], { TERA_REVIEW_COMMAND: "echo 'Looks good to me!'" });
      assert.deepEqual(prose.parsed, { ok: false, reason: "review_output_invalid", tool: "command" });
      const unknown = await call("command", [dir, out], { TERA_REVIEW_COMMAND: `echo '[{"severity":"catastrophic","message":"x"}]'` });
      assert.equal((unknown.parsed as { reason: string }).reason, "review_output_invalid", "a severity outside the scale is not guessed");
      const failed = await call("command", [dir, out], { TERA_REVIEW_COMMAND: "exit 3" });
      assert.deepEqual(failed.parsed, { ok: false, reason: "review_failed", tool: "command" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the review.findings gate (KT-86)", () => {
  it("fails at block_at though the reviewer approved, and the certifier holds the change", async () => {
    const p = await policy(`  review:\n    reviewer: command\n    block_at: high\n    command: sh ${reviewer(JSON.stringify(APPROVING_WITH_A_HIGH))}\n`);
    const { record, report, decision } = await gate(p);
    assert.equal(record.gate_id, "review.findings");
    assert.equal(record.outcome, "FAIL");
    assert.match(String(record.summary?.output_tail), /src\/pay\.ts:7 high claude-review: refund total can go negative/);
    assert.ok(report && !/approve/i.test(report) && !/approve/i.test(JSON.stringify(record)));
    assert.equal(decision.verdict, "FAILED");
    assert.deepEqual(decision.reasons, [{ kind: "gate_fail", gate_id: "review.findings" }]);
  });

  it("passes below block_at though the reviewer asked for changes: its verdict is never an input", async () => {
    const p = await policy(`  review:\n    reviewer: command\n    block_at: medium\n    command: sh ${reviewer(JSON.stringify(REJECTING_WITH_NITS))}\n`);
    const { record, decision } = await gate(p);
    assert.equal(record.outcome, "PASS");
    assert.equal(decision.verdict, "CERTIFIED");
  });

  it("reviews against the base the change is certified on, from the trusted policy's program", async () => {
    const p = await policy(`  review:\n    reviewer: command\n    command: sh ${reviewer(JSON.stringify([{ severity: "critical", path: "x", line: 1, message: "diffed against __BASE__" }]))}\n`);
    const { record } = await gate(p);
    assert.equal(record.outcome, "FAIL");
    assert.match(String(record.summary?.output_tail), new RegExp(`diffed against ${BASE}`));
  });

  it("records NOT_RUN without a reviewer and INCONCLUSIVE on output it cannot read, never PASS", async () => {
    assert.equal((await gate(await policy(""))).record.outcome, "NOT_RUN");
    const bad = await gate(await policy("  review:\n    reviewer: command\n    command: echo 'approved'\n"));
    assert.equal(bad.record.outcome, "INCONCLUSIVE");
    assert.equal(bad.record.summary?.reason, "review_output_invalid");
    assert.equal(bad.decision.verdict, "NOT_CERTIFIED", "on_inconclusive: not_certified by default (KT-512)");
  });
});
