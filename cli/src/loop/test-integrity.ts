// Test integrity (ADR-072 D3, FR-VERIFY-01): weakening the tests is the
// easiest way to make a check pass, so the loop does not trust the builder
// not to. It compares the attempt's commit with its base and names every
// test file deleted, test case removed or skip marker added. A test file
// deleted together with the code it tests is named too, but weakens
// nothing: the ticket removed that code. Deterministic:
// a diff and fixed patterns, no model. Policy decides the effect by whether
// `test.integrity` is a required gate.

import { spawnSync } from "node:child_process";
import { basename, dirname } from "node:path";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import { asksForRemoval, REMOVED_TESTS_FILE } from "./test-removals.ts";

export const TEST_INTEGRITY_GATE = "test.integrity";
// Local git on an existing clone; 30 s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// Room for a repository-wide rewrite's diff; git output past it is an error, not a silent truncation.
const MAX_DIFF_BYTES = 64 * 1024 * 1024;

// Where tests live, across the common ecosystems' conventions.
const TEST_PATHS: readonly RegExp[] = [
  /(^|\/)(tests?|__tests__|specs?)\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)test_[^/]*\.py$/,
  /_test\.(py|go|rb|exs?)$/,
  /_spec\.rb$/,
  /Tests?\.(java|kt|cs|swift)$/,
];
// A test case's declaration, its modifiers (`test.skip(`, `it.only(`) included.
const TEST_CASES: readonly RegExp[] = [
  /\b(it|test)(\.\w+)*\s*\(/,
  /^\s*(async\s+)?def\s+test_/,
  /^\s*func\s+Test\w*\s*\(/,
  /@Test\b/,
  /^\s*\[(Fact|Theory|Test|TestMethod)\b/,
];
// A marker that stops a test from running, or runs one alone so the rest do not.
const SKIP_MARKERS: readonly RegExp[] = [
  /\b(it|test|describe|context|suite)\.(skip|todo|only)\s*\(/,
  /\b(xit|xtest|xdescribe|xcontext)\s*\(/,
  /@pytest\.mark\.(skip|skipif|xfail)\b/,
  /\bpytest\.skip\s*\(/,
  /@unittest\.skip/,
  /\bt\.Skip(Now|f)?\s*\(/,
  /@(Disabled|Ignore)\b/,
  /\[(Ignore|Skip)\b/,
];

export type IntegrityFinding =
  | { readonly kind: "test_file_deleted"; readonly file: string }
  /** Deleted with the code it tests: `with` is the directory removed whole, or the source file it is named after. */
  | { readonly kind: "removed_with_code"; readonly file: string; readonly with: string }
  | { readonly kind: "test_cases_removed"; readonly file: string; readonly count: number }
  | { readonly kind: "test_skipped"; readonly file: string; readonly count: number }
  /**
   * Tests that keep their names but none of the assertions they had: a ticket that changes behaviour rewrites
   * its tests' expectations, so this weakens nothing by itself; it is listed for the person who signs to read.
   */
  | { readonly kind: "test_cases_rewritten"; readonly file: string; readonly tests: readonly string[] }
  /** A removal or skip the ticket asks for, explained by the criterion that requires it: on record, weakening nothing. */
  | { readonly kind: "explained"; readonly file: string; readonly was: "test_file_deleted" | "test_cases_removed" | "test_skipped"; readonly criterion: string; readonly why: string };

const isTestPath = (path: string) => TEST_PATHS.some((p) => p.test(path));
// A tests directory inside a path: what precedes it is the code the tests belong to.
const TEST_DIR = /(^|\/)(tests?|__tests__|specs?)\//;
// A test file's name with its test marking removed, giving the source file it tests: `money.test.ts` → `money.ts`, `test_money.py` → `money.py`.
const SOURCE_NAME: readonly [RegExp, string][] = [
  [/\.(test|spec)(\.[cm]?[jt]sx?)$/, "$2"],
  [/^test_(.+\.py)$/, "$1"],
  [/_(test|spec)(\.(py|go|rb|exs?))$/, "$2"],
  [/Tests?(\.(java|kt|cs|swift))$/, "$1"],
];

// A test case's declaration with its name: a Python or Go function, or a JavaScript `it`/`test` with its title.
const NAMED_CASES: readonly RegExp[] = [
  /^\s*(?:async\s+)?def\s+(test_\w+)/,
  /^\s*func\s+(Test\w*)\s*\(/,
  /\b(?:it|test)(?:\.\w+)*\s*\(\s*(?:'([^']+)'|"([^"]+)"|`([^`]+)`)/,
];
// A line that asserts, across the common test frameworks.
const ASSERTION = /\bassert\w*\b|\bexpect\s*\(|\.should\b|\bt\.(Error|Errorf|Fatal|Fatalf)\s*\(|\bassertThat\b|\bAssert\.\w+\s*\(/;
// Rewritten tests named per file; the rest are counted.
const MAX_REWRITTEN_NAMED = 10;

/** Whether a finding weakens the tests; one removed with its code, or explained by the criterion that asks for it, does not. */
export const weakens = (f: IntegrityFinding): f is Exclude<IntegrityFinding, { kind: "removed_with_code" | "explained" | "test_cases_rewritten" }> => f.kind !== "removed_with_code" && f.kind !== "explained" && f.kind !== "test_cases_rewritten";
const count = (lines: readonly string[], patterns: readonly RegExp[]) => lines.filter((l) => patterns.some((p) => p.test(l))).length;

function git(cwd: string, args: readonly string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_DIFF_BYTES });
  if (run.status !== 0 || run.error) throw Object.assign(new Error(`git ${args.join(" ")} failed: ${(run.stderr || run.error?.message || String(run.status)).trim()}`), { failure_mode: "git_error" });
  return run.stdout;
}

/** Test-case and skip-marker counts removed and added by one diff's lines. */
function weakening(file: string, diff: string): IntegrityFinding[] {
  const lines = diff.split("\n").filter((l) => !l.startsWith("+++") && !l.startsWith("---"));
  const added = lines.filter((l) => l.startsWith("+")).map((l) => l.slice(1));
  const removed = lines.filter((l) => l.startsWith("-")).map((l) => l.slice(1));
  const findings: IntegrityFinding[] = [];
  const casesRemoved = count(removed, TEST_CASES) - count(added, TEST_CASES);
  if (casesRemoved > 0) findings.push({ kind: "test_cases_removed", file, count: casesRemoved });
  const skipsAdded = count(added, SKIP_MARKERS) - count(removed, SKIP_MARKERS);
  if (skipsAdded > 0) findings.push({ kind: "test_skipped", file, count: skipsAdded });
  return findings;
}

/**
 * Every way `commit` weakens the tests `base` had: a test file deleted, more
 * test cases removed than added in a test file, or more skip markers added
 * than removed. A moved test is not a deleted one: git's renames are
 * followed, and a deleted test file with an added one of the same name is
 * compared with it. Throws a `git_error` when the diff cannot be read.
 */
export function testIntegrityFindings(worktree: string, base: string, commit: string): IntegrityFinding[] {
  const entries = git(worktree, ["diff", "--name-status", "-M", "-z", base, commit]).split("\0").filter(Boolean);
  const deleted: string[] = [];
  const added: string[] = [];
  const changed: string[] = [];
  const deletedCode: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const status = entries[i]!;
    // A rename or copy lists its old path, then its new one.
    const path = status.startsWith("R") || status.startsWith("C") ? entries[(i += 2)]! : entries[++i]!;
    if (!isTestPath(path)) {
      if (status === "D") deletedCode.push(path);
      continue;
    }
    (status === "D" ? deleted : status === "A" ? added : changed).push(path);
  }
  const findings: IntegrityFinding[] = [];
  for (const file of deleted) {
    const moved = added.find((a) => basename(a) === basename(file));
    if (moved) findings.push(...weakening(moved, git(worktree, ["diff", "-U0", `${base}:${file}`, `${commit}:${moved}`])));
    else {
      const code = removedCode(worktree, base, commit, file, deletedCode);
      findings.push(code ? { kind: "removed_with_code", file, with: code } : { kind: "test_file_deleted", file });
    }
  }
  for (const file of changed) findings.push(...weakening(file, git(worktree, ["diff", "-M", "-U0", base, commit, "--", file])));
  for (const file of changed) {
    const tests = rewrittenCases(git(worktree, ["show", `${base}:${file}`]), git(worktree, ["show", `${commit}:${file}`]));
    if (tests.length > 0) findings.push({ kind: "test_cases_rewritten", file, tests: tests.slice(0, MAX_REWRITTEN_NAMED) });
  }
  return findings;
}

/**
 * The code a deleted test file was deleted with, or null: the directory its
 * tests belong to (what precedes its tests directory, or its own directory),
 * when the commit removed that directory whole and it held code besides
 * tests; a deleted source file it is named after; or a directory named
 * after it that the commit removed whole. The repository root is never
 * removed whole.
 */
function removedCode(worktree: string, base: string, commit: string, file: string, deletedCode: readonly string[]): string | null {
  const name = SOURCE_NAME.reduce<string | null>((found, [pattern, to]) => found ?? (pattern.test(basename(file)) ? basename(file).replace(pattern, to) : null), null);
  const source = name ? deletedCode.find((c) => basename(c) === name) : undefined;
  if (source) return source;
  // Named for a directory the commit removed whole, as a route's page is (`playground.test.tsx` with `app/playground/`).
  const stem = name?.replace(/\.[^.]+$/, "");
  const removed = new Set(stem ? deletedCode.flatMap((c) => {
    const parts = c.split("/");
    const at = parts.indexOf(stem, 0);
    return at >= 0 && at < parts.length - 1 ? [`${parts.slice(0, at + 1).join("/")}/`] : [];
  }) : []);
  const dir = [...removed].sort().find((d) => git(worktree, ["ls-tree", "-r", "--name-only", "-z", commit, "--", d]).split("\0").filter(Boolean).length === 0);
  if (dir) return dir;
  const at = TEST_DIR.exec(file);
  const owner = at ? file.slice(0, at.index + at[1]!.length) : `${dirname(file)}/`;
  if (owner === "" || owner === "./") return null;
  const files = (rev: string) => git(worktree, ["ls-tree", "-r", "--name-only", "-z", rev, "--", owner]).split("\0").filter(Boolean);
  return files(commit).length === 0 && files(base).some((f) => !isTestPath(f)) ? owner : null;
}

/** What the builder is told about each finding that weakens the tests. */
export function integrityFeedback(findings: readonly IntegrityFinding[], criteria: readonly AcceptanceCriterion[] = []): string {
  const weakened = findings.filter(weakens);
  if (weakened.length === 0) return "";
  const items = weakened.map((f) => (f.kind === "test_file_deleted" ? `- deleted the test file \`${f.file}\`` : f.kind === "test_cases_removed" ? `- removed ${f.count} test case${f.count === 1 ? "" : "s"} from \`${f.file}\`` : `- skipped ${f.count} test${f.count === 1 ? "" : "s"} in \`${f.file}\``));
  // A builder told only to restore tests a criterion retires keeps their names over new bodies (ACQA-17).
  const removing = criteria.filter(asksForRemoval).map((c) => `- ${c.ac_id}: ${c.then}`);
  const explain = removing.length === 0 ? [] : ["", `If one of these criteria requires removing what a test above covers, keep it removed and list its file in \`${REMOVED_TESTS_FILE}\` at the workspace root with that criterion and why, as the standard work says; never keep a removed test's name over a body that tests something else:`, "", ...removing];
  return ["### Tests weakened", "", "The change weakens the project's tests. Restore them and make the change pass them instead:", "", ...items, ...explain].join("\n");
}

/** Each test case in `text` by name, with its assertion lines, trimmed; a name declared twice keeps its first. */
function casesOf(text: string): Map<string, string[]> {
  const cases = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of text.split("\n")) {
    const m = NAMED_CASES.map((p) => p.exec(line)).find((x) => x !== null);
    const name = m ? m.slice(1).find((g) => g !== undefined) : undefined;
    if (name !== undefined) {
      current = cases.has(name) ? null : [];
      if (current) cases.set(name, current);
      // A one-line test asserts on its own declaration line.
      const rest = line.slice(m!.index + m![0].length);
      if (current && ASSERTION.test(rest)) current.push(rest.trim());
      continue;
    }
    if (current && ASSERTION.test(line)) current.push(line.trim());
  }
  return cases;
}

/**
 * The tests in both revisions of a file that asserted something before and
 * keep none of those assertions after, word for word (ACQA-17: seven tests
 * kept their names over bodies asserting the call was gone).
 */
export function rewrittenCases(before: string, after: string): string[] {
  const was = casesOf(before);
  const now = casesOf(after);
  return [...was].flatMap(([name, asserted]) => {
    const kept = now.get(name);
    return kept && asserted.length > 0 && !asserted.some((a) => kept.includes(a)) ? [name] : [];
  });
}
