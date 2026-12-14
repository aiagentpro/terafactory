// (ADR-069): a baseline exception lets a person merge a unit past a
// required check that fails the same way on its base, while that check's
// fix is open. Offered only with the fix open (D1) and a detailed
// comparison (D2); never a verdict (never CERTIFIED): the certificate lists it and
// terafactory/certify stays failure (D3); granted by an operator, by two
// when policy says (D4); void once anything it was granted for changes
// (D5); a person's merge ends the unit superseded (D6).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { comparison, exceptionsInForce, grantExceptionNow, whyVoid, type ExceptionPolicy } from "../../cli/src/certify/exception.ts";
import { checkRunConclusion, renderCheckRunSummary } from "../../cli/src/certify/publish.ts";
import { ControlError } from "../../cli/src/services/control.ts";
import { fileFixNow } from "../../cli/src/services/file-fix.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { canonicalDigest } from "../../cli/src/runtime/canonical-json.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import type { PayloadCertifyExceptionGranted } from "../../cli/src/types/generated/events/certify-exception-granted.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { RecoveryControls, resultText } from "../../floor-client/src/components/Controls.tsx";
import { startFloor } from "../floor/helpers.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const LEAD = { id: "lead", roles: ["reviewer" as const], provider: "local" as const };
const SCHED = { kind: "system" as const, component: "scheduler" };
const VERIFIER = { kind: "system" as const, component: "verifier" };
const GATE = "command.typecheck";
const POLICY = `sha256:${"c".repeat(64)}`;
const FAILURES = ["legacy.ts: Cannot find module 'legacy'. [TS2307]"];

