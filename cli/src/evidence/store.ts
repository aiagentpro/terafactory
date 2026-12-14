// Durable evidence store (W2-CERT-001/002, FR-VERIFY-01/02, design.md §9.2).
// One record per check execution at
// `.terafactory/evidence/<subject.tree>/<gate_id>/<evidence_id>.yaml`,
// written atomically and fsynced before the producer returns. A record
// that is missing or cannot be trusted is reported as such — never as a
// gate outcome — so absence can never read as PASS.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { EvidenceDefect } from "../types/generated/vocabulary.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { canonicalDigest, sha256Digest } from "../runtime/canonical-json.ts";
import { newUlid } from "../runtime/ulid.ts";
import { redactDeep } from "../harness/redaction.ts";
import { contractValidator, describeContractErrors, type ContractValidator } from "../schema/contracts.ts";

const EVIDENCE_CONTRACT = "evidence-record.schema.yaml";
const RECORD_SUFFIX = ".yaml";
const BLOBS_DIR = "blobs";
// Records kept parsed and checked per process; the oldest go first past this many (each holds one record, some carrying a check's report).
const READ_CACHE_LIMIT = 20_000;

/** Everything a producer supplies; the store assigns identity and the content hash. */
export type EvidenceDraft = Omit<EvidenceRecord, "schema_version" | "evidence_id" | "content_hash">;

export type StoredEvidence =
  | { readonly status: "valid"; readonly path: string; readonly record: EvidenceRecord }
  | { readonly status: "defective"; readonly path: string; readonly defect: EvidenceDefect; readonly detail: string };

export type DefectiveEvidence = Extract<StoredEvidence, { status: "defective" }>;

/** What the certifier sees for one gate. Neither variant carries an outcome unless a valid record exists. */
export type GateEvidence =
  | { readonly state: "missing"; readonly gateId: string }
  | {
      readonly state: "recorded";
      readonly gateId: string;
      readonly valid: readonly EvidenceRecord[];
      readonly defective: readonly DefectiveEvidence[];
    };

export class EvidenceStoreError extends Error {
  constructor(
    message: string,
    readonly failure_mode: "evidence.invalid_record" | "evidence.invalid_gate_id",
    readonly trace_id: string | undefined,
    readonly unit_id: string | undefined,
  ) {
    super(message);
    this.name = "EvidenceStoreError";
  }
}

export interface EvidenceStoreOptions {
  /** Consumer repository root; records live under `<repoRoot>/.terafactory/evidence/`. */
  readonly repoRoot: string;
  /** `evidence.commit` (agentic.config.yaml): also write a copy under `<repoRoot>/docs/evidence/`. */
  readonly commitCopy?: boolean;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly validator?: ContractValidator;
}

/** `content_hash` over every field except itself (design.md §9.2). */
export function computeEvidenceHash(record: Omit<EvidenceRecord, "content_hash">): string {
  return canonicalDigest(record);
}

// Gate ids come from CI check names ("CI / test (ubuntu)"), so they are
// percent-encoded into one path segment; "." and ".." can never be one.
function gateDirName(gateId: string): string {
  const encoded = encodeURIComponent(gateId);
  if (encoded === "." || encoded === "..") throw new Error(`gate_id ${JSON.stringify(gateId)} cannot name a directory`);
  return encoded;
}

export class EvidenceStore {
  readonly root: string;
  private readonly copyRoot: string | undefined;
  private readonly newId: () => string;
  private readonly validator: ContractValidator;

  constructor(options: EvidenceStoreOptions) {
    this.root = join(options.repoRoot, ".terafactory", "evidence");
    this.copyRoot = options.commitCopy ? join(options.repoRoot, "docs", "evidence") : undefined;
    const now = options.now;
    this.newId = options.newId ?? (() => newUlid(now ? { now } : {}));
    this.validator = options.validator ?? contractValidator();
  }

  /**
   * Validates, hashes and durably writes one evidence record, returning it
   * exactly as persisted. Nothing is written when the draft is invalid.
   * Throws EvidenceStoreError (`evidence.invalid_record` / `evidence.invalid_gate_id`).
   */
  write(draft: EvidenceDraft): EvidenceRecord {
    let dir: string;
    try {
      dir = gateDirName(draft.gate_id);
    } catch (cause) {
      throw new EvidenceStoreError((cause as Error).message, "evidence.invalid_gate_id", draft.trace_id, draft.unit_id);
    }
    const unhashed = { schema_version: 1 as const, evidence_id: this.newId(), ...redactDeep(draft) };
    const record: EvidenceRecord = { ...unhashed, content_hash: computeEvidenceHash(unhashed) };
    const check = this.validator.check(EVIDENCE_CONTRACT, record);
    const problem = !check.ok
      ? `violates ${EVIDENCE_CONTRACT}: ${describeContractErrors(check.errors)}`
      // FR-VERIFY-02 binds the base too; the frozen schema leaves it optional for other readers.
      : record.subject.base === undefined
        ? "is not bound to a subject base"
        : this.artifactDefect(record)?.detail;
    if (problem !== undefined) {
      throw new EvidenceStoreError(`evidence record for gate ${draft.gate_id} ${problem}`, "evidence.invalid_record", draft.trace_id, draft.unit_id);
    }
    const content = stringifyYaml(record);
    for (const base of this.bases()) {
      const gateDir = join(base, record.subject.tree, dir);
      mkdirSync(gateDir, { recursive: true });
      atomicWriteFileSync(join(gateDir, `${record.evidence_id}${RECORD_SUFFIX}`), content, { durable: true });
    }
    return record;
  }

