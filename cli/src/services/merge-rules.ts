// The default branch's merge rules, read from the git host and the
// repository: whether a person must review before a merge, which
// status checks the branch requires, and whether a CODEOWNERS file names
// reviewers. Setup sets merging to match, doctor says when it no longer
// does, and Settings shows the rules beside the switch. The branch protection
// comes through `tera_git_branch_protection_get`; nothing here calls the
// host directly.

import { existsSync } from "node:fs";
import { join } from "node:path";

import { AdapterError, callAdapter } from "../adapters/loader.ts";

/** Where GitHub reads a CODEOWNERS file from, in the order it looks. */
const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

/** Reading the rules is one API call; longer than this and the host is not answering. */
const READ_TIMEOUT_MS = 20_000;

/** GitHub's "Upgrade to GitHub Pro" refusal, in words a person acts on (ADR-097). */
const FREE_PLAN = "a private repository on GitHub's free plan cannot have branch rules; terafactory's certificate still guards each merge it makes";

export interface MergeRules {
  /** The branch the rules are for. */
  readonly branch: string;
  /** True when the host protects the branch, false when it does not, null when the host could not be asked (and `detail` says why). */
  readonly protected: boolean | null;
  /** Approving reviews the host requires before a merge; 0 when none. */
  readonly required_reviews: number;
  /** The host requires a code owner's review. */
  readonly code_owner_reviews: boolean;
  /** Status checks the host requires green before a merge, by their check-run names. */
  readonly required_checks: readonly string[];
  /** Administrators are held to the rules too. */
  readonly enforce_admins: boolean;
  /** The CODEOWNERS file the repository has, or null. */
  readonly codeowners: string | null;
  /** Why the host could not be asked, when `protected` is null; or why the branch can have no rules, when false. */
  readonly detail?: string;
}

/** The parts of GitHub's branch protection answer the rules read. */
interface GithubProtection {
  readonly required_status_checks?: { readonly contexts?: readonly string[]; readonly checks?: readonly { readonly context?: string }[] } | null;
  readonly enforce_admins?: { readonly enabled?: boolean } | null;
  readonly required_pull_request_reviews?: { readonly required_approving_review_count?: number; readonly require_code_owner_reviews?: boolean } | null;
}

/** The CODEOWNERS file the repository keeps, where GitHub would read it, or null. */
export function findCodeowners(consumerRoot: string): string | null {
  return CODEOWNERS_PATHS.find((p) => existsSync(join(consumerRoot, p))) ?? null;
}

/** The rules a protection answer states; an unprotected branch (the host's "not protected" refusal) states none. */
export function rulesFromProtection(branch: string, protection: GithubProtection | null, codeowners: string | null): MergeRules {
  if (protection === null) return { branch, protected: false, required_reviews: 0, code_owner_reviews: false, required_checks: [], enforce_admins: false, codeowners };
  const reviews = protection.required_pull_request_reviews ?? null;
  const checks = protection.required_status_checks ?? null;
  const named = [...(checks?.contexts ?? []), ...(checks?.checks ?? []).map((c) => c.context).filter((c): c is string => typeof c === "string")];
  return {
    branch,
    protected: true,
    required_reviews: reviews?.required_approving_review_count ?? (reviews ? 1 : 0),
    code_owner_reviews: reviews?.require_code_owner_reviews === true,
    required_checks: [...new Set(named)],
    enforce_admins: protection.enforce_admins?.enabled === true,
    codeowners,
  };
}

/** The rules when the host could not be asked: nothing is assumed, and the switch is left to the person. */
export function rulesUnknown(branch: string, codeowners: string | null, detail: string): MergeRules {
  return { branch, protected: null, required_reviews: 0, code_owner_reviews: false, required_checks: [], enforce_admins: false, codeowners, detail };
}

export interface ReadMergeRulesOptions {
  readonly consumerRoot: string;
  readonly branch: string;
  /** The git host the config names; only github is asked. */
  readonly gitHost: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly terafactoryRoot?: string;
}

/**
 * Reads the branch's rules through the git adapter. A host that is not
 * GitHub, or one that cannot be reached, yields `protected: null` with the
 * reason: the rules are then unknown, never guessed.
 */
