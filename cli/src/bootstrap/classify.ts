// What a step's exit and output say about the project (BOOT.1, docs/
// bootstrap-loop.md §6). The distinction that matters most is between a
// project whose tests ran and failed (a red base: recorded, not repaired)
// and an environment that could not run them (repaired, or asked for).
// "Tests actually ran" is the oracle: a report with tests, or the runner's
// own summary line. Pure functions, no I/O.

import { stripAnsi } from "../evidence/ansi.ts";
import { missingPrograms, missingPythonPackages } from "./programs.ts";
import type { StepClass, StepName } from "./types.ts";

// Output that says the machine, not the code, is at fault.
const ENVIRONMENT: readonly RegExp[] = [
  /command not found|: not found\b|is not recognized as an internal or external command/i,
  /ModuleNotFoundError|No module named|ImportError: (cannot|No module)/,
  /Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/,
  /No such file or directory|ENOENT\b/,
  /error while loading shared libraries|cannot find -l\w+|library not found for -l/i,
  /Unable to locate package|E: Package .* has no installation candidate|no matching package/i,
  /fatal error: [\w./+-]+: No such file or directory|\.h: No such file/,
  /npm ERR! (code )?(E404|ENOENT|ERESOLVE|ETARGET|EBADENGINE|ENOTFOUND)|npm error (code )?(E404|ENOENT|ERESOLVE|ETARGET|EBADENGINE)/,
  /yarn error|pnpm: .*ERR_PNPM|ERR_PNPM_/i,
  /No matching distribution found|Could not find a version that satisfies|pg_config executable not found|error: command .* failed|Failed building wheel/i,
  /gyp ERR|node-gyp|make: \*\*\* .*(No rule to make target|Error 127)/,
  /Could not (resolve|find) (dependencies|artifact|a valid Java|or load main class)|JAVA_HOME|Unsupported class file major version|release version \d+ not supported/i,
  /cannot find package|no required module provides package|go: .*(unknown revision|cannot find)/i,
  /could not find (crate|package)|error: could not compile .*(linker|cc)|linker `cc` not found/i,
  /Could not locate Gemfile|Bundler::GemNotFound|Gem::MissingSpecError|Could not find gem/i,
  /Your requirements could not be resolved|composer: command not found/i,
  /The (SDK|framework) .* was not found|NETSDK\d+|MSB\d{4}: .*could not be found/i,
  /ECONNREFUSED|Connection refused|could not connect to server|Can't connect to|connection to .* refused/i,
  /EACCES|Permission denied(?! \(publickey\))|EPERM\b/i,
  /Unsupported engine|requires a different Python|requires Python|engine "node" is incompatible/i,
  /Could not resolve host|Temporary failure in name resolution|getaddrinfo (ENOTFOUND|EAI_AGAIN)/i,
];

