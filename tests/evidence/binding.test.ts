// W2-CERT-002, FR-VERIFY-02, design.md §9.2 — evidence bound to
// the full producer context; mutating any bound field invalidates it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { EvidenceStoreError } from "../../cli/src/evidence/store.ts";
import {
  currentEnvironment,
  digestInputs,
  environmentFingerprint,
  isExpired,
  reuseMismatches,
  type ReuseContext,
} from "../../cli/src/evidence/binding.ts";
import type { EvidenceRecord } from "../../cli/src/types/generated/evidence-record.ts";
import { COMMIT, POLICY_DIGEST, TREE, draft, newStore, tempRepo } from "./helpers.ts";

function recordFile(repo: string, record: EvidenceRecord): string {
  return join(repo, ".terafactory", "evidence", TREE, record.gate_id, `${record.evidence_id}.yaml`);
}

/** Every leaf path in a document, e.g. ["producer","tool","version"]. */
function leafPaths(value: unknown, prefix: (string | number)[] = []): (string | number)[][] {
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => leafPaths(v, [...prefix, Array.isArray(value) ? Number(k) : k]));
  }
  return [prefix];
}

function mutateLeaf(doc: Record<string, unknown>, path: (string | number)[]): void {
  let cur = doc as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) cur = cur[key] as Record<string | number, unknown>;
  const last = path.at(-1)!;
  const v = cur[last];
  // Keep the document schema-valid so the digest, not the schema, is what catches the edit.
  if (typeof v === "boolean") cur[last] = !v;
  else if (typeof v === "number") cur[last] = v + 1;
  else if (typeof v === "string" && /^[0-9a-f]{40}$/.test(v)) cur[last] = v.replace(/^./, v[0] === "a" ? "b" : "a");
  else if (typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v)) cur[last] = v.replace(/.$/, v.endsWith("0") ? "1" : "0");
  else if (typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v)) cur[last] = v.replace(/^\d{4}/, "2027");
  else if (v === "PASS" || v === "FAIL") cur[last] = v === "PASS" ? "FAIL" : "PASS";
  else cur[last] = `${String(v)}-mutated`;
}

