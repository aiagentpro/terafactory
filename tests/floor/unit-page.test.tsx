// W6-FLOOR-002 the unit page: eight sections, each gated per role.
// docs/design.md §13.6-§13.7; FR-FLOOR-02.

import { forgetRecordedReads } from "../../cli/src/floor/audit.ts";
import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { contractValidator, describeContractErrors } from "../../cli/src/schema/contracts.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { UnitPage, TABS } from "../../floor-client/src/components/UnitPage.tsx";
import { withApproval } from "../../cli/src/floor/unit-detail.ts";
import type { UnitDetail } from "../../cli/src/types/generated/unit-detail.ts";
import { seedSampleFloor, seedUnitDetails } from "./sample-floor.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

function valid(detail: unknown): void {
  const check = contractValidator().check("unit-detail.schema.yaml", detail);
  assert.equal(check.ok, true, check.ok ? "" : describeContractErrors(check.errors));
}
const reads = (root: string, run: string): string[] =>
  readEventLog(eventsPath(join(root, ".terafactory", "runtime", "runs", run))).filter((e) => e.type === "operator.sensitive_read").map((e) => (e.payload as { field_class: string }).field_class);

describe("unit detail API", () => {
  let root: string;
  let floor: TestFloor;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-unit-"));
    seedSampleFloor(root);
    seedUnitDetails(root);
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }, { id: "opmgr", roles: ["admin", "engineering_lead", "executive"] }] } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("says how certified work reaches the default branch, from factory.auto_merge as configured now (KT-186)", async () => {
    for (const auto of [false, true]) {
      const f = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }] } }, {
        context: { project: { name: "demo", defaultBranch: "main", trackers: [] }, workflowDigest: () => null, policy: async () => ({ digest: "sha256:0", document: { auto_merge: auto } }) },
      });
      try {
        await f.signIn("op");
        const d = JSON.parse((await f.call("/api/units/KT-201")).body) as UnitDetail;
        valid(d);
        assert.deepEqual(d.merge, { auto, branch: "tera/KT-201" });
      } finally {
        await f.close();
      }
    }
    await floor.signIn("op");
    assert.equal((JSON.parse((await floor.call("/api/units/KT-201")).body) as UnitDetail).merge, undefined, "no policy read, nothing claimed");
  });

  it("gives the operator every section of a stopped unit, each with a stated status", async () => {
    await floor.signIn("op");
    const r = await floor.call("/api/units/KT-201");
    assert.equal(r.status, 200);
    const d = JSON.parse(r.body) as UnitDetail;
    valid(d);
    const s = d.sections;
    assert.equal(s.spec.status, "available");
    assert.deepEqual(s.spec.criteria?.map((c) => c.ac_id), ["AC-1", "AC-2", "AC-3"]);
    assert.equal(s.gates.status, "available");
    assert.ok(s.gates.items?.every((g) => g.evidence_id), "an operator reads evidence ids");
    assert.equal(s.transcript.status, "available");
    assert.deepEqual(s.transcript.attempts?.map((a) => a.attempt_no), [1, 2, 3]);
    assert.ok(s.transcript.attempts?.[0]?.lines.some((l) => l.includes("[REDACTED:secret]")), "transcripts arrive as they were stored: redacted");
    // What ran each attempt, and the agent's own stderr where it wrote any.
    assert.deepEqual(s.transcript.attempts?.[2]?.ran_by, { station: "builder", agent: "codex", agent_version: "0.154.0", model: "gpt-5.5, high", runner: "local", permission_tier: "medium" });
    assert.deepEqual(s.transcript.attempts?.map((a) => a.agent_stderr?.length ?? 0), [0, 0, 2]);
    const page = renderToString(<UnitPage detail={d} initialTab="transcript" />);
    assert.match(page, /<dt>Agent<\/dt><dd>codex 0\.154\.0<\/dd>/);
    assert.match(page, /<dt>Permission tier<\/dt><dd>medium<\/dd>/);
    assert.match(page, /The agent.{1,6}s own output \(2 lines\)[\s\S]*sandbox denied write/);
    assert.equal(s.diff.status, "not_recorded", "no revision was recorded for this unit");
    assert.equal(s.evidence.status, "available");
    assert.deepEqual(s.evidence.records?.map((e) => e.gate_id), ["unit"]);
    assert.equal(s.halt_log.status, "available");
    assert.equal(s.halt_log.entries?.[0]?.failure_mode, "attempts_exhausted");
    assert.equal(s.plan.status, "not_recorded");
    assert.equal(s.memory.status, "not_recorded");
    assert.equal(d.unit.halt?.halt_code, "attempts_exhausted");
  });

  it("records the transcript and evidence reads before they are sent, and a page re-reading them once (KT-234)", async () => {
    forgetRecordedReads();
    await floor.signIn("op");
    const before = reads(root, "RUN-KT-201").length;
    await floor.call("/api/units/KT-201");
    assert.deepEqual(reads(root, "RUN-KT-201").slice(before).sort(), ["evidence_full", "transcript"]);
    for (let i = 0; i < 5; i++) await floor.call("/api/units/KT-201");
    assert.equal(reads(root, "RUN-KT-201").length, before + 2, "the page re-reading every few seconds is the same read");
  });

  it("shows transcript, evidence and gates to an operator who is also a manager, and records the reads (ADR-113)", async () => {
    await floor.signIn("opmgr");
    const before = reads(root, "RUN-KT-201").length;
    const d = JSON.parse((await floor.call("/api/units/KT-201")).body) as UnitDetail;
    valid(d);
    assert.notEqual(d.sections.transcript.status, "withheld");
    assert.notEqual(d.sections.evidence.status, "withheld");
    assert.notEqual(d.sections.gates.status, "withheld");
    assert.ok(reads(root, "RUN-KT-201").length > before, "each sensitive read is still recorded");
  });

  it("refuses a unit in a run the viewer may not see, and says when a unit does not exist", async () => {
    await floor.signIn("mgr");
    assert.equal((await floor.call("/api/units/KT-201")).status, 403);
    await floor.signIn("op");
    const missing = await floor.call("/api/units/NOPE-1");
    assert.equal(missing.status, 404);
    assert.equal(JSON.parse(missing.body).failure_mode, "floor.not_found");
  });
});