  /** Stores an artifact body content-addressed; returns its `sha256:<hex>` digest. Idempotent. */
  putBlob(content: string | Uint8Array): string {
    const digest = sha256Digest(content);
    for (const base of this.bases()) {
      const blobDir = join(base, BLOBS_DIR);
      const path = join(blobDir, digest.slice("sha256:".length));
      if (existsSync(path)) continue;
      mkdirSync(blobDir, { recursive: true });
      atomicWriteFileSync(path, content, { durable: true });
    }
    return digest;
  }

  /** Path of a stored blob, or undefined when no blob with that digest exists. */
  blobPath(digest: string): string | undefined {
    const match = /^sha256:([0-9a-f]{64})$/.exec(digest);
    if (!match) return undefined;
    const path = join(this.root, BLOBS_DIR, match[1]!);
    return existsSync(path) ? path : undefined;
  }

  /** Every stored record for one gate on one subject tree. */
  lookupGate(tree: string, gateId: string): GateEvidence {
    const entries = this.readGateDir(tree, gateDirName(gateId));
    if (entries.length === 0) return { state: "missing", gateId };
    return {
      state: "recorded",
      gateId,
      valid: entries.flatMap((e) => (e.status === "valid" ? [e.record] : [])),
      defective: entries.filter((e): e is DefectiveEvidence => e.status === "defective"),
    };
  }

  /** Every stored record on one subject tree, valid and defective, oldest first. */
  listForTree(tree: string): StoredEvidence[] {
    const treeDir = join(this.root, tree);
    if (!isDir(treeDir)) return [];
    return readdirSync(treeDir).sort().flatMap((dir) => this.readGateDir(tree, dir));
  }

  /** Valid records produced for one unit across every subject tree, oldest first. */
  listForUnit(unitId: string): EvidenceRecord[] {
    return this.listValid().filter((r) => r.unit_id === unitId);
  }

  /** Every valid record across every subject tree, oldest first. */
  listValid(): EvidenceRecord[] {
    if (!isDir(this.root)) return [];
    return readdirSync(this.root)
      .filter((tree) => tree !== BLOBS_DIR)
      .flatMap((tree) => this.listForTree(tree))
      .flatMap((e) => (e.status === "valid" ? [e.record] : []))
      .sort((a, b) => (a.evidence_id < b.evidence_id ? -1 : a.evidence_id > b.evidence_id ? 1 : 0));
  }

  /** Every valid record of `gateId` across every unit and subject, oldest finished first. */
  listForGate(gateId: string): EvidenceRecord[] {
    if (!isDir(this.root)) return [];
    return readdirSync(this.root)
      .filter((tree) => tree !== BLOBS_DIR)
      .flatMap((tree) => this.readGateDir(tree, gateDirName(gateId)))
      .flatMap((e) => (e.status === "valid" ? [e.record] : []))
      .sort((a, b) => (a.finished_at < b.finished_at ? -1 : a.finished_at > b.finished_at ? 1 : 0));
  }

  /** The most recently finished valid record of `gateId`, across every unit and subject; undefined when the gate never ran. */
  latestForGate(gateId: string): EvidenceRecord | undefined {
    return this.listForGate(gateId).at(-1);
  }

  private bases(): string[] {
    return this.copyRoot ? [this.root, this.copyRoot] : [this.root];
  }

  private readGateDir(tree: string, dir: string): StoredEvidence[] {
    const gateDir = join(this.root, tree, dir);
    if (!isDir(gateDir)) return [];
    // Atomic-write temp files never end in .yaml, so a killed write is invisible here.
    return readdirSync(gateDir)
      .filter((name) => name.endsWith(RECORD_SUFFIX))
      .sort()
      .map((name) => this.readRecord(join(gateDir, name), tree, dir, name.slice(0, -RECORD_SUFFIX.length)));
  }

