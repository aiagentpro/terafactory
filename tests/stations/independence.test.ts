// (FR-CERT-01/02/04, FR-INSPECT-01, ADR-065, design.md §9.6,
// §9.12): the certificate says whether a different agent session inspected
// the change and by whom, recomputed from the two sessions' provenance
// records and the holdout evidence; a claim the records do not support
// fails closed; policy can require independent inspection; every surface
// words it through label.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { assuranceLabel, certificateHeadline, claimContradicted, determineIndependence, independentlyInspected } from "../../cli/src/certify/label.ts";
import { decide } from "../../cli/src/certify/decision-table.ts";
import { describeReason, runCertifyCommand } from "../../cli/src/cli/certify.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
const HOLDOUT = { "holdout/AC-1.test.sh": "grep -qx ok built.txt\n" };
const KANBAN = "## Ready\n- [CERT-1] Build it\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n";

/** An agent that writes `files` each turn; `session` stands in for the session id its client reports. */
function agent(files: Record<string, string>, session?: string): HarnessClient {
  const none = new NoneHarnessClient();
  const write = (w: string) => {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(w, path, ".."), { recursive: true });
      writeFileSync(join(w, path), body);
    }
  };
  const tag = <T extends { session_id: string }>(r: T): T => (session ? { ...r, session_id: session } : r);
  return {
    run: async (unitId, w, promptPath, digest) => {
      write(w);
      return tag(await none.run(unitId, w, promptPath, digest));
    },
    resume: async (id, promptPath) => tag(await none.resume(id, promptPath)),
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

function project(builder: string, inspector: string, certifyExtra = ""): ReturnType<typeof fixtureRepo> {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), KANBAN);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8")
    .replace("  harness: none\n", `  harness: ${builder}\n`)
    .replace("  max_attempts: 2\n", `  max_attempts: 2\n  stations:\n    schema_version: 1\n    inspector:\n      harness: ${inspector}\n      test_command: sh {file}\n`)
    .replace("  required_gates: [command.test_unit]\n", `  required_gates: [command.test_unit, holdout.acceptance]\n${certifyExtra}`));
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

function certificateOf(root: string): Certificate {
  const dir = join(root, ".terafactory", "certificates");
  const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".json") && !f.endsWith(".intoto.json"));
  assert.equal(files.length, 1, files.join(", "));
  return JSON.parse(readFileSync(join(dir, files[0]!), "utf8")) as Certificate;
}

function decided(root: string): Record<string, unknown> {
  const runs = join(runtimeDir(root), "runs");
  const e = readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl"))).find((x) => x.type === "certify.decided");
  return e!.payload as Record<string, unknown>;
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => (out.push(s), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), out: out.join("") };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

describe("independent inspection on the certificate (KT-165)", () => {
  it("records different_vendor with both agents when a Claude Code session inspected a Codex build", async () => {
    const f = project("codex", "claude-code");
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent({ "built.txt": "ok\n" }), inspectorHarness: agent(HOLDOUT, "inspector-session-1") });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying");
      if (unit.kind === "verifying") assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });
      const c = certificateOf(f.root);
      assert.deepEqual(c.inspection, {
        independence: "different_vendor", holdout_outcome: "PASS",
        builder: { agent: "codex", session_id: "none-CERT-1" }, inspector: { agent: "claude-code", session_id: "inspector-session-1" },
      });
      assert.equal(assuranceLabel(c), "independently inspected by claude-code");
      assert.match(certificateHeadline(c), /^CERTIFIED · self-certified by terafactory@.+ · independently inspected by claude-code · unsigned$/);
      assert.equal(decided(f.root).assurance, "independently inspected by claude-code");
      assert.equal(decided(f.root).independence, "different_vendor");
    } finally {
      f.cleanup();
    }
  });

  it("never says independently inspected when every passing proof is a keep: nothing about the change was proven (KT-417)", async () => {
    const f = project("codex", "claude-code");
    try {
      const keeps = { "holdout/AC-1.test.sh": "test -f agentic.config.yaml\n", "holdout/keeps.json": JSON.stringify(["AC-1"]) };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent({ "built.txt": "ok\n" }), inspectorHarness: agent(keeps, "inspector-session-1") });
      const c = certificateOf(f.root);
      assert.equal(c.inspection?.holdout_outcome, "INCONCLUSIVE");
      assert.doesNotMatch(assuranceLabel(c), /independently inspected/);
    } finally {
      f.cleanup();
    }
  });

  it("records different_session for two sessions of the same agent, and stays self-certified for one session", async () => {
    const two = project("codex", "codex");
    try {
      await runOnce({ repoRoot: two.root, terafactoryRoot: REPO_ROOT, harness: agent({ "built.txt": "ok\n" }), inspectorHarness: agent(HOLDOUT, "another-thread") });
      assert.equal(certificateOf(two.root).inspection?.independence, "different_session");
    } finally {
      two.cleanup();
    }
    const one = project("codex", "codex");
    try {
      // The same session id on both sides: no second session inspected it.
      await runOnce({ repoRoot: one.root, terafactoryRoot: REPO_ROOT, harness: agent({ "built.txt": "ok\n" }), inspectorHarness: agent(HOLDOUT) });
      const c = certificateOf(one.root);
      assert.equal(c.verdict, "CERTIFIED");
      assert.equal(c.inspection?.independence, "none");
      assert.equal(assuranceLabel(c), "self-certified");
      assert.equal(decided(one.root).assurance, "self-certified");
    } finally {
      one.cleanup();
    }
  });

  it("holds a unit NOT_CERTIFIED, with a typed reason, when policy requires independent inspection it lacks", async () => {
    const f = project("codex", "codex", "  require_independent_inspection: true\n");
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent({ "built.txt": "ok\n" }), inspectorHarness: agent(HOLDOUT) });
      const unit = dispatched[0]!;
      // Held means halted not_certified, naming the verdict.
      if (unit.kind === "halted") assert.deepEqual([unit.reason, /came back NOT_CERTIFIED/.test(unit.detail)], ["not_certified", true]);
      else assert.fail(`unit ended ${unit.kind}`);
      // The CLI recomputes the same decision from the loop's records and names the reason.
      const r = await capture(() => runCertifyCommand(["--subject", "tera/CERT-1", "--policy-ref", "main", "--identity", "ci@test"], f.root));
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /certify\.require_independent_inspection/);
    } finally {
      f.cleanup();
    }
  });

  it("fails closed on a claimed independence the records contradict, and honours one they support", async () => {
    const f = project("codex", "claude-code");
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent({ "built.txt": "ok\n" }), inspectorHarness: agent(HOLDOUT, "inspector-session-1") });
      const supported = await capture(() => runCertifyCommand(["--subject", "tera/CERT-1", "--policy-ref", "main", "--identity", "ci@test", "--claim-inspection", "different_session"], f.root));
      assert.equal(supported.code, 0, supported.out);
      assert.match(supported.out, /independently inspected by claude-code/);
    } finally {
      f.cleanup();
    }
    const same = project("codex", "codex");
    try {
      await runOnce({ repoRoot: same.root, terafactoryRoot: REPO_ROOT, harness: agent({ "built.txt": "ok\n" }), inspectorHarness: agent(HOLDOUT) });
      const r = await capture(() => runCertifyCommand(["--subject", "tera/CERT-1", "--policy-ref", "main", "--identity", "ci@test", "--claim-inspection", "different_vendor"], same.root));
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /NOT_CERTIFIED/);
      assert.match(r.out, /claimed inspection independence is more than/);
      const bad = await capture(() => runCertifyCommand(["--claim-inspection", "trust-me"], same.root));
      assert.equal(bad.code, 64);
    } finally {
      same.cleanup();
    }
  });
});