describe("a page of a unit held only for a signature (KT-514)", () => {
  it("carries the roles it waits for, only when it is halted and a signature is all it lacks", () => {
    const base = { schema_version: 1, unit_id: "ACQA-17", run_id: "R", source: "tracker:jira:ACQA-17", unit: { run_id: "R", state: "halted", station: "Testing" }, sections: {} } as never as UnitDetail;
    const approval = { roles: ["change_approver", "risk_owner"], since: "2026-10-14T11:28:19.000Z", only_sign_offs: true };
    assert.deepEqual(withApproval(base, approval).unit.awaiting_approval, { roles: ["change_approver", "risk_owner"], since: approval.since });
    assert.equal(withApproval(base, { ...approval, only_sign_offs: false }).unit.awaiting_approval, undefined, "other checks also fail: it is a stop");
    assert.equal(withApproval(base, undefined).unit.awaiting_approval, undefined);
    assert.equal(withApproval({ ...base, unit: { ...base.unit, state: "building" } } as UnitDetail, approval).unit.awaiting_approval, undefined, "a unit at work is not waiting");
  });
});

describe("unit detail diff", () => {
  it("shows the files and patch between the unit's recorded base and head", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-unit-diff-"));
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
    git("add", ".");
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    const runDir = join(root, ".terafactory", "runtime", "runs", "RUN-D");
    mkdirSync(runDir, { recursive: true });
    const W = { kind: "system" as const, component: "merge_queue" };
    RunRegistry.create(runDir, "tracker:jira:D-1", W, undefined, { runId: "RUN-D" }).recordUnitEvent("D-1", "merge.rebased", { base, head }, W);
    const floor = await startFloor(root);
    await floor.signIn("local-admin");
    const d = JSON.parse((await floor.call("/api/units/D-1")).body) as UnitDetail;
    await floor.close();
    rmSync(root, { recursive: true, force: true });
    assert.equal(d.sections.diff.status, "available");
    assert.deepEqual(d.sections.diff.files, [{ path: "a.ts", added: 1, removed: 1 }, { path: "b.ts", added: 1, removed: 0 }]);
    assert.match(d.sections.diff.patch ?? "", /\+export const a = 2;/);
  });
});

