// A CI job whose workflow runs on pull requests only when the change touches
// certain paths never reports on a change that touches none: GitHub does not
// start it. Requiring that check makes every other change wait for a run that
// cannot come (a consumer project's types-drift job). Read from the
// repository's own workflows; a change whose files are not known triggers
// every job, so nothing is excused on a guess.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/** A job's check run, with the path filter of its workflow's `pull_request` trigger. */
export interface PathFilteredGate {
  readonly gate: string;
  readonly paths: readonly string[];
  readonly ignore: readonly string[];
  /** The base branches the trigger names, and those it leaves out; none: any base. */
  readonly branches: readonly string[];
  readonly branchesIgnore: readonly string[];
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

function pullRequestTrigger(doc: Record<string, unknown>): Record<string, unknown> | null {
  const on = doc["on"];
  if (on === null || typeof on !== "object" || Array.isArray(on)) return null;
  const trigger = (on as Record<string, unknown>)["pull_request"];
  return trigger !== null && typeof trigger === "object" ? (trigger as Record<string, unknown>) : null;
}

/** The `paths` and `paths-ignore` of a workflow's pull_request trigger; null when it has none. */
export function pullRequestPathFilter(doc: Record<string, unknown>): { readonly paths: string[]; readonly ignore: string[] } | null {
  const trigger = pullRequestTrigger(doc);
  if (!trigger) return null;
  const paths = list(trigger["paths"]);
  const ignore = list(trigger["paths-ignore"]);
  return paths.length > 0 || ignore.length > 0 ? { paths, ignore } : null;
}

/** The base branches a workflow's pull_request trigger names or leaves out; null when it names none. */
function pullRequestBranchFilter(doc: Record<string, unknown>): { readonly branches: string[]; readonly branchesIgnore: string[] } | null {
  const trigger = pullRequestTrigger(doc);
  if (!trigger) return null;
  const branches = list(trigger["branches"]);
  const branchesIgnore = list(trigger["branches-ignore"]);
  return branches.length > 0 || branchesIgnore.length > 0 ? { branches, branchesIgnore } : null;
}

/** Whether a workflow path pattern (`*` within a segment, `**` across segments, `?` one character) matches `file`. */
export function pathPatternMatches(pattern: string, file: string): boolean {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*" && pattern[i + 1] === "*") {
      // `**/` also matches no folder at all.
      if (pattern[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`).test(file);
}

// Patterns apply in order; a `!` pattern takes a file back out.
function included(patterns: readonly string[], file: string): boolean {
  let decision = false;
  for (const p of patterns) {
    if (p.startsWith("!")) { if (pathPatternMatches(p.slice(1), file)) decision = false; } else if (pathPatternMatches(p, file)) decision = true;
  }
  return decision;
}

/** Whether a change touching `changed` starts a workflow with this filter. */
export function triggers(filter: { readonly paths: readonly string[]; readonly ignore: readonly string[] }, changed: readonly string[]): boolean {
  if (filter.paths.length === 0 && filter.ignore.length === 0) return true;
  if (filter.paths.length > 0) return changed.some((f) => included(filter.paths, f));
  return changed.some((f) => !filter.ignore.some((p) => pathPatternMatches(p, f)));
}

/** The pull-request jobs of `root`'s workflows that a path filter can leave unstarted. */
export function pathFilteredGates(root: string): PathFilteredGate[] {
  const dir = join(root, ".github", "workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort().flatMap((file) => {
    let doc: unknown;
    try {
      doc = parseYaml(readFileSync(join(dir, file), "utf8"));
    } catch {
      // A workflow that cannot be read excuses nothing.
      return [];
    }
    if (doc === null || typeof doc !== "object") return [];
    const paths = pullRequestPathFilter(doc as Record<string, unknown>);
    const branches = pullRequestBranchFilter(doc as Record<string, unknown>);
    if (!paths && !branches) return [];
    return Object.entries(((doc as Record<string, unknown>)["jobs"] ?? {}) as Record<string, Record<string, unknown>>).map(([id, job]) => ({
      gate: typeof job?.["name"] === "string" && !job["name"].includes("${{") ? job["name"] : id,
      paths: paths?.paths ?? [], ignore: paths?.ignore ?? [], branches: branches?.branches ?? [], branchesIgnore: branches?.branchesIgnore ?? [],
    }));
  });
}

/** Whether a pull request into `base` is outside the base branches the trigger names. */
function baseExcluded(g: PathFilteredGate, base: string): boolean {
  if (g.branches.length > 0) return !g.branches.some((p) => pathPatternMatches(p, base));
  return g.branchesIgnore.some((p) => pathPatternMatches(p, base));
}

/**
 * The required gates whose workflow this change does not start: no path of
 * the filter is touched, or the pull request's base is a branch the trigger
 * leaves out. Each is judged only on what is known: files that cannot be
 * listed, or a base not given, excuse nothing.
 */
export function notTriggered(root: string, required: readonly string[], changed: readonly string[] | undefined, base?: string): string[] {
  const filtered = pathFilteredGates(root).filter((g) => required.includes(g.gate));
  const out = filtered.filter((g) => (base !== undefined && baseExcluded(g, base)) || (changed !== undefined && !triggers(g, changed)));
  return [...new Set(out.map((g) => g.gate))];
}