  private readRecord(path: string, tree: string, dir: string, fileId: string): StoredEvidence {
    // A record never changes once written, so an unchanged file reads as it did; an edited one is read and checked again.
    const stamp = fileStamp(path);
    const cache = readCacheFor(this.validator);
    const hit = stamp === undefined ? undefined : cache.get(path);
    const fresh = hit !== undefined && hit.stamp === stamp;
    const content = fresh ? hit.content : this.readContent(path, tree, dir, fileId);
    if (stamp !== undefined && !fresh) remember(cache, path, { stamp, content });
    if (content.status !== "valid") return content;
    const artifact = this.artifactDefect(content.record);
    return artifact ? { status: "defective", path, ...artifact } : content;
  }

  private readContent(path: string, tree: string, dir: string, fileId: string): StoredEvidence {
    let parsed: unknown;
    try {
      parsed = parseYaml(readFileSync(path, "utf8"));
    } catch (cause) {
      return { status: "defective", path, defect: "unparseable", detail: (cause as Error).message };
    }
    return this.inspectContent(parsed, path, tree, dir, fileId);
  }

  /**
   * `stored` as it would read had its file held `content` instead: the same
   * checks a read runs, at the same location. Nothing is read or written
   * except artifact blobs (the floor's tamper check).
   */
  recheck(stored: Extract<StoredEvidence, { status: "valid" }>, content: unknown): StoredEvidence {
    const r = stored.record;
    return this.inspect(content, stored.path, r.subject.tree, gateDirName(r.gate_id), r.evidence_id);
  }

  private inspect(parsed: unknown, path: string, tree: string, dir: string, fileId: string): StoredEvidence {
    const content = this.inspectContent(parsed, path, tree, dir, fileId);
    if (content.status !== "valid") return content;
    const artifact = this.artifactDefect(content.record);
    return artifact ? { status: "defective", path, ...artifact } : content;
  }

  /** The checks that depend on the record's own content alone: schema, content hash, location. */
  private inspectContent(parsed: unknown, path: string, tree: string, dir: string, fileId: string): StoredEvidence {
    const check = this.validator.check(EVIDENCE_CONTRACT, parsed);
    if (!check.ok) {
      return { status: "defective", path, defect: "schema_invalid", detail: describeContractErrors(check.errors) };
    }
    const record = parsed as EvidenceRecord;
    const { content_hash: declared, ...unhashed } = record;
    const computed = computeEvidenceHash(unhashed);
    if (declared !== computed) {
      return { status: "defective", path, defect: "content_hash_mismatch", detail: `declared ${declared}, computed ${computed}` };
    }
    if (record.subject.tree !== tree || gateDirName(record.gate_id) !== dir || record.evidence_id !== fileId) {
      return {
        status: "defective",
        path,
        defect: "location_mismatch",
        detail: `record claims ${record.subject.tree}/${record.gate_id}/${record.evidence_id} but is stored at ${tree}/${decodeURIComponent(dir)}/${fileId}`,
      };
    }
    return { status: "valid", path, record };
  }

  // An artifact binds the record to bytes: its blob must exist here and still hash to the recorded digest.
  private artifactDefect(record: EvidenceRecord): { defect: EvidenceDefect; detail: string } | undefined {
    for (const artifact of record.artifacts ?? []) {
      const path = this.blobPath(artifact.digest);
      if (!path) return { defect: "artifact_missing", detail: `artifact ${artifact.uri} has no stored blob for ${artifact.digest}` };
      const actual = blobDigest(path);
      if (actual !== artifact.digest) {
        return { defect: "artifact_digest_mismatch", detail: `artifact ${artifact.uri} recorded ${artifact.digest}, blob hashes to ${actual}` };
      }
    }
    return undefined;
  }
}

// A file's identity as the read cache knows it: a write or edit changes its size, mtime or ctime, a replacement its inode.
function fileStamp(path: string): string | undefined {
  try {
    const st = statSync(path);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    // Gone or unreadable: nothing is cached, and the read that follows reports it.
    return undefined;
  }
}

const READ_CACHES = new WeakMap<ContractValidator, Map<string, { readonly stamp: string; readonly content: StoredEvidence }>>();
const BLOB_DIGESTS = new Map<string, { readonly stamp: string; readonly content: string }>();

function readCacheFor(validator: ContractValidator): Map<string, { readonly stamp: string; readonly content: StoredEvidence }> {
  let cache = READ_CACHES.get(validator);
  if (!cache) READ_CACHES.set(validator, (cache = new Map()));
  return cache;
}

function remember<V>(cache: Map<string, V>, key: string, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > READ_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

// A blob's digest, hashed again only when the file changed since it was last hashed.
function blobDigest(path: string): string {
  const stamp = fileStamp(path);
  const hit = BLOB_DIGESTS.get(path);
  if (stamp !== undefined && hit?.stamp === stamp) return hit.content;
  const digest = sha256Digest(readFileSync(path));
  if (stamp !== undefined) remember(BLOB_DIGESTS, path, { stamp, content: digest });
  return digest;
}

function isDir(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}
