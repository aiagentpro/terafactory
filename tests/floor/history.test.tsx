// W6-FLOOR-013: signed history and the signed record page.
// Records verify against the hash chain and the certificate file; a
// tampered, changed or missing record says so and names itself. Deep links
// are stable, fields follow each role's rows, and evidence reads are
// audited. docs/design.md §13.7; FR-FLOOR-02, FR-CERT-01..05, FR-PROV-01.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { serializeCertificate } from "../../cli/src/certify/certificate.ts";
import { SEALING_WINDOW_MS, type HistoryRecord, type HistoryView, type RecordDetail } from "../../cli/src/floor/history.ts";
import { HistoryBody, RecordBody, SignedStrip, TamperPanel, filterHistory } from "../../floor-client/src/components/HistoryPage.tsx";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { seedSampleFloor } from "./sample-floor.ts";
import { writeSampleCertificate } from "./sample-records.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const C = { kind: "system" as const, component: "certifier" };
const commit = (c: string): string => c.repeat(40);
const members: { id: string; roles: Persona[] }[] = [
  { id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }, { id: "aud", roles: ["auditor"] }, { id: "priya", roles: ["stakeholder"] }, { id: "nobody", roles: ["stakeholder"] },
];
const runDir = (root: string, run: string): string => join(root, ".terafactory", "runtime", "runs", run);

