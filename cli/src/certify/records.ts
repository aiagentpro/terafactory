// The customer keeps its own proof (SaaS PRD §7.3, ADR-080 D4):
// each certificate, its in-toto statement, the evidence records it names,
// its control attestations and the unit's provenance records are committed
// to a branch of their own in the customer's repository (factory.
// records_branch), never mixed into a change, and pushed through
// tera_git_branch_push. The commit is made with git plumbing and a private
// index, so no checkout or working tree is touched. The records are only
// ever added, so concurrent publishers union their trees. The tree keeps
// each file's path in the checkout, so `terafactory certify verify
// --records` verifies from a fresh clone with no server.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { callAdapter } from "../adapters/loader.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import { managedFilePath, settingsManaged } from "../config/managed-settings.ts";

export class RecordsError extends Error {
  constructor(readonly failure_mode: "records.commit_failed" | "records.push_failed" | "records.not_found", message: string) {
    super(message);
    this.name = "RecordsError";
  }
}

// Local plumbing on the repository: seconds at most.
const LOCAL_GIT_TIMEOUT_MS = 30_000;
// A fetch or push of the records branch: a few small files.
const REMOTE_GIT_TIMEOUT_MS = 120_000;
// Another publisher moving the branch between our fetch and push is rare; a few retries settle it.
const PUSH_ATTEMPTS = 3;
// Records commits are the factory's, whoever's change they certify.
const RECORDS_IDENTITY = { GIT_AUTHOR_NAME: "terafactory", GIT_AUTHOR_EMAIL: "records@terafactory.invalid", GIT_COMMITTER_NAME: "terafactory", GIT_COMMITTER_EMAIL: "records@terafactory.invalid" };

function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env, timeout = LOCAL_GIT_TIMEOUT_MS, input?: string): { readonly ok: boolean; readonly out: string; readonly err: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env, timeout, ...(input !== undefined ? { input } : {}) });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []));
}

/** Where a hosted project's keyring is on its records branch (ADR-090 D4). */
export const RECORDS_KEYRING = ".terafactory/trust/keyring.json";

// The stored blobs (a check's log) an evidence record names, by digest (evidence/store.ts).
const blobsNamedIn = (text: string): string[] => [...new Set([...text.matchAll(/sha256:([0-9a-f]{64})/g)].map((m) => `.terafactory/evidence/blobs/${m[1]}`))];

/** A file to commit: where it is now, and its path in the records tree. */
export interface RecordFile {
  readonly from: string;
  readonly path: string;
}

/**
 * What a certificate's record holds: the certificate and its statement,
 * the evidence records for its tree, its control attestations,
 * and, with the unit's run directory, its builder and inspector provenance
 * records, at `.terafactory/provenance/units/<unit>/`.
 */