export async function readMergeRules(opts: ReadMergeRulesOptions): Promise<MergeRules> {
  const codeowners = findCodeowners(opts.consumerRoot);
  if (opts.gitHost !== "github") return rulesUnknown(opts.branch, codeowners, `no git host asked: project.git_host is ${opts.gitHost}`);
  try {
    const r = await callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_protection_get", args: [opts.branch], repoRoot: opts.consumerRoot, env: opts.env ?? process.env, timeoutMs: READ_TIMEOUT_MS, ...(opts.terafactoryRoot ? { terafactoryRoot: opts.terafactoryRoot } : {}) });
    const body = r.parsed as { ok?: boolean; reason?: string; detail?: string; protection?: GithubProtection } | undefined;
    if (body?.ok === true) return rulesFromProtection(opts.branch, body.protection ?? null, codeowners);
    // A private repository on GitHub's free plan can have no branch rules: none apply, said plainly (ADR-097).
    if (body?.reason === "plan_unsupported") return { ...rulesFromProtection(opts.branch, null, codeowners), detail: FREE_PLAN };
    // GitHub answers 404 "Branch not protected" for a branch with no rules: that is an answer, not a failure.
    if (/not protected/i.test(body?.detail ?? "")) return rulesFromProtection(opts.branch, null, codeowners);
    return rulesUnknown(opts.branch, codeowners, `${body?.reason ?? "no answer"}${body?.detail ? `: ${body.detail}` : ""}`.slice(0, 300));
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    return rulesUnknown(opts.branch, codeowners, err.message.slice(0, 300));
  }
}

/** How long Settings keeps a branch's rules: reading them asks GitHub through the adapter, about a second each time. */
export const MERGE_RULES_KEEP_MS = 5 * 60_000;
const keptRules = new Map<string, { readonly at: number; readonly rules: MergeRules }>();

/** The branch's rules as last read within MERGE_RULES_KEEP_MS, else read now; a rules change through terafactory forgets them. */
export async function keptMergeRules(opts: ReadMergeRulesOptions, now: number = Date.now(), read: typeof readMergeRules = readMergeRules): Promise<MergeRules> {
  const key = `${opts.consumerRoot}\0${opts.branch}`;
  const kept = keptRules.get(key);
  if (kept && now - kept.at < MERGE_RULES_KEEP_MS) return kept.rules;
  const rules = await read(opts);
  keptRules.set(key, { at: now, rules });
  return rules;
}

/** Forgets every branch's kept rules for this checkout. */
export function forgetMergeRules(consumerRoot: string): void {
  for (const key of keptRules.keys()) if (key.startsWith(`${consumerRoot}\0`)) keptRules.delete(key);
}

/** What a person reads beside the merging switch: the rules, and whether the switch agrees with them. */
export function mergeAdvice(rules: MergeRules, autoMerge: boolean): string {
  const words = describeRules(rules);
  const person = rules.required_reviews > 0 || rules.code_owner_reviews || rules.codeowners !== null;
  if (rules.protected === null) return `${words}; merging is as set here.`;
  if (person && autoMerge) return `${words}. The factory's merge would be refused: turn merging off so a person merges each certified change, or relax the rule.`;
  if (person) return `${words}: a person merges each certified change, and the certificate is on the pull request.`;
  return `${words}.`;
}

export interface MergeDecision {
  /** Whether the factory merges certified work itself. */
  readonly auto_merge: boolean;
  /** What a person reads beside the switch: the rules, in words. */
  readonly why: string;
  /** Required status checks the host names that are not among the gates the factory would wait for. */
  readonly checks_not_gated: readonly string[];
}

/** The rules in words: "1 approving review, code owners' review, 2 required checks". */
export function describeRules(rules: MergeRules): string {
  if (rules.protected === null) return `${rules.branch}'s rules could not be read${rules.detail ? ` (${rules.detail})` : ""}`;
  if (!rules.protected) return `${rules.branch} is not protected${rules.detail ? ` (${rules.detail})` : ""}${rules.codeowners ? `, and ${rules.codeowners} names reviewers` : ""}`;
  const parts = [
    rules.required_reviews > 0 ? `${rules.required_reviews} approving review${rules.required_reviews === 1 ? "" : "s"}` : null,
    rules.code_owner_reviews ? "a code owner's review" : null,
    rules.required_checks.length > 0 ? `${rules.required_checks.length} required check${rules.required_checks.length === 1 ? "" : "s"} (${rules.required_checks.join(", ")})` : null,
    rules.enforce_admins ? "administrators included" : null,
  ].filter((p): p is string => p !== null);
  return `${rules.branch} requires ${parts.length > 0 ? parts.join(", ") : "nothing beyond protection"}${rules.codeowners && !rules.code_owner_reviews ? `; ${rules.codeowners} names reviewers` : ""}`;
}

