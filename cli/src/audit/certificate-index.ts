// One index of certificates and audit chains across repositories (
// FR-AUDIT-01, FR-CERT-04, design.md §9.13). Read-only and local: it reads
// each declared repository's own certificates, provenance and chains and
// verifies them the way `certify verify` and `audit verify` do — never a
// hosted control plane, never a copy held anywhere but the export file.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import { haltLogDir, verifyChain } from "./chain-verifier.ts";
import { listRuns, runEventsPath, verifyEventChain } from "./event-chain.ts";
import { verifyCertificate } from "../certify/sign.ts";
import { trustedSigning, verifyInRepository, type TrustedSigning } from "../certify/verify.ts";
import { readCertificates } from "../floor/records.ts";
import { headPath } from "../loop/event-log.ts";
import { provenanceByRecordDigest } from "../provenance/capture.ts";
import { canonicalDigest, canonicalJson, sha256Digest } from "../runtime/canonical-json.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import type { CertificateIndex } from "../types/generated/certificate-index.ts";
import type { IndexRepositories } from "../types/generated/index-repositories.ts";
import type { SessionProvenanceRecord as Provenance } from "../types/generated/provenance.ts";

export type IndexEntry = CertificateIndex["certificates"][number];
export type IndexFilters = CertificateIndex["filters"];
type IndexedChains = Pick<CertificateIndex["repositories"][number], "runs" | "halt_log">;

export interface IndexedRepository {
  readonly name: string;
  readonly root: string;
  readonly policyRef?: string;
}

export class IndexError extends Error {
  constructor(message: string, readonly failure_mode: "index.invalid_repositories" | "index.invalid_export") {
    super(message);
    this.name = "IndexError";
  }
}

/** The repositories a `--repos` file declares, paths resolved against the file. Throws IndexError when it is unreadable or violates index-repositories.schema.yaml. */
export function loadRepositories(file: string): IndexedRepository[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(file, "utf8"));
  } catch (cause) {
    throw new IndexError(`${file}: ${(cause as Error).message}`, "index.invalid_repositories");
  }
  const check = contractValidator().check("index-repositories.schema.yaml", parsed);
  if (!check.ok) throw new IndexError(`${file}: ${describeContractErrors(check.errors)}`, "index.invalid_repositories");
  return named((parsed as IndexRepositories).repositories.map((r) => ({ name: r.name ?? basename(resolve(dirname(file), r.path)), root: resolve(dirname(file), r.path), ...(r.policy_ref ? { policyRef: r.policy_ref } : {}) })));
}

/** Repositories given as directories, each named by its directory. */
export function repositoriesAt(dirs: readonly string[]): IndexedRepository[] {
  return named(dirs.map((d) => ({ name: basename(resolve(d)), root: resolve(d) })));
}

// A name is how a row says where its certificate lives: two repositories under one name would be indistinguishable.
function named(repos: IndexedRepository[]): IndexedRepository[] {
  const seen = new Set<string>();
  for (const r of repos) {
    if (seen.has(r.name)) throw new IndexError(`two repositories are named ${r.name}; name them in the --repos file`, "index.invalid_repositories");
    if (!existsSync(join(r.root, ".git"))) throw new IndexError(`${r.root} is not a repository`, "index.invalid_repositories");
    seen.add(r.name);
  }
  return repos;
}

/** The record a certificate's digest names, when the repository holds it intact and valid. */
function provenanceOf(records: ReadonlyMap<string, string>, certificate: Certificate): Provenance | null {
  const bytes = certificate.provenance ? records.get(certificate.provenance.record_digest) : undefined;
  if (bytes === undefined) return null;
  const parsed: unknown = JSON.parse(bytes);
  return contractValidator().check("provenance.schema.yaml", parsed).ok ? (parsed as Provenance) : null;
}

/** The ticket is the unit the loop ran; a record reconstructed for a change made outside the loop names none. */
const ticketOf = (p: Provenance | null): string | null => (p && p.run_id !== "external" ? p.unit_id : null);

export function matches(e: Pick<IndexEntry, "ticket" | "commit" | "agent" | "verdict">, f: IndexFilters): boolean {
  return (f.ticket === undefined || e.ticket === f.ticket) && (f.commit === undefined || (e.commit ?? "").startsWith(f.commit)) &&
    (f.agent === undefined || e.agent === f.agent) && (f.verdict === undefined || e.verdict === f.verdict);
}

