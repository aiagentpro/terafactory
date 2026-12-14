// W7-PERSONA-001: the seven persona views over one read model,
// each showing its PRD §8.4 "must show" and nothing on its "must not show"
// list, with fields filtered on the server. design.md §13.7.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { floorViewFor } from "../../cli/src/floor/view.ts";
import { signOff, type AuditorView, type QaRow, type QaView as QaData } from "../../cli/src/floor/persona.ts";
import type { FactoryState, UnitSummary } from "../../cli/src/types/generated/factory-state.ts";
import type { UnitDetail } from "../../cli/src/types/generated/unit-detail.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { AuditorBody, homeFor, ManagerBody, nextStep, QaBody, RequesterView, ReviewerBody, stepsFor, viewsFor } from "../../floor-client/src/components/Personas.tsx";
import type { Me } from "../../floor-client/src/api.ts";
import { seedSampleFloor, seedUnitDetails } from "./sample-floor.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const unit = (over: Partial<UnitSummary>): UnitSummary => ({ run_id: "R", state: "verifying", station: "Testing", ...over });

describe("persona view logic", () => {
  it("sends each role to its own view, and the operator to the floor", () => {
    assert.equal(homeFor(["engineering_lead", "executive"]), "/");
    assert.equal(homeFor(["stakeholder"]), "/views/requests");
    assert.equal(homeFor(["executive", "auditor"]), "/views/executive");
    assert.equal(homeFor([]), "/");
    assert.deepEqual(viewsFor(["auditor", "engineer"]).map(([p]) => p), ["engineer", "auditor"]);
  });

  it("shows a requester where the ticket is and what happens next, in plain words", () => {
    assert.deepEqual(stepsFor(unit({})).map((s) => s.status), ["done", "done", "done", "now", "todo", "todo"]);
    assert.deepEqual(stepsFor(unit({ state: "halted", halted_from: "building", station: "Building" })).map((s) => s.status), ["done", "done", "now", "todo", "todo", "todo"]);
    assert.deepEqual(stepsFor(unit({ state: "released", station: "Released" })).map((s) => s.status), ["done", "done", "done", "done", "done", "done"]);
    assert.match(nextStep(unit({})), /Nothing for you to do/);
    assert.equal(nextStep(unit({ state: "halted", halt: { halt_code: "operator_stop", gate: null, loop_count: 0, recovery_actions: ["resume"] } })), "It was stopped. An operator can resume it.");
    assert.match(nextStep(unit({ state: "halted", halt: { halt_code: "budget_exceeded", gate: null, loop_count: 1, recovery_actions: ["change_policy"] } })), /went over its cost limit\. The operator can change policy\./);
  });

  it("computes sign-off from the must-have evidence, never from a person", () => {
    const r = (priority: QaRow["priority"], check: string, result: QaRow["result"]): QaRow => ({ unit_id: "U", ac_id: "AC", priority, check, result });
    assert.equal(signOff([r("must", "unit::a", "PASS"), r("should", "e2e::b", "FAIL")], true), "passed");
    assert.equal(signOff([r("must", "unit::a", "FAIL")], true), "failed");
    assert.equal(signOff([r("must", "unit::a", "INCONCLUSIVE")], true), "unclear");
    assert.equal(signOff([r("must", "unit::a", null)], true), "waiting");
    assert.equal(signOff([r("must", "", null)], true), "uncovered");
    assert.equal(signOff([], false), "not_recorded");
  });
});

