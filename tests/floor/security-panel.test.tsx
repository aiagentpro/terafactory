// a ticket's security scans on its page. Whoever may see outcomes
// reads each scan's outcome and counts; an evidence reader reads each
// finding, new, already on the base, let stand or fixed (and in which
// attempt); only an Engineering Lead is offered to let a new one stand.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { securitySection } from "../../cli/src/floor/unit-detail.ts";
import { UnitPage } from "../../floor-client/src/components/UnitPage.tsx";
import type { EvidenceRecord } from "../../cli/src/types/generated/evidence-record.ts";
import type { UnitDetail } from "../../cli/src/types/generated/unit-detail.ts";

const finding = (fingerprint: string, over: Record<string, unknown> = {}) => ({ tool: "gitleaks", rule: "aws-access-token", severity: "high", file: "src/config.ts", line: 3, message: "AWS access key", fingerprint, introduced: true, ...over });
const reports: Record<string, string> = {
  r1: JSON.stringify({ schema_version: 1, tools: ["gitleaks"], not_run: [], findings: [finding("f1"), finding("f2", { file: "old.ts", introduced: false })] }),
  r2: JSON.stringify({ schema_version: 1, tools: ["gitleaks"], not_run: [], findings: [finding("f2", { file: "old.ts", introduced: false })] }),
};
const record = (attempt: number, outcome: EvidenceRecord["outcome"], digest: string, summary: Record<string, unknown>) => ({ evidence_id: `e${attempt}`, gate_id: "security.secrets", attempt_no: attempt, outcome, finished_at: `2026-11-05T12:0${attempt}:00Z`, summary, artifacts: [{ kind: "report", uri: `blob:${digest}`, digest, media_type: "application/json" }] }) as unknown as EvidenceRecord;
const RECORDS = [
  record(1, "FAIL", "r1", { tool: "gitleaks", introduced: 1, preexisting: 1, fixed: 0, fail_at: "high" }),
  record(2, "PASS", "r2", { tool: "gitleaks", versions: { gitleaks: "8.30.1" }, introduced: 0, preexisting: 1, fixed: 0, fail_at: "high", account: "platform" }),
];

describe("a ticket's security scans on its page (KT-777)", () => {
  it("gives the latest scan's outcome and counts, and to an evidence reader each finding, with the attempt that fixed one", () => {
    const section = securitySection(RECORDS, (d) => reports[d] ?? null, true);
    assert.equal(section.status, "available");
    const [scan] = section.scanners!;
    assert.deepEqual([scan!.gate_id, scan!.outcome, scan!.introduced, scan!.preexisting, scan!.account, scan!.versions], ["security.secrets", "PASS", 0, 1, "platform", { gitleaks: "8.30.1" }]);
    assert.match(renderToString(<UnitPage detail={detail(section)} initialTab="security" />), /gitleaks 8\.30\.1, on Terafactory's account\./, "the page names the version that scanned");
    assert.deepEqual(scan!.findings!.map((f) => [f.fingerprint, f.state, f.fixed_in_attempt ?? null]), [["f2", "preexisting", null], ["f1", "fixed", 2]]);
    const outcomesOnly = securitySection(RECORDS, (d) => reports[d] ?? null, false).scanners![0]!;
    assert.equal(outcomesOnly.findings, undefined, "a finding's place and text is evidence, for its readers alone");
    assert.deepEqual(securitySection([], () => null, true), { status: "not_recorded" });
  });

  it("states a vulnerability database's age when the change was scanned, never as of reading (KT-817)", () => {
    const deps = { ...record(1, "PASS", "r2", { tool: "trivy", introduced: 0, preexisting: 1, fixed: 0, db: { updated_at: "2026-11-05T06:01:00Z", update_failed: false } }), gate_id: "security.deps" } as EvidenceRecord;
    const section = securitySection([deps], (d) => reports[d] ?? null, false);
    assert.deepEqual(section.scanners![0]!.db, { updated_at: "2026-11-05T06:01:00Z", update_failed: false, scanned_at: "2026-11-05T12:01:00Z" });
    assert.match(renderToString(<UnitPage detail={detail(section)} initialTab="security" />), /Its vulnerability database is 6 hours old\./);
  });

  const detail = (security: UnitDetail["sections"]["security"]): UnitDetail => ({
    schema_version: 1, unit_id: "WEB-9", run_id: "r", source: null,
    unit: { id: "WEB-9", state: "verifying", station: "Testing", attempts: 2 },
    sections: { report: { status: "not_recorded" }, spec: { status: "not_recorded" }, inspection: { status: "not_recorded" }, security, gates: { status: "not_recorded" }, timeline: { status: "withheld" }, transcript: { status: "withheld" }, instructions: { status: "withheld" }, diff: { status: "withheld" }, evidence: { status: "withheld" }, halt_log: { status: "not_recorded" }, plan: { status: "withheld" }, memory: { status: "not_recorded" } },
  }) as unknown as UnitDetail;

  it("shows each scan and its findings, and offers to let a new one stand only to someone who may configure policy", () => {
    const open = securitySection([record(1, "FAIL", "r1", { tool: "gitleaks", introduced: 1, preexisting: 1, fixed: 0, fail_at: "high" })], (d) => reports[d] ?? null, true);
    const lead = renderToString(<UnitPage detail={detail(open)} initialTab="security" me={{ roles: ["engineering_lead"], actions: { configure: true } } as never} />);
    assert.match(lead, /Secret scanning: failed/);
    assert.match(lead, /1 new in this change, 1 already on the base; it fails at high and above/);
    assert.match(lead, /src\/config\.ts:3[\s\S]*gitleaks\/aws-access-token[\s\S]*New in this change[\s\S]*<summary>Let it stand<\/summary>/);
    assert.match(lead, /Already on the base/);
    const engineer = renderToString(<UnitPage detail={detail(open)} initialTab="security" me={{ roles: ["engineer"], actions: { configure: false } } as never} />);
    assert.doesNotMatch(engineer, /Let it stand/, "letting a finding stand is policy");
    assert.match(renderToString(<UnitPage detail={detail({ status: "not_recorded" })} initialTab="security" />), /No security scanner is required for this project/);
  });
});
