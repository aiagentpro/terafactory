// The Git view for one viewer (W6-FLOOR-012, design.md §13.7 Git, FR-PROV-02):
// the default branch and its sync state, the merge queue, the branch and
// worktree of each unit being built, and commits with the proof behind each
// one. Read with plain git and the certificate store; nothing is written.
// Commits bound to a unit follow that unit's visibility; commits bound to
// none, and every diff, need the diff_and_files grant.

import type { Role } from "./roles.ts";
import { anyRoleGrants, runVisible, type Subject } from "./authz.ts";
import { gitSummary, readDiff, runGit, tryGit, unitWorktrees, type Diff, type GitRunner, type GitSummary } from "./git.ts";
import { readCertificates, type StoredCertificate } from "./records.ts";
import { sanitizeWorkspaceKey } from "../loop/workspace.ts";
import { assuranceLabel, independentlyInspected } from "../certify/label.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";

/** Commits listed per request: a working day of a busy line; older history is in `git log`. */
export const COMMIT_LIMIT = 200;
/** Unit branches are `tera/<workspace key>` (cli/src/loop/orchestrator.ts). */
const UNIT_BRANCH_PREFIX = "tera/";
const SEP = "\x1f";

export type Proof =
  | { readonly kind: "certified"; readonly certificate_id: string }
  | { readonly kind: "self_certified"; readonly certificate_id: string; readonly label: string }
  /** A separate agent session's holdout tests passed; `label` is label.ts wording. */
  | { readonly kind: "inspected"; readonly certificate_id: string; readonly label: string }
  | { readonly kind: "held"; readonly certificate_id: string }
  /** A project's first change: no check was required yet, so nothing could certify it (ADR-110). */
  | { readonly kind: "first_change"; readonly certificate_id: string }
  | { readonly kind: "partial"; readonly certificate_id: string | null }
  | { readonly kind: "no_agent" };

export interface GitCommit {
  readonly sha: string;
  readonly subject: string;
  /** The agent that made it when the commit belongs to a unit, else the git author. */
  readonly author: { readonly kind: "agent"; readonly agent: string } | { readonly kind: "person"; readonly name: string };
  readonly at: string;
  readonly ref: string;
  readonly unit_id: string | null;
  readonly proof: Proof;
}

export interface GitBranch {
  readonly name: string;
  readonly kind: "default" | "release" | "unit";
  readonly head: string | null;
  readonly unit_id?: string;
  readonly agent?: string | null;
  readonly attempts?: number;
  readonly worktree?: string | null;
}

export interface GitView {
  readonly summary: GitSummary;
  readonly merge_queue: readonly { readonly unit_id: string; readonly rank: number; readonly state: "queued" | "rebased" }[];
  readonly branches: readonly GitBranch[];
  /** Remote-tracking branches, as `git for-each-ref refs/remotes` lists them (no fetch: what this clone last saw). */
  readonly remotes: readonly { readonly name: string; readonly head: string }[];
  readonly commits: readonly GitCommit[];
  /** True when more than COMMIT_LIMIT commits exist on these branches. */
  readonly truncated: boolean;
}

interface Binding {
  readonly unitOfBranch: ReadonlyMap<string, string>;
  readonly unitOfCommit: ReadonlyMap<string, string>;
  readonly certOfCommit: ReadonlyMap<string, StoredCertificate>;
}

function bind(consumerRoot: string, state: FactoryState, branches: readonly string[]): Binding {
  const keyToUnit = new Map(Object.keys(state.units).map((id) => [sanitizeWorkspaceKey(id), id]));
  const unitOfBranch = new Map(branches.filter((b) => b.startsWith(UNIT_BRANCH_PREFIX)).flatMap((b) => {
    const unit = keyToUnit.get(b.slice(UNIT_BRANCH_PREFIX.length));
    return unit ? [[b, unit] as const] : [];
  }));
  const unitOfCommit = new Map(Object.entries(state.units).flatMap(([id, u]) => (u.revision?.commit ? [[u.revision.commit, id] as const] : [])));
  const certOfCommit = new Map<string, StoredCertificate>();
  for (const c of readCertificates(consumerRoot).valid) {
    const prev = certOfCommit.get(c.certificate.subject.commit);
    // The newest certificate for a revision is its proof; an older one was superseded by a re-check.
    if (!prev || prev.certificate.timestamps.certified_at < c.certificate.timestamps.certified_at) certOfCommit.set(c.certificate.subject.commit, c);
  }
  return { unitOfBranch, unitOfCommit, certOfCommit };
}