describe("persona data from the server", () => {
  let root: string;
  let floor: TestFloor;
  const members: { id: string; roles: Persona[]; owns_checks?: string[]; aliases?: string[] }[] = [
    { id: "qa", roles: ["qa"], owns_checks: ["unit"] },
    { id: "aud", roles: ["auditor"] },
    { id: "priya", roles: ["stakeholder"] },
  ];
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-personas-"));
    seedSampleFloor(root);
    seedUnitDetails(root);
    RunRegistry.resume(join(root, ".terafactory", "runtime", "runs", "RUN-KT-201")).recordRunEvent("intake.relationship_changed", { requester: "priya", assignees: [] }, { kind: "system", component: "intake" });
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: members } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("gives the QA lead requirement to check to evidence for the units they own, audited", async () => {
    await floor.signIn("qa");
    const log = eventsPath(join(root, ".terafactory", "runtime", "runs", "RUN-KT-201"));
    const before = readEventLog(log).filter((e) => e.type === "operator.sensitive_read").length;
    const v = JSON.parse((await floor.call("/api/views/qa")).body) as QaData;
    const kan201 = v.units.find((u) => u.unit_id === "KT-201")!;
    assert.equal(kan201.sign_off, "failed");
    assert.deepEqual(kan201.rows.map((r) => [r.ac_id, r.check, r.test, r.result, r.evidence_id]), [
      ["AC-1", "unit", "prorate_upgrade", "FAIL", "ev-KT-201-unit"], ["AC-2", "unit", "prorate_rounding", "FAIL", "ev-KT-201-unit"], ["AC-3", "", undefined, null, undefined],
    ]);
    assert.ok(!v.units.some((u) => u.unit_id === "ENG-38"), "a unit with no gate the lead owns is not in scope");
    assert.equal(readEventLog(log).filter((e) => e.type === "operator.sensitive_read").length, before + 1);
  });

  it("gives a requester outcomes for their own unit without evidence ids", async () => {
    await floor.signIn("priya");
    const v = JSON.parse((await floor.call("/api/views/qa")).body) as QaData;
    assert.deepEqual(v.units.map((u) => u.unit_id), ["KT-201"]);
    assert.ok(v.units[0]!.rows.every((r) => r.evidence_id === undefined));
    assert.equal(v.evidence, false);
  });

  it("gives the auditor settled runs only: chains, the policy at release and the decisions", async () => {
    await floor.signIn("aud");
    const v = JSON.parse((await floor.call("/api/views/auditor")).body) as AuditorView;
    assert.deepEqual(v.releases.map((r) => [r.unit_id, r.policy_digest?.startsWith("sha256:")]), [["KT-188", true]]);
    assert.ok(v.decisions.length > 0);
    // Settled: released (ended) releasing and GH-80 certified; nothing still building, verifying or halted.
    const settled = ["RUN-GH-80", "RUN-KT-188", "RUN-KT-190", "RUN-KT-196"];
    assert.ok(v.decisions.every((d) => settled.includes(d.run_id)), "nothing from a run still in progress");
    assert.ok(v.decisions.some((d) => d.run_id === "RUN-KT-196" && d.type === "certify.decided"), "a certified change's decision is on the record");
    assert.equal(v.runs.total, settled.length);
    assert.equal(v.records.total, settled.length, "every certified record is on the auditor's record");
    assert.deepEqual(v.runs.broken, []);
    const logPath = eventsPath(join(root, ".terafactory", "runtime", "runs", "RUN-KT-188"));
    const raw = readFileSync(logPath, "utf8");
    writeFileSync(logPath, raw.replace('"to":"released"', '"to":"released","x":1'));
    const broken = JSON.parse((await floor.call("/api/views/auditor")).body) as AuditorView;
    assert.deepEqual(broken.runs.broken, ["RUN-KT-188"]);
    writeFileSync(logPath, raw);
  });
});