/**
 * Every certificate file in the repository with its ticket, commit, agent
 * and verdict, filtered; not yet verified. A file that is not a valid
 * certificate is listed (never dropped) with a null certificate.
 */
export function listCertificates(repo: IndexedRepository, filters: IndexFilters = {}): IndexEntry[] {
  const { valid, unreadable } = readCertificates(repo.root);
  const records = provenanceByRecordDigest(repo.root);
  const rows: IndexEntry[] = valid.map(({ certificate: c, path }) => {
    const p = provenanceOf(records, c);
    return { repository: repo.name, path, ticket: ticketOf(p), commit: c.subject.commit, agent: p?.agent?.id ?? null, verdict: c.verdict, certificate_id: c.certificate_id, verified: false, detail: "not verified", certificate: c, provenance: p };
  });
  const broken: IndexEntry[] = unreadable.map((u) => ({ repository: repo.name, path: u.path, ticket: null, commit: null, agent: null, verdict: null, certificate_id: null, verified: false, detail: `not a certificate (${u.reason})`, certificate: null, provenance: null }));
  return [...rows, ...broken].filter((e) => matches(e, filters)).sort((a, b) => a.path.localeCompare(b.path));
}

/** Verifies a listed certificate in its repository as `certify verify` does; a policy that cannot be read refuses it, typed. */
export async function verifyEntry(repo: IndexedRepository, e: IndexEntry): Promise<IndexEntry> {
  if (!e.certificate) return e;
  try {
    const r = await verifyInRepository(repo.root, e.certificate, true, repo.policyRef);
    return r.verified
      ? { ...e, verified: true, detail: `signed by ${r.key_id}; ${r.evidence.kind === "intact" ? `${r.evidence.checked} evidence record(s) intact` : "evidence not in this repository"}` }
      : { ...e, verified: false, detail: r.reason };
  } catch (cause) {
    const mode = (cause as { failure_mode?: string }).failure_mode;
    if (mode === undefined) throw cause;
    return { ...e, verified: false, detail: `${mode}: ${(cause as Error).message}` };
  }
}

