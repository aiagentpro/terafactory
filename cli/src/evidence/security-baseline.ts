// A change is judged on what it introduced (ADR-117 D6): the same
// scanner runs on the change's base, in the same environment, and a finding
// the base already had is reported as pre-existing, never a reason to stop
// the change. The base's scan is kept per base commit, scanner, terafactory
// version and the adapter's own files (its rules among them), so every
// attempt and every ticket on that base reuses it, and new rules scan the
// base again. A base that could not be scanned leaves the gate undecided, never
// passed on the change's scan alone.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { AdapterError, callAdapter, terafactoryRoot, type AdapterCategory } from "../adapters/loader.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import { readFindingsReport, type FindingsReport, type SecurityFinding } from "./security-findings.ts";

// git archive of a base tree and the reads around it; a monorepo's archive takes seconds.
const GIT_TIMEOUT_MS = 120_000;

/** What judging the change's findings against the base's gives. */
export interface Judged {
  /** The change's findings, each marked introduced or not. */
  readonly findings: readonly SecurityFinding[];
  readonly introduced: number;
  readonly preexisting: number;
  /** The base's findings the change no longer has. */
  readonly fixed: number;
}

const git = (cwd: string, args: readonly string[]): { readonly ok: boolean; readonly out: string } => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? "" };
};

/** Each file the change renamed from the base, old path to new (git's rename detection). */
export function renamesSince(worktree: string, base: string): ReadonlyMap<string, string> {
  const r = git(worktree, ["diff", "--name-status", "-M", base, "HEAD"]);
  const out = new Map<string, string>();
  if (!r.ok) return out;
  for (const line of r.out.split("\n")) {
    const [status, from, to] = line.split("\t");
    if (status?.startsWith("R") && from && to) out.set(from, to);
  }
  return out;
}

/** Every file the change added, changed, removed or renamed since the base (both names of a rename). */
export function changedSince(worktree: string, base: string): string[] {
  const r = git(worktree, ["diff", "--name-status", "-M", base, "HEAD"]);
  return r.ok ? [...new Set(r.out.split("\n").flatMap((l) => l.split("\t").slice(1)).filter(Boolean))] : [];
}

const keyOf = (f: SecurityFinding, file: string): string => `${file}\u001f${f.match ?? f.fingerprint}`;

/**
 * The change's findings judged against the base's: one is introduced unless
 * the base had the same one in the same file (or the file it was renamed
 * from), counted so two identical lines in a file are two findings.
 */
export function judgeAgainstBase(change: FindingsReport, base: FindingsReport, renames: ReadonlyMap<string, string> = new Map()): Judged {
  const had = new Map<string, number>();
  for (const f of base.findings) {
    const k = keyOf(f, renames.get(f.file) ?? f.file);
    had.set(k, (had.get(k) ?? 0) + 1);
  }
  const findings = change.findings.map((f) => {
    const k = keyOf(f, f.file);
    const left = had.get(k) ?? 0;
    if (left > 0) had.set(k, left - 1);
    return { ...f, introduced: left === 0 };
  });
  const introduced = findings.filter((f) => f.introduced).length;
  const fixed = [...had.values()].reduce((n, v) => n + v, 0);
  return { findings, introduced, preexisting: findings.length - introduced, fixed };
}

/** Where the base's scans are kept: beside the repository's git objects, so every worktree of it shares them. */
function cacheDir(worktree: string): string | null {
  const r = git(worktree, ["rev-parse", "--git-common-dir"]);
  if (!r.ok) return null;
  const dir = r.out.trim();
  return join(isAbsolute(dir) ? dir : join(worktree, dir), "tera-scan-cache");
}

export type BaseScan = { readonly report: FindingsReport } | { readonly failed: string };

// Enough of the digest to tell rule packs apart in a file name.
const ADAPTER_DIGEST_CHARS = 12;

/**
 * A digest of the adapter category's files (its scripts and terafactory's
 * rules), so a base scanned under other rules is never compared with a change
 * scanned under these. A few dozen small files, read per gate.
 */
function adapterDigest(root: string, category: AdapterCategory): string {
  const dir = join(root, "factory", "adapters", category);
  const hash = createHash("sha256");
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === "__pycache__") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) hash.update(relative(dir, p)).update("\0").update(readFileSync(p)).update("\0");
    }
  };
  walk(dir);
  return hash.digest("hex").slice(0, ADAPTER_DIGEST_CHARS);
}

/**
 * The base's findings from the same adapter and account, as the change's
 * were found: kept per base commit, scanner, terafactory version and the
 * adapter's own files.
 */
export async function scanBase(o: {
  readonly worktree: string;
  readonly base: string;
  readonly category: AdapterCategory;
  readonly impl: string;
  readonly fn: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly terafactoryRoot?: string;
}): Promise<BaseScan> {
  const dir = cacheDir(o.worktree);
  const kept = dir ? join(dir, `${o.impl}-${o.fn}-${o.base}-${terafactoryVersion()}-${adapterDigest(o.terafactoryRoot ?? terafactoryRoot(), o.category)}.json`) : null;
  if (kept && existsSync(kept)) {
    const report = readFindingsReport(readFileSync(kept, "utf8"));
    if (report) return { report };
  }
  const work = mkdtempSync(join(tmpdir(), "tera-base-scan-"));
  try {
    const tree = join(work, "tree");
    mkdirSync(tree);
    // The base's files as committed, never the worktree's: the change under test cannot shape what it is compared with.
    // Archived to a file and then unpacked, each step's failure its own: an unreadable base must never read as an empty one.
    const tar = join(work, "base.tar");
    const archived = spawnSync("git", ["archive", "--format=tar", "-o", tar, `${o.base}^{tree}`], { cwd: o.worktree, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    if (archived.status !== 0) return { failed: `the base ${o.base.slice(0, 12)} could not be read: ${(archived.stderr ?? "").trim().slice(0, 300)}` };
    const unpacked = spawnSync("tar", ["-xf", tar, "-C", tree], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    if (unpacked.status !== 0) return { failed: `the base ${o.base.slice(0, 12)} could not be unpacked: ${(unpacked.stderr ?? "").trim().slice(0, 300)}` };
    const out = join(work, "report.json");
    let parsed: { ok?: boolean; reason?: string; detail?: string } | undefined;
    try {
      const call = await callAdapter({ category: o.category, impl: o.impl, fn: o.fn, args: [tree, out], repoRoot: o.worktree, timeoutMs: o.timeoutMs, env: o.env, ...(o.terafactoryRoot ? { terafactoryRoot: o.terafactoryRoot } : {}) });
      parsed = call.parsed as typeof parsed;
    } catch (err) {
      if (!(err instanceof AdapterError)) throw err;
      return { failed: `the base's scan failed: ${err.message.slice(0, 300)}` };
    }
    // A base with nothing the scanner reads has nothing a change could have inherited.
    if (parsed?.ok === false && parsed.reason === "no_supported_files") return { report: { tools: [], not_run: [], findings: [] } };
    if (parsed?.ok !== true || !existsSync(out)) return { failed: `the base's scan did not finish: ${parsed?.reason ?? "no result"}${parsed?.detail ? ` (${parsed.detail.slice(0, 200)})` : ""}` };
    const text = readFileSync(out, "utf8");
    const report = readFindingsReport(text);
    if (!report) return { failed: "the base's report could not be read" };
    if (dir && kept) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(kept, text);
    }
    return { report };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