function git(root: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

/** DEMO-1 halted baseline_failing on the type check, its failures compared with the base (detailed unless said), on branch tera/DEMO-1. */
function project(detailed = true): { root: string; subject: { commit: string; tree: string; base: string }; policy: ExceptionPolicy; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-exception-"));
  writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-1] Export the report\n");
  writeFileSync(join(root, ".gitignore"), ".terafactory/\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "c0");
  const base = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "-b", "tera/DEMO-1");
  writeFileSync(join(root, "export.ts"), "export const report = 1;\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "the change");
  const subject = { commit: git(root, "rev-parse", "HEAD"), tree: git(root, "rev-parse", "HEAD^{tree}"), base };
  git(root, "checkout", "-q", "main");
  const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-1"), deliveryId: "d", title: "Export the report", relationship: { requester: "op", assignees: [] } });
  run.registry.transitionUnit("DEMO-1", "planned", SCHED);
  run.registry.transitionUnit("DEMO-1", "building", SCHED);
  run.registry.recordUnitEvent("DEMO-1", "gate.compared_with_base", comparison(GATE, subject, detailed ? FAILURES : undefined, detailed ? FAILURES : null, { outcome: "FAIL", failures: FAILURES }), VERIFIER);
  run.registry.recordHalt("DEMO-1", { code: "baseline_failing", gate: GATE }, SCHED);
  const policy: ExceptionPolicy = { defaultBranch: "main", policyDigest: POLICY, twoPerson: false, freshnessTtlS: 86_400, now: () => new Date("2026-09-29T12:00:00Z") };
  return { root, subject, policy, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const fixContext = { tracker: { kind: "kanban" as const, kanbanPath: "kanban.md", backlogStates: [], activeState: "Ready", keyPrefix: "DEMO" }, defaultBranch: "main", gitHost: "none" };

const grants = (root: string): PayloadCertifyExceptionGranted[] => loadFactoryEvents(root).filter((e) => e.type === "certify.exception_granted").map((e) => e.payload as unknown as PayloadCertifyExceptionGranted);
const refused = (mode: string, text: RegExp) => (e: unknown) => e instanceof ControlError && e.failure_mode === mode && text.test(e.message);

describe("granting a baseline exception (KT-211, ADR-069)", () => {
  it("is refused while no fix is open for the check (D1), then granted, resuming the unit", async () => {
    const p = project();
    try {
      assert.throws(() => grantExceptionNow(p.root, OP, "DEMO-1", p.policy), refused("control.exception_not_offered", /No fix is open for command\.typecheck on main/));
      await fileFixNow(p.root, OP, "DEMO-1", fixContext);
      assert.deepEqual(grantExceptionNow(p.root, OP, "DEMO-1", p.policy), { exception_id: grants(p.root)[0]?.exception_id, gate_id: GATE, fix: "DEMO-2", effective: true });
      const [g] = grants(p.root);
      assert.deepEqual([g!.granted_by, g!.effective, g!.subject, g!.policy_digest, g!.expires_at], [["op"], true, p.subject, POLICY, "2026-09-30T12:00:00.000Z"]);
      assert.equal(projectFactoryState(loadFactoryEvents(p.root), { now: new Date() }).units["DEMO-1"]?.state, "building", "resumed: its commit is checked again and published");
      const action = loadFactoryEvents(p.root).filter((e) => e.type === "operator_action").map((e) => e.payload as { action: string; outcome: string }).find((a) => a.action === "grant_exception");
      assert.match(action!.outcome, /granted for command\.typecheck while DEMO-2 is open; resumed/);
    } finally {
      p.cleanup();
    }
  });

  it("is refused when the comparison had only the whole check to compare (D2), or the branch moved since", async () => {
    const whole = project(false);
    try {
      await fileFixNow(whole.root, OP, "DEMO-1", fixContext);
      assert.throws(() => grantExceptionNow(whole.root, OP, "DEMO-1", whole.policy), refused("control.exception_not_offered", /only as a whole check/));
    } finally {
      whole.cleanup();
    }
    const moved = project();
    try {
      await fileFixNow(moved.root, OP, "DEMO-1", fixContext);
      git(moved.root, "checkout", "-q", "tera/DEMO-1");
      git(moved.root, "commit", "-q", "--allow-empty", "-m", "more");
      git(moved.root, "checkout", "-q", "main");
      assert.throws(() => grantExceptionNow(moved.root, OP, "DEMO-1", moved.policy), refused("control.exception_not_offered", /branch moved/));
    } finally {
      moved.cleanup();
    }
  });

  it("needs a second, different person under two_person (D4)", async () => {
    const p = project();
    try {
      await fileFixNow(p.root, OP, "DEMO-1", fixContext);
      const policy = { ...p.policy, twoPerson: true };
      assert.equal(grantExceptionNow(p.root, OP, "DEMO-1", policy).effective, false);
      assert.equal(projectFactoryState(loadFactoryEvents(p.root), { now: new Date() }).units["DEMO-1"]?.state, "halted", "one grant changes nothing yet");
      assert.throws(() => grantExceptionNow(p.root, OP, "DEMO-1", policy), refused("control.same_person", /second, different person/));
      assert.equal(grantExceptionNow(p.root, LEAD, "DEMO-1", policy).effective, true);
      assert.deepEqual(grants(p.root).map((g) => [g.granted_by, g.effective]), [[["op"], false], [["op", "lead"], true]]);
      assert.equal(new Set(grants(p.root).map((g) => g.exception_id)).size, 1, "both grants are of one exception");
    } finally {
      p.cleanup();
    }
  });
});

describe("an exception is void once anything it was granted for changes, fail-closed (D5)", () => {
  it("holds for the same subject, policy, evidence and open fix, and is void for each change", async () => {
    const p = project();
    try {
      await fileFixNow(p.root, OP, "DEMO-1", fixContext);
      grantExceptionNow(p.root, OP, "DEMO-1", p.policy);
      const g = grants(p.root)[0]!;
      const c = loadFactoryEvents(p.root).filter((e) => e.type === "gate.compared_with_base").map((e) => e.payload as never).at(-1)!;
      const q = { subject: p.subject, policyDigest: POLICY, comparison: c, openFix: "DEMO-2", now: new Date("2026-09-29T13:00:00Z") };
      assert.equal(whyVoid(g, "DEMO-1", q), null);
      assert.deepEqual([...exceptionsInForce(p.root, "DEMO-1", { subject: p.subject, policyDigest: POLICY, defaultBranch: "main", now: q.now }).inForce.keys()], [GATE]);

      assert.match(whyVoid({ ...g, fix: "DEMO-9" }, "DEMO-1", q)!, /changed after it was granted/, "tampered");
      const forged = { ...g, fix: "DEMO-9" };
      assert.match(whyVoid({ ...forged, digest: canonicalDigest({ ...forged, digest: undefined }) }, "DEMO-1", q)!, /compared again/, "re-digested, still not what it is bound to");
      assert.match(whyVoid(g, "DEMO-1", { ...q, subject: { ...p.subject, commit: "f".repeat(40) } })!, /no longer/, "another commit");
      assert.match(whyVoid(g, "DEMO-1", { ...q, subject: { ...p.subject, base: "e".repeat(40) } })!, /no longer/, "another base");
      assert.match(whyVoid(g, "DEMO-1", { ...q, policyDigest: `sha256:${"d".repeat(64)}` })!, /policy changed/);
      assert.match(whyVoid(g, "DEMO-1", { ...q, now: new Date("2026-10-01T00:00:00Z") })!, /expired/, "stale");
      assert.match(whyVoid(g, "DEMO-1", { ...q, openFix: undefined })!, /DEMO-2 is no longer open/);
      const other = comparison(GATE, p.subject, [...FAILURES, "b.ts: new error [TS1]"], [...FAILURES, "b.ts: new error [TS1]"], { outcome: "FAIL" });
      assert.match(whyVoid(g, "DEMO-1", { ...q, comparison: other })!, /compared again/, "the evidence changed");
      assert.match(whyVoid(g, "DEMO-1", { ...q, comparison: undefined })!, /compared again/, "no evidence");
    } finally {
      p.cleanup();
    }
  });
});

describe("never a verdict: the certificate lists it and terafactory/certify stays failure (D3)", () => {
  it("names the exception, who granted it and the fix, and keeps the check failed", () => {
    const certificate = {
      schema_version: "0.1.0", certificate_id: "01J", subject: { commit: "a".repeat(40), tree: "b".repeat(40), base: "c".repeat(40), repository: "" },
      policy: { ref: "main", digest: POLICY }, checks: { required: [{ gate_id: GATE, outcome: "FAIL", evidence_id: "ev1", evidence_digest: "d" }], optional: [] },
      producer: { tool: "terafactory", version: "0", environment_id: "e" }, verifier: { identity: "t", mode: "self_certified" }, inputs_digest: POLICY,
      timestamps: { verified_at: "2026-09-29T12:00:00Z", certified_at: "2026-09-29T12:00:00Z" }, eligibility_ref: null, verdict: "NOT_CERTIFIED",
      exceptions: [{ exception_id: `sha256:${"1".repeat(64)}`, gate_id: GATE, fix: "DEMO-2", granted_by: ["op", "lead"], digest: `sha256:${"2".repeat(64)}` }],
    } as unknown as Certificate;
    assert.equal(checkRunConclusion(certificate), "failure");
    const summary = renderCheckRunSummary(certificate, ["command.typecheck failed"]);
    assert.match(summary, /- `command\.typecheck`: exception granted by op and lead; fix DEMO-2/);
    assert.match(summary, /This check stays failed: merging past it is a person's decision, never terafactory's\./);
  });
});

describe("the floor control (D4, ADR-048)", () => {
  it("is offered on a baseline_failing unit to those who may grant it, and says what happened", () => {
    const allowed = { stop_unit: false, stop_line: false, recover: false, add_work: false, grant_exception: true };
    assert.match(renderToString(<RecoveryControls unitId="DEMO-1" actions={["resume"]} haltCode="baseline_failing" allowed={allowed} paused={false} />), />Grant an exception</);
    assert.doesNotMatch(renderToString(<RecoveryControls unitId="DEMO-1" actions={["resume"]} haltCode="baseline_failing" allowed={{ ...allowed, grant_exception: false }} paused={false} />), /Grant an exception/);
    assert.doesNotMatch(renderToString(<RecoveryControls unitId="DEMO-1" actions={["resume"]} haltCode="attempts_exhausted" allowed={allowed} paused={false} />), /Grant an exception/);
    assert.match(resultText({ kind: "grant-exception", unit_id: "DEMO-1" }, "exception_pending", ["DEMO-1"]), /needs a second person/);
  });

  it("is authorized server-side: an operator grants it; a reviewer, a manager and an engineer are denied", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-exception-route-"));
    const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-1"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
    run.registry.transitionUnit("DEMO-1", "planned", SCHED);
    const asked: string[] = [];
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
      grantException: async (who, unitId) => { asked.push(`${who.id}:${unitId}`); return { gate: GATE, fix: "DEMO-2", effective: true }; },
    };
    const members = [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "lead", roles: ["reviewer"] }, { id: "mgr", roles: ["executive"] }, { id: "eng", roles: ["engineer"] }];
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: members } } as never, { controls });
    const post = () => floor.call("/api/actions/grant-exception", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unit_id: "DEMO-1" }) });
    try {
      for (const id of ["lead", "mgr", "eng"]) {
        await floor.signIn(id);
        assert.equal((await post()).status, 403, id);
      }
      await floor.signIn("op");
      const r = await post();
      assert.deepEqual([r.status, JSON.parse(r.body).outcome], [202, "exception_granted"]);
      assert.deepEqual(asked, ["op:DEMO-1"]);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("through the real loop: granted, published, merged by a person (D3, D6)", () => {
  it("waits, not certified, with the exception on its certificate, then ends superseded once merged", async () => {
    const repo = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
    try {
      const config = join(repo.root, "agentic.config.yaml");
      // A type check main already fails with one error, which the change does not touch.
      writeFileSync(config, readFileSync(config, "utf8")
        .replace('test_unit: "test ! -e built.txt || grep -qx ok built.txt"', `test_unit: "test ! -e built.txt || grep -qx ok built.txt"\n    typecheck: "echo 'legacy.ts(1,1): error TS2307: Cannot find module legacy.'; exit 1"`)
        .replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, command.typecheck]"));
      git(repo.root, "commit", "-qam", "require a type check main already fails");
      const none = new NoneHarnessClient();
      const agent: HarnessClient = { run: async (u, w, pr, dg) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, pr, dg); }, resume: (i, pr) => none.resume(i, pr), stop: (i) => none.stop(i), events: (i) => none.events(i) };
      const pass = () => runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent });

      const first = await pass();
      assert.deepEqual(first.dispatched.map((d) => [d.identifier, d.kind === "halted" ? d.reason : d.kind]), [["CERT-1", "baseline_failing"]]);
      const compared = loadFactoryEvents(repo.root).filter((e) => e.type === "gate.compared_with_base").map((e) => e.payload as { gate_id: string; detailed: boolean; failures: string[] });
      assert.deepEqual(compared.map((c) => [c.gate_id, c.detailed, c.failures]), [["command.typecheck", true, ["legacy.ts: Cannot find module legacy. [TS2307]"]]]);

      await fileFixNow(repo.root, OP, "CERT-1", { ...fixContext, tracker: { ...fixContext.tracker, keyPrefix: "CERT" } });
      const trustedDigest = (await import("../../cli/src/certify/policy-ref.ts")).resolveTrustedPolicy({ repoRoot: repo.root, localBaseBranch: "main", terafactoryRoot: REPO_ROOT });
      grantExceptionNow(repo.root, OP, "CERT-1", { defaultBranch: "main", policyDigest: (await trustedDigest).digest, twoPerson: false, freshnessTtlS: 86_400 });

      const second = await pass();
      const unit = second.dispatched.find((d) => d.identifier === "CERT-1")!;
      assert.deepEqual(unit.kind === "verifying" ? unit.certification : unit, { kind: "decided", verdict: "FAILED" }, "waits, never certified");
      const certDir = join(repo.root, ".terafactory", "certificates");
      const certs = readdirSync(certDir, { recursive: true }).map(String).filter((f) => f.endsWith(".json") && !f.endsWith(".intoto.json")).map((f) => JSON.parse(readFileSync(join(certDir, f), "utf8")) as Certificate);
      assert.deepEqual(certs.at(-1)!.exceptions?.map((e) => [e.gate_id, e.fix, e.granted_by]), [["command.typecheck", "CERT-2", ["op"]]]);
      assert.equal((await pass()).dispatched.find((d) => d.identifier === "CERT-1")?.kind, "skipped", "still waiting for a person");

      git(repo.root, "merge", "-q", "--no-ff", "-m", "merge past the red type check", "tera/CERT-1");
      const third = await pass();
      const merged = third.dispatched.find((d) => d.identifier === "CERT-1")!;
      assert.deepEqual(merged.kind === "merged_with_exception" ? [merged.kind, merged.gates] : merged, ["merged_with_exception", ["command.typecheck"]]);
      const state = projectFactoryState(loadFactoryEvents(repo.root), { now: new Date() });
      assert.equal(state.units["CERT-1"]?.state, "superseded");
      const ended = loadFactoryEvents(repo.root).filter((e) => e.type === "unit.merged_with_exception").map((e) => e.payload as { exceptions: { fix: string }[] });
      assert.deepEqual(ended.map((e) => e.exceptions.map((x) => x.fix)), [["CERT-2"]]);
      assert.match(readFileSync(join(repo.root, "AGENTS.memory.md"), "utf8"), /merged past command\.typecheck, which the default branch already failed, under an exception; never certified/);
      assert.ok(runtimeDir(repo.root));
    } finally {
      repo.cleanup();
    }
  });
});