export interface ChainCheck {
  readonly repository: string;
  readonly chain: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** Every run's event chain and the halt-log chain of a repository, verified as `audit verify` does. */
export function verifyChains(repository: string, root: string): ChainCheck[] {
  const runs = listRuns(root).map((runId) => {
    const v = verifyEventChain(runEventsPath(root, runId));
    return { repository, chain: `run ${runId}`, ok: v.ok, detail: v.ok ? `${v.events} events intact` : v.breaks.map((b) => `${b.kind} at ${b.line === 0 ? "head" : `line ${b.line}`}`).join(", ") };
  });
  const halt = verifyChain(root);
  const haltOk = halt.status === "ok" || halt.status === "no-chain";
  return [...runs, { repository, chain: "halt log", ok: haltOk, detail: haltOk ? `${halt.entriesChecked} entries intact` : halt.breaks.map((b) => `${b.status} at ${b.file}`).join(", ") }];
}

/** A repository's chains verbatim, for an export that is verified with no repository at hand. */
function chainsOf(root: string): IndexedChains {
  const runs = listRuns(root).map((run_id) => {
    const path = runEventsPath(root, run_id);
    return { run_id, events_jsonl: readFileSync(path, "utf8"), head: existsSync(headPath(path)) ? readFileSync(headPath(path), "utf8") : null };
  });
  const dir = haltLogDir(root);
  const halt_log = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort().map((file) => ({ file, text: readFileSync(join(dir, file), "utf8") })) : [];
  return { runs, halt_log };
}

/**
 * The export: every matching certificate verified in its repository, with
 * the provenance record it names, each repository's trusted public keyring
 * and its chains verbatim, sealed by a content hash. Validated against
 * certificate-index.schema.yaml before it is returned.
 */
export async function buildIndexExport(repos: readonly IndexedRepository[], filters: IndexFilters, o: { readonly indexId: string; readonly now: Date }): Promise<CertificateIndex> {
  const repositories: CertificateIndex["repositories"] = [];
  const certificates: IndexEntry[] = [];
  for (const repo of repos) {
    let signing: TrustedSigning | null;
    try {
      signing = await trustedSigning(repo.root, repo.policyRef);
    } catch (cause) {
      if ((cause as { failure_mode?: string }).failure_mode === undefined) throw cause;
      signing = null;
    }
    repositories.push({ name: repo.name, signing, ...chainsOf(repo.root) });
    for (const e of listCertificates(repo, filters)) certificates.push(await verifyEntry(repo, e));
  }
  const body = { schema_version: 1 as const, index_id: o.indexId, generated_at: o.now.toISOString(), filters, repositories, certificates };
  const doc: CertificateIndex = { ...body, content_hash: canonicalDigest(body) };
  const check = contractValidator().check("certificate-index.schema.yaml", doc);
  if (!check.ok) throw new IndexError(`index export violates certificate-index.schema.yaml: ${describeContractErrors(check.errors)}`, "index.invalid_export");
  return doc;
}

export interface IndexFinding {
  readonly ok: boolean;
  readonly check: string;
  readonly detail: string;
}

/**
 * Verifies an exported index with no repository at hand: its shape and
 * content hash; for each certificate, that it verified when indexed, that
 * its row says what it says, that its provenance record hashes to the
 * digest it binds, and its signatures against its repository's keyring;
 * and every chain link. Any finding not ok means the export does not verify.
 */
export async function verifyIndexExport(doc: unknown): Promise<IndexFinding[]> {
  const shape = contractValidator().check("certificate-index.schema.yaml", doc);
  if (!shape.ok) return [{ ok: false, check: "shape", detail: describeContractErrors(shape.errors) }];
  const { content_hash, ...body } = doc as CertificateIndex;
  const computed = canonicalDigest(body);
  const findings: IndexFinding[] = [{ ok: computed === content_hash, check: "content_hash", detail: computed === content_hash ? computed : `the index hashes to ${computed}, it says ${content_hash}` }];
  const repos = new Map(body.repositories.map((r) => [r.name, r]));
  for (const e of body.certificates) {
    const repo = repos.get(e.repository);
    const problem = rowProblem(e) ?? (repo ? undefined : "its repository is not in the index") ?? (await signatureProblem(e.certificate!, repo!.signing));
    findings.push({ ok: problem === undefined, check: `certificate ${e.repository}/${e.path}`, detail: problem ?? "verified" });
  }
  for (const r of body.repositories) {
    for (const c of withChains(r, (root) => verifyChains(r.name, root))) findings.push({ ok: c.ok, check: `chain ${r.name} ${c.chain}`, detail: c.detail });
  }
  return findings;
}

// What a row claims beyond the certificate's own signed bytes must follow from them.
function rowProblem(e: IndexEntry): string | undefined {
  if (!e.verified) return `refused when indexed: ${e.detail}`;
  const c = e.certificate;
  if (!c) return "no certificate";
  if (e.commit !== c.subject.commit || e.verdict !== c.verdict || e.certificate_id !== c.certificate_id) return "the row's commit, verdict or id differs from its certificate";
  const p = e.provenance;
  if (p && (!c.provenance || sha256Digest(canonicalJson(p)) !== c.provenance.record_digest)) return "its provenance record does not hash to the digest the certificate binds";
  if (e.ticket !== ticketOf(p) || e.agent !== (p?.agent?.id ?? null)) return "the row's ticket or agent is not what its provenance record says";
  return undefined;
}

async function signatureProblem(certificate: Certificate, signing: TrustedSigning | null): Promise<string | undefined> {
  if (!signing) return "its repository's trusted policy could not be read";
  const dir = mkdtempSync(join(tmpdir(), "tera-index-keyring-"));
  try {
    const keyringPath = join(dir, "keyring.json");
    if (signing.keyring) writeFileSync(keyringPath, JSON.stringify(signing.keyring));
    const r = await verifyCertificate(certificate, { repoRoot: dir, provider: signing.provider, ...(signing.keyring ? { keyringPath } : {}) });
    return r.valid ? undefined : `${r.part}: ${r.reason}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Lays a repository's exported chains out as a repository would hold them, so `verifyChains` checks them unchanged. */
function withChains<T>(chains: IndexedChains, fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "tera-index-chains-"));
  try {
    for (const run of chains.runs) {
      const path = runEventsPath(root, run.run_id);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, run.events_jsonl);
      if (run.head !== null) writeFileSync(headPath(path), run.head);
    }
    if (chains.halt_log.length > 0) mkdirSync(haltLogDir(root), { recursive: true });
    for (const h of chains.halt_log) writeFileSync(join(haltLogDir(root), h.file), h.text);
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