describe("every bound field is covered by content_hash", () => {
  const repo = tempRepo();
  const store = newStore(repo);
  const artifact = { kind: "log" as const, uri: "https://ci.example/log/1", digest: store.putBlob("ci log"), media_type: "text/plain" };
  const original = store.write(draft({ artifacts: [artifact], summary: { passed: 10 } }));
  const originalYaml = readFileSync(recordFile(repo, original), "utf8");
  const paths = leafPaths(original).filter((p) => p[0] !== "content_hash" && p[0] !== "evidence_id");

  it("enumerates the FR-VERIFY-02 bindings (subject, command, tool, environment, inputs, timestamps, digests)", () => {
    const flat = paths.map((p) => p.join("."));
    for (const required of ["subject.commit", "subject.tree", "subject.base", "producer.command", "producer.tool.version",
      "producer.environment_id", "producer.policy_digest", "inputs.0.digest", "started_at", "finished_at", "artifacts.0.digest"]) {
      assert.ok(flat.includes(required), `missing bound field ${required}`);
    }
  });

  for (const path of paths) {
    it(`mutating ${path.join(".")} invalidates the record`, () => {
      const doc = parseYaml(originalYaml) as Record<string, unknown>;
      mutateLeaf(doc, path);
      writeFileSync(recordFile(repo, original), stringifyYaml(doc));
      const result = store.lookupGate(TREE, original.gate_id);
      assert.equal(result.state, "recorded");
      assert.equal(result.state === "recorded" && result.valid.length, 0, `mutated ${path.join(".")} still read as valid`);
      writeFileSync(recordFile(repo, original), originalYaml);
    });
  }

  it("restores to valid once the original bytes are back (control)", () => {
    const result = store.lookupGate(TREE, original.gate_id);
    assert.equal(result.state === "recorded" && result.valid.length, 1);
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("artifact blobs are bound by digest", () => {
  it("a swapped blob makes an otherwise intact record defective (artifact_digest_mismatch)", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const digest = store.putBlob("original report");
    const record = store.write(draft({ artifacts: [{ kind: "report", uri: "report.json", digest }] }));
    writeFileSync(store.blobPath(digest)!, "tampered report");
    const result = store.lookupGate(TREE, record.gate_id);
    assert.equal(result.state === "recorded" && result.defective[0]!.defect, "artifact_digest_mismatch");
    rmSync(repo, { recursive: true, force: true });
  });

  it("a deleted blob makes the record defective (artifact_missing)", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const digest = store.putBlob("log");
    const record = store.write(draft({ artifacts: [{ kind: "log", uri: "log.txt", digest }] }));
    unlinkSync(store.blobPath(digest)!);
    const result = store.lookupGate(TREE, record.gate_id);
    assert.equal(result.state === "recorded" && result.defective[0]!.defect, "artifact_missing");
    rmSync(repo, { recursive: true, force: true });
  });

  it("refuses to write a record whose artifact blob was never stored", () => {
    const repo = tempRepo();
    const bad = draft({ artifacts: [{ kind: "log", uri: "log.txt", digest: "sha256:" + "9".repeat(64) }] });
    assert.throws(() => newStore(repo).write(bad), (e: unknown) =>
      e instanceof EvidenceStoreError && e.failure_mode === "evidence.invalid_record" && /no stored blob/.test(e.message));
    rmSync(repo, { recursive: true, force: true });
  });

  it("refuses to write a record not bound to a subject base", () => {
    const repo = tempRepo();
    const bad = draft({ subject: { commit: COMMIT, tree: TREE } });
    assert.throws(() => newStore(repo).write(bad), (e: unknown) =>
      e instanceof EvidenceStoreError && /subject base/.test(e.message));
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("environmentFingerprint", () => {
  it("is stable for the same facts regardless of key order and changes with any fact", () => {
    const facts = { os: "linux", arch: "x64", runtimes: { node: "22.10.0", python: "3.12.1" } };
    const same = { runtimes: { python: "3.12.1", node: "22.10.0" }, arch: "x64", os: "linux" };
    assert.equal(environmentFingerprint(facts), environmentFingerprint(same));
    assert.match(environmentFingerprint(facts), /^sha256:[0-9a-f]{64}$/);
    for (const changed of [
      { ...facts, os: "darwin" },
      { ...facts, arch: "arm64" },
      { ...facts, runtimes: { ...facts.runtimes, node: "22.11.0" } },
      { ...facts, container_digest: "sha256:" + "c".repeat(64) },
    ]) {
      assert.notEqual(environmentFingerprint(changed), environmentFingerprint(facts));
    }
  });

  it("describes the current host with node's own version, plus caller-supplied runtimes", () => {
    const env = currentEnvironment({ runtimes: { python: "3.12.1" } });
    assert.equal(env.runtimes.node, process.versions.node);
    assert.equal(env.runtimes.python, "3.12.1");
  });
});

describe("digestInputs", () => {
  it("digests declared files sorted and de-duplicated by path", () => {
    const repo = tempRepo();
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "b.ts"), "b");
    writeFileSync(join(repo, "a.json"), "a");
    const inputs = digestInputs(repo, ["src/b.ts", "a.json", "src/b.ts"]);
    assert.deepEqual(inputs.map((i) => i.path_or_uri), ["a.json", "src/b.ts"]);
    assert.equal(inputs[0]!.digest, "sha256:ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
    rmSync(repo, { recursive: true, force: true });
  });

  it("refuses inputs outside the repository and missing inputs", () => {
    const repo = tempRepo();
    assert.throws(() => digestInputs(repo, ["../outside"]), /inside the repository/);
    assert.throws(() => digestInputs(repo, ["/etc/hosts"]), /inside the repository/);
    assert.throws(() => digestInputs(repo, ["absent.txt"]));
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("reuseMismatches — design.md §9.2 reuse rule", () => {
  const record: EvidenceRecord = {
    ...draft({ finished_at: "2026-09-25T10:00:00.000Z", freshness_ttl_s: 3600 }),
    schema_version: 1,
    evidence_id: "01J9EVID0001",
    content_hash: "sha256:" + "0".repeat(64),
  };
  const context: ReuseContext = {
    subject: { commit: COMMIT, tree: TREE },
    command: "npm test",
    toolVersion: "22.10.0",
    environmentId: "env-test-1",
    policyDigest: POLICY_DIGEST,
    inputs: [{ path_or_uri: "package.json", digest: "sha256:" + "a".repeat(64) }],
  };
  const fresh = new Date("2026-09-25T10:30:00.000Z");

  it("reuses a record when every binding matches and it is fresh", () => {
    assert.deepEqual(reuseMismatches(record, context, fresh), []);
  });

  const cases: [string, Partial<ReuseContext>, string][] = [
    ["subject", { subject: { commit: "f".repeat(40), tree: TREE } }, "subject"],
    ["command", { command: "npm run test:all" }, "command"],
    ["tool version", { toolVersion: "22.11.0" }, "tool_version"],
    ["environment", { environmentId: "env-test-2" }, "environment"],
    ["policy digest", { policyDigest: "sha256:" + "2".repeat(64) }, "policy_digest"],
    ["an extra input", { inputs: [...context.inputs, { path_or_uri: "b", digest: "sha256:b" }] }, "inputs"],
    ["a changed input digest", { inputs: [{ path_or_uri: "package.json", digest: "sha256:" + "b".repeat(64) }] }, "inputs"],
  ];
  for (const [name, change, expected] of cases) {
    it(`refuses reuse when the ${name} differs`, () => {
      assert.deepEqual(reuseMismatches(record, { ...context, ...change }, fresh), [expected]);
    });
  }

  it("refuses reuse once freshness_ttl_s has elapsed", () => {
    assert.deepEqual(reuseMismatches(record, context, new Date("2026-09-25T11:00:00.000Z")), ["freshness_expired"]);
  });

  it("treats a TTL of 0 (or absent) as never reusable", () => {
    const noTtl: EvidenceRecord = { ...record };
    delete noTtl.freshness_ttl_s;
    assert.equal(isExpired({ ...record, freshness_ttl_s: 0 }, new Date(record.finished_at)), true);
    assert.equal(isExpired(noTtl, new Date(record.finished_at)), true);
  });

  it("input order does not matter", () => {
    const two = [{ path_or_uri: "a", digest: "sha256:a" }, { path_or_uri: "b", digest: "sha256:b" }];
    const r = { ...record, inputs: two };
    assert.deepEqual(reuseMismatches(r, { ...context, inputs: [...two].reverse() }, fresh), []);
  });
});
