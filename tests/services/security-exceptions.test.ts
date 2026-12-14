// a lead lets a security finding stand only for one the ticket's
// own scan reported and its change introduced, with a reason; never for one
// no scan found, one the base already had, or a gate that is not a scanner's.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exceptionFor, SecurityExceptionError } from "../../cli/src/services/security-exceptions.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { runGate } from "../../cli/src/evidence/gate.ts";

const NEW = "a".repeat(32);
const OLD = "b".repeat(32);

describe("letting a security finding stand (KT-773)", () => {
  let root: string;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-sec-exception-"));
    const store = new EvidenceStore({ repoRoot: root });
    const report = JSON.stringify({ schema_version: 1, tools: ["opengrep"], not_run: [], findings: [
      { tool: "opengrep", rule: "js-sql-string-concat", severity: "high", file: "src/db.ts", line: 4, message: "SQL built from strings", fingerprint: NEW, introduced: true },
      { tool: "opengrep", rule: "go-weak-hash", severity: "medium", file: "svc/h.go", line: 2, message: "MD5", fingerprint: OLD, introduced: false },
    ] });
    const digest = store.putBlob(report);
    await runGate(store, { run_id: "r", unit_id: "WEB-7", attempt_no: 1, station: "builder", gate_id: "security.sast", required: true, subject: { commit: "c".repeat(40), tree: "d".repeat(40), base: "e".repeat(40) }, producer: { command: "security/terafactory tera_security_sast_scan", tool: { name: "terafactory", version: "0" }, environment_id: "env", policy_digest: "sha256:" + "0".repeat(64) }, inputs: [], freshness_ttl_s: 3600 }, async () => ({ outcome: "FAIL", summary: {}, artifacts: [{ kind: "report", uri: `blob:${digest}`, digest, media_type: "application/json" }] }));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("is the finding the ticket's scan found, by its fingerprint, with who granted it, when and why", () => {
    const e = exceptionFor(root, "WEB-7", "security.sast", NEW, "  parameterised by the ORM below this call  ", { id: "lead@acme.test" }, new Date("2026-11-05T12:00:00Z"));
    assert.deepEqual(e, { fingerprint: NEW, rule: "opengrep/js-sql-string-concat", file: "src/db.ts", reason: "parameterised by the ORM below this call", by: "lead@acme.test", at: "2026-11-05T12:00:00.000Z" });
  });

  it("is refused for a finding the base already had, one no scan found, a gate that is no scanner's, and no reason", () => {
    const refused = (gate: string, fp: string, reason: string, mode: string) => assert.throws(() => exceptionFor(root, "WEB-7", gate, fp, reason, { id: "lead" }), (e: unknown) => e instanceof SecurityExceptionError && e.failure_mode === mode);
    refused("security.sast", OLD, "x", "security_exception.not_found");
    refused("security.sast", "f".repeat(32), "x", "security_exception.not_found");
    refused("command.test_unit", NEW, "x", "security_exception.invalid");
    refused("security.sast", NEW, "   ", "security_exception.invalid");
  });
});
