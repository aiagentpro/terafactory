// Holdout rules (ADR-070 D2, FR-INSPECT-01, design.md §9.12): an invariant
// the inspector writes for a criterion proven by `holdout.rule`, evaluated
// by terafactory itself over the tracked files of a revision. Deterministic:
// no model reads it and nothing runs outside the repository.

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { terafactoryRoot } from "../adapters/loader.ts";
import { globToRegExp } from "../routing/ticket-class.ts";
import { formatValidationErrors, sharedSchemaValidator } from "../schema/validator.ts";
import type { HoldoutRule } from "../types/generated/holdout-rule.ts";

const RULE_SCHEMA = "contracts/holdout-rule.schema.yaml";
// Local git on an existing clone; 30 s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// A file this large is data or a build artefact, not code a criterion is about.
const MAX_FILE_BYTES = 1_000_000;
// Enough matching lines to show where a rule does not hold, few enough to read.
const MAX_REPORTED_MATCHES = 10;
// Stands for any text in a sample of what a pattern requires; it never occurs in a line of source.
const GAP = "\0";

export type LoadedRule = { readonly ok: true; readonly rule: HoldoutRule; readonly regex: RegExp } | { readonly ok: false; readonly detail: string };

/** Reads and validates the rule at `path` for criterion `acId`: its schema, its own id, and a pattern that compiles. */
export async function loadRule(path: string, acId: string): Promise<LoadedRule> {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { ok: false, detail: `not JSON: ${(err as Error).message}` };
  }
  const valid = await sharedSchemaValidator(terafactoryRoot()).validate(RULE_SCHEMA, doc);
  if (!valid.ok) return { ok: false, detail: formatValidationErrors(valid.failure, doc).split("\n").slice(1).join("; ").trim() };
  const rule = doc as HoldoutRule;
  if (rule.ac_id !== acId) return { ok: false, detail: `written for ${rule.ac_id}, not ${acId}` };
  try {
    return { ok: true, rule, regex: new RegExp(rule.pattern, rule.ignore_case ? "i" : "") };
  } catch (err) {
    return { ok: false, detail: `pattern does not compile: ${(err as Error).message}` };
  }
}

export interface RuleResult {
  /** True when the rule's invariant holds on the revision. */
  readonly holds: boolean;
  /** Where the pattern matched, as `path:line`, at most MAX_REPORTED_MATCHES. */
  readonly matches: readonly string[];
  /** How many tracked files the rule applies to: none means an `absent` rule holds only because its place does not exist yet. */
  readonly scanned: number;
}

/** Evaluates a loaded rule over the files git tracks in `root` (a worktree of the revision). */
export function evaluateRule(root: string, loaded: Extract<LoadedRule, { ok: true }>): RuleResult {
  const { rule, regex } = loaded;
  const files = trackedFiles(root).filter(inScope(rule));
  const matches: string[] = [];
  let found = false;
  for (const path of files.sort()) {
    const full = join(root, path);
    // A fresh worktree of the revision holds every file it tracks.
    if (statSync(full).size > MAX_FILE_BYTES) continue;
    const text = readFileSync(full, "utf8");
    if (text.includes("\0")) continue;
    text.split("\n").forEach((line, i) => {
      if (!regex.test(line)) return;
      found = true;
      if (matches.length < MAX_REPORTED_MATCHES) matches.push(`${path}:${i + 1}`);
    });
  }
  return { holds: rule.must_be === "absent" ? !found : found, matches, scanned: files.length };
}