describe("the independence rule and its wording (KT-165)", () => {
  const holdout = { station: "inspector" };
  it("recomputes independence from the sessions only", () => {
    assert.equal(determineIndependence({ builder: { agent: "codex", session_id: "a" }, inspector: { agent: "claude-code", session_id: "b" }, holdout }), "different_vendor");
    assert.equal(determineIndependence({ builder: { agent: "cline", provider: "anthropic", session_id: "a" }, inspector: { agent: "opencode", provider: "openai", session_id: "b" }, holdout }), "different_vendor");
    assert.equal(determineIndependence({ builder: { agent: "cline", session_id: "a" }, inspector: { agent: "opencode", session_id: "b" }, holdout }), "different_session", "no vendor known: only the sessions differ");
    assert.equal(determineIndependence({ builder: { agent: "codex", session_id: "a" }, inspector: { agent: "codex", session_id: "a" }, holdout }), "none");
    assert.equal(determineIndependence({ builder: { agent: "codex" }, inspector: { agent: "codex" }, holdout }), "none", "unknown sessions are not different ones");
    assert.equal(determineIndependence({ builder: null, inspector: { agent: "codex", session_id: "b" }, holdout }), "none");
    assert.equal(determineIndependence({ builder: { agent: "codex", session_id: "a" }, inspector: { agent: "claude-code", session_id: "b" }, holdout: { station: "builder" } }), "none", "holdout evidence the builder produced is no inspection");
  });

  it("a claim never raises independence, only fails when it overstates it", () => {
    assert.equal(claimContradicted("different_vendor", "different_session"), true);
    assert.equal(claimContradicted("different_session", "none"), true);
    assert.equal(claimContradicted("different_session", "different_vendor"), false);
    assert.equal(claimContradicted("none", "none"), false);
  });

  it("labels as inspected only when the independent holdout passed", () => {
    const base = { verifier: { identity: "x", mode: "self_certified" as const } };
    const inspection = { independence: "different_vendor" as const, holdout_outcome: "PASS" as const, builder: { agent: "codex" }, inspector: { agent: "claude-code" } };
    assert.equal(assuranceLabel({ ...base, inspection }), "independently inspected by claude-code");
    assert.equal(assuranceLabel({ ...base, inspection: { ...inspection, holdout_outcome: "FAIL" } }), "self-certified");
    assert.equal(assuranceLabel({ ...base, inspection: { ...inspection, independence: "none" } }), "self-certified");
    // The builder's own agent, in a session that never saw the build, is said as exactly that: never "independently" (testbed AW-105).
    assert.equal(assuranceLabel({ ...base, inspection: { ...inspection, independence: "different_session", builder: { agent: "claude-code" } } }), "inspected in a separate session by claude-code");
    assert.equal(independentlyInspected({}), false);
  });

  it("the decision table names both inspection reasons, NOT_CERTIFIED", () => {
    const d = decide({ required: new Map([["command.test_unit", "PASS"]]), criteria: [], policy: { on_inconclusive: "fail", on_not_run: "fail" }, inspectionRequired: true, inspectionClaimContradicted: true });
    assert.equal(d.verdict, "NOT_CERTIFIED");
    assert.deepEqual(d.reasons.map((r) => r.kind), ["inspection_claim_contradicted", "inspection_not_independent"]);
    for (const r of d.reasons) assert.ok(describeReason(r).length > 0);
    assert.ok(existsSync(resolve(REPO_ROOT, "cli/src/certify/label.ts")));
  });
});