describe("signed history", () => {
  let root: string;
  let floor: TestFloor;
  let clock = Date.now();
  const get = async (path: string): Promise<{ status: number; body: unknown }> => {
    const r = await floor.call(path);
    return { status: r.status, body: JSON.parse(r.body) };
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-history-"));
    seedSampleFloor(root);
    // Certificates for the sample's decisions: independent, GH-80 self-certified; and left without files.
    writeSampleCertificate(root, { id: "cert-KT-196", commit: commit("a") });
    writeSampleCertificate(root, { id: "cert-GH-80", commit: commit("b"), mode: "self_certified" });
    // A decision that records its certificate's digest, as the certifier now does.
    const cert = writeSampleCertificate(root, { id: "cert-KT-199", commit: commit("c"), gates: [["unit", "PASS"], ["e2e", "PASS"]] });
    RunRegistry.resume(runDir(root, "RUN-KT-199")).recordUnitEvent("KT-199", "certify.decided", {
      verdict: "CERTIFIED", certificate_id: "cert-KT-199", self_certified: false,
      certificate_digest: `sha256:${createHash("sha256").update(serializeCertificate(cert)).digest("hex")}`,
    }, C);
    RunRegistry.resume(runDir(root, "RUN-KT-196")).recordRunEvent("intake.relationship_changed", { requester: "priya", assignees: [] }, { kind: "system", component: "intake" });
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: members } }, { now: () => new Date(clock) });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("lists every record newest first with its state, and marks certificates still being written as sealing", async () => {
    clock = Date.now();
    await floor.signIn("op");
    const h = (await get("/api/history")).body as HistoryView;
    const byUnit = new Map(h.records.map((r) => [r.unit_id, r]));
    assert.equal(byUnit.get("KT-196")!.state, "certified");
    assert.equal(byUnit.get("KT-196")!.integrity.status, "verified");
    assert.equal(byUnit.get("GH-80")!.self_certified, true);
    assert.equal(byUnit.get("KT-201")!.state, "held");
    assert.equal(byUnit.get("KT-201")!.certificate_id, null, "a held decision without a certificate is its event");
    assert.equal(byUnit.get("KT-190")!.state, "sealing", "certified moments ago, certificate not written yet");
    assert.equal(byUnit.get("KT-199")!.digest?.startsWith("sha256:"), true);
    assert.ok(h.records.every((r, i) => i === 0 || h.records[i - 1]!.decided_at >= r.decided_at));
  });

  it("calls a certificate missing once the sealing window has passed, naming the record", async () => {
    clock = Date.now() + SEALING_WINDOW_MS + 60_000;
    await floor.signIn("op");
    const h = (await get("/api/history")).body as HistoryView;
    const kan190 = h.records.find((r) => r.unit_id === "KT-190")!;
    assert.deepEqual(kan190.integrity, { status: "broken", reason: "certificate cert-KT-190 is missing from .terafactory/certificates" });
    assert.ok(h.broken.some((b) => b.record_id === "cert-KT-190"));
    assert.equal(h.verified, h.records.length - h.broken.length);
  });

  it("opens a record with who made it, what proved it and its integrity, auditing the evidence read", async () => {
    await floor.signIn("op");
    const reads = (): number => readEventLog(eventsPath(runDir(root, "RUN-KT-199"))).filter((e) => e.type === "operator.sensitive_read").length;
    const before = reads();
    const r = await get("/api/records/cert-KT-199");
    assert.equal(r.status, 200);
    const d = r.body as RecordDetail;
    assert.equal(d.record.state, "certified");
    assert.deepEqual(d.checks!.map((c) => [c.gate_id, c.outcome]), [["unit", "PASS"], ["e2e", "PASS"]]);
    assert.ok(d.checks!.every((c) => /^01J9SAMP/.test(c.evidence_id ?? "")), "the operator reads the evidence ids the certificate names");
    const agent = d.provenance!.find((p) => p.field === "Agent")!;
    assert.equal(agent.value, "codex");
    assert.equal(d.provenance!.find((p) => p.field === "Model")!.value, null, "not recorded yet, never an estimate");
    assert.deepEqual(d.signature, { status: "unsigned", reason: "the certificate carries no signature" });
    assert.equal(d.evidence_root, "absent");
    assert.deepEqual(d.evidence, { status: "intact", checked: 2 }, "each evidence record re-read from the store (KT-182)");
    assert.equal(d.in_toto, "present");
    assert.equal(d.verify_command, `terafactory certify verify .terafactory/certificates/${commit("c")}/cert-KT-199.json`);
    assert.ok(d.previous !== null || d.next !== null, "its place in the chain");
    assert.equal(reads(), before + 1, "evidence ids are a sensitive read");
  });

  it("gives the manager the verdict without provenance or evidence, and the requester only their own", async () => {
    await floor.signIn("mgr");
    const m = (await get("/api/records/cert-KT-196")).body as RecordDetail;
    assert.equal(m.record.level, "summary");
    assert.equal(m.provenance, null);
    assert.equal(m.checks, null);
    await floor.signIn("priya");
    const h = (await get("/api/history")).body as HistoryView;
    assert.deepEqual(h.records.map((r) => r.unit_id), ["KT-196"]);
    assert.equal((await get("/api/records/cert-KT-199")).status, 403);
    await floor.signIn("nobody");
    assert.deepEqual(((await get("/api/history")).body as HistoryView).records, []);
    assert.equal((await get("/api/records/no-such-record")).status, 404);
  });

  it("shows a changed certificate and a tampered run log as not verifying", async () => {
    await floor.signIn("op");
    const path = join(root, ".terafactory", "certificates", commit("c"), "cert-KT-199.json");
    const original = readFileSync(path, "utf8");
    writeFileSync(path, original.replace('"CERTIFIED"', '"CERTIFIED" ').replace(/"environment_id":"env-1"/, '"environment_id":"env-2"'));
    let rec = ((await get("/api/history")).body as HistoryView).records.find((r) => r.record_id === "cert-KT-199")!;
    assert.deepEqual(rec.integrity, { status: "broken", reason: "certificate cert-KT-199 changed after its decision was recorded" });
    writeFileSync(path, original);

    const log = eventsPath(runDir(root, "RUN-KT-196"));
    const raw = readFileSync(log, "utf8");
    writeFileSync(log, raw.replace('"verdict":"CERTIFIED"', '"verdict":"CERTIFIED","x":1'));
    rec = ((await get("/api/history")).body as HistoryView).records.find((r) => r.unit_id === "KT-196") ?? rec;
    assert.equal(rec.integrity.status, "broken");
    assert.match((rec.integrity as { reason: string }).reason, /event log of run RUN-KT-196 does not verify/);
    writeFileSync(log, raw);
  });

  it("shows a record whose evidence changed on disk as not verifying, naming the gate only to roles that read outcomes (KT-182)", async () => {
    const evidenceFile = (tree: string): string => {
      const dir = join(root, ".terafactory", "evidence", tree, "unit");
      return join(dir, readdirSync(dir).find((f) => f.endsWith(".yaml"))!);
    };
    const path = evidenceFile(commit("a"));
    const original = readFileSync(path, "utf8");
    writeFileSync(path, original.replace(/^outcome: PASS$/m, "outcome: FAIL"));
    try {
      await floor.signIn("op");
      const h = (await get("/api/history")).body as HistoryView;
      const rec = h.records.find((r) => r.record_id === "cert-KT-196")!;
      assert.deepEqual(rec.integrity, { status: "broken", reason: "the evidence behind certificate cert-KT-196 changed after it was sealed (1 of 2 records)" });
      assert.ok(h.broken.some((b) => b.record_id === "cert-KT-196"), "History and the header strip count it as not verifying");
      const d = (await get("/api/records/cert-KT-196")).body as RecordDetail;
      assert.deepEqual(d.evidence, { status: "changed", checked: 2, problems: [{ gate_id: "unit", reason: "content_hash_mismatch" }] });
      await floor.signIn("mgr");
      const m = (await get("/api/records/cert-KT-196")).body as RecordDetail;
      assert.deepEqual(m.evidence, { status: "changed", checked: 2, problems: [{ gate_id: null, reason: "content_hash_mismatch" }] }, "no gate named to a role without gate outcomes");
    } finally {
      writeFileSync(path, original);
    }
    rmSync(path);
    await floor.signIn("op");
    const gone = ((await get("/api/history")).body as HistoryView).records.find((r) => r.record_id === "cert-KT-196")!;
    assert.equal(gone.integrity.status, "broken", "deleted evidence cannot pass as kept elsewhere");
    writeFileSync(path, original);
  });
});

