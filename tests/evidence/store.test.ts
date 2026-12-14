// W2-CERT-001, FR-VERIFY-01, design.md §9.2 — durable evidence store.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { EvidenceStore, EvidenceStoreError, computeEvidenceHash } from "../../cli/src/evidence/store.ts";
import { runGate } from "../../cli/src/evidence/gate.ts";
import { contractValidator } from "../../cli/src/schema/contracts.ts";
import { BASE, COMMIT, TREE, draft, newStore, tempRepo } from "./helpers.ts";

function recordPath(repo: string, gateDir: string, id: string): string {
  return join(repo, ".terafactory", "evidence", TREE, gateDir, `${id}.yaml`);
}

describe("EvidenceStore.write", () => {
  it("persists one schema-valid, hashed record at <tree>/<gate_id>/<evidence_id>.yaml before returning", () => {
    const repo = tempRepo();
    const record = newStore(repo).write(draft());
    const path = recordPath(repo, "test.unit", record.evidence_id);
    assert.ok(existsSync(path), "record must be on disk when write() returns");
    const onDisk = parseYaml(readFileSync(path, "utf8"));
    assert.deepEqual(onDisk, record);
    assert.equal(record.schema_version, 1);
    assert.match(record.content_hash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(contractValidator().check("evidence-record.schema.yaml", onDisk).ok, true);
    rmSync(repo, { recursive: true, force: true });
  });

  it("assigns ULIDs by default so records sort in write order", () => {
    const repo = tempRepo();
    let t = 1_700_000_000_000;
    const store = new EvidenceStore({ repoRoot: repo, now: () => t++ });
    const a = store.write(draft());
    const b = store.write(draft());
    assert.match(a.evidence_id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.ok(a.evidence_id < b.evidence_id);
    rmSync(repo, { recursive: true, force: true });
  });

  it("writes nothing and throws a typed error for a record that violates the contract", () => {
    const repo = tempRepo();
    const bad = draft({ outcome: "CONDITIONAL_PASS" as never });
    assert.throws(() => newStore(repo).write(bad), (e: unknown) =>
      e instanceof EvidenceStoreError && e.failure_mode === "evidence.invalid_record" && e.unit_id === "UNIT-1" && e.trace_id === "trace-1");
    assert.equal(existsSync(join(repo, ".terafactory", "evidence")), false);
    rmSync(repo, { recursive: true, force: true });
  });

  it("percent-encodes CI check names into one path segment and rejects '.' and '..'", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const record = store.write(draft({ gate_id: "CI / test (ubuntu, 20)" }));
    assert.ok(existsSync(recordPath(repo, encodeURIComponent("CI / test (ubuntu, 20)"), record.evidence_id)));
    assert.equal(store.lookupGate(TREE, "CI / test (ubuntu, 20)").state, "recorded");
    for (const gate_id of [".", ".."]) {
      assert.throws(() => store.write(draft({ gate_id })), (e: unknown) =>
        e instanceof EvidenceStoreError && e.failure_mode === "evidence.invalid_gate_id");
    }
    rmSync(repo, { recursive: true, force: true });
  });

  it("with evidence.commit routes an identical copy to docs/evidence/", () => {
    const repo = tempRepo();
    const store = newStore(repo, true);
    const record = store.write(draft());
    const digest = store.putBlob("log body");
    const primary = recordPath(repo, "test.unit", record.evidence_id);
    const copy = join(repo, "docs", "evidence", TREE, "test.unit", `${record.evidence_id}.yaml`);
    assert.equal(readFileSync(copy, "utf8"), readFileSync(primary, "utf8"));
    assert.ok(existsSync(join(repo, "docs", "evidence", "blobs", digest.slice(7))));
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("EvidenceStore reads: missing and defective are never outcomes", () => {
  it("reports a gate with no record as missing, carrying no outcome", () => {
    const repo = tempRepo();
    const result = newStore(repo).lookupGate(TREE, "security.sast");
    assert.deepEqual(result, { state: "missing", gateId: "security.sast" });
    assert.equal("outcome" in result, false);
    rmSync(repo, { recursive: true, force: true });
  });

  it("returns a written FAIL as a valid FAIL record — distinct from missing", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    store.write(draft({ outcome: "FAIL" }));
    const result = store.lookupGate(TREE, "test.unit");
    assert.equal(result.state, "recorded");
    assert.equal(result.state === "recorded" && result.valid[0]!.outcome, "FAIL");
    rmSync(repo, { recursive: true, force: true });
  });

  const defects: { name: string; defect: string; corrupt: (path: string) => void }[] = [
    { name: "truncated YAML", defect: "unparseable", corrupt: (p) => writeFileSync(p, "schema_version: 1\nsubject: {commit: [") },
    { name: "a record missing its producer binding", defect: "schema_invalid", corrupt: (p) => {
      const doc = parseYaml(readFileSync(p, "utf8")) as Record<string, unknown>;
      delete doc.producer;
      writeFileSync(p, stringifyYaml(doc));
    } },
    { name: "an edited outcome (FAIL rewritten to PASS)", defect: "content_hash_mismatch", corrupt: (p) => {
      const doc = parseYaml(readFileSync(p, "utf8")) as Record<string, unknown>;
      doc.outcome = "PASS";
      writeFileSync(p, stringifyYaml(doc));
    } },
    { name: "an empty file", defect: "schema_invalid", corrupt: (p) => writeFileSync(p, "") },
  ];

  for (const { name, defect, corrupt } of defects) {
    it(`reports ${name} as defective (${defect}), never as PASS`, () => {
      const repo = tempRepo();
      const store = newStore(repo);
      const record = store.write(draft({ outcome: "FAIL" }));
      // Read once first, so a record already read and kept is read again once its file changes.
      const before = store.lookupGate(TREE, "test.unit");
      assert.equal(before.state === "recorded" && before.valid.length, 1);
      corrupt(recordPath(repo, "test.unit", record.evidence_id));
      const result = store.lookupGate(TREE, "test.unit");
      assert.equal(result.state, "recorded");
      if (result.state !== "recorded") return;
      assert.equal(result.valid.length, 0);
      assert.equal(result.defective.length, 1);
      assert.equal(result.defective[0]!.defect, defect);
      rmSync(repo, { recursive: true, force: true });
    });
  }

  it("reports a blob rewritten after its record was read as artifact_digest_mismatch", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const digest = store.putBlob("log body");
    store.write(draft({ artifacts: [{ kind: "log", uri: "file://log", digest }] }));
    assert.equal(store.listValid().length, 1);
    writeFileSync(store.blobPath(digest)!, "log body, edited");
    const result = store.lookupGate(TREE, "test.unit");
    assert.equal(result.state === "recorded" && result.defective[0]!.defect, "artifact_digest_mismatch");
    rmSync(repo, { recursive: true, force: true });
  });

  it("reads an unchanged record from what it kept, as the same record, from a new store too", () => {
    const repo = tempRepo();
    const record = newStore(repo).write(draft());
    const first = newStore(repo).listValid()[0]!;
    assert.deepEqual(first, record);
    assert.equal(newStore(repo).listValid()[0], first, "kept, not parsed again");
    rmSync(repo, { recursive: true, force: true });
  });

  it("reports a record copied under another subject tree as location_mismatch", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const record = store.write(draft());
    const otherTree = "f".repeat(40);
    const otherDir = join(repo, ".terafactory", "evidence", otherTree, "test.unit");
    rmSync(otherDir, { recursive: true, force: true });
    store.write(draft({ subject: { commit: COMMIT, tree: otherTree, base: BASE } }));
    writeFileSync(join(otherDir, `${record.evidence_id}.yaml`), readFileSync(recordPath(repo, "test.unit", record.evidence_id)));
    const other = store.lookupGate(otherTree, "test.unit");
    assert.equal(other.state === "recorded" && other.defective[0]!.defect, "location_mismatch");
    rmSync(repo, { recursive: true, force: true });
  });

  it("ignores an interrupted atomic write (temp file never renamed)", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const record = store.write(draft());
    writeFileSync(`${recordPath(repo, "test.unit", record.evidence_id)}.tmp.deadbeef`, "schema_version: 1\nhalf");
    const result = store.lookupGate(TREE, "test.unit");
    assert.equal(result.state === "recorded" && result.valid.length, 1);
    assert.equal(result.state === "recorded" && result.defective.length, 0);
    rmSync(repo, { recursive: true, force: true });
  });

  it("lists a unit's valid records across subject trees in write order, skipping defective ones", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const a = store.write(draft({ gate_id: "test.unit" }));
    const b = store.write(draft({ gate_id: "security.sast", subject: { commit: COMMIT, tree: "c".repeat(40), base: BASE } }));
    store.write(draft({ unit_id: "UNIT-2" }));
    const c = store.write(draft({ gate_id: "lint" }));
    writeFileSync(join(repo, ".terafactory", "evidence", TREE, "lint", `${c.evidence_id}.yaml`), "not: [valid");
    assert.deepEqual(store.listForUnit("UNIT-1").map((r) => r.evidence_id), [a.evidence_id, b.evidence_id]);
    assert.equal(readdirSync(join(repo, ".terafactory", "evidence")).includes(TREE), true);
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("EvidenceStore blobs", () => {
  it("stores content-addressed, idempotently, and resolves by digest", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const d1 = store.putBlob("report");
    const d2 = store.putBlob(Buffer.from("report"));
    assert.equal(d1, d2);
    assert.equal(readFileSync(store.blobPath(d1)!, "utf8"), "report");
    assert.equal(store.blobPath("sha256:" + "0".repeat(64)), undefined);
    assert.equal(store.blobPath("../../etc/passwd"), undefined);
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("computeEvidenceHash", () => {
  it("is independent of key order", () => {
    const unhashed = { ...draft(), schema_version: 1 as const, evidence_id: "x" };
    const reordered = Object.fromEntries(Object.entries(unhashed).reverse()) as typeof unhashed;
    assert.equal(computeEvidenceHash(unhashed), computeEvidenceHash(reordered));
  });
});

describe("runGate — the record exists before the caller sees a result", () => {
  const context = (({ outcome: _o, started_at: _s, finished_at: _f, ...rest }) => rest)(draft());

  it("returns the persisted record for the gate's outcome", async () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const ticks = ["2026-09-25T10:00:00.000Z", "2026-09-25T10:00:05.000Z"];
    const record = await runGate(store, context, async () => ({ outcome: "FAIL", summary: { failed: 2 } }), () => new Date(ticks.shift()!));
    assert.equal(record.outcome, "FAIL");
    assert.equal(record.started_at, "2026-09-25T10:00:00.000Z");
    assert.equal(record.finished_at, "2026-09-25T10:00:05.000Z");
    const stored = store.lookupGate(TREE, "test.unit");
    assert.deepEqual(stored.state === "recorded" && stored.valid[0], record);
    rmSync(repo, { recursive: true, force: true });
  });

  it("records a throwing gate as INCONCLUSIVE with a redacted error, never PASS", async () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const record = await runGate(store, context, async () => {
      throw new Error("tool crashed with token ghp_" + "A".repeat(36));
    });
    assert.equal(record.outcome, "INCONCLUSIVE");
    assert.equal(JSON.stringify(record.summary).includes("ghp_"), false);
    assert.equal(store.lookupGate(TREE, "test.unit").state, "recorded");
    rmSync(repo, { recursive: true, force: true });
  });

  it("records a non-Error throw as INCONCLUSIVE and carries artifacts through", async () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const thrown = await runGate(store, context, () => Promise.reject("exit 137"));
    assert.deepEqual(thrown.summary, { error: "exit 137" });
    const artifacts = [{ kind: "log" as const, uri: "file://log", digest: store.putBlob("log") }];
    const passed = await runGate(store, context, async () => ({ outcome: "PASS", artifacts }));
    assert.deepEqual(passed.artifacts, artifacts);
    assert.equal("summary" in passed, false);
    rmSync(repo, { recursive: true, force: true });
  });
});
