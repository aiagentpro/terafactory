// Trusted-policy resolver (W2-CERT-005, FR-CERT-01).
// The certifier reads policy only from a git ref it trusts — by default the
// remote's default branch — never from the working tree or the revision
// under test, so a change can never certify itself under its own policy.

import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { ConfigLoadError, loadConfigFromText, type LoadedConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { canonicalDigest } from "../runtime/canonical-json.ts";
import { currentSettings, settingsDirFor } from "../config/managed-settings.ts";
import { withOrganizationRules } from "../config/organization-rules.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Local git plumbing on an existing clone; 30s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
const CONFIG_PATH = "agentic.config.yaml";
// The remote's default branch as recorded at clone/`git remote set-head` — not something a change under test controls.
const REMOTE_HEAD = "refs/remotes/origin/HEAD";

export interface TrustedPolicy {
  /** `<ref>:<path>` as resolved, e.g. `refs/remotes/origin/main:agentic.config.yaml`. */
  readonly ref: string;
  /** Commit the ref pointed at when read. */
  readonly commit: string;
  /** `sha256:` over the canonical JSON of the policy document (see policyDigestOf). */
  readonly digest: string;
  readonly config: LoadedConfig;
}

export class PolicyResolutionError extends Error {
  constructor(
    message: string,
    readonly failure_mode: "certify.policy_unresolvable" | "certify.policy_invalid",
    readonly ref: string | undefined,
  ) {
    super(message);
    this.name = "PolicyResolutionError";
  }
}

/** Digest of a policy document's content, independent of YAML formatting and comments. Producers bind evidence to this. */
export function policyDigestOf(configText: string): string {
  return canonicalDigest(parseYaml(configText) ?? null);
}

export interface ResolveOptions {
  readonly repoRoot: string;
  /** `--policy-ref`: `<ref>` or `<ref>:<path>`. Defaults to the remote's default branch. */
  readonly policyRef?: string;
  /** A repository with no remote trusts this local branch instead (the loop passes the base its units branch from, never a unit branch). */
  readonly localBaseBranch?: string;
  readonly terafactoryRoot?: string;
}

/**
 * Resolves and loads the trusted policy. The starting ref is `policyRef`
 * or the remote's default branch; if the config found there names a
 * different `certify.trusted_policy_ref`, that one is followed — once, since
 * the pointer itself came from trusted content. Throws PolicyResolutionError:
 * `certify.policy_unresolvable` when a ref or file cannot be read,
 * `certify.policy_invalid` when the config fails validation.
 */
export async function resolveTrustedPolicy(opts: ResolveOptions): Promise<TrustedPolicy> {
  // A unit verified under the platform's settings is certified under the same version, named by the label it was given (ACQA-81).
  const managedVersion = opts.policyRef === undefined ? null : MANAGED_LABEL.exec(opts.policyRef)?.[1];
  if (managedVersion) return readManagedPolicy(opts, Number(managedVersion));
  if (opts.policyRef === undefined) {
    const managed = currentSettings(opts.repoRoot);
    if (managed) return readManagedPolicy(opts, managed.version);
  }
  const start = opts.policyRef ?? `${defaultPolicyBranch(opts)}:${CONFIG_PATH}`;
  const first = await readPolicyAt(opts, start);
  const pointer = first.config.certify.trusted_policy_ref;
  if (pointer === undefined || normalize(pointer) === first.ref) return first;
  return readPolicyAt(opts, pointer);
}

function normalize(spec: string): string {
  const { ref, path } = splitSpec(spec);
  return `${ref}:${path}`;
}

// Git ref names cannot contain ':', so the first ':' always separates ref from path.
function splitSpec(spec: string): { ref: string; path: string } {
  const at = spec.indexOf(":");
  return at === -1 ? { ref: spec, path: CONFIG_PATH } : { ref: spec.slice(0, at), path: spec.slice(at + 1) || CONFIG_PATH };
}

async function readPolicyAt(opts: ResolveOptions, spec: string): Promise<TrustedPolicy> {
  const { ref, path } = splitSpec(spec);
  const label = `${ref}:${path}`;
  if (ref === "" || ref.startsWith("-")) throw new PolicyResolutionError(`invalid policy ref ${JSON.stringify(spec)}`, "certify.policy_unresolvable", label);
  const commit = git(opts.repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  if (commit === undefined) throw new PolicyResolutionError(`policy ref ${ref} does not resolve to a commit`, "certify.policy_unresolvable", label);
  const text = git(opts.repoRoot, ["show", `${commit}:${path}`]);
  if (text === undefined) throw new PolicyResolutionError(`no ${path} at ${ref} (${commit})`, "certify.policy_unresolvable", label);
  let config: LoadedConfig;
  try {
    config = await loadConfigFromText(text, opts.terafactoryRoot ?? terafactoryRoot(), opts.repoRoot);
  } catch (cause) {
    if (!(cause instanceof ConfigLoadError)) throw cause;
    throw new PolicyResolutionError(`policy at ${label} is invalid: ${cause.message}`, "certify.policy_invalid", label);
  }
  return { ref: label, commit, digest: policyDigestOf(text), config };
}

/**
 * The settings the platform keeps for the project (ADR-085): no ticket's
 * agent can reach them. The base a change is checked against is still the
 * default branch's commit on the host.
 */
// The label a policy kept by the platform carries: not a git ref, so never read as one.
const MANAGED_LABEL = /^terafactory:settings@v(\d+)$/;

async function readManagedPolicy(opts: ResolveOptions, version: number): Promise<TrustedPolicy> {
  const label = `terafactory:settings@v${version}`;
  const branch = defaultPolicyBranch(opts);
  const commit = git(opts.repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${branch}^{commit}`]);
  if (commit === undefined) throw new PolicyResolutionError(`${branch} does not resolve to a commit`, "certify.policy_unresolvable", label);
  // The organization's minimums are part of the policy certified under, and of its digest.
  // That version as written (a later save never changes what a unit was verified under); one no longer kept is never stood in for by another.
  const dir = settingsDirFor(opts.repoRoot);
  const kept = dir ? join(dir, "versions", `${version}.yaml`) : null;
  if (!kept || !existsSync(kept)) throw new PolicyResolutionError(`the platform's settings version ${version} is not kept here`, "certify.policy_unresolvable", label);
  const text = withOrganizationRules(opts.repoRoot, readFileSync(kept, "utf8"));
  let config: LoadedConfig;
  try {
    config = await loadConfigFromText(text, opts.terafactoryRoot ?? terafactoryRoot(), opts.repoRoot);
  } catch (cause) {
    if (!(cause instanceof ConfigLoadError)) throw cause;
    throw new PolicyResolutionError(`the platform's settings (version ${version}) are invalid: ${cause.message}`, "certify.policy_invalid", label);
  }
  return { ref: label, commit, digest: policyDigestOf(text), config };
}

function defaultPolicyBranch(opts: ResolveOptions): string {
  const target = git(opts.repoRoot, ["symbolic-ref", "--quiet", REMOTE_HEAD]);
  // A symbolic HEAD left behind by a removed remote points at nothing: it is no more a trusted ref than an unset one.
  if (target !== undefined && git(opts.repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${target}^{commit}`]) !== undefined) return target;
  // Only a repository with no remote at all falls back; a remote with no HEAD recorded is a setup error.
  if (opts.localBaseBranch !== undefined && git(opts.repoRoot, ["remote"]) === "") return `refs/heads/${opts.localBaseBranch}`;
  throw new PolicyResolutionError(
    `no trusted policy ref: ${REMOTE_HEAD} is unset — pass --policy-ref or run \`git remote set-head origin --auto\``,
    "certify.policy_unresolvable",
    undefined,
  );
}

/** stdout (trimmed of one trailing newline for refs) on exit 0, undefined otherwise. */
function git(cwd: string, args: readonly string[]): string | undefined {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (result.status !== 0 || result.error) return undefined;
  return args[0] === "show" ? result.stdout : result.stdout.trim();
}
