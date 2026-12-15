// Making a bootstrap's results policy (BOOT.3, BOOT.4): the proven recipe and
// an applied finding both reach the repository the way every policy change
// does, on the policy branch for review (FR-CERT-01: certification reads
// policy from the trusted ref, never from the revision under test). The edit
// is validated by the config loader before it is written and put back if the
// commit is refused, exactly as settings are saved.

import { readFileSync, writeFileSync } from "node:fs";

import { parse as parseYaml } from "yaml";

import { loadConfigFromText, ConfigLoadError } from "../config/config-loader.ts";
import { configPathFor, settingsManaged } from "../config/managed-settings.ts";
import { setYamlBlock, setYamlPath } from "../config/yaml-edit.ts";
import { canSavePolicy, commitPolicy, ConfigCommitError, defaultBase, type ConfigChangeActor } from "../services/config-commit.ts";
import { configLanguages, mapRepository, projectLanguages } from "../services/repo-survey.ts";
import { configWithRecipe, holdoutAdditions, type InspectorTarget } from "./persist.ts";
import { extensions } from "../extension/registry.ts";
import type { ConfigChange, Finding } from "./findings.ts";
import type { Recipe } from "./recipe.ts";
import { proposeRepositoryChange } from "../services/repository-change.ts";

export class ApplyError extends Error {
  constructor(message: string, readonly failure_mode: "bootstrap.not_committable" | "bootstrap.invalid_change" | "bootstrap.write_failed") {
    super(message);
    this.name = "ApplyError";
  }
}

export interface Persisted {
  readonly committed: boolean;
  /** Holdout runners the recipe added to the inspector's test_commands. */
  readonly holdout_runners: readonly string[];
}

async function writeAndCommit(root: string, terafactoryRoot: string, next: string, message: string, who: ConfigChangeActor): Promise<boolean> {
  const path = configPathFor(root);
  const original = readFileSync(path, "utf8");
  if (next === original) return false;
  try {
    await loadConfigFromText(next, terafactoryRoot, root);
  } catch (err) {
    if (err instanceof ConfigLoadError) throw new ApplyError(`the change would make agentic.config.yaml invalid: ${err.message}`, "bootstrap.invalid_change");
    throw err;
  }
  writeFileSync(path, next);
  try {
    return commitPolicy(root, ["agentic.config.yaml"], message, who);
  } catch (err) {
    writeFileSync(path, original);
    if (err instanceof ConfigCommitError) throw new ApplyError(err.message, "bootstrap.write_failed");
    throw err;
  }
}

function requireCommittable(root: string): void {
  if (!canSavePolicy(root)) throw new ApplyError(`policy changes are committed on a policy branch cut from ${defaultBase(root)}; check out ${defaultBase(root)} or the open tera/policy- branch first`, "bootstrap.not_committable");
}

/** Writes the proven recipe, and the holdout runners it verified, into the project's config on the policy branch. */
export async function persistRecipe(root: string, terafactoryRoot: string, recipe: Recipe, who: ConfigChangeActor): Promise<Persisted> {
  requireCommittable(root);
  const original = readFileSync(configPathFor(root), "utf8");
  const config = await loadConfigFromText(original, terafactoryRoot, root);
  const inspector = config.factory.stations.find((s) => s.role === "inspector");
  const target: InspectorTarget | null = inspector && inspector.harness !== "none" && inspector.harness !== "auto"
    ? { harness: inspector.harness, declaredFiles: (inspector.test_commands ?? []).map((c) => c.files) }
    : null;
  const additions = target ? holdoutAdditions(recipe, mapRepository(root).stacks, target.declaredFiles) : [];
  const next = configWithRecipe(original, recipe, target, additions);
  const committed = await writeAndCommit(root, terafactoryRoot, next, `Record the proven environment recipe (terafactory bootstrap, ${recipe.provenance?.recipe_digest?.slice(0, 19) ?? "no digest"})`, who);
  return { committed, holdout_runners: additions.map((a) => a.files) };
}

