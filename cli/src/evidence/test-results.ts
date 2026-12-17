// Per-test results from a test gate's report (FR-PLAN-02,
// FR-VERIFY-01). A criterion names the test that proves it
// (`check: <gate>::<test name>`); a suite that passes as a whole proves
// nothing about a test that is missing from it. The command gate reads the
// runner's report into its evidence record; the certifier and the QA view
// judge each criterion from that record with `criterionOutcome`.

import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { GateOutcome } from "../types/generated/vocabulary.ts";

export type TestOutputFormat = "junit-xml" | "tap" | "json-test-reporter" | "go-test" | "none";
export type TestOutcome = "PASS" | "FAIL" | "NOT_RUN";

export interface TestResult {
  readonly name: string;
  /** The enclosing suite (`describe`), when the report names one. */
  readonly suite?: string;
  readonly outcome: TestOutcome;
}

/** What a test gate recorded in `summary.tests`: the parsed results, or why there are none. */
export type TestReport =
  | { readonly format: TestOutputFormat; readonly status: "parsed"; readonly results: readonly TestResult[]; readonly truncated?: true }
  | { readonly format: TestOutputFormat; readonly status: "missing" | "unparseable"; readonly detail: string };

// A report beyond this many tests is kept to its first results; enough for any real suite, bounded for the evidence store.
export const MAX_TEST_RESULTS = 10_000;

export class TestReportParseError extends Error {
  readonly failureMode = "test_report_unparseable";
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e] ?? m);
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(tag);
  return m ? decodeXml(m[2] ?? m[3] ?? "") : undefined;
}

/** JUnit XML as Node, Jest, Vitest, pytest and Go emit it: `<testcase>` elements, a `<failure>`/`<error>` child failing and `<skipped>` skipping. */
function parseJunit(text: string): TestResult[] {
  if (!/<testsuites?[\s>]/.test(text) && !/<testcase[\s>]/.test(text)) throw new TestReportParseError("no <testsuite> or <testcase> element");
  const results: TestResult[] = [];
  const suites: string[] = [];
  const token = /<testsuite\b[^>]*?(\/?)>|<\/testsuite>|<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const [whole] = m;
    if (whole.startsWith("</testsuite")) suites.pop();
    else if (whole.startsWith("<testsuite")) {
      if (m[1] !== "/") suites.push(attr(whole, "name") ?? "");
    } else {
      const name = attr(`<testcase${m[2] ?? ""}>`, "name");
      if (name === undefined) throw new TestReportParseError("a <testcase> has no name");
      const body = m[4] ?? "";
      const outcome: TestOutcome = /<(failure|error)\b/.test(body) ? "FAIL" : /<skipped\b/.test(body) ? "NOT_RUN" : "PASS";
      const suite = suites.filter(Boolean).at(-1);
      results.push({ name, ...(suite ? { suite } : {}), outcome });
    }
  }
  return results;
}

/** TAP 13/14, including Node's nested subtests: `ok`/`not ok` lines, a `# SKIP` or `# TODO` directive not run. */
function parseTap(text: string): TestResult[] {
  if (!/^\s*(TAP version|1\.\.\d+|(not )?ok\b)/m.test(text)) throw new TestReportParseError("no TAP plan or test line");
  const results: TestResult[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(not ok|ok)\b\s*\d*\s*(?:-\s*)?(.*?)\s*(#\s*(SKIP|TODO)\b.*)?$/i.exec(line);
    if (!m) continue;
    const name = m[2]!.trim();
    if (name === "") continue;
    results.push({ name, outcome: m[4] ? "NOT_RUN" : m[1]!.toLowerCase() === "ok" ? "PASS" : "FAIL" });
  }
  return results;
}

/** Jest's `--json` shape, which Vitest's json reporter also writes: `testResults[].assertionResults[]`. */
function parseJson(text: string): TestResult[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new TestReportParseError(`not JSON: ${(err as Error).message}`);
  }
  const files = (doc as { testResults?: unknown }).testResults;
  if (!Array.isArray(files)) throw new TestReportParseError("no testResults array");
  return files.flatMap((f) => {
    const tests = (f as { assertionResults?: unknown }).assertionResults;
    if (!Array.isArray(tests)) return [];
    return tests.map((t): TestResult => {
      const { title, ancestorTitles, status } = t as { title?: unknown; ancestorTitles?: unknown; status?: unknown };
      if (typeof title !== "string") throw new TestReportParseError("an assertion result has no title");
      const suite = Array.isArray(ancestorTitles) && typeof ancestorTitles.at(-1) === "string" ? (ancestorTitles.at(-1) as string) : undefined;
      return { name: title, ...(suite ? { suite } : {}), outcome: status === "passed" ? "PASS" : status === "failed" ? "FAIL" : "NOT_RUN" };
    });
  });
}