describe("unit page rendering", () => {
  const detail = (over: Partial<UnitDetail["sections"]> = {}): UnitDetail => ({
    schema_version: 1, unit_id: "KT-201", run_id: "RUN-KT-201", source: "tracker:jira:KT-201",
    unit: { run_id: "RUN-KT-201", state: "halted", station: "Testing", halted_from: "verifying", halt: { halt_code: "attempts_exhausted", gate: "unit", loop_count: 3, recovery_actions: ["correct_input", "change_policy"] }, agent: "codex", attempts: [{ attempt_no: 1, terminal_state: "x" }], cost: { usd: 5.4 }, certificate_id: null, pr: null },
    sections: {
      report: { status: "withheld" }, spec: { status: "not_recorded" }, inspection: { status: "not_recorded" }, gates: { status: "available", items: [{ gate_id: "unit", outcome: "FAIL" }] }, timeline: { status: "withheld" }, transcript: { status: "withheld" }, instructions: { status: "withheld" },
      diff: { status: "not_recorded" }, evidence: { status: "withheld" }, halt_log: { status: "not_recorded" }, plan: { status: "not_recorded" }, memory: { status: "not_recorded" },
      ...over,
    },
  });

  it("links a certified unit's certificate to its signed record (KT-182)", () => {
    const d = detail();
    const html = renderToString(<UnitPage detail={{ ...d, unit: { ...d.unit, state: "certified", certificate_id: "cert-KT-201" } }} />);
    assert.match(html, /<dt>Certificate<\/dt><dd><a[^>]*href="\/records\/cert-KT-201"[^>]*>cert-KT-201<\/a>/);
  });

  it("says in words why a unit is not certified, and where certified work waits when the factory does not merge it (KT-185, KT-186)", () => {
    const d = detail();
    const held = renderToString(<UnitPage detail={{ ...d, unit: { ...d.unit, state: "verifying", station: "Testing", held_reasons: ["criteria_missing", "gate_fail"] } }} />);
    assert.match(held, /Not certified yet[\s\S]*<li>the ticket has no acceptance criteria[^<]*<\/li><li>a required check failed<\/li>/);
    const waits = { ...d, unit: { ...d.unit, state: "certified" as const, station: "Certified" as const, certificate_id: "c-1" }, merge: { auto: false, branch: "tera/KT-201" } };
    assert.match(renderToString(<UnitPage detail={waits} />), /Certified\. The change waits on its branch, tera\/KT-201, for a person to merge it \(git merge tera\/KT-201/);
    assert.doesNotMatch(renderToString(<UnitPage detail={{ ...waits, merge: { auto: true, branch: "tera/KT-201" } }} />), /waits on its branch/, "the factory merges it");
  });

  it("does not show a unit that is being checked again as held, nor offer its signature again (ACQA-12)", () => {
    const d = detail();
    const report = { unit_id: "KT-201", verdict: "NOT_CERTIFIED" as const, assurance: "independently inspected by codex", signed: true, certificate_id: "C1", criteria: [], controls: [{ control_id: "soc2.cc8.1.approved", framework: "SOC 2", coverage: "NOT_PROVEN" as const, gaps: [], sign: [{ rule_id: "change_approval", role: "change_approver" }] }], gates: [], attempts: 5, duration_ms: 1, tokens: 1, left: [], summary: "" };
    const running = (({ halt: _halt, ...rest }) => rest)(d.unit);
    const back = { ...d, unit: { ...running, state: "building" as const, station: "Building" as const, held_reasons: ["control_not_proven" as const] }, sections: { ...d.sections, report: { status: "available" as const, report } } };
    const html = renderToString(<UnitPage detail={back} allowed={{ stop_unit: true, recover: true, sign_as: ["change_approver"] } as never} />);
    assert.match(html, /Being checked again\. It was held before because:/);
    assert.doesNotMatch(html, /Not certified yet/);
    assert.doesNotMatch(html, /Sign change_approval as change_approver/);
    const halted = { ...back, unit: { ...back.unit, state: "halted" as const, station: "Testing" as const, halt: d.unit.halt! } };
    assert.match(renderToString(<UnitPage detail={halted} allowed={{ stop_unit: true, recover: true, sign_as: ["change_approver"] } as never} />), /Sign change_approval as change_approver/, "a held unit still offers it");
  });

  it("shows a unit held only for a signature as waiting for approval, not stopped, and offers no recovery for it (KT-514)", () => {
    const d = detail();
    const held = { ...d, unit: { ...d.unit, halt: { halt_code: "not_certified", gate: null, loop_count: 0, recovery_actions: ["correct_input", "change_policy", "repair_environment"] as const }, awaiting_approval: { roles: ["change_approver"], since: "2026-10-14T11:28:19.000Z" } } };
    const html = renderToString(<UnitPage detail={held as never} allowed={{ stop_unit: true, recover: true } as never} />);
    assert.match(html, /Waiting for approval in Testing/);
    assert.doesNotMatch(html, />Stopped in Testing</);
    assert.match(html, /Waiting for the change approver to sign\. Every check passed/);
    assert.doesNotMatch(html, /Its checks did not certify it/);
    assert.doesNotMatch(html, />Correct input<|>Change policy<|>Repair environment</, "the recoveries are not what it needs");
    const stopped = renderToString(<UnitPage detail={{ ...held, unit: { ...held.unit, awaiting_approval: undefined } } as never} allowed={{ stop_unit: true, recover: true } as never} />);
    assert.match(stopped, /Stopped in Testing/, "without a pending signature it is still a stop");
  });

  it("shows who approved and signed a control, as which role, when and with what note (KT-515)", () => {
    const d = detail();
    const report = { unit_id: "KT-201", verdict: "CERTIFIED" as const, assurance: "independently inspected by codex", signed: true, certificate_id: "C1", criteria: [], controls: [{ control_id: "soc2.cc8.1.approved", framework: "SOC 2", coverage: "PROVEN" as const, gaps: [], sign: [{ rule_id: "change_approval", role: "change_approver", by: "vks", at: "2026-10-14T11:40:00.000Z", note: "read the seven removed assertions" }] }], gates: [], left: [] };
    const html = renderToString(<UnitPage detail={{ ...d, unit: { ...d.unit, state: "certified", station: "Certified", certificate_id: "C1" }, sections: { ...d.sections, report: { status: "available", report } } } as never} />);
    assert.match(html, /Approved and signed by vks as change approver, [^<]*: &quot;read the seven removed assertions&quot;/);
  });

  it("renders every tab as an accessible tab list, opening a stopped unit on its gates", () => {
    const html = renderToString(<UnitPage detail={detail()} />);
    assert.match(html, /role="tablist" aria-label="Unit detail"/);
    for (const [, label] of TABS) assert.ok(html.includes(`>${label.replace("&", "&amp;")}`), `tab ${label}`);
    assert.match(html, /id="tab-gates"[^>]*aria-selected="true"|aria-selected="true"[^>]*id="tab-gates"/);
    assert.match(html, /role="tabpanel" aria-labelledby="tab-gates"/);
    assert.match(html, /Failed/);
    assert.match(html, /Failed its checks on every attempt \(3 of 3\)\. Recovery: Correct input or Change policy\./);
  });

  it("opens with the end-of-run report, saying exactly what the certificate says and what is left (KT-180)", () => {
    const report = { unit_id: "KT-201", verdict: "CERTIFIED" as const, assurance: "independently inspected by codex", signed: true, certificate_id: "C1", criteria: [{ ac_id: "AC-1", priority: "must" as const, check: "command.test_unit", test: "parses dates", status: "proven" as const, holdout: "PASS" as const }, { ac_id: "AC-2", priority: "should" as const, check: "NOT_ASSESSED", status: "not_assessed" as const }], gates: [], attempts: 2, duration_ms: 1000, tokens: 10, left: [{ kind: "criterion" as const, text: "AC-2 (should): not assessed" }], summary: "Fixed the parser." };
    const html = renderToString(<UnitPage detail={detail({ report: { status: "available", report } })} />);
    assert.match(html, /aria-label="End-of-run report"[\s\S]*Certified, independently inspected by codex, signed\. Certified is not a release decision\./);
    assert.match(html, /AC-1<\/span><span>Proven<\/span><span class="muted" title="parses dates">by &quot;parses dates&quot;, holdout passed/);
    assert.match(html, /Left for a person:[\s\S]*AC-2 \(should\): not assessed/);
    assert.match(html, /What the agent says it did/);
    assert.ok(html.indexOf("End-of-run report") < html.indexOf('role="tablist"'), "the report comes before the tabs");
  });

  it("says why a section is empty: hidden for the role, or not recorded yet", () => {
    assert.match(renderToString(<UnitPage detail={detail()} initialTab="transcript" />), /Hidden for your role\./);
    assert.match(renderToString(<UnitPage detail={detail()} initialTab="plan" />), /Not recorded yet\./);
    assert.match(renderToString(<UnitPage detail={detail()} />), /Transcript<span class="visually-hidden"> \(hidden for your role\)<\/span>/);
  });
  describe("the card of a unit stopped on a limit (KT-513)", () => {
    const stopped = (may: boolean) => {
      const d = detail();
      return { ...d, limit_raise: { key: "max_attempts" as const, label: "Attempts per ticket", unit: "attempts" as const, from: 3, to: 5, may }, unit: { ...d.unit, state: "halted" as const, halt: { halt_code: "attempts_exhausted", gate: null, loop_count: 3, recovery_actions: ["change_policy" as const] } } };
    };
    it("names the limit, what it would become, and offers one action to a person who may, the amount in its confirmation", () => {
      const html = renderToString(<UnitPage detail={stopped(true)} allowed={{ stop_unit: true, recover: true } as never} />);
      assert.match(html, /stopped on its attempts per ticket of 3 attempts\. Raising it to 5 attempts/);
      assert.match(html, /Raise to 5 attempts/);
    });
    it("shows the same card read-only to anyone else", () => {
      const html = renderToString(<UnitPage detail={stopped(false)} allowed={{ stop_unit: true, recover: true } as never} />);
      assert.match(html, /Raising it to 5 attempts/);
      assert.doesNotMatch(html, /Raise to 5 attempts/);
      assert.match(html, /Only an Engineering Lead or an Admin can raise it\./);
    });
  });
});