/** `configText` with `change` applied; only the lines it names change. A change to the repository is not one to the config. */
export function configWithChange(configText: string, change: Exclude<ConfigChange, { kind: "open_ci_pull_request" }>, languages: readonly string[] = []): string {
  if (change.kind === "set_ci_reports") {
    let text = configText;
    for (const [gate, r] of Object.entries(change.reports)) for (const [k, v] of Object.entries(r)) text = setYamlPath(text, ["certify", "ci_reports", gate, k], v);
    return text;
  }
  if (change.kind === "drop_required_gates") {
    const doc = (parseYaml(configText) ?? {}) as { certify?: { required_gates?: unknown } };
    const current = Array.isArray(doc.certify?.required_gates) ? (doc.certify!.required_gates as string[]) : [];
    const kept = current.filter((g) => !change.gates.includes(g));
    // A project certified on nothing is not what dropping a duplicate means: refused, never applied.
    if (kept.length === 0) throw new ApplyError("dropping these would leave no required gate, so nothing would certify a change", "bootstrap.invalid_change");
    return kept.length === current.length ? configText : setYamlBlock(configText, ["certify", "required_gates"], kept);
  }
  if (change.kind === "set_security") {
    let text = configText;
    for (const [key, scanner] of Object.entries(change.scanners)) text = setYamlPath(text, ["security", key], scanner);
    const doc = (parseYaml(text) ?? {}) as { certify?: { required_gates?: unknown } };
    const current = Array.isArray(doc.certify?.required_gates) ? (doc.certify!.required_gates as string[]) : [];
    return setYamlPath(text, ["certify", "required_gates"], [...new Set([...current, ...change.require])]);
  }
  if (change.kind === "add_egress") {
    const doc = (parseYaml(configText) ?? {}) as { runner?: { checks_container?: { egress?: unknown } } };
    if (!doc.runner?.checks_container) throw new ApplyError("runner.checks_container is not configured, so there is no egress allowlist to extend; configure it first", "bootstrap.invalid_change");
    const current = Array.isArray(doc.runner.checks_container.egress) ? (doc.runner.checks_container.egress as string[]) : [];
    return setYamlPath(configText, ["runner", "checks_container", "egress"], [...new Set([...current, ...change.hosts])]);
  }
  if (change.kind !== "set_checks") {
    const own = extensions.setup()?.applyChange?.(configText, change);
    if (own === undefined) throw new ApplyError(`no registered extension applies a ${(change as { kind: string }).kind} change`, "bootstrap.invalid_change");
    return own;
  }
  let text = configText;
  for (const [name, check] of Object.entries(change.checks)) {
    const block = { run: check.run, ...(check.report ? { report: check.report } : {}), ...(check.env ? { env: check.env } : {}) };
    text = setYamlBlock(text, ["project", "commands", name], Object.keys(block).length > 1 || check.run.includes("\n") ? block : check.run);
  }
  const doc = (parseYaml(text) ?? {}) as { certify?: { required_gates?: unknown } };
  const current = Array.isArray(doc.certify?.required_gates) ? (doc.certify!.required_gates as string[]) : [];
  const required = [...new Set([...current, ...change.require])];
  if (required.length > 0) text = setYamlPath(text, ["certify", "required_gates"], required);
  // The checks are proven on code the repository now has: its languages are what that code shows, not what setup guessed before it.
  if (languages.length > 0) text = setYamlPath(text, ["project", "languages"], [...languages]).replace(/^(\s*languages:.*?#\s*)no code yet:[^\n]*$/m, "$1as the repository showed when its checks were applied");
  return text;
}

/** Applies a finding's own fix, on the policy branch; only findings whose fix is machine-applicable. A change to the repository's own files is opened as a pull request instead (ADR-090 D6). */
export async function applyFinding(root: string, terafactoryRoot: string, finding: Finding, who: ConfigChangeActor): Promise<{ readonly committed: boolean; /** On the platform: kept as the project's next settings version, applied at once (ADR-085). */ readonly kept?: boolean; readonly pull_request?: { readonly number: number; readonly url: string } }> {
  if (!finding.fix.auto_applicable || !finding.fix.change) throw new ApplyError(`${finding.id} is not something terafactory can apply by itself: ${finding.fix.detail}`, "bootstrap.invalid_change");
  if (finding.fix.change.kind === "open_ci_pull_request") {
    const opened = await proposeRepositoryChange(root, "ci-report", finding.fix.change.edits, "terafactory: upload the test reports certification reads", `${who.id} asked terafactory to propose this from the project's Environment page.\n\nEach changed job writes its per-test report and uploads it as an artifact, so certification can check each acceptance criterion by the test it names on this CI's own run. Nothing else in the workflow changes.`, who);
    if (opened.kind !== "pull_request") throw new ApplyError(`the pull request was not opened: ${opened.detail}`, "bootstrap.write_failed");
    return { committed: false, pull_request: { number: opened.number, url: opened.url } };
  }
  requireCommittable(root);
  const original = readFileSync(configPathFor(root), "utf8");
  const next = configWithChange(original, finding.fix.change, finding.fix.change.kind === "set_checks" ? configLanguages(projectLanguages(mapRepository(root))) : []);
  const committed = await writeAndCommit(root, terafactoryRoot, next, `Apply bootstrap finding ${finding.id}: ${finding.title} (terafactory bootstrap)`, who);
  return { committed, ...(settingsManaged(root) && next !== original ? { kept: true } : {}) };
}