// A runner's own summary: tests were collected and counted, whatever the result.
const TESTS_RAN: readonly RegExp[] = [
  /(^|[\s,(=])[1-9]\d*\s+(passed|passing)\b|\b[1-9]\d*\s+(failed|failing)\s*(,|\(|;|$|in\b)/im,
  /^\s*Tests?:\s+.*\d+/m,
  /\bRan\s+[1-9]\d*\s+tests?\b/i,
  /test result:\s+(ok|FAILED)\.\s+\d+\s+passed/i,
  /^---\s+(FAIL|PASS):/m,
  /^(ok|FAIL)\s+\S+\s+[\d.]+s/m,
  /Tests run:\s*[1-9]\d*/,
  /\b[1-9]\d*\s+examples?,\s+\d+\s+failures?/i,
  /^#\s+(pass|fail)\s+\d+/m,
  /\bOK \([1-9]\d* tests?/,
  /Passed!\s+-\s+Failed:\s+\d+|Failed!\s+-\s+Failed:\s+\d+/,
  /={3,}.*\b(passed|failed)\b.*={3,}/,
];

// Lines a runner prints as each test file or package finishes: tests are running, whatever the end.
const TEST_FILE_DONE = /^\s*(?:✓|✔|√|❯|PASS|FAIL)\s+\S+\.(?:test|spec)\.\w+/gm;
const TEST_PACKAGE_DONE = /^(?:ok|FAIL)\s+\S+\s+[\d.]+s/gm;
const TEST_PERCENT = /\[\s*(\d{1,3})%\]/g;

// A runner that found nothing to run.
const NO_TESTS: readonly RegExp[] = [
  /\bno tests? (found|ran|to run|files? found)\b/i,
  /collected 0 items|no tests ran/i,
  /\bRan 0 tests\b/i,
  /^\s*0 passing\b/m,
  /No test files found/i,
  /\b0 examples?, 0 failures?\b/i,
  /Tests run:\s*0\b/,
  /\brunning 0 tests\b/i,
  /No tests were executed|The test run did not execute any tests/i,
  /^\s*Tests:\s+0 total/m,
];

// A dependency or repository that needs a credential only a person has.
const CREDENTIAL: readonly RegExp[] = [
  /npm (ERR!|error) (code )?E40[13]\b|\b401 Unauthorized\b|\b403 Forbidden\b/i,
  /authentication (required|failed)|could not read Username|Permission denied \(publickey\)/i,
  /(unauthorized|forbidden): .*(registry|artifactory|nexus|private)/i,
  /fatal: could not read (Username|Password)/i,
];

const FAILURE_LINE = /error|fail|not found|cannot|could not|unable|no such|refused|denied|missing|unsupported|incompatible|NotFound|LoadError/i;
// A stack frame (Ruby `from file:12:in ...`, Java and JS `at ...`) says where, never why; a backtrace ends output and must not be taken for its reason.
const FRAME_LINE = /^(?:from\s+\S+:\d+|at\s+\S+.*[(:]\S*\d)/;
// The location Ruby puts before a message (`file.rb:287:in `block in x': Could not find gem ...`) is noise ahead of the words that name the gem.
const RUBY_LOCATION = /^\S+:\d+:in `[^']*': /;
// Lines that mention an error only to say where its log is: never the reason.
const HINT_LINE = /rerun the command|complete log|log (can be found|is |was )|for more information|see the (full|complete)|run `?npm|--loglevel|npm notice|npm warn|re-run maven|resume the build|after correcting the problems|-rf :|^\[error\] \[help \d+\]|build failure|^\[error\]$/i;

const withoutAnsi = stripAnsi;

/** Whether `output` reads as the environment's failure. */
export function looksLikeEnvironment(output: string): boolean {
  return ENVIRONMENT.some((p) => p.test(output));
}

/** Whether `output` shows a runner counted tests. */
export function showsTestsRan(output: string): boolean {
  return TESTS_RAN.some((p) => p.test(output));
}

/** How far a test run had got, from what it printed so far; null when it printed nothing a person can count. */
export function testProgress(output: string): { readonly done: number; readonly unit: "files" | "packages" | "percent" } | null {
  const text = withoutAnsi(output);
  const files = text.match(TEST_FILE_DONE)?.length ?? 0;
  if (files > 0) return { done: files, unit: "files" };
  const packages = text.match(TEST_PACKAGE_DONE)?.length ?? 0;
  if (packages > 0) return { done: packages, unit: "packages" };
  const percents = [...text.matchAll(TEST_PERCENT)].map((m) => Number(m[1]));
  const last = percents.at(-1);
  return last !== undefined ? { done: Math.min(100, last), unit: "percent" } : null;
}

/** Whether `output` shows tests were running when it was cut off: some were counted as done, or a runner's summary showed. */
export function showsTestsRunning(output: string): boolean {
  return testProgress(output) !== null || showsTestsRan(withoutAnsi(output));
}

/** Whether `output` says the runner found no tests. */
export function showsNoTests(output: string): boolean {
  return NO_TESTS.some((p) => p.test(output));
}

/** Whether `output` says a dependency or repository wants a credential. */
export function needsCredential(output: string): boolean {
  return CREDENTIAL.some((p) => p.test(output));
}

/**
 * How a step ended. `report` is what the runner's per-test report showed, when
 * it wrote one: `total` tests counted, `failed` of them failing.
 */
export function classifyStep(input: {
  readonly step: StepName;
  readonly exit_code: number | null;
  readonly timed_out: boolean;
  readonly output: string;
  readonly report?: { readonly total: number; readonly failed: number } | undefined;
  /** The step was cut at the bootstrap's sample limit for tests, not at its own step limit. */
  readonly sampled?: boolean;
}): StepClass {
  if (input.timed_out || input.exit_code === null) {
    // A sampled test run cut off while tests were running, with nothing wrong with the machine, is unfinished, not broken.
    const isTestStep = input.step === "test";
    return input.sampled === true && isTestStep && showsTestsRunning(input.output) && !looksLikeEnvironment(withoutAnsi(input.output)) && missingPrograms(input.output).length === 0 && missingPythonPackages(input.output).length === 0 ? "unfinished" : "timeout";
  }
  const reported = input.report !== undefined && input.report.total > 0;
  const isTest = input.step === "test" || input.step === "holdout_canary";
  if (input.exit_code === 0) {
    if (!isTest) return "pass";
    if (reported) return "pass";
    return showsNoTests(input.output) && !showsTestsRan(input.output) ? "no_tests" : "pass";
  }
  if (!isTest) return "environment";
  // A program the project's tests call that this machine lacks is the environment's fault, though tests ran and failed:
  // counting it as a red base would record, as the project's own defect, what a package away would fix.
  if (missingPrograms(input.output).length > 0 || missingPythonPackages(input.output).length > 0) return "environment";
  // A non-zero test step is a red base only when tests are shown to have run.
  if (reported) return input.report!.failed > 0 || !looksLikeEnvironment(input.output) ? "tests_failed" : "environment";
  if (showsNoTests(input.output) && !showsTestsRan(input.output)) return "no_tests";
  if (showsTestsRan(input.output)) return "tests_failed";
  return "environment";
}

/**
 * A short normalized line naming why a step failed, for telling "the same
 * failure again" from progress: digits, hashes and paths are removed so a
 * retry that fails identically has an identical signature.
 */
export function failureSignature(output: string): string | null {
  const lines = withoutAnsi(output).split("\n").map((l) => l.trim()).filter((l) => l !== "" && !FRAME_LINE.test(l)).map((l) => l.replace(RUBY_LOCATION, ""));
  const line = [...lines].reverse().find((l) => FAILURE_LINE.test(l) && !HINT_LINE.test(l)) ?? [...lines].reverse().find((l) => !HINT_LINE.test(l)) ?? lines.at(-1);
  if (!line) return null;
  return line
    .replace(/\b[0-9a-f]{7,64}\b/gi, "#")
    .replace(/(?:\/[\w.@+-]+){2,}/g, "<path>")
    .replace(/\d+(\.\d+)*/g, "N")
    .replace(/\s+/g, " ")
    .slice(0, 160);
}

/** The last `max` characters of `output`, on a line boundary where one is near. */
export function tailOf(rawOutput: string, max: number): string {
  const output = withoutAnsi(rawOutput);
  if (output.length <= max) return output;
  const cut = output.slice(-max);
  const nl = cut.indexOf("\n");
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
}