describe("persona view rendering", () => {
  let state: FactoryState;
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-personas-render-"));
    seedSampleFloor(root);
    state = projectFactoryState(loadFactoryEvents(root), { now: new Date() });
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  const me = (roles: Persona[], stop = false): Me => ({ id: "x", roles, provider: "local", actions: { stop_unit: stop, stop_line: false, recover: false, add_work: false, export: false } });

  it("requester: station steps, next step, certificate link and Stop this ticket; no internals", () => {
    const own = floorViewFor(state, ["stakeholder"], (run) => ({ own: run === "RUN-KT-199" || run === "RUN-KT-196" }));
    const html = renderToString(<RequesterView state={own} me={me(["stakeholder"], true)} />);
    assert.match(html, /KT-199[\s\S]*Checking[\s\S]*What happens next/);
    assert.match(html, /href="\/records\/cert-KT-196"/);
    assert.match(html, />Stop this ticket</);
    for (const internal of ["Transcript", "evidence", "ev-", "gate", "codex", "adapter"]) assert.doesNotMatch(html, new RegExp(internal, "i"), internal);
    assert.match(renderToString(<RequesterView state={{ ...own, units: {} }} me={me(["stakeholder"])} />), /Nothing you asked for is on the line yet/);
  });

  it("reviewer: verdict, required checks with evidence, acceptance criteria and diff; no approve or merge", () => {
    const detail: UnitDetail = {
      schema_version: 1, unit_id: "KT-199", run_id: "RUN-KT-199", source: "tracker:jira:KT-199", unit: state.units["KT-199"]!,
      sections: {
        report: { status: "withheld" }, spec: { status: "available", criteria: [{ ac_id: "AC-1", priority: "must", check: "unit::a", status: "covered" }], coverage: 1 },
        inspection: { status: "not_recorded" },
        gates: { status: "available", items: [{ gate_id: "unit", outcome: "PASS", evidence_id: "ev-1" }] },
        timeline: { status: "withheld" }, transcript: { status: "withheld" }, instructions: { status: "withheld" }, diff: { status: "available", base: "a".repeat(40), head: "b".repeat(40), files: [{ path: "a.ts", added: 1, removed: 0 }], patch: "+x" },
        evidence: { status: "withheld" }, halt_log: { status: "not_recorded" }, plan: { status: "not_recorded" }, memory: { status: "not_recorded" },
      },
    };
    const html = renderToString(<ReviewerBody result={{ kind: "ok", detail }} />);
    assert.match(html, /Acceptance criteria[\s\S]*AC-1/);
    assert.match(html, /ev-1/);
    assert.match(html, /a\.ts/);
    assert.equal([...html.matchAll(/<button/g)].length, 0, "no control at all on the reviewer's evidence");
  });

  it("QA: traceability with sign-off state and the evidence-pack export", () => {
    const view: QaData = { evidence: true, units: [{ unit_id: "KT-201", state: "halted", sign_off: "failed", rows: [{ unit_id: "KT-201", ac_id: "AC-1", priority: "must", check: "unit::x", result: "FAIL", evidence_id: "ev-9" }] }] };
    const html = renderToString(<QaBody view={view} me={me(["qa"])} />);
    assert.match(html, /Held: a must-have failed/);
    assert.match(html, /ev-9/);
    assert.match(html, /Evidence pack for/);
    for (const [, label] of html.matchAll(/<button[^>]*>([^<]*)/g)) assert.doesNotMatch(label!, /approve|sign/i, "sign-off is computed, never a button");
  });

  it("manager: throughput, cost, escapes and backlog; no unit, transcript or person", () => {
    const aggregateView = floorViewFor(state, ["executive"], () => ({}));
    const html = renderToString(<ManagerBody state={aggregateView} portfolio={null} />);
    assert.match(html, /Certified, 7 days/);
    assert.match(html, /Cost per certified change/);
    for (const leak of ["KAN-", "ENG-", "GH-", "RUN-", "Transcript", "codex"]) assert.ok(!html.includes(leak), leak);
    assert.match(html, /Certified, 7 days<\/dt><dd>4<span class="metrics__delta">up from 0 last week/);
  });

  it("auditor: chain verification, policy at release, decisions, and no live control", () => {
    const view: AuditorView = {
      records: { verified: 3, total: 4, broken: [{ record_id: "cert-2", reason: "certificate cert-2 changed after its decision was recorded" }] },
      runs: { verified: 2, total: 2, broken: [] }, halt_log: { status: "hash-mismatch", entries: 5, breaks: [{ file: "2026-09-21-x.yaml", detail: "edited" }] },
      releases: [{ unit_id: "KT-188", run_id: "RUN-KT-188", released_at: "2026-09-26T09:12:00Z", policy_digest: `sha256:${"3".repeat(64)}`, certificate_id: "cert-1" }],
      decisions: [{ at: "2026-09-26T09:12:00Z", run_id: "RUN-KT-188", unit_id: "KT-188", type: "certify.decided", actor: "certifier", text: "KT-188 certified" }],
      controls: [
        { control_id: "ex.art-1", framework: "Example Regulation (2026/1)", coverage: "PROVEN", unit_id: "KT-188", commit: "a".repeat(40), certificate_id: "cert-1", signed: true, proven_by: ["pack.ex.doc (E1)", "sign signed by co as compliance_officer"], gaps: [] },
        { control_id: "ex.art-2", framework: "Example Regulation (2026/1)", coverage: "NOT_PROVEN", unit_id: "KT-189", commit: "b".repeat(40), certificate_id: "cert-3", signed: false, proven_by: [], gaps: ["sign needs a compliance_officer's sign-off"] },

        { control_id: "ex.art-3", framework: "Example Regulation (2026/1)", coverage: "NOT_APPLICABLE", not_applicable: "the change touches none of `model/**`", unit_id: "KT-190", commit: "c".repeat(40), certificate_id: "cert-4", signed: true, proven_by: [], gaps: [] },
      ],
      security_exceptions: [{ unit_id: "KT-188", certificate_id: "cert-1", gate_id: "security.sast", rule: "opengrep/js-sql-string-concat", file: "src/db.ts", by: "lead@acme.test", reason: "parameterised below" }],
    };
    const html = renderToString(<AuditorBody view={view} />);
    assert.match(html, /Security findings let stand[\s\S]*opengrep\/js-sql-string-concat in src\/db\.ts[\s\S]*lead@acme\.test: parameterised below/, "each finding let stand, with who and why (KT-777)");
    // per control, what proved it on which commit, signed or not, or its gap; evidence, never compliance.
    assert.match(html, /ex\.art-1[\s\S]*Evidence complete[\s\S]*aaaaaaaaaaaa[\s\S]*signed[\s\S]*sign signed by co as compliance_officer/);
    assert.match(html, /ex\.art-2[\s\S]*Evidence missing[\s\S]*unsigned[\s\S]*sign needs a compliance_officer&#39;s sign-off|ex\.art-2[\s\S]*Evidence missing[\s\S]*unsigned[\s\S]*sign needs a compliance_officer's sign-off/);
    // ADR-075: a scoped control a change does not touch says so, and is never shown as proven.
    assert.match(html, /ex\.art-3[\s\S]*Not applicable[\s\S]*Not required: the change touches none of `model\/\*\*`/);
    assert.doesNotMatch(html, /compliant/i);
    assert.match(html, /3 of 4 verify/);
    assert.match(html, /Breaks at 2026-09-21-x\.yaml: edited/);
    assert.match(html, /cert-2[\s\S]*changed after/);
    assert.match(html, /Policy in force at release[\s\S]*KT-188[\s\S]*333333333333/);
    assert.equal([...html.matchAll(/<button/g)].length, 0);
  });
});