/** `go test -v` output: a `--- PASS|FAIL|SKIP: Name` line per test and subtest, the package's `ok`/`FAIL` line naming its suite. */
function parseGoTest(text: string): TestResult[] {
  if (!/^\s*(=== RUN|--- (PASS|FAIL|SKIP)|ok\s|FAIL\s|PASS$|\?\s)/m.test(text)) throw new TestReportParseError("no go test -v line");
  const results: TestResult[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*--- (PASS|FAIL|SKIP): (\S+)/.exec(line);
    if (m) results.push({ name: m[2]!, outcome: m[1] === "PASS" ? "PASS" : m[1] === "FAIL" ? "FAIL" : "NOT_RUN" });
  }
  return results;
}

/** Parses a report in `format`; throws TestReportParseError when it is not one. */
export function parseTestReport(format: Exclude<TestOutputFormat, "none">, text: string): TestResult[] {
  return format === "junit-xml" ? parseJunit(text) : format === "tap" ? parseTap(text) : format === "go-test" ? parseGoTest(text) : parseJson(text);
}

/** The report as a gate records it: parsed (bounded), or why not. */
export function testReportFrom(format: Exclude<TestOutputFormat, "none">, text: string | null): TestReport {
  if (text === null) return { format, status: "missing", detail: "the check wrote no report at its report path" };
  try {
    const results = parseTestReport(format, text);
    return results.length > MAX_TEST_RESULTS ? { format, status: "parsed", results: results.slice(0, MAX_TEST_RESULTS), truncated: true } : { format, status: "parsed", results };
  } catch (err) {
    if (err instanceof TestReportParseError) return { format, status: "unparseable", detail: err.message };
    throw err;
  }
}

/** How a criterion was judged: by its named test, by its whole gate when the gate has no per-test results, or by a rule guarding what the change keeps. */
export type CriterionBasis = "test" | "gate" | "kept";
export type CriterionDetail = "test_not_found" | "test_not_run" | "report_missing" | "report_unparseable" | "no_test_report" | "passes_on_base" | "base_not_run";

export interface CriterionOutcome {
  readonly outcome: GateOutcome;
  readonly basis: CriterionBasis;
  readonly detail?: CriterionDetail;
}

/**
 * A criterion's outcome from its gate's record and the test it names.
 * With per-test results: PASS only when every test of that name (or
 * `suite > name`) passed; a failure is FAIL; a name not in the report is
 * FAIL `test_not_found`; tests only skipped are NOT_RUN. A report that is
 * missing or unparseable is INCONCLUSIVE. A criterion that names a test,
 * against a passing gate with no per-test results (a check with no
 * `report`), is INCONCLUSIVE `no_test_report`: a passing suite says nothing
 * about a test nobody saw. A criterion naming only its gate
 * decides at gate level. No record is NOT_RUN.
 */
export function criterionOutcome(record: EvidenceRecord | undefined, checkRef: string | undefined): CriterionOutcome {
  if (!record) return { outcome: "NOT_RUN", basis: "gate" };
  const report = (record.summary as { tests?: TestReport } | undefined)?.tests;
  if (!checkRef) return { outcome: record.outcome, basis: "gate" };
  // A holdout gate records each criterion's own outcome, red-green included (ADR-071): it stands as recorded.
  const holdout = (record.summary as { criteria?: { ac_id: string; outcome: GateOutcome; reason?: string; kept?: boolean }[] } | undefined)?.criteria?.find((c) => c.ac_id === checkRef);
  if (holdout) return { outcome: holdout.outcome, basis: holdout.kept === true ? "kept" : "test", ...(holdout.reason === "passes_on_base" || holdout.reason === "base_not_run" ? { detail: holdout.reason } : {}) };
  // A failing suite fails the criterion either way; a passing one cannot vouch for a test it did not name.
  if (!report) return record.outcome === "PASS" ? { outcome: "INCONCLUSIVE", basis: "test", detail: "no_test_report" } : { outcome: record.outcome, basis: "gate" };
  if (report.status !== "parsed") return { outcome: "INCONCLUSIVE", basis: "test", detail: report.status === "missing" ? "report_missing" : "report_unparseable" };
  const named = report.results.filter((r) => r.name === checkRef || (r.suite !== undefined && `${r.suite} > ${r.name}` === checkRef));
  if (named.length === 0) return { outcome: "FAIL", basis: "test", detail: "test_not_found" };
  if (named.some((r) => r.outcome === "FAIL")) return { outcome: "FAIL", basis: "test" };
  if (named.every((r) => r.outcome === "NOT_RUN")) return { outcome: "NOT_RUN", basis: "test", detail: "test_not_run" };
  return { outcome: "PASS", basis: "test" };
}