function proofOf(sha: string, unitId: string | null, b: Binding): Proof {
  const stored = b.certOfCommit.get(sha);
  if (stored) {
    const c = stored.certificate;
    const partial = c.provenance !== undefined && c.provenance.completeness !== "complete";
    if (c.verdict !== "CERTIFIED") return c.checks.required.length === 0 ? { kind: "first_change", certificate_id: c.certificate_id } : { kind: "held", certificate_id: c.certificate_id };
    if (partial) return { kind: "partial", certificate_id: c.certificate_id };
    if (independentlyInspected(c)) return { kind: "inspected", certificate_id: c.certificate_id, label: assuranceLabel(c) };
    return c.verifier.mode === "self_certified" ? { kind: "self_certified", certificate_id: c.certificate_id, label: assuranceLabel(c) } : { kind: "certified", certificate_id: c.certificate_id };
  }
  return unitId ? { kind: "partial", certificate_id: null } : { kind: "no_agent" };
}

export interface GitViewOptions {
  readonly consumerRoot: string;
  readonly defaultBranch: string;
  readonly state: FactoryState;
  readonly roles: readonly Role[];
  readonly subjectOf: (runId: string) => Subject;
  readonly git?: GitRunner;
}

/** Whether the viewer may see `unitId`'s work, or, for work bound to no unit, any repository content at all. */
function unitVisible(opts: GitViewOptions, unitId: string | null): boolean {
  if (unitId === null) return anyRoleGrants("diff_and_files", opts.roles, {});
  const u = opts.state.units[unitId];
  return u !== undefined && runVisible(opts.roles, opts.subjectOf(u.run_id));
}