export function certificateRecords(repoRoot: string, certificate: Certificate, unit?: { readonly runDir: string; readonly unitId: string }): RecordFile[] {
  const inCheckout = (abs: string): RecordFile => ({ from: abs, path: relative(repoRoot, abs).split(sep).join("/") });
  const dir = join(repoRoot, ".terafactory", "certificates", certificate.subject.commit);
  const own = [`${certificate.certificate_id}.json`, `${certificate.certificate_id}.intoto.json`].map((f) => join(dir, f)).filter(existsSync);
  const evidence = filesUnder(join(repoRoot, ".terafactory", "evidence", certificate.subject.tree)).filter((f) => f.endsWith(".yaml"));
  const blobs = [...new Set(evidence.flatMap((f) => blobsNamedIn(readFileSync(f, "utf8"))))].map((p) => join(repoRoot, p)).filter(existsSync);
  const files = [
    ...own.map(inCheckout),
    ...evidence.map(inCheckout),
    ...blobs.map(inCheckout),
    ...filesUnder(join(repoRoot, ".terafactory", "attestations", certificate.subject.commit)).map(inCheckout),
  ];
  // A hosted project's keyring is kept by the platform; it goes with every record, so a clone verifies with no server (ADR-090 D4).
  const keyring = settingsManaged(repoRoot) ? managedFilePath(repoRoot, "keyring.json") : null;
  if (keyring && existsSync(keyring)) files.push({ from: keyring, path: RECORDS_KEYRING });
  if (unit) {
    const provenance = (root: string, station: string): RecordFile[] =>
      filesUnder(root).filter((f) => /provenance-attempt-\d+\.json$/.test(f)).map((f) => ({ from: f, path: `.terafactory/provenance/units/${unit.unitId}/${station}-${f.split(sep).at(-1)}` }));
    files.push(...provenance(join(unit.runDir, "attempts", unit.unitId), "builder"), ...provenance(join(unit.runDir, "inspection", unit.unitId), "inspector"));
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export interface RecordsPublication {
  /** The records branch's commit after publishing; null when there was nothing new. */
  readonly commit: string | null;
  /** Whether the git host has it (false on git_host none: the branch is local, the repository's own). */
  readonly pushed: boolean;
}

export interface PublishRecordsOptions {
  readonly repoRoot: string;
  readonly branch: string;
  readonly files: readonly RecordFile[];
  readonly message: string;
  readonly gitHost: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** Commits `files` onto the records branch (on top of the host's copy, keeping anything only here) and pushes it. */
export async function publishRecords(o: PublishRecordsOptions): Promise<RecordsPublication> {
  const hasOrigin = git(o.repoRoot, ["remote", "get-url", "origin"]).ok;
  for (let attempt = 1; ; attempt++) {
    // The host's copy first, so the push is a fast-forward; a branch not yet on the host is fine.
    if (hasOrigin && o.gitHost !== "none") git(o.repoRoot, ["fetch", "-q", "origin", `+refs/heads/${o.branch}:refs/remotes/origin/${o.branch}`], process.env, REMOTE_GIT_TIMEOUT_MS);
    const commit = commitRecords(o.repoRoot, o.branch, o.files, o.message);
    if (o.gitHost === "none") return { commit, pushed: false };
    const push = await callAdapter({ category: "git", impl: o.gitHost, fn: "tera_git_branch_push", args: [o.branch], repoRoot: o.repoRoot, timeoutMs: REMOTE_GIT_TIMEOUT_MS, ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env !== undefined ? { env: o.env } : {}) });
    if (push.ok) return { commit, pushed: true };
    if (attempt >= PUSH_ATTEMPTS) throw new RecordsError("records.push_failed", `the records branch ${o.branch} was not pushed: ${push.reason ?? push.stderr.split("\n")[0] ?? "the git host refused it"}`);
  }
}

/**
 * Commits `files` onto `branch` without touching any checkout: a private
 * index holds the union of the host's copy, the local branch and the new
 * files. Returns the branch's new commit, or null when nothing changed.
 */
export function commitRecords(repoRoot: string, branch: string, files: readonly RecordFile[], message: string): string | null {
  const rev = (ref: string): string | null => {
    const r = git(repoRoot, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    return r.ok && r.out ? r.out : null;
  };
  const local = rev(`refs/heads/${branch}`);
  const remote = rev(`refs/remotes/origin/${branch}`);
  const base = remote ?? local;
  const tmp = mkdtempSync(join(tmpdir(), "tera-records-"));
  const env = { ...process.env, ...RECORDS_IDENTITY, GIT_INDEX_FILE: join(tmp, "index") };
  const must = (args: readonly string[], input?: string): string => {
    const r = git(repoRoot, args, env, LOCAL_GIT_TIMEOUT_MS, input);
    if (!r.ok) throw new RecordsError("records.commit_failed", `git ${args[0]} failed: ${r.err.split("\n")[0]}`);
    return r.out;
  };
  try {
    must(base ? ["read-tree", base] : ["read-tree", "--empty"]);
    // Records are only added: what the local branch has and the host's lacks (a push that failed) is kept.
    // One process per step, whatever the number of files: the loop publishes on every certificate.
    const entries: string[] = [];
    if (local && remote && local !== remote) {
      const have = new Set(must(["ls-files"]).split("\n"));
      for (const line of must(["ls-tree", "-r", local]).split("\n").filter(Boolean)) {
        const [meta, path] = line.split("\t") as [string, string];
        const [mode, , blob] = meta.split(" ") as [string, string, string];
        if (!have.has(path)) entries.push(`${mode} ${blob}\t${path}`);
      }
    }
    const blobs = files.length === 0 ? [] : must(["hash-object", "-w", "--stdin-paths"], files.map((f) => f.from).join("\n") + "\n").split("\n");
    files.forEach((f, i) => entries.push(`100644 ${blobs[i]}\t${f.path}`));
    if (entries.length > 0) must(["update-index", "--add", "--index-info"], entries.join("\n") + "\n");
    const tree = must(["write-tree"]);
    if (base && must(["rev-parse", `${base}^{tree}`]) === tree) {
      if (local !== base) must(["update-ref", `refs/heads/${branch}`, base]);
      return null;
    }
    const parents = [base, local && remote && local !== remote && !git(repoRoot, ["merge-base", "--is-ancestor", local, remote]).ok ? local : null].filter((p): p is string => p !== null);
    const commit = must(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message]);
    // Moves the branch only from where it was read; the zero id means it must not exist yet.
    must(["update-ref", `refs/heads/${branch}`, commit, local ?? "0".repeat(commit.length)]);
    return commit;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * A certificate's records read from the records branch at `ref` into a
 * temporary directory laid out as a checkout: the certificate at `path`,
 * the evidence records of its tree and its attestations. Returns the
 * directory, the certificate's JSON and a cleanup; the directory is what
 * `verifyInRepository` reads as its records root.
 */
export function recordsFromBranch(repoRoot: string, ref: string, path: string): { readonly root: string; readonly certificate: unknown; readonly cleanup: () => void } {
  const show = (p: string): Buffer => {
    const r = spawnSync("git", ["show", `${ref}:${p}`], { cwd: repoRoot, timeout: LOCAL_GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new RecordsError("records.not_found", `${ref} has no ${p}: ${(r.stderr?.toString() ?? "").trim().split("\n")[0]}`);
    return r.stdout;
  };
  const certificate = JSON.parse(show(path).toString("utf8")) as Certificate;
  const root = mkdtempSync(join(tmpdir(), "tera-records-verify-"));
  try {
    const prefixes = [`.terafactory/evidence/${certificate.subject.tree}/`, `.terafactory/attestations/${certificate.subject.commit}/`];
    const listed = git(repoRoot, ["ls-tree", "-r", "--name-only", ref, "--", ...prefixes]).out.split("\n").filter(Boolean);
    const put = (p: string, bytes: Buffer): void => {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), bytes);
    };
    let named: string[] = [];
    for (const p of [path, ...listed]) {
      const bytes = show(p);
      put(p, bytes);
      if (p.endsWith(".yaml")) named.push(...blobsNamedIn(bytes.toString("utf8")));
    }
    named = [...new Set(named)];
    // Only the blobs the branch has: one it lacks is the verifier's finding, not a read error.
    const present = named.length === 0 ? [] : git(repoRoot, ["ls-tree", "-r", "--name-only", ref, "--", ...named]).out.split("\n").filter(Boolean);
    for (const p of present) put(p, show(p));
    // The keyring a hosted project's records carry, when they do.
    if (git(repoRoot, ["ls-tree", "--name-only", ref, "--", RECORDS_KEYRING]).out.trim() !== "") put(RECORDS_KEYRING, show(RECORDS_KEYRING));
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
  return { root, certificate, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