describe("history rendering", () => {
  const rec = (over: Partial<HistoryRecord>): HistoryRecord => ({
    record_id: "cert-1", certificate_id: "cert-1", run_id: "R", unit_id: "KT-1", state: "certified", verdict: "CERTIFIED", self_certified: false, assurance: "independently verified",
    agent: "codex", revision: "a".repeat(40), digest: `sha256:${"d".repeat(64)}`, decided_at: "2026-09-25T10:00:00Z", integrity: { status: "verified" }, level: "full", ...over,
  });
  const history: HistoryView = {
    records: [rec({}), rec({ record_id: "cert-2", unit_id: "KT-2", state: "held", verdict: "NOT_CERTIFIED", agent: "claude-code", decided_at: "2026-09-20T10:00:00Z", integrity: { status: "broken", reason: "certificate cert-2 is missing from .terafactory/certificates" } })],
    verified: 1, broken: [{ record_id: "cert-2", reason: "certificate cert-2 is missing from .terafactory/certificates" }],
  };

  it("filters by state, agent and date", () => {
    const f = { state: "all", agent: "", from: "", to: "" } as const;
    assert.equal(filterHistory(history.records, { ...f, state: "held" }).length, 1);
    assert.deepEqual(filterHistory(history.records, { ...f, agent: "codex" }).map((r) => r.record_id), ["cert-1"]);
    assert.deepEqual(filterHistory(history.records, { ...f, from: "2026-09-24" }).map((r) => r.record_id), ["cert-1"]);
    assert.deepEqual(filterHistory(history.records, { ...f, to: "2026-09-21" }).map((r) => r.record_id), ["cert-2"]);
  });

  it("says which record breaks the chain, and when nothing matches or nothing exists", () => {
    const html = renderToString(<HistoryBody history={history} />);
    assert.match(html, /1 of 2 records verify against the chain/);
    assert.match(html, /role="alert"[\s\S]*The chain does not verify[\s\S]*cert-2[\s\S]*missing/);
    assert.match(renderToString(<HistoryBody history={history} initial={{ state: "sealing", agent: "", from: "", to: "" }} />), /No record matches these filters/);
    assert.match(renderToString(<HistoryBody history={{ records: [], verified: 0, broken: [] }} />), /No signed records yet/);
  });

  it("renders the record page for each state, and each denied or missing link", () => {
    const detail = (r: HistoryRecord, over: Partial<RecordDetail> = {}): RecordDetail => ({
      record: r, title: null, attempts: null, previous: null, next: "cert-3", policy: null, verifier: null, checks: null, provenance: null, signature: { status: "not_checked" },
      evidence_root: "absent", evidence: { status: "not_checked" }, in_toto: "missing", storage: null, pr: null, verify_command: null, ...over,
    });
    const sealing = renderToString(<RecordBody result={{ kind: "ok", detail: detail(rec({ state: "sealing", integrity: { status: "pending" } })) }} />);
    assert.match(sealing, /Sealing/);
    assert.match(sealing, /being signed/);
    const full = renderToString(<RecordBody result={{ kind: "ok", detail: detail(rec({}), {
      title: "Cache the pricing lookup", attempts: 1, previous: "cert-0", storage: { certificate: ".terafactory/certificates/a/cert-1.json", statement: null },
      checks: [{ gate_id: "unit", outcome: "PASS", required: true, evidence_id: "ev-1" }], signature: { status: "valid", key_id: "tera-ci-2026" }, evidence_root: "match", in_toto: "present",
    }) }} />);
    assert.match(full, /<h1 id="record-title">Cache the pricing lookup<\/h1>/, "the page is titled with the change, not the record id");
    assert.match(full, /Independently verified/, "label.ts wording, not the page's own (FR-CERT-04)");
    // Two stations: the signed record and the History row say who inspected it, in label.ts wording.
    const inspected = rec({ assurance: "independently inspected by codex", self_certified: true });
    assert.match(renderToString(<RecordBody result={{ kind: "ok", detail: detail(inspected) }} />), /Independently inspected by codex/);
    assert.match(renderToString(<HistoryBody history={{ ...history, records: [inspected] }} />), /Independently inspected by codex/);
    assert.match(renderToString(<RecordBody result={{ kind: "ok", detail: detail(rec({ assurance: "self-certified", self_certified: true })) }} />), /Self-certified/);
    assert.match(full, /codex made this change in one attempt\. Every check the policy requires passed on revision aaaaaaa\./);
    assert.match(full, /Who made this change[\s\S]*What proved it[\s\S]*Signature[\s\S]*Chain/, "three panels, in the canvas order");
    assert.match(full, /Valid, key tera-ci-2026[\s\S]*Evidence root matches 1 records[\s\S]*in-toto statement attached/);
    assert.match(full, /href="\/records\/cert-0"[\s\S]*This change, verifies[\s\S]*href="\/records\/cert-3"/);
    assert.match(full, /Release still follows your environment policy/, "CERTIFIED is not production approval (ADR-041)");
    const broken = renderToString(<RecordBody result={{ kind: "ok", detail: detail(history.records[1]!) }} />);
    assert.match(broken, /This record does not verify: certificate cert-2 is missing/);
    assert.match(broken, /Hidden for your role\./, "provenance withheld for this role");
    const partial = renderToString(<RecordBody result={{ kind: "ok", detail: detail(rec({}), { provenance: [{ field: "Model", value: null }, { field: "Agent", value: "codex" }] }) }} />);
    assert.match(partial, /Model<\/dt><dd><span class="muted">Not recorded yet/);
    assert.match(renderToString(<RecordBody result={{ kind: "denied", detail: "" }} />), /Your roles do not include this record/);
    assert.match(renderToString(<RecordBody result={{ kind: "missing", detail: "" }} />), /There is no such record/);
  });

  it("shows the re-checked evidence and, on a signed record that verifies, the tamper check with its results (KT-182)", () => {
    const base: RecordDetail = {
      record: rec({}), title: null, attempts: 1, previous: null, next: null, policy: null, verifier: null, checks: null, provenance: null,
      signature: { status: "valid", key_id: "demo-2026" }, evidence_root: "match", evidence: { status: "intact", checked: 3 }, in_toto: "present", storage: null, pr: null, verify_command: null,
    };
    const ok = renderToString(<RecordBody result={{ kind: "ok", detail: base }} />);
    assert.match(ok, /Evidence: 3 records re-checked, intact/);
    assert.match(ok, /Try to tamper with it[\s\S]*See what tampering does/);
    const changed = renderToString(<RecordBody result={{ kind: "ok", detail: { ...base, record: rec({ integrity: { status: "broken", reason: "the evidence behind certificate cert-1 changed after it was sealed (1 of 3 records)" } }), evidence: { status: "changed", checked: 3, problems: [{ gate_id: "command.test_unit", reason: "content_hash_mismatch" }] } } }} />);
    assert.match(changed, /Evidence changed: command.test_unit content hash mismatch/);
    assert.doesNotMatch(changed, /See what tampering does/, "nothing to protect on a record that does not verify");
    assert.match(renderToString(<RecordBody result={{ kind: "ok", detail: { ...base, evidence: { status: "changed", checked: 3, problems: [{ gate_id: null, reason: "content_hash_mismatch" }] } } }} />), /Evidence changed: 1 of 3 records/);
    assert.doesNotMatch(renderToString(<RecordBody result={{ kind: "ok", detail: { ...base, signature: { status: "unsigned", reason: "the certificate carries no signature" } } }} />), /See what tampering does/);
    const done = renderToString(<TamperPanel id="cert-1" initial={{ kind: "ok", check: {
      certificate: { changed: "the unit check changed from Passed to Failed in a copy of the certificate", refused: true, result: "certificate: signature_invalid" },
      evidence: { changed: "the unit check changed from Passed to Failed in a copy of its evidence record", refused: true, result: "evidence: content_hash_mismatch" },
      original_intact: true,
    } }} />);
    assert.match(done, /The unit check changed from Passed to Failed in a copy of the certificate: refused \(certificate: signature_invalid\)/);
    assert.match(done, /copy of its evidence record: refused \(evidence: content_hash_mismatch\)/);
    assert.match(done, /The original certificate and evidence are unchanged and still verify/);
    assert.match(done, /Run it again/);
  });

  it("links each block in the floor's signed history strip to its record", () => {
    const state = { recent_certificates: [
      { unit_id: "KT-1", run_id: "R", verdict: "CERTIFIED", self_certified: false, certificate_id: "cert-1", agent: "codex", event_id: "e1", ts: "2026-09-26T10:00:00Z" },
      { unit_id: "KT-2", run_id: "R2", verdict: "NOT_CERTIFIED", self_certified: false, certificate_id: null, agent: null, event_id: "e2", ts: "2026-09-26T09:00:00Z" },
    ] } as unknown as FactoryState;
    const html = renderToString(<SignedStrip state={state} />);
    assert.match(html, /href="\/records\/cert-1"/);
    assert.match(html, /href="\/records\/e2"[\s\S]*Held/);
    assert.match(renderToString(<SignedStrip state={{ recent_certificates: [] } as unknown as FactoryState} />), /No signed records yet/);
    const withHistory = renderToString(<SignedStrip state={state} history={{ ...history, broken: [] , verified: 2 }} />);
    assert.match(withHistory, /Chain verified, 2 records/);
    assert.match(withHistory, /dddddddddd/, "each block shows its digest");
    assert.match(withHistory, /class="strip__link"/, "blocks are joined as a chain");
    assert.match(renderToString(<SignedStrip state={state} history={history} />), /Chain does not verify: 1 of 2 records/);
  });
});
