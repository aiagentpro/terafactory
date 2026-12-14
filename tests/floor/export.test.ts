// W6-FLOOR-005: the audience-scoped export. Opened offline, no
// field appears that the audience (or the person exporting) could not read
// on the floor, and its digests verify; any change to the report, an
// evidence record or the certificate is caught. design.md §13.5; FR-FLOOR-05.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildExport, verifyExport, type ExportRequest } from "../../cli/src/services/export.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { contractValidator } from "../../cli/src/schema/contracts.ts";
import { AuthzDeniedError } from "../../cli/src/floor/authz.ts";
import { runExportCommand } from "../../cli/src/cli/export.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { seedSampleFloor, seedUnitDetails } from "./sample-floor.ts";
import { writeSampleCertificate } from "./sample-records.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const OP = { id: "op", roles: ["admin", "engineering_lead"] as Persona[] };

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "tera-export-"));
  seedSampleFloor(root);
  seedUnitDetails(root);
  writeSampleCertificate(root, { id: "cert-KT-196", commit: "a".repeat(40) });
  RunRegistry.resume(join(root, ".terafactory", "runtime", "runs", "RUN-KT-196")).recordRunEvent("intake.received", { source_key: "tracker:jira:KT-196", title: "Invoice </script><b>preview</b>" }, { kind: "system", component: "intake" });
  return root;
}

function request(root: string, over: Partial<ExportRequest> = {}): ExportRequest {
  const events = loadFactoryEvents(root);
  return { consumerRoot: root, runId: "RUN-KT-196", audience: "qa", exporter: OP, exporterSubject: {}, state: projectFactoryState(events, { now: new Date() }), events, now: new Date("2026-09-26T12:00:00Z"), exportId: "export-1", ...over };
}