export function buildGitView(opts: GitViewOptions): GitView {
  const git = opts.git ?? runGit;
  const root = opts.consumerRoot;
  const refs = (tryGit(git, ["for-each-ref", "--format=%(refname:short)%1f%(objectname)", "refs/heads"], root) ?? "")
    .split("\n").filter(Boolean).map((l) => l.split(SEP) as [string, string]);
  const names = refs.map(([n]) => n);
  const binding = bind(root, opts.state, names);
  const worktrees = unitWorktrees(root, git);

  const branches: GitBranch[] = [];
  for (const [name, head] of refs) {
    if (name === opts.defaultBranch) branches.push({ name, kind: "default", head });
    else if (name.startsWith("release/")) branches.push({ name, kind: "release", head });
    else if (binding.unitOfBranch.has(name)) {
      const unit = binding.unitOfBranch.get(name)!;
      if (!unitVisible(opts, unit)) continue;
      const u = opts.state.units[unit]!;
      branches.push({ name, kind: "unit", head, unit_id: unit, agent: u.agent ?? null, attempts: u.attempts?.length ?? 0, worktree: worktrees.find((w) => w.branch === name)?.path ?? null });
    }
  }
  branches.sort((a, b) => ["default", "release", "unit"].indexOf(a.kind) - ["default", "release", "unit"].indexOf(b.kind) || (a.name < b.name ? -1 : 1));

  const logRefs = branches.map((b) => b.name);
  const log = logRefs.length === 0 ? "" : tryGit(git, ["log", `-n${COMMIT_LIMIT + 1}`, "--source", `--format=%H${SEP}%S${SEP}%an${SEP}%aI${SEP}%s`, ...logRefs, "--"], root) ?? "";
  const lines = log.split("\n").filter(Boolean);
  const commits: GitCommit[] = [];
  for (const line of lines.slice(0, COMMIT_LIMIT)) {
    const [sha, source, author, at, subject] = line.split(SEP) as [string, string, string, string, string];
    const ref = source.replace(/^refs\/heads\//, "");
    const unitId = binding.unitOfCommit.get(sha) ?? binding.unitOfBranch.get(ref) ?? null;
    if (!unitVisible(opts, unitId)) continue;
    const agent = unitId ? opts.state.units[unitId]?.agent : undefined;
    commits.push({ sha, subject, at, ref, unit_id: unitId, author: agent ? { kind: "agent", agent } : { kind: "person", name: author }, proof: proofOf(sha, unitId, binding) });
  }
  const queue = (opts.state.merge_queue ?? []).filter((q) => unitVisible(opts, q.unit_id));
  const remotes = (tryGit(git, ["for-each-ref", "--format=%(refname:short)%1f%(objectname)", "refs/remotes"], root) ?? "")
    .split("\n").filter(Boolean).map((l) => l.split(SEP) as [string, string]).filter(([n]) => !n.endsWith("/HEAD")).map(([name, head]) => ({ name, head }));
  return { summary: gitSummary(root, opts.defaultBranch, git), merge_queue: queue, branches, remotes, commits, truncated: lines.length > COMMIT_LIMIT };
}

export interface CommitDetail {
  readonly sha: string;
  readonly subject: string;
  readonly body: string;
  readonly author: GitCommit["author"];
  readonly at: string;
  readonly unit_id: string | null;
  /** The unit's source key and ticket link, so the commit links to its ticket (FR-FLOOR-01). */
  readonly source?: string | null;
  readonly ticket_url?: string | null;
  readonly attempts: number | null;
  readonly policy_digest: string | null;
  readonly checks: readonly { readonly gate_id: string; readonly outcome: string }[] | null;
  readonly people: { readonly requester: string | null; readonly assignees: readonly string[] } | null;
  readonly proof: Proof;
  readonly certificate_path: string | null;
  /** The pull request of the commit's unit. */
  readonly pr: { readonly number: number; readonly url: string | null } | null;
  readonly diff: ({ readonly status: "available" } & Diff) | { readonly status: "withheld" | "not_recorded" };
}

export type CommitLookup = { readonly kind: "ok"; readonly detail: CommitDetail } | { readonly kind: "missing" } | { readonly kind: "denied"; readonly runId: string | null };

/** The unit whose work `sha` is: its certificate's, else a unit branch it is only on, since a commit on the default branch is no unit's work in progress. */
function unitOfCommit(opts: GitViewOptions, sha: string): { readonly unitId: string | null; readonly binding: Binding } {
  const branches = (tryGit(opts.git ?? runGit, ["branch", "--format=%(refname:short)", "--contains", sha], opts.consumerRoot) ?? "").split("\n").filter(Boolean);
  const binding = bind(opts.consumerRoot, opts.state, branches);
  const onlyOnUnitBranches = !branches.includes(opts.defaultBranch);
  const unitId = binding.unitOfCommit.get(sha) ?? (onlyOnUnitBranches ? branches.map((b) => binding.unitOfBranch.get(b)).find((u): u is string => u !== undefined) : undefined) ?? null;
  return { unitId, binding };
}

/** Whether the viewer may read the code at `sha` (ADR-114): its unit visible to them, and diff_and_files granted for it, as for its diff. */
export function codeReadable(opts: GitViewOptions, sha: string): { readonly ok: true } | { readonly ok: false; readonly runId: string | null } {
  const { unitId } = unitOfCommit(opts, sha);
  const u = unitId ? opts.state.units[unitId] : undefined;
  if (unitVisible(opts, unitId) && anyRoleGrants("diff_and_files", opts.roles, u ? opts.subjectOf(u.run_id) : {})) return { ok: true };
  return { ok: false, runId: u?.run_id ?? null };
}

/** One commit's provenance line, proof and read-only diff, or why the viewer cannot have it. */
export function commitDetail(opts: GitViewOptions, ref: string): CommitLookup {
  const git = opts.git ?? runGit;
  const root = opts.consumerRoot;
  if (!/^[0-9a-f]{7,64}$/.test(ref)) return { kind: "missing" };
  const sha = tryGit(git, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], root)?.trim();
  if (!sha) return { kind: "missing" };
  const meta = tryGit(git, ["show", "-s", `--format=%an${SEP}%aI${SEP}%s${SEP}%b`, sha], root);
  if (meta === undefined) return { kind: "missing" };
  const [author, at, title, ...body] = meta.split(SEP);
  const { unitId, binding } = unitOfCommit(opts, sha);
  if (!unitVisible(opts, unitId)) return { kind: "denied", runId: unitId ? opts.state.units[unitId]?.run_id ?? null : null };
  const u = unitId ? opts.state.units[unitId] : undefined;
  const run = u ? opts.state.runs[u.run_id] : undefined;
  const subject = u ? opts.subjectOf(u.run_id) : {};
  const outcomes = anyRoleGrants("gate_evidence", opts.roles, { ...subject, summary: true });
  const diffAllowed = anyRoleGrants("diff_and_files", opts.roles, subject);
  const d = diffAllowed ? readDiff(root, { commit: sha }, git) : undefined;
  const stored = binding.certOfCommit.get(sha);
  return {
    kind: "ok",
    detail: {
      sha, subject: title ?? "", body: body.join(SEP).trim(), at: at ?? "",
      author: u?.agent ? { kind: "agent", agent: u.agent } : { kind: "person", name: author ?? "" },
      unit_id: unitId, source: run?.source ?? null, ticket_url: run?.url ?? null, attempts: u ? u.attempts?.length ?? 0 : null, policy_digest: run?.policy_digest ?? null,
      checks: u && outcomes ? Object.entries(u.gates ?? {}).map(([gate_id, g]) => ({ gate_id, outcome: g.outcome })) : null,
      people: run ? { requester: run.requester ?? null, assignees: run.assignees ?? [] } : null,
      proof: proofOf(sha, unitId, binding), certificate_path: stored?.path ?? null,
      pr: u?.pr?.number ? { number: u.pr.number, url: u.pr.url ?? null } : null,
      diff: !diffAllowed ? { status: "withheld" } : d ? { status: "available", ...d } : { status: "not_recorded" },
    },
  };
}