/** The regular files git tracks in `root`. */
function trackedFiles(root: string): string[] {
  // `-s` gives each entry's mode: only regular files (100644, 100755) hold lines; links and submodules do not.
  return execFileSync("git", ["ls-files", "-s", "-z"], { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS }).split("\0").filter(Boolean)
    .filter((entry) => entry.startsWith("100"))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

/** Whether a rule applies to `path`: inside its `paths` and outside its `exclude`. */
function inScope(rule: HoldoutRule): (path: string) => boolean {
  const include = (rule.paths ?? ["**"]).map(globToRegExp);
  const exclude = (rule.exclude ?? []).map(globToRegExp);
  return (path) => include.some((g) => g.test(path)) && !exclude.some((g) => g.test(path));
}

export interface RuleConflict {
  readonly absent: string;
  readonly present: string;
  readonly file: string;
}

/**
 * Pairs of rules no change can satisfy together: an `absent` rule
 * whose pattern matches every text a `present` rule accepts, in a file both
 * apply to. Files are those tracked in `root` (the base) and the present
 * rule's own literal paths. Conservative: a present pattern whose accepted
 * text cannot be read off plainly is never called a conflict.
 */
export function ruleConflicts(root: string, rules: readonly { readonly acId: string; readonly loaded: Extract<LoadedRule, { ok: true }> }[]): RuleConflict[] {
  const absent = rules.filter((r) => r.loaded.rule.must_be === "absent");
  const present = rules.filter((r) => r.loaded.rule.must_be === "present");
  if (absent.length === 0 || present.length === 0) return [];
  const tracked = trackedFiles(root);
  const conflicts: RuleConflict[] = [];
  for (const p of present) {
    const texts = acceptedTexts(p.loaded.rule.pattern);
    if (texts === null) continue;
    const literal = (p.loaded.rule.paths ?? []).filter((g) => !/[*?]/.test(g));
    const files = [...new Set([...tracked, ...literal])].filter(inScope(p.loaded.rule)).sort();
    for (const a of absent) {
      if (!texts.every((t) => a.loaded.regex.test(t))) continue;
      const file = files.find(inScope(a.loaded.rule));
      if (file) conflicts.push({ absent: a.acId, present: p.acId, file });
    }
  }
  return conflicts;
}

export interface ProofConflict {
  readonly absent: string;
  readonly proof: string;
  readonly file: string;
  readonly text: string;
}

// A tracked file a project keeps its tests in: under test/ or tests/, or named test_*, *_test.*, *.test.* or *.spec.*.
const TEST_FILE = /(^|\/)(tests?\/|test_[^/]*$|[^/]*_test\.[^/]+$|[^/]*\.(test|spec)\.[^/]+$)/;

/**
 * `absent` rules over the project's test files that forbid text the
 * inspector's own proof of another criterion needs (testbed AW-109): a
 * project test proving that criterion the same way would break the rule, so
 * the builder can satisfy it only by deleting a correct test. A rule counts
 * when it applies to at least one test file tracked in `root`.
 */
export function rulesForbiddingProofs(
  root: string,
  rules: readonly { readonly acId: string; readonly loaded: Extract<LoadedRule, { ok: true }> }[],
  proofs: readonly { readonly acId: string; readonly file: string; readonly text: string }[],
): ProofConflict[] {
  const tests = trackedFiles(root).filter((f) => TEST_FILE.test(f));
  const conflicts: ProofConflict[] = [];
  for (const a of rules.filter((r) => r.loaded.rule.must_be === "absent" && tests.some(inScope(r.loaded.rule)))) {
    for (const p of proofs.filter((x) => x.acId !== a.acId)) {
      const found = new RegExp(a.loaded.regex.source, a.loaded.regex.flags.replace("g", "")).exec(p.text);
      if (found) conflicts.push({ absent: a.acId, proof: p.acId, file: p.file, text: found[0] });
    }
  }
  return conflicts;
}

/**
 * A sample of the text each top-level alternative of `pattern` requires, or
 * null when any alternative has syntax (a class, a nested choice, an optional
 * part) whose required text is not plain.
 */
function acceptedTexts(pattern: string): string[] | null {
  const branches: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\") i++;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "|" && depth === 0) {
      branches.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(pattern.slice(start));
  const texts = branches.map(plainText);
  return texts.every((t): t is string => t !== null) ? texts : null;
}

/** The text one alternative requires, with `\s+` as a space and `.` or `.*` as a gap; null when it is not plain. */
function plainText(branch: string): string | null {
  let out = "";
  for (let i = 0; i < branch.length; i++) {
    const c = branch[i]!;
    const next = branch[i + 1];
    if (c === "\\") {
      if (next === undefined || (/[A-Za-z0-9]/.test(next) && next !== "s")) return null;
      i++;
      const q = branch[i + 1];
      if (next === "s") {
        if (q === "*") i++;
        else if (q === "+") {
          i++;
          out += " ";
        }
        else if (q === "?" || q === "{") return null;
        else out += " ";
      } else if (q !== undefined && /[*+?{]/.test(q)) return null;
      else out += next;
    } else if (c === "(") {
      if (next === "?" && branch[i + 2] === ":") i += 2;
      else if (next === "?") return null;
    } else if (c === ")") {
      if (/[*+?{]/.test(next ?? "")) return null;
    } else if (c === ".") {
      // A gap an absent pattern can match across only with a wildcard of its own.
      out += GAP;
      if (next === "*" || next === "+") i++;
    } else if (c === "^" || c === "$") continue;
    else if (/[[|*+?{]/.test(c)) return null;
    else if (/[*?{]/.test(next ?? "")) return null;
    else out += c;
  }
  return out;
}