describe("export", () => {
  let root: string;
  before(() => {
    root = fixture();
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("exports for QA with evidence and certificate digests that verify offline", () => {
    const out = buildExport(request(root));
    assert.equal(contractValidator().check("export.schema.yaml", out.sidecar).ok, true);
    assert.deepEqual(out.sidecar.evidence_digests.map((e) => e.gate_id).sort(), ["e2e", "unit"]);
    assert.equal(out.sidecar.certificate?.certificate_id, "cert-KT-196");
    assert.equal(out.sidecar.redaction_applied, false);
    const findings = verifyExport(out.html, root);
    assert.ok(findings.length >= 5);
    assert.ok(findings.every((f) => f.ok), JSON.stringify(findings.filter((f) => !f.ok)));
  });

  it("leaves out for a requester what a requester cannot read, and says so", () => {
    const out = buildExport(request(root, { audience: "stakeholder" }));
    assert.deepEqual(out.report.withheld, ["evidence", "policy_digest"]);
    assert.equal(out.sidecar.redaction_applied, true);
    assert.deepEqual(out.sidecar.evidence_digests, []);
    assert.doesNotMatch(out.html, /01J9EVID|ev-KAN/, "no evidence id anywhere in the file");
    assert.doesNotMatch(out.html, /3f9a1c0/, "no policy digest");
    assert.match(out.html, /Not included, because this audience or the person exporting may not read it: evidence ids and digests, the policy digest/);
    assert.ok(out.report.units[0]!.gates!.length > 0, "a requester reads check outcomes");
  });

  it("is only as open as the person exporting", () => {
    const requester = { id: "priya", roles: ["stakeholder"] as Persona[] };
    const out = buildExport(request(root, { exporter: requester, exporterSubject: { own: true }, audience: "engineering_lead" }));
    assert.ok(out.report.withheld.includes("evidence"), "an operator audience does not widen what a requester may send");
  });

  it("refuses an audience that could not see the run at all", () => {
    assert.throws(() => buildExport(request(root, { audience: "executive" })), AuthzDeniedError);
    assert.throws(() => buildExport(request(root, { runId: "RUN-KT-199", audience: "auditor" })), AuthzDeniedError, "an auditor does not read a run still verifying");
    const ended = buildExport(request(root, { runId: "RUN-KT-188", audience: "auditor" }));
    assert.equal(ended.report.run.status, "terminal");
    // a certified change is signed history, so its run is settled for the auditor even before any release.
    const certified = buildExport(request(root, { audience: "auditor" }));
    assert.deepEqual(certified.report.units.map((u) => [u.unit_id, u.state]), [["KT-196", "certified"]]);
  });

  it("escapes what it embeds, and runs no script", () => {
    const out = buildExport(request(root));
    assert.doesNotMatch(out.html, /<b>preview<\/b>/);
    assert.equal([...out.html.matchAll(/<script(?![^>]*type="application\/json")/g)].length, 0);
    assert.equal((out.html.match(/<\/script>/g) ?? []).length, 2, "a title cannot close the data block");
  });

  it("catches a page whose visible text was edited while its sealed data stayed intact (rehearsal 4)", () => {
    const out = buildExport(request(root));
    const visible = out.html.replace(/<\/code>: CERTIFIED, digest/, "</code>: CERTIFIEX, digest");
    assert.notEqual(visible, out.html, "the fixture shows a verdict to edit");
    const findings = verifyExport(visible, root);
    assert.equal(findings.find((f) => f.check === "visible_page")!.ok, false);
    assert.equal(findings.find((f) => f.check === "content_hash")!.ok, true, "the sealed data alone still hashes: only the page check catches it");
    assert.equal(verifyExport(out.html, root).find((f) => f.check === "visible_page")!.ok, true);
  });

  it("catches a changed report, evidence record or certificate", () => {
    const out = buildExport(request(root));
    const edited = out.html.replace('"state":"certified"', '"state":"released"');
    assert.equal(verifyExport(edited, root).find((f) => f.check === "content_hash")!.ok, false);

    const certPath = join(root, ".terafactory", "certificates", "a".repeat(40), "cert-KT-196.json");
    const cert = readFileSync(certPath, "utf8");
    writeFileSync(certPath, cert.replace('"env-1"', '"env-9"'));
    assert.equal(verifyExport(out.html, root).find((f) => f.check === "certificate cert-KT-196")!.ok, false);
    writeFileSync(certPath, cert);

    const evidenceDir = join(root, ".terafactory", "evidence");
    const tree = readdirSync(evidenceDir).find((d) => d !== "blobs" && existsSync(join(evidenceDir, d, "e2e")))!;
    const gateDir = join(evidenceDir, tree, "e2e");
    const file = join(gateDir, readdirSync(gateDir)[0]!);
    const record = readFileSync(file, "utf8");
    writeFileSync(file, record.replace("npm test", "npm run test"));
    assert.ok(verifyExport(out.html, root).some((f) => f.check.startsWith("evidence ") && !f.ok));
    writeFileSync(file, record);
  });
});

describe("export from the floor and the CLI", () => {
  let root: string;
  let floor: TestFloor;
  before(async () => {
    root = fixture();
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }] } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });
  const post = (body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    floor.call("/api/actions/export", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("returns the file, records who exported it, and audits the evidence read", async () => {
    await floor.signIn("op");
    const r = await post({ run_id: "RUN-KT-196", audience: "qa" });
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body) as { file_name: string; html: string; sidecar: { export_id: string } };
    assert.match(body.file_name, /^export-.+\.html$/);
    assert.ok(verifyExport(body.html, root).every((f) => f.ok));
    const log = readEventLog(eventsPath(join(root, ".terafactory", "runtime", "runs", "RUN-KT-196")));
    assert.ok(log.some((e) => e.type === "operator_action" && (e.payload as { action: string }).action === "export"));
    assert.ok(log.some((e) => e.type === "operator.sensitive_read" && (e.payload as { field_class: string }).field_class === "evidence_full"));
  });

  it("refuses a role without the export grant, a bad audience and anything but JSON", async () => {
    await floor.signIn("mgr");
    assert.equal((await post({ run_id: "RUN-KT-196", audience: "executive" })).status, 403);
    await floor.signIn("op");
    assert.equal((await post({ run_id: "RUN-KT-196", audience: "boss" })).status, 400);
    assert.equal((await post("run_id=RUN-KT-196", { "content-type": "application/x-www-form-urlencoded" })).status, 415);
    assert.equal((await post({ run_id: "NOPE", audience: "engineering_lead" })).status, 404);
    assert.equal((await floor.call("/api/actions/export")).status, 404);
    const me = JSON.parse((await floor.call("/api/me")).body);
    assert.equal(me.actions.export, true);
  });

  it("writes the file and sidecar from the CLI, and verifies them", () => {
    const out = join(root, "out");
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      assert.equal(runExportCommand(["--run", "RUN-KT-196", "--audience", "qa", "--out", out], root), 0);
      const html = readdirSync(out).find((f) => f.endsWith(".html"))!;
      assert.ok(readdirSync(out).includes(html.replace(/\.html$/, ".json")));
      assert.equal(runExportCommand(["verify", join(out, html)], root), 0);
      writeFileSync(join(out, html), readFileSync(join(out, html), "utf8").replace('"attempts":1', '"attempts":2'));
      assert.equal(runExportCommand(["verify", join(out, html)], root), 1);
      assert.equal(runExportCommand(["--run", "RUN-KT-196"], root), 2);
    } finally {
      process.stdout.write = write;
    }
  });
});