/**
 * What the rules mean for merging: a branch that needs a person's
 * review, or a repository whose CODEOWNERS names reviewers, has a person
 * merge each certified change, because the factory's own merge would be
 * refused. Rules that could not be read decide nothing: the factory merges,
 * as ADR-084 chose, and the words say the rules are unknown.
 */
export function mergeDecision(rules: MergeRules, gates: readonly string[]): MergeDecision {
  const checksNotGated = rules.required_checks.filter((c) => !gates.includes(c));
  const person = rules.required_reviews > 0 || rules.code_owner_reviews || rules.codeowners !== null;
  const words = describeRules(rules);
  if (person) {
    return { auto_merge: false, why: `${words}: the factory's merge would be refused, so a person merges each certified change; the certificate is on the pull request`, checks_not_gated: checksNotGated };
  }
  return { auto_merge: true, why: `${words}: a change is merged into ${rules.branch} only when terafactory certifies it; turn merging off in Settings to have a person merge each one instead`, checks_not_gated: checksNotGated };
}

/** The check terafactory publishes on a pull request's commit with its verdict (certify/publish.ts CHECK_RUN_NAME). */
export const CERTIFY_CHECK = "terafactory/certify";

/** Whether the rules make a merge wait for terafactory's certificate. */
export const certifyRequired = (rules: MergeRules): boolean => rules.required_checks.includes(CERTIFY_CHECK);

/**
 * Makes `branch` require terafactory/certify before a merge, through the git
 * adapter. The host's refusal is returned in words: a token
 * without the right to change the rules, or a protected branch that requires
 * no checks (which this does not overwrite).
 */
export async function requireCertify(opts: ReadMergeRulesOptions): Promise<{ readonly ok: boolean; readonly detail: string }> {
  // Forgotten after the change, so a Settings read during it cannot keep the old rules.
  try {
    return await requireCertifyNow(opts);
  } finally {
    forgetMergeRules(opts.consumerRoot);
  }
}

async function requireCertifyNow(opts: ReadMergeRulesOptions): Promise<{ readonly ok: boolean; readonly detail: string }> {
  if (opts.gitHost !== "github") return { ok: false, detail: `the git host is ${opts.gitHost}: require ${CERTIFY_CHECK} in its own branch rules` };
  try {
    const r = await callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_require_check", args: [opts.branch, CERTIFY_CHECK], repoRoot: opts.consumerRoot, env: opts.env ?? process.env, timeoutMs: READ_TIMEOUT_MS, ...(opts.terafactoryRoot ? { terafactoryRoot: opts.terafactoryRoot } : {}) });
    const body = r.parsed as { ok?: boolean; reason?: string; detail?: string } | undefined;
    if (body?.ok === true) return { ok: true, detail: `${opts.branch} now requires ${CERTIFY_CHECK}: a pull request merges only once terafactory certifies it` };
    if (body?.reason === "plan_unsupported") return { ok: false, detail: `${opts.branch} cannot require ${CERTIFY_CHECK}: ${FREE_PLAN}` };
    if (body?.reason === "not_permitted") return { ok: false, detail: `the GitHub App may not change ${opts.branch}'s rules (it needs the Administration permission); a repository admin adds ${CERTIFY_CHECK} under Settings, Branches, Require status checks` };
    if (body?.reason === "status_checks_off") return { ok: false, detail: body.detail ?? `${opts.branch} requires no status checks yet` };
    return { ok: false, detail: `${body?.reason ?? "no answer"}${body?.detail ? `: ${body.detail}` : ""}`.slice(0, 300) };
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    return { ok: false, detail: err.message.slice(0, 300) };
  }
}
