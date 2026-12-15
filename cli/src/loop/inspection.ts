// The inspector station (FR-INSPECT-01, FR-EXEC-03, ADR-065).
// A second agent session, in its own worktree on the base
// revision, reads only the ticket and its criteria and writes one holdout
// acceptance test per criterion. What it wrote inside its write scope is kept
// outside every worktree, under `runs/<run>/holdout/<unit>/`; anything else it
// wrote is discarded. The `holdout.acceptance` gate applies those tests to a
// copy of each attempt's commit. The builder never sees them: a failure
// reaches it as the criterion and what was observed, with any line of the
// test's source removed. The inspector's output is evidence, never the verdict.

import type { ContextProvider } from "../harness/context-providers.ts";
import { failureText, sameFailure, testFailure, type TestFailure } from "./test-failure.ts";
import { environmentFault } from "./environment-fault.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize, posix, relative } from "node:path";
import { installFor, RUBY_INSTALL } from "../services/detect-checks.ts";
import { messageFailureKind, signinDetail } from "../harness/agent-failure.ts";
import { UNSUPPORTED_STACKS } from "../services/repo-survey.ts";
import { detectHoldoutRunners } from "./holdout-runners.ts";

import type { Station, StationTestCommand } from "../config/stations.ts";
import type { LoadedConfig } from "../config/config-loader.ts";
import { globToRegExp } from "../routing/ticket-class.ts";
import type { TrustedPolicy } from "../certify/policy-ref.ts";
import { stripAnsi } from "../evidence/ansi.ts";
import { collectsHoldout } from "./holdout-vitest.ts";
import { runShell, shellQuote, unreachableNeeds, withServicePorts, type GateExec } from "../evidence/command-gate.ts";
import type { ServiceProvider } from "../runtime/runner/services.ts";
import type { CheckNeed, ProjectCheck } from "../config/config-loader.ts";
import { currentEnvironment, environmentFingerprint } from "../evidence/binding.ts";
import { runGate, type GateRunResult } from "../evidence/gate.ts";
import type { EvidenceStore } from "../evidence/store.ts";
import type { TestResult } from "../evidence/test-results.ts";
import { AttemptStoppedError, type HarnessClient } from "../harness/harness-client.ts";
import { redactText } from "../harness/redaction.ts";
import { writeProvenanceRecord, type ProvenanceInputs } from "../provenance/record.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { GateOutcome } from "../types/generated/vocabulary.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import { errorMessage, failureModeOf } from "./dispatch.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { Writer } from "./state-machine.ts";
import type { EvidenceSubject } from "./merge-queue.ts";
import { createWorkspace, removeWorkspace } from "./workspace.ts";
import { COMMAND_GATE_PREFIX } from "../config/checks.ts";
import type { Issue } from "./workflow.ts";
import { combinedSource, pricedResult, usdSourceOf, type RateCard } from "../routing/rate-card.ts";
import { evaluateRule, loadRule, ruleConflicts, rulesForbiddingProofs } from "./holdout-rule.ts";
import { inventedNames, inventedPaths, inventedPathText, inventedText, probedStructure, probedStructureText, proofText } from "./invented-interface.ts";
import { HOLDOUT_RULE_GATE, HOLDOUT_TEST_GATE, isHoldoutGate } from "./proof-methods.ts";
import { loadStationSkill, renderStationSkill, type StationSkill } from "../stations/skill.ts";
import { activityOf } from "../harness/activity.ts";
import { statedCriteria, usesExample, workedExamples } from "./ticket-criteria.ts";
import type { LiveUnits } from "./orchestrator.ts";
import type { PayloadInspectionFinished } from "../types/generated/events/inspection-finished.ts";
import { KEEP_HINT, readsAsKeep } from "./keep-criteria.ts";
import { toolchainMismatch } from "../evidence/toolchain-mismatch.ts";
import type { HarnessClientResult } from "../types/generated/harness-result.ts";

export const HOLDOUT_GATE_ID = HOLDOUT_TEST_GATE;
/** An inspection the inspector's account refused at its usage limit: the loop hands it to another agent; never kept. */
export const INSPECTION_AGENT_LIMIT = "inspection.agent_limit";
/** The inspector's agent refused its credential: not a limit to wait out, a key for a person to reconnect. */
export const INSPECTION_AGENT_SIGNIN = "inspection.agent_signin";
// Turns the inspector gets to correct its proofs after its first: enough for a fix that uncovers another, bounded by its budget.
const INSPECTION_CORRECTION_TURNS = 2;
export const INSPECTION_WRITER: Writer = { kind: "system", component: "inspection" };
// Local git on an existing clone; 30 s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// The file the inspector drafts criteria into when the ticket states none (factory/skills/acceptance-tests).
const DRAFTED_CRITERIA_FILE = "criteria.json";
// The inspection.finished event carries at most this many set-aside lines (inspection-finished.schema.yaml).
const MAX_SET_ASIDE = 20;
// Lines read as the ticket's own criteria that the inspector says are not criteria, with why.
const NOT_CRITERIA_FILE = "not-criteria.json";
// Criteria proven by a holdout test that the inspector says stay as they are: `["AC-3"]` (AW-102).
const KEEPS_FILE = "keeps.json";
// A holdout rule's file: `<ac_id>.rule.json` (ADR-070 D2).
const RULE_SUFFIX = ".rule.json";
// A holdout file is named after its criterion: the id, then `.` or `_`, so pytest's `<id>_test.py` counts too; a JVM or
// C# class cannot hold a `-` or start with a digit, so there it is `Holdout_` and the id with `_` for every other character.
const namedFor = (file: string, acId: string): boolean => {
  const name = basename(file);
  const cls = holdoutClass(acId);
  return name.startsWith(`${acId}.`) || name.startsWith(`${acId}_`) || name.startsWith(`${cls}.`) || name.startsWith(`${cls}_`) || name.startsWith(`${cls}Test`);
};

/** The class name a criterion's holdout test takes where a file is a class (Java, Kotlin, C#): `AC-1` → `Holdout_AC_1`. */
export function holdoutClass(acId: string): string {
  return `Holdout_${acId.replace(/[^A-Za-z0-9]/g, "_")}`;
}

/** The folder a holdout glob writes under: everything before its first wildcard (`svc/src/test/java/holdout/`). */
function globRoot(files: string): string {
  const fixed = files.split("/").findIndex((s) => /[*?{]/.test(s));
  return fixed <= 0 ? "" : `${files.split("/").slice(0, fixed).join("/")}/`;
}
const MANIFEST = "inspection.json";
// The holdout copy of the attempt's change, kept across a unit's attempts.
export const CHANGE_COPY = "change";
const BASE_COPY = "base";
// Beside a kept copy: the digest its last successful setup ran for.
const SETUP_MARK = ".setup";
// Files a dependency install reads: manifests and lockfiles across the common ecosystems.
const DEPENDENCY_FILES = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|requirements[^/]*\.txt|setup\.(py|cfg)|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|mix\.lock|pom\.xml|build\.gradle(\.kts)?)$/;
// What the kept inspection was made from: its prompt (ticket, criteria, standard work) and agent, as a digest.
const MADE_FROM = "made-from.txt";
// The inspector's session that wrote the kept proofs: an objection to them resumes it, so it does not read the repository again.
const SESSION = "session.json";
// The inspector's proof run once on the base revision (ADR-071), beside the manifest.
const BASE_RUNS = "base.json";
// A base run left undecided by these was the machine's, not the base's: it is run again rather than kept.
const BASE_MACHINE_FAULTS: ReadonlySet<string> = new Set(["setup_failed", "tool_missing", "dependency_missing", "host_unreachable", "timed_out"]);
// What the inspection dropped and why, beside it: a criterion left with no proof says so instead of "no file".
const DROPPED_PROOFS = "dropped-proofs.json";
// Enough of what an unsound proof printed on the base for the inspector to see why, few enough to read.
const MAX_UNSOUND_LINES = 15;
// What an `absent` rule's run says when no file it applies to exists: it holds by having nothing to look at.
const NOTHING_IN_SCOPE = "No file it applies to exists.";
// What the builder is shown of a failing holdout test: enough to act on, never the test.
const OBSERVED_MAX_LINES = 15;
const OBSERVED_MAX_CHARS = 1500;
// A line of a failure that says what went wrong: an assertion, an error, or a line of an expected-versus-actual diff.
const TELLING_LINE = /\b(expected|actual|assert\w*|error|exception|not equal)\b|^\s*[+-] /i;
// A source line shorter than this is too generic (`});`) to mark an output line as leaking the test.
const MIN_SOURCE_LINE_CHARS = 8;
// pytest's exit status when it collected no test (pytest.ExitCode.NO_TESTS_COLLECTED).
const PYTEST_NO_TESTS = 5;
// What the common test runners say when they ran no test: such a run decided nothing.
const NO_TESTS_RAN: readonly RegExp[] = [
  /\bno tests ran\b/i, // pytest
  /No test files found/, // vitest, which paints it, so no word boundary
  /\bNo tests found\b/, // jest, bun, gradle ("No tests found for given includes")
  /\bNo test modules found\b/, // deno
  /^\s*(#|ℹ)\s*tests 0\s*$/m, // node:test
  /\bno test files\b/, // go test
  /\brunning 0 tests\b/, // cargo test
  /\bRan 0 tests\b/, // unittest
  /\b0 examples, 0 failures\b/, // rspec
  /\b0 tests, 0 failures\b/, // ExUnit
  /\bNo tests executed\b/, // phpunit
  /\bTests run: 0, Failures: 0\b/, // maven surefire
  /\bNo test is available\b/, // dotnet test
  /\bNo test matches the given testcase filter\b/, // dotnet test --filter matching nothing (ADR-097): never a pass
  /^\s*0 passing\b(?![\s\S]*\bfailing\b)/m, // mocha, with nothing failing
];
// A test command the sandbox cannot run at all: its program is not installed (ACQA-101: "sh: 1: poetry: not found"). The environment's, never the change's.
const SHELL_NOT_FOUND = 127;
// The shell found the program but may not run it (a wrapper committed without its execute bit): as missing to the test.
const SHELL_NOT_EXECUTABLE = 126;
const TOOL_MISSING: readonly RegExp[] = [
  /^(?:\/bin\/)?(?:sh|bash|zsh|dash)(?:: line \d+)?(?:: \d+)?: [^\n]*: (?:command )?not found$/m,
  /: command not found$/m,
  // `sh: 1: ./gradlew: Permission denied`: there, but not executable (ADR-097).
  /^(?:\/bin\/)?(?:sh|bash|zsh|dash)(?:: line \d+)?(?:: \d+)?: [^\n]*: Permission denied$/m,
  // Poetry's own words for a program its environment lacks (ACQA-81: "Command not found: pytest").
  /^Command not found: \S+$/m,
  // `python -m pytest` with pytest not installed.
  /^(?:\/\S+\/)?python[0-9.]*: No module named \S+$/m,
  // Node older than the flag the runner needs (`node: bad option: --experimental-strip-types` on Node 20): it never reached a test.
  /^(?:\/\S+\/)?node(?:js)?: bad option: \S+$/m,
];

/** Whether a test command's program is missing, or not the version the project needs, so nothing was tested. */
export function toolMissing(exitCode: number, output: string): boolean {
  // The program there at the wrong version is as missing as one not there at all (ADR-095).
  return exitCode === SHELL_NOT_FOUND || exitCode === SHELL_NOT_EXECUTABLE || TOOL_MISSING.some((p) => p.test(output)) || toolchainMismatch(output) !== null;
}

// A test that breaks before it checks anything: what it patches or the fixture it asks for does not exist (AW-100).
const PROOF_BROKEN: readonly RegExp[] = [
  /AttributeError: <[^>\n]+> does not have the attribute '/, // unittest.mock.patch on a missing name
  /\bfixture '[^'\n]+' not found\b/, // pytest
];
/**
 * A test double the proof itself defines that the project's code could not use:
 * `TypeError: 'MCPDatabase' object does not support the asynchronous context
 * manager protocol` where `class MCPDatabase` is in the proof (ACQA-101). Any
 * correct change fails that proof, so it is the inspector's, not the builder's.
 */
export function brokenDouble(output: string, proof: string): string | null {
  for (const m of output.matchAll(/TypeError: '([A-Za-z_]\w*)' object does not support the (?:asynchronous )?context manager protocol/g)) {
    if (new RegExp(`^\\s*class\\s+${m[1]}\\b`, "m").test(proof)) return m[1]!;
  }
  return null;
}
// A name the runtime found undefined: JavaScript's words and Python's.
const UNDEFINED_NAME = /(?:ReferenceError\b[^\n]*?|error: ')([A-Za-z_$][\w$]*) is not defined|NameError: name '([A-Za-z_]\w*)' is not defined/g;
// A source location in a runner's output: a stack frame or pytest's `file:line: Error`.
const FRAME = /([^\s()'"]+\.(?:[cm]?js|tsx?|py)):\d+/;
// How far after the error its first frame is printed (node:test's YAML puts the name and stack a few lines below).
const FRAME_WINDOW_LINES = 12;

/**
 * A name the proof uses that is undefined where the proof itself raised it
 * (boutique #15: `ReferenceError: t is not defined` at holdout/AC-1.test.js,
 * reached only once the change made the code under test answer): no change
 * can define a name inside the inspector's file, so it is the inspector's to
 * correct, never the builder's. The first frame after the error must be the
 * proof's own file; a name undefined in the project's code stays the change's.
 */
export function undefinedInProof(output: string, proof: string, proofFile: string): string | null {
  const lines = output.split("\n");
  for (const m of output.matchAll(UNDEFINED_NAME)) {
    const name = m[1] ?? m[2]!;
    if (!new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(proof)) continue;
    const at = output.slice(0, m.index).split("\n").length - 1;
    // pytest names the location before the error (`file:2: NameError`) as well as after it.
    const near = lines.slice(Math.max(0, at - 1), at + FRAME_WINDOW_LINES).map((l) => FRAME.exec(l)?.[1]).find((f) => f !== undefined && !f.startsWith("node:"));
    if (near !== undefined && (near === proofFile || near.endsWith(`/${proofFile}`) || proofFile.endsWith(`/${near}`) || near.endsWith(`/${basename(proofFile)}`))) return name;
  }
  return null;
}

const AC_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const NOT_ASSESSED = "NOT_ASSESSED";
const PRIORITIES: ReadonlySet<string> = new Set(["must", "should", "could"]);

export type Inspection =
  | {
      readonly kind: "written";
      /** Where the holdout files are kept, as their paths relative to a workspace root. */
      readonly filesDir: string;
      /** ac_id → the holdout test or rule file for it, relative to a workspace root. */
      readonly tests: Readonly<Record<string, string>>;
      /** The criteria the tests check: the ticket's, or the ones the inspector drafted. */
      readonly criteria: readonly AcceptanceCriterion[];
      readonly drafted: boolean;
      /** The base revision the inspector wrote against: its proof runs there once, and must fail (ADR-071). */
      readonly baseCommit?: string;
      /** The holdout runners detected from the base revision (ADR-083), when the policy declares none; the gate runs every attempt with these. */
      readonly runners?: readonly StationTestCommand[];
      /** What still proved nothing on the base after the correction turns (a proof that already passes, breaks in its own setup, or runs no test): put to a second agent once. */
      readonly unsound?: readonly string[];
    }
  | { readonly kind: "failed"; readonly failure_mode: string; readonly detail: string };

export interface InspectionOptions {
  readonly consumerRoot: string;
  readonly runDir: string;
  readonly unitId: string;
  readonly issue: Issue;
  /** The ticket's criteria; null or empty: the inspector drafts them. */
  readonly criteria: readonly AcceptanceCriterion[] | null;
  /** The project's required checks: a criterion the code must keep meeting is proven by one of them, not by a holdout proof that would already pass. */
  readonly checks: readonly string[];
  readonly station: Station;
  /** How each holdout file will be run, so the inspector writes tests that command can run. */
  readonly testCommands: HoldoutCommands;
  /** What the repository is and how its tests are written, from AGENTS.md as the base holds it; empty when nothing is recorded. */
  readonly repository?: string;
  /** The runners detected from the base revision (ADR-083); empty when the policy declares its own. */
  readonly runners?: readonly StationTestCommand[];
  readonly client: HarnessClient;
  /** Where the client reports the session's activity, keyed by unit: the inspection counts its tool calls there. */
  readonly live?: LiveUnits;
  /** Wraps the inspector's agent command so it runs in the unit's sandbox, in the checkout at `path` (ADR-092); on this host when absent. */
  readonly launchAt?: (path: string, command: string, envNames?: readonly string[], secrets?: Readonly<Record<string, string>>) => string;
  /** Whether that sandbox is one the runner enforces, so the inspector works at full strength there (ADR-092). */
  readonly sandboxed?: boolean;
  /** Called as each of its sessions in the checkout at `path` ends, before its files are read or removed: the runner hands them back to the loop's user. */
  readonly afterSession?: (path: string) => void;
  readonly base: string;
  readonly policyDigest: string;
  /** `factory.rate_card`, pricing a session that reports tokens and no dollars. */
  readonly rateCard?: RateCard;
  readonly registry: RunRegistry;
  /** Where the session ran, for its provenance record. */
  readonly runner: ProvenanceInputs["runner"];
  /** The context providers its session was given. */
  readonly contextProviders?: readonly string[];
  /** The providers its session gets beyond the pass's own: an extension's graph where it runs. */
  readonly unitContextProviders?: readonly ContextProvider[];
  /** Where and how the inspector's proofs run, to prove them on the base before any build depends on them. */
  readonly proofs?: ProofRunOptions;
  /**
   * What is wrong with the last proofs, for one revision: the builder's
   * refusal of them, or proofs that call an interface nobody named
   *.
   */
  readonly objection?: Objection;
  /** On a target project, the scenarios of the rules the story carries: for the inspector, never the builder. */
  readonly scenarios?: string;
  /** Reuse the written inspection even if what it was made from changed since: a unit resumed on a person's signature is certified on the proofs it was checked with. */
  readonly keep?: boolean;
  /** Aborted when the unit ended without needing the inspection (it halted before verifying, or was stopped): the session ends at once, so it does not hold the line's slot for proofs nobody will run. */
  readonly abort?: AbortSignal;
}

export interface Objection {
  /**
   * The builder declined to build, the proofs call an unnamed interface, the builder changed nothing
   * and disputes the failure, the proofs error the same way before and after the change, or a proof
   * failed the same way on two attempts with a change in between, or the proofs could not run in a fresh copy (ADR-097).
   */
  readonly from: "builder" | "verification" | "stuck" | "test_error" | "repeated" | "environment" | "unsound";
  readonly text: string;
}

// A revealed proof's size cap: enough for any one test file, never the run's whole holdout.
const REVEALED_PROOF_MAX_CHARS = 8_000;

/**
 * The hidden proofs of `acIds` as the builder is shown them on a deadlock (ADR-097): each file, redacted and capped.
 * Empty when none of them has a file.
 */
export function revealedProofs(i: Inspection, acIds: readonly string[]): { readonly text: string; readonly revealed: readonly string[] } {
  if (i.kind !== "written") return { text: "", revealed: [] };
  const shown = acIds.flatMap((ac) => {
    const file = i.tests[ac];
    const path = file ? join(i.filesDir, file) : "";
    return file && existsSync(path) ? [{ ac, file, body: redactText(readFileSync(path, "utf8")).slice(0, REVEALED_PROOF_MAX_CHARS) }] : [];
  });
  if (shown.length === 0) return { text: "", revealed: [] };
  return {
    revealed: shown.map((s) => s.ac),
    text: [
      "### The hidden tests you could not pass",
      "",
      "These criteria's independent tests failed the same way twice after real changes, and the inspector checked them against the ticket and kept them. Here they are, so you can see what each one expects. Make the code meet the criterion; never edit or copy these tests into the repository. The certificate will say these criteria were no longer checked independently.",
      ...shown.flatMap((s) => ["", `#### ${s.ac} (\`${s.file}\`)`, "", "```", s.body, "```"]),
    ].join("\n"),
  };
}

/** What a review of the inspector's proofs came to: revised, kept as they were, or not held (the one review spent, or the inspection failed). */
export type ReviewOutcome = "revised" | "kept" | "spent";

/** A digest of the inspection's proofs, to tell a revision from proofs kept as they were. */
export function proofsDigest(i: Inspection): string {
  if (i.kind !== "written") return "";
  const h = createHash("sha256");
  for (const [ac, file] of Object.entries(i.tests).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const path = join(i.filesDir, file);
    h.update(ac).update("\0").update(existsSync(path) ? readFileSync(path) : "").update("\0");
  }
  return h.digest("hex");
}

/** The objection, put to the inspector with the ticket: correct a proof where it is wrong, keep it where it is right. */
export function objectionSection(o: Objection): string {
  // Every objection is put with the proofs it is about in the workspace: a proof left as it is, is kept.
  const quoted = o.text.trim().split("\n").map((l) => `> ${l}`);
  if (o.from === "stuck") return [
    "",
    "## The builder could not make your proofs pass, and changed nothing",
    "",
    "The builder's last attempt changed no file. It never sees your proofs, so it could only answer the failure it was shown. Its account, and that failure:",
    "",
    ...quoted,
    "",
    "Your proofs are in this workspace as you wrote them; the workspace is the code before the change, and the change is not here. Read each proof against the failure the builder was shown. If a proof fails for a reason of its own (it patches something the framework needs, asserts more than the ticket asks, or depends on setup the repository does not have), correct it so it checks only what the criterion says. If the change does fall short of the criterion, keep the proof as it is.",
  ].join("\n");
  if (o.from === "repeated") return [
    "",
    "## A proof of yours failed the same way twice",
    "",
    "The builder changed the code between two attempts, and your proof failed both times with the same observation. The builder never sees your proofs, so it can only answer that observation:",
    "",
    ...quoted,
    "",
    "Your proofs are in this workspace as you wrote them. Work the failing proof through by hand against the ticket: its inputs, what the criterion says they must give, and the value it expects (a timestamp, a rounding, a boundary). If the proof expects what the criterion does not say, or sets up its inputs other than its own comment states, correct it so it checks only what the criterion says. If the proof is right, keep it as it is.",
  ].join("\n");
  if (o.from === "unsound") return [
    "",
    "## Another inspector's proofs prove nothing yet",
    "",
    "Another agent wrote these proofs for the ticket and could not make them sound. Each was run on the code before the change, and each of these proves nothing there:",
    "",
    ...quoted,
    "",
    "The proofs are in this workspace as it wrote them; the workspace is the code before the change. Correct each one so it fails here, on the base, only because its criterion does not hold yet, and would pass once it does: never a proof that passes before any change, breaks in its own setup, or runs no test. Keep a proof that is already sound as it is.",
  ].join("\n");
  if (o.from === "environment") return [
    "",
    "## Your proofs could not run",
    "",
    "Your proofs were run in a fresh copy of the repository (the base and the change, each with the setup below), and some could not run at all, so nothing was judged:",
    "",
    ...quoted,
    "",
    "Your proofs are in this workspace as you wrote them. Make each one runnable in a fresh copy as it is: use only programs the repository's own tests use, and when a proof needs the project's dependencies, have it install them itself before it checks anything (the folder's lockfile, quietly, once). Keep what each proof checks unchanged.",
  ].join("\n");
  if (o.from === "test_error") return [
    "",
    "## Your proofs error before they check anything",
    "",
    "These proofs fail with the same error before the change and after it, so they never reach what they check, and the change cannot make them pass:",
    "",
    ...quoted,
    "",
    "Your proofs are in this workspace as you wrote them. Correct each so it runs to its assertions on the repository as it is (no global patch of what the framework uses, only fixtures and setup the repository has), and fails on the base only because the criterion does not hold yet.",
  ].join("\n");
  return o.from === "builder" ? [
    "",
    "## The builder's objection to your proofs",
    "",
    "The builder declined to build to your last proofs and said why:",
    "",
    ...quoted,
    "",
    "Your proofs are in this workspace as you wrote them. Check each against the ticket and the repository's own rules (AGENTS.md, docs/, the code). Where the builder is right, correct the proof so it proves only what the ticket and those rules say. Where the proof is right, leave it as it is.",
  ].join("\n") : [
    "",
    "## Your proofs call an interface nobody named",
    "",
    "Your proofs failed on the change because they call names that neither the ticket, the repository nor the change defines. The builder never sees your proofs, so it could not have known them:",
    "",
    ...quoted,
    "",
    "Your proofs are in this workspace as you wrote them. Prove each criterion through the interface the change actually has, as listed above (you still see the code before the change; the names are the change's), or through one the ticket or the repository gives. Do not invent a name none of them defines.",
  ].join("\n");
}

/** What running the inspector's proofs on a revision needs. */
export type ProofRunOptions = Pick<HoldoutGateOptions, "consumerRoot" | "unitId" | "worktree" | "policy" | "timeoutMs" | "env" | "exec" | "services" | "servicesIsolated" | "secrets">;

/** Every service the project's checks declare with a CI image, once each: what a holdout copy gets of its own. */
export function imageNeeds(policy: TrustedPolicy): CheckNeed[] {
  const byName = new Map<string, CheckNeed>();
  for (const check of Object.values(policy.config.project.commands)) for (const n of check.needs ?? []) if (n.image && !byName.has(n.name)) byName.set(n.name, n);
  return [...byName.values()];
}

/** `runs/<run>/holdout/<unit>/`: outside every worktree, so no station's session can read it. */
export function holdoutDir(runDir: string, unitId: string): string {
  return join(runDir, "holdout", unitId);
}

/** The inspection kept for `unitId` in the run at `runDir`, or null before one is written. */
export function keptInspection(runDir: string, unitId: string): Inspection | null {
  const path = join(holdoutDir(runDir, unitId), MANIFEST);
  return existsSync(path) ? withRuleProofs(JSON.parse(readFileSync(path, "utf8")) as Inspection) : null;
}

/**
 * A kept inspection as it is judged now: a criterion asked of a test that was kept with no proof, while the inspector
 * wrote a rule file for it, is proven by that rule (ADR-097), so an inspection kept before that held is judged the same.
 */
function withRuleProofs(i: Inspection): Inspection {
  if (i.kind !== "written") return i;
  const files = existsSync(i.filesDir) ? listFiles(i.filesDir) : [];
  const added = Object.fromEntries(i.criteria.filter((c) => inspected(c) && c.check !== HOLDOUT_RULE_GATE && !i.tests[c.ac_id]).flatMap((c) => {
    const rule = files.filter((p) => namedFor(p, c.ac_id) && basename(p).endsWith(RULE_SUFFIX)).sort()[0];
    return rule ? [[c.ac_id, rule]] : [];
  }));
  return Object.keys(added).length === 0 ? i : { ...i, tests: { ...i.tests, ...added } };
}

/** A digest of the criteria an inspection drafted, so an approval holds for those criteria and no redraft of them. */
export function draftedCriteriaDigest(i: Inspection): string {
  if (i.kind !== "written" || !i.drafted) return "";
  const lines = i.criteria.map((c) => `${c.ac_id}|${c.given}|${c.when}|${c.then}|${c.check}`).sort();
  return `sha256:${createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16)}`;
}

/**
 * Runs the inspector's session for a unit once and keeps what it wrote in
 * scope. A unit continued by a recovery reuses the tests already written,
 * unless what they were made from — the ticket, its criteria, the
 * inspector's standard work or agent — has changed since: then the
 * inspection, and its base runs, are made again.
 * Never throws: a session or drafting failure is a typed `failed` result,
 * recorded as `inspection.finished`, and the holdout gate is then NOT_RUN.
 */
export async function runInspection(o: InspectionOptions): Promise<Inspection> {
  const dir = holdoutDir(o.runDir, o.unitId);
  const manifest = join(dir, MANIFEST);
  const started = Date.now();
  const instructions = renderInstructions(loadStationSkill(o.station.skill!), o.issue, o.criteria, o.checks, o.testCommands, o.repository);
  const prompt = redactText(instructions + (o.scenarios ?? "") + (o.objection ? objectionSection(o.objection) : ""));
  // Made from the ticket, never the objection: tests revised on an objection are kept on resume, not written afresh.
  const madeFrom = `sha256:${createHash("sha256").update(redactText(instructions)).update("\0").update(o.station.harness).digest("hex")}`;
  // An objection always asks for the tests again; any other call reuses what was written while the ticket is unchanged.
  if (existsSync(manifest) && !o.objection) {
    const was = existsSync(join(dir, MADE_FROM)) ? readFileSync(join(dir, MADE_FROM), "utf8").trim() : null;
    const kept = withRuleProofs(JSON.parse(readFileSync(manifest, "utf8")) as Inspection);
    // A kept inspection whose rules no longer load (one kept before they were checked, AW-100) is made again.
    // Only a written inspection is reused: one that failed is made again, so a recovery never reuses a failure (testbed AW-106).
    if ((was === madeFrom || o.keep) && kept.kind === "written" && !(await ruleGaps(kept, o.consumerRoot)).some((g) => g.kind === "invalid")) return kept;
  }
  // An objection revises the proofs it objects to: they are set before the inspector again, not lost.
  const previous = `${dir}.objected`;
  rmSync(previous, { recursive: true, force: true });
  const resumable = o.objection ? priorSession(dir, o.station.harness) : undefined;
  if (o.objection && existsSync(join(dir, "files"))) cpSync(join(dir, "files"), previous, { recursive: true });
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  let result: Inspection;
  let outOfScope: string[] = [];
  let sessionId: string | undefined;
  let resumed = false;
  let cost: InspectionCost | undefined;
  try {
    ({ result, outOfScope, sessionId, resumed, cost } = await inspect(o, dir, prompt, existsSync(previous) ? previous : undefined, resumable));
  } catch (err) {
    const kind = failureModeOf(err) === "unclassified" ? messageFailureKind(errorMessage(err)) : undefined;
    result = kind === "unauthorized"
      ? { kind: "failed", failure_mode: INSPECTION_AGENT_SIGNIN, detail: signinDetail(o.station.harness, errorMessage(err)) }
      : { kind: "failed", failure_mode: failureModeOf(err) === "unclassified" ? (kind === "usage_limit" ? INSPECTION_AGENT_LIMIT : "inspection.session_failed") : failureModeOf(err), detail: redactText(errorMessage(err)).slice(0, 500) };
  } finally {
    rmSync(previous, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  // An inspection the account refused is never kept: the next one, by this agent once it is free or by another, is made afresh.
  if (!(result.kind === "failed" && (result.failure_mode === INSPECTION_AGENT_LIMIT || result.failure_mode === INSPECTION_AGENT_SIGNIN))) {
    atomicWriteFileSync(manifest, JSON.stringify(result, null, 2) + "\n");
    atomicWriteFileSync(join(dir, MADE_FROM), madeFrom + "\n");
    if (sessionId) atomicWriteFileSync(join(dir, SESSION), JSON.stringify({ agent: o.station.harness, session_id: sessionId }) + "\n");
  }
  const agent = o.station.harness === "auto" || o.station.harness === "none" ? undefined : o.station.harness;
  const setAside = result.kind === "written" ? notCriteria(result.filesDir).slice(0, MAX_SET_ASIDE) : [];
  o.registry.recordUnitEvent(o.unitId, "inspection.finished", {
    station: o.station.id,
    ...(agent ? { agent } : {}),
    result: result.kind,
    tests: result.kind === "written" ? Object.keys(result.tests).sort() : [],
    drafted_criteria: result.kind === "written" && result.drafted,
    out_of_scope: outOfScope,
    duration_ms: Date.now() - started,
    ...(o.objection ? { objection: o.objection.from } : {}),
    ...(resumed ? { resumed } : {}),
    ...(cost ? { cost } : {}),
    ...(setAside.length > 0 ? { set_aside: setAside as NonNullable<PayloadInspectionFinished["set_aside"]> } : {}),
    ...(result.kind === "failed" ? { failure_mode: result.failure_mode, detail: result.detail } : {}),
  }, INSPECTION_WRITER);
  return result;
}

/** What an inspection's sessions cost together, priced as the builder's are; `usd_source` absent when any session's dollars are unknown. */
type InspectionCost = NonNullable<PayloadInspectionFinished["cost"]>;

interface Inspected { readonly result: Inspection; readonly outOfScope: string[]; readonly sessionId?: string; readonly resumed: boolean; readonly cost?: InspectionCost }

/** The sum of `sessions`' costs, each priced from the rate card for `agent`; undefined when no session ran. */
function costOf(sessions: readonly HarnessClientResult[], card: RateCard, agent: string | undefined): InspectionCost | undefined {
  if (sessions.length === 0) return undefined;
  const priced = sessions.map((s) => pricedResult(s, card, agent).cost);
  const source = combinedSource(priced.map((c) => usdSourceOf(c)));
  return {
    tokens_in: priced.reduce((n, c) => n + c.tokens_in, 0),
    tokens_out: priced.reduce((n, c) => n + c.tokens_out, 0),
    usd: Math.round(priced.reduce((n, c) => n + c.usd, 0) * 1e6) / 1e6,
    ...(source ? { usd_source: source } : {}),
  };
}

/** The session `agent` kept proofs from, under `dir`; none for another agent, whose session this one cannot resume. */
function priorSession(dir: string, agent: string): string | undefined {
  try {
    const kept = JSON.parse(readFileSync(join(dir, SESSION), "utf8")) as { agent?: unknown; session_id?: unknown };
    return kept.agent === agent && typeof kept.session_id === "string" ? kept.session_id : undefined;
  } catch {
    // No session kept (an inspection from before it was, or a cut-off one): the objection starts a fresh session.
    return undefined;
  }
}

async function inspect(o: InspectionOptions, dir: string, prompt: string, previous?: string, resumable?: string): Promise<Inspected> {
  const workspaceRoot = join(runtimeDir(o.consumerRoot), "inspection-worktrees");
  const stale = createWorkspace(o.consumerRoot, workspaceRoot, o.unitId, o.base);
  // A worktree left by an interrupted inspection may hold its earlier writes; the session starts from the base alone.
  if (!stale.createdNow) removeWorkspace(o.consumerRoot, stale.path);
  const ws = stale.createdNow ? stale : createWorkspace(o.consumerRoot, workspaceRoot, o.unitId, o.base);
  try {
    // The proofs an objection is about, where the inspector wrote them, to keep or correct.
    if (previous) cpSync(previous, ws.path, { recursive: true });
    const promptDir = join(o.runDir, "inspection", o.unitId);
    mkdirSync(promptDir, { recursive: true });
    const promptPath = join(promptDir, "prompt.md");
    writeFileSync(promptPath, prompt);
    const baseCommit = git(ws.path, ["rev-parse", "HEAD"]);
    // Past its budget, what the inspector wrote by then stands and is judged criterion by criterion; it is asked no more (ADR-095).
    const started = Date.now();
    let cutOff = false;
    const budgetCut = (err: unknown): HarnessClientResult => {
      if (!(err instanceof InspectionBudgetError)) throw err;
      cutOff = true;
      // The session the budget stopped reported no id: one of its own, never the builder's, keeps independence judged on record.
      return { exit_code: null, terminal_state: "budget_exceeded", session_id: `inspection-${o.unitId}-cut-off`, final_message: err.message, cost: { tokens_in: 0, tokens_out: 0, usd: 0 }, duration_ms: Date.now() - started, files_written: [] };
    };
    // An objection to proofs this agent wrote resumes the session that wrote them, told only the objection: it already read the repository (QA 2026-10-16).
    const continued = previous && resumable && o.objection ? await resumeOn(o, ws.path, promptDir, resumable).catch(budgetCut) : null;
    const resumed = continued !== null;
    let session: HarnessClientResult = continued ?? await withinBudget(o, ws.path, (signal) => o.client.run(o.unitId, ws.path, promptPath, o.policyDigest, signal)).catch(budgetCut);
    // Every session the inspection ran, the corrections too, for what inspecting the unit cost (QA 2026-10-16: none of it was on the event log).
    const ran: HarnessClientResult[] = cutOff ? [] : [session];
    const agentOf = o.station.harness === "auto" || o.station.harness === "none" ? undefined : o.station.harness;
    const spent = (): { cost?: InspectionCost } => {
      const cost = costOf(ran, o.rateCard ?? [], agentOf);
      return cost ? { cost } : {};
    };
    // The account, not the inspection, failed (its limit, or it is not signed in): nothing it wrote is kept, and the loop hands it to another agent (ADR-095).
    if (session.failure_kind === "unauthorized") return { result: { kind: "failed", failure_mode: INSPECTION_AGENT_SIGNIN, detail: signinDetail(o.station.harness, session.final_message) }, outOfScope: [], resumed, ...spent() };
    if (session.failure_kind) return { result: { kind: "failed", failure_mode: INSPECTION_AGENT_LIMIT, detail: redactText(session.final_message ?? "the inspector's account hit its usage limit").slice(0, 500) }, outOfScope: [], resumed, ...spent() };
    let kept = keep(o, ws.path, dir, baseCommit);
    // The ticket's own criteria and worked examples must be carried, and every proof run on the base before
    // any build depends on it: each turn names all of it at once, so a fix to one never hides another.
    let gaps = await gapsOf(o, kept.result, ws.path);
    let proven = await provenOnBase(o, kept.result);
    let probes = probingProofs(kept.result);
    for (let turn = 1; turn <= INSPECTION_CORRECTION_TURNS && !cutOff && (gaps.length > 0 || (proven?.unsound.length ?? 0) > 0 || probes.length > 0) && session.session_id; turn++) {
      const turnPrompt = join(promptDir, `prompt-${turn + 1}.md`);
      const said = [...gaps.map((g) => g.text), ...(proven?.unsound ?? []), ...probes];
      writeFileSync(turnPrompt, redactText(`Your holdout work does not yet prove what the ticket says done means:\n\n${said.map((t) => `- ${t}`).join("\n")}\n\nCorrect holdout/ and stop.\n`));
      const sessionId = session.session_id;
      const corrected = await withinBudget(o, ws.path, (signal) => o.client.resume(sessionId, turnPrompt, signal)).catch((err: unknown) => {
        if (err instanceof InspectionBudgetError) return null;
        throw err;
      });
      // Cut off by its account or its budget mid-correction: what it had written stands, and the holdout gate judges it criterion by criterion (ADR-095).
      if (corrected === null || corrected.failure_kind) break;
      session = corrected;
      ran.push(corrected);
      kept = keep(o, ws.path, dir, baseCommit);
      gaps = await gapsOf(o, kept.result, ws.path);
      proven = await provenOnBase(o, kept.result);
      probes = probingProofs(kept.result);
    }
    // Two proofs no change can satisfy together: the one that forbids is dropped, and the rest are still judged.
    const dropped = [...new Set(gaps.flatMap((g) => (g.kind === "conflict" && g.drop && kept.result.kind === "written" && kept.result.tests[g.drop] ? [g.drop] : [])))];
    if (dropped.length > 0 && kept.result.kind === "written") {
      const written = kept.result;
      const notes: Record<string, string> = {};
      for (const acId of dropped) {
        notes[acId] = gaps.filter((g) => g.drop === acId).map((g) => g.text).join("; ");
        rmSync(join(ws.path, written.tests[acId]!), { force: true });
      }
      atomicWriteFileSync(join(dir, DROPPED_PROOFS), JSON.stringify(notes, null, 2) + "\n");
      kept = keep(o, ws.path, dir, baseCommit);
      gaps = await gapsOf(o, kept.result, ws.path);
      proven = await provenOnBase(o, kept.result);
    }
    // The base runs are kept for the holdout gate, which judges the change against them.
    if (proven) atomicWriteFileSync(join(dir, BASE_RUNS), JSON.stringify(proven.runs, null, 2) + "\n");
    const agent = o.station.harness === "auto" || o.station.harness === "none" ? undefined : o.station.harness;
    writeProvenanceRecord({
      unitId: o.unitId, attemptNo: 1, runId: o.registry.run.run_id, traceId: o.registry.runTraceId, station: o.station.id,
      ...(agent ? { agent } : {}), result: pricedResult(session, o.rateCard ?? [], agent), promptPath, policyDigest: o.policyDigest, runner: o.runner, permissionTier: o.station.autonomy, allowedCommands: o.station.allowed_commands, writeScope: o.station.write_scope,
      commits: [], filesWritten: kept.inScope, interventions: [], ...(o.contextProviders ? { contextProviders: o.contextProviders } : {}),
    });
    // What is left over is judged one criterion at a time by the holdout gate (a missing file is NOT_RUN, an unsound proof INCONCLUSIVE),
    // so one weak proof never stops the unit; only a criterion the ticket states that nothing covers cannot be judged at all.
    const uncovered = gaps.filter((g) => g.kind === "criterion");
    const own = cutOff ? {} : session.session_id ? { sessionId: session.session_id } : {};
    if (uncovered.length > 0) return { result: { kind: "failed", failure_mode: "inspection.criteria_dropped", detail: redactText(uncovered.map((g) => g.text).join("; ")).slice(0, 500) }, outOfScope: kept.outOfScope, ...own, resumed, ...spent() };
    // A proof still guessing the change's structure goes to a second agent like any unsound one (ACQA-17).
    const unsound = [...(proven?.unsound ?? []), ...probingProofs(kept.result)];
    return { result: kept.result.kind === "written" && unsound.length > 0 ? { ...kept.result, unsound } : kept.result, outOfScope: kept.outOfScope, ...own, resumed, ...spent() };
  } finally {
    removeWorkspace(o.consumerRoot, ws.path);
  }
}

/**
 * The objection put to the session `sessionId` that wrote the proofs, in the
 * worktree that holds them again; null when the agent no longer has that
 * session (another process, a sandbox made afresh), so a fresh one is started.
 */
async function resumeOn(o: InspectionOptions, worktree: string, promptDir: string, sessionId: string): Promise<HarnessClientResult | null> {
  const turnPrompt = join(promptDir, "prompt-objection.md");
  writeFileSync(turnPrompt, redactText(`Your proofs were run against the change.${objectionSection(o.objection!)}\n\nCorrect holdout/ and stop.\n`));
  try {
    return await withinBudget(o, worktree, (signal) => o.client.resume(sessionId, turnPrompt, signal));
  } catch (err) {
    if (err instanceof InspectionBudgetError || err instanceof AttemptStoppedError) throw err;
    process.stderr.write(`${JSON.stringify({ event: "inspection.resume_unavailable", unit_id: o.unitId, session_id: sessionId, detail: redactText(errorMessage(err)).slice(0, 300) })}\n`);
    return null;
  }
}

/** What the session left in scope, kept outside the worktree, and the inspection it makes. */
function keep(o: InspectionOptions, worktree: string, dir: string, baseCommit: string): { inScope: string[]; outOfScope: string[]; result: Inspection } {
  const { inScope, outOfScope } = changedPaths(worktree, writeScopeOf(o));
  const filesDir = join(dir, "files");
  rmSync(filesDir, { recursive: true, force: true });
  // Made even when the inspector wrote nothing: a ticket proven by gates alone (a domain's recovered rules) needs no hidden test.
  mkdirSync(filesDir, { recursive: true });
  for (const path of inScope) {
    mkdirSync(join(filesDir, path, ".."), { recursive: true });
    cpSync(join(worktree, path), join(filesDir, path));
  }
  const drafted = o.criteria === null || o.criteria.length === 0;
  const criteria = drafted ? draftedCriteria(filesDir, inScope, o.checks) : [...o.criteria!];
  if (criteria.length === 0) return { inScope, outOfScope, result: { kind: "failed", failure_mode: "inspection.no_criteria", detail: "the ticket states no criteria and the inspector drafted none" } };
  const tests: Record<string, string> = {};
  for (const c of criteria.filter(inspected)) {
    const rule = c.check === HOLDOUT_RULE_GATE;
    const named = inScope.filter((p) => basename(p) !== DRAFTED_CRITERIA_FILE && namedFor(p, c.ac_id));
    // A criterion asked of a test may be proven by a rule the inspector chose for it (a "stays the same" criterion): kept as its proof (ADR-097).
    const file = named.filter((p) => basename(p).endsWith(RULE_SUFFIX) === rule).sort()[0] ?? (rule ? undefined : named.filter((p) => basename(p).endsWith(RULE_SUFFIX)).sort()[0]);
    if (file) tests[c.ac_id] = file;
  }
  return { inScope, outOfScope, result: { kind: "written", filesDir, tests, criteria, drafted, baseCommit, ...(o.runners && o.runners.length > 0 ? { runners: o.runners } : {}) } };
}

/** Where the inspector may write: its station's scope, and the holdout folder of every stack a detected runner runs in (ADR-083), a JVM module's test sources included. */
function writeScopeOf(o: InspectionOptions): string[] {
  const dirs = (o.runners ?? []).flatMap((r) => (globRoot(r.files) !== "" ? [globRoot(r.files)] : []));
  return [...new Set([...o.station.write_scope, ...dirs])];
}

interface CarriedGap {
  readonly kind: "criterion" | "test" | "invalid" | "conflict" | "example";
  readonly text: string;
  /** For a conflict: the criterion whose proof is the one no change can satisfy, dropped so the rest are still judged. */
  readonly drop?: string;
}

/** Every gap in the inspection: what it leaves out of the ticket, rules that are not valid, and rules that cannot hold together on `root` (the base). */
async function gapsOf(o: InspectionOptions, result: Inspection, root: string): Promise<CarriedGap[]> {
  if (result.kind !== "written") return [];
  return [...carriedGaps(o, result), ...(await ruleGaps(result, root))];
}

/** Rules that cannot be read as rules (AW-100), and pairs no change can satisfy together. */
async function ruleGaps(written: Extract<Inspection, { kind: "written" }>, root: string): Promise<CarriedGap[]> {
  const rules: Parameters<typeof ruleConflicts>[1][number][] = [];
  const invalid: CarriedGap[] = [];
  for (const c of written.criteria.filter((c) => c.check === HOLDOUT_RULE_GATE)) {
    const file = written.tests[c.ac_id];
    const loaded = file ? await loadRule(join(written.filesDir, file), c.ac_id) : null;
    if (loaded?.ok) rules.push({ acId: c.ac_id, loaded });
    else if (loaded) invalid.push({ kind: "invalid", text: `${file} is not a valid rule (${loaded.detail}); write one JSON object as the holdout-rule schema describes` });
  }
  const proofs = written.criteria.filter((c) => c.check !== HOLDOUT_RULE_GATE && written.tests[c.ac_id]).flatMap((c) => {
    const file = written.tests[c.ac_id]!;
    try {
      return [{ acId: c.ac_id, file, text: readFileSync(join(written.filesDir, file), "utf8") }];
    } catch {
      // A proof file that cannot be read is named as missing elsewhere; it forbids nothing here.
      return [];
    }
  });
  return [...invalid, ...ruleConflicts(root, rules).map((k): CarriedGap => ({
    kind: "conflict",
    text: `rules ${k.absent} and ${k.present} cannot both hold: in ${k.file}, ${k.present} requires text that ${k.absent} forbids; narrow one of them to what its criterion says`,
    drop: k.absent,
  })), ...rulesForbiddingProofs(root, rules, proofs).map((k): CarriedGap => ({
    kind: "conflict",
    text: `rule ${k.absent} forbids "${k.text}" in the project's tests, but your own proof of ${k.proof} (${k.file}) needs it, so a project test proving ${k.proof} would break ${k.absent} and the builder could satisfy it only by deleting a correct test; narrow ${k.absent} to what its criterion says: match only the shape the criterion forbids, or add the project's tests to its "exclude" (e.g. "tests/**")`,
    drop: k.absent,
  }))];
}

/**
 * The inspection's proofs on its base commit, and what each says about
 * itself there: a proof that already passes proves nothing, a keep
 * must already hold, and a test that breaks in its own setup or runs no test
 * proves nothing. Null when there is nothing to run them with.
 */
async function provenOnBase(o: InspectionOptions, result: Inspection): Promise<{ runs: CriterionRun[]; unsound: string[] } | null> {
  if (!o.proofs || result.kind !== "written" || !result.baseCommit) return null;
  const runs = await runCriteria(o.proofs, result, o.testCommands, result.baseCommit, BASE_COPY, () => undefined);
  const keeps = await keptRules(result);
  const unsound = runs.flatMap((r): string[] => {
    const file = result.tests[r.ac_id] ?? r.ac_id;
    const seen = r.observed ? `; before any change it said:\n\n${r.observed.split("\n").slice(0, MAX_UNSOUND_LINES).map((l) => `    ${l}`).join("\n")}` : "";
    if (keeps.has(r.ac_id)) return r.outcome === "FAIL" ? [`${file} is a keep, but it does not hold before the change${seen}`] : [];
    // A rule over a place the change creates has nothing in scope before it; the gate judges it once the place exists.
    if (r.outcome === "PASS" && r.observed === NOTHING_IN_SCOPE) return [];
    if (r.outcome === "PASS") {
      const criterion = result.criteria.find((c) => c.ac_id === r.ac_id);
      const reads = criterion && readsAsKeep(criterion) ? `; ${r.ac_id} reads as a keep, so if it is one, list ${r.ac_id} in holdout/keeps.json and leave the test as it is` : "";
      return [`${file} already passes before any change, so it proves nothing about ${r.ac_id}: it must fail until the criterion holds, or be listed as a keep if the criterion is that something stays as it is${reads}`];
    }
    if (r.reason === "proof_broken") return [`${file} breaks in its own setup instead of checking ${r.ac_id}${seen}`];
    if (r.reason === "no_tests_ran") return [`${file} runs no test${seen}`];
    return [];
  });
  return { runs, unsound };
}

/** The inspection's tests that find what they check by listing a module's names (ACQA-17): what the inspector is told to correct. */
function probingProofs(result: Inspection): string[] {
  if (result.kind !== "written") return [];
  return Object.entries(result.tests).filter(([, file]) => !file.endsWith(RULE_SUFFIX)).flatMap(([acId, file]) => {
    const how = probedStructure(proofText(result.filesDir, file));
    return how.length > 0 ? [probedStructureText(file, acId, how)] : [];
  });
}

/**
 * What the inspection leaves out of what the ticket says done means: a
 * criterion with no holdout file named for it, a criterion the ticket states
 * that no drafted criterion `covers`, and a worked example (an input and its
 * output) that no holdout test or rule uses verbatim. Examples of a
 * criterion proven only by an existing check need no holdout proof.
 */
function carriedGaps(o: InspectionOptions, written: Extract<Inspection, { kind: "written" }>): CarriedGap[] {
  const untested = written.criteria.filter(inspected).filter((c) => !written.tests[c.ac_id]).map((c): CarriedGap => {
    const want = c.check === HOLDOUT_RULE_GATE ? `holdout/${c.ac_id}${RULE_SUFFIX}` : `a test file holdout/${c.ac_id}.<ext> or holdout/${c.ac_id}_test.<ext>`;
    return { kind: "test", text: `criterion ${c.ac_id} has no holdout file; write ${want}` };
  });
  return [...untested, ...carriedExamples(o, written)];
}

/** The ticket's criteria no drafted criterion covers, and its worked examples no holdout file uses. */
function carriedExamples(o: InspectionOptions, written: Extract<Inspection, { kind: "written" }>): CarriedGap[] {
  const source = Object.values(written.tests).map((f) => readFileSync(join(written.filesDir, f), "utf8")).join("\n");
  const unused = (texts: readonly string[]): CarriedGap[] => texts.flatMap((t) => workedExamples(t)).filter((e) => !usesExample(source, e))
    .map((e) => ({ kind: "example" as const, text: `the ticket's example ${e.text} is used by no holdout test or rule; use its values verbatim` }));
  if (!written.drafted) return unused(written.criteria.filter(inspected).map((c) => `${c.given} ${c.when} ${c.then}`));
  const stated = statedCriteria(o.issue.description);
  const covers = draftedCovers(written.filesDir, listFiles(written.filesDir));
  const setAside = new Set(notCriteria(written.filesDir).map((s) => s.line));
  const carriedBy = (n: number) => written.criteria.filter((c) => covers.get(c.ac_id)?.includes(n));
  const dropped = stated.flatMap((text, i): CarriedGap[] => (carriedBy(i + 1).length > 0 || setAside.has(i + 1) ? [] : [{ kind: "criterion", text: `criterion ${i + 1} the ticket states ("${text}") is carried by no entry of criteria.json; name it in that entry's "covers", or, if it is not a criterion, in ${NOT_CRITERIA_FILE} with why` }]));
  return [...dropped, ...unused(stated.filter((_t, i) => carriedBy(i + 1).some(inspected)))];
}

/** The lines the inspector set aside as not criteria (`holdout/not-criteria.json`: `[{ "line": 4, "why": "…" }]`); malformed entries are ignored, so the line counts as dropped. */
function notCriteria(filesDir: string): { line: number; why: string }[] {
  const path = listFiles(filesDir).find((p) => basename(p) === NOT_CRITERIA_FILE);
  if (!path) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(filesDir, path), "utf8"));
  } catch {
    // Not JSON: nothing is set aside, and every line it meant to set aside is named as dropped.
    return [];
  }
  return Array.isArray(raw) ? raw.flatMap((e: unknown) => {
    const { line, why } = (e ?? {}) as Record<string, unknown>;
    return typeof line === "number" && Number.isInteger(line) && line >= 1 && typeof why === "string" && why.trim() !== "" ? [{ line, why: why.trim().slice(0, 500) }] : [];
  }) : [];
}

/** The `covers` of each drafted criterion: the numbers (1-based) of the ticket's own criteria it carries. */
function draftedCovers(filesDir: string, files: readonly string[]): Map<string, number[]> {
  const path = files.find((p) => basename(p) === DRAFTED_CRITERIA_FILE);
  if (!path) return new Map();
  const entries = JSON.parse(readFileSync(join(filesDir, path), "utf8")) as { ac_id?: unknown; covers?: unknown }[];
  return new Map(entries.flatMap((e) => (typeof e.ac_id === "string" && Array.isArray(e.covers) ? [[e.ac_id, e.covers.filter((n): n is number => Number.isInteger(n))] as [string, number[]]] : [])));
}

class InspectionBudgetError extends Error {
  readonly failure_mode = "inspection.budget_exceeded";
}

/** The unit ended before it needed the inspection; the session was stopped and nothing it wrote is used. */
class InspectionStoppedError extends Error {
  readonly failure_mode = "inspection.unit_ended";
}

/**
 * Runs the inspector's session within its station budget: it is
 * stopped once it has made more tool calls than `max_tool_calls`, or run
 * past `time_limit_minutes`, and the inspection then fails typed, keeping
 * nothing it wrote. A session that ends within budget returns as it would.
 */
async function withinBudget<T>(o: InspectionOptions, path: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const budget = o.station.budget;
  const controller = new AbortController();
  let reason = "";
  let ended = false;
  const stop = (why: string): void => {
    if (controller.signal.aborted) return;
    reason = why;
    controller.abort();
  };
  const unitEnded = (): void => {
    ended = true;
    stop("the unit ended");
  };
  if (o.abort?.aborted) throw new InspectionStoppedError("the unit ended before the inspector was needed; nothing it wrote is used");
  o.abort?.addEventListener("abort", unitEnded, { once: true });
  let timer: NodeJS.Timeout | undefined;
  let calls = 0;
  // The session runs in the unit's sandbox when its runner has one, never on this host beside other organizations' work.
  o.live?.set(o.unitId, {
    recorder: {
      push: (line) => {
        const kind = activityOf(line)?.kind;
        if (budget && (kind === "tool_call" || kind === "command" || kind === "file_change") && ++calls > budget.maxToolCalls) stop(`made more than ${budget.maxToolCalls} tool calls`);
      },
      flush: () => undefined,
    },
    env: {},
    launch: (command, envNames, secrets) => (o.launchAt ? o.launchAt(path, command, envNames, secrets) : command),
    sandboxed: o.launchAt !== undefined && o.sandboxed === true,
    ...(o.unitContextProviders ? { contextProviders: o.unitContextProviders } : {}),
  });
  if (budget) timer = setTimeout(() => stop(`ran past ${budget.timeLimitMs / 60_000} minutes`), budget.timeLimitMs);
  try {
    return await run(controller.signal);
  } catch (err) {
    if (ended) throw new InspectionStoppedError("the unit ended before the inspector was needed; nothing it wrote is used");
    if (controller.signal.aborted) throw new InspectionBudgetError(`the inspector ${reason}, its budget; what it wrote by then is judged`);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    o.abort?.removeEventListener("abort", unitEnded);
    o.live?.delete(o.unitId);
    o.afterSession?.(path);
  }
}

/** The inspector's skill with the ticket and its criteria filled in; nothing else of the unit reaches the inspector. */
export function renderInstructions(skill: StationSkill, issue: Issue, criteria: readonly AcceptanceCriterion[] | null, checks: readonly string[] = [], commands: HoldoutCommands = { byFiles: [], fallback: null }, repository = ""): string {
  const list = criteria && criteria.length > 0
    ? criteria.map((c) => `- ${c.ac_id} (${c.priority}; ${inspected(c) ? (c.check === HOLDOUT_RULE_GATE ? "write a rule" : "write a test") : `proven by ${c.check}, write nothing`}${inspected(c) && readsAsKeep(c) ? `; ${KEEP_HINT}` : ""}): given ${c.given}, when ${c.when}, then ${c.then}`).join("\n")
    : "Not yet in terafactory's form. Whatever the ticket says done means, in its own words above, becomes your holdout/criteria.json first (step 6); each criterion the ticket states must be carried there.";
  const values: Record<string, string> = {
    unit_id: issue.identifier,
    title: issue.title,
    ticket: `${issue.title}\n\n${issue.description ?? ""}`.trim(),
    repository: repository.trim() || "Nothing is recorded of the repository yet: read AGENTS.md and its existing tests.",
    criteria: list,
    checks: checks.length > 0 ? checks.map((c) => `- ${c}`).join("\n") : "(none: the project requires no check yet)",
    first_ac_id: criteria?.[0]?.ac_id ?? "AC-1",
    test_commands: describeCommands(commands),
  };
  return renderStationSkill(skill, values);
}

/**
 * True when the inspector writes this criterion's proof: a holdout method, a
 * test the builder names (checked independently), or a criterion no check
 * proves yet. A bare required check proves its criterion itself (ADR-070).
 */
function inspected(c: AcceptanceCriterion): boolean {
  return isHoldoutGate(c.check) || c.check === NOT_ASSESSED || c.check_ref !== undefined;
}

/** Every path the session added, changed or removed, split by the station's write scope. */
function changedPaths(worktree: string, scope: readonly string[]): { inScope: string[]; outOfScope: string[] } {
  const status = execFileSync("git", ["status", "--porcelain", "-uall", "-z"], { cwd: worktree, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  const paths = status.split("\0").filter(Boolean).map((entry) => entry.slice(3));
  const within = (p: string) => scope.some((s) => {
    const root = normalize(s).replace(/\/+$/, "");
    return root === "." || p === root || p.startsWith(`${root}/`);
  });
  const inScope = paths.filter((p) => within(p) && existsSync(join(worktree, p)) && statSync(join(worktree, p)).isFile()).sort();
  return { inScope, outOfScope: paths.filter((p) => !inScope.includes(p)).sort() };
}

class DraftedCriteriaError extends Error {
  readonly failure_mode = "inspection.criteria_invalid";
}

/**
 * The inspector's drafted `criteria.json`, each marked drafted_by inspector:
 * a behaviour or rule is proven by the holdout gates; a criterion the code
 * already meets and must keep (method `check`) by the required check it names.
 */
function draftedCriteria(filesDir: string, inScope: readonly string[], checks: readonly string[]): AcceptanceCriterion[] {
  const path = inScope.find((p) => basename(p) === DRAFTED_CRITERIA_FILE);
  if (!path) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(filesDir, path), "utf8"));
  } catch (err) {
    throw new DraftedCriteriaError(`${DRAFTED_CRITERIA_FILE} is not JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(raw)) throw new DraftedCriteriaError(`${DRAFTED_CRITERIA_FILE} is not an array of criteria`);
  const seen = new Set<string>();
  return raw.map((c: unknown, i) => {
    const { ac_id, given, when, then, priority, method, check: named } = (c ?? {}) as Record<string, unknown>;
    // A kept criterion that names no check is proven by the project's one command check, when it has exactly one.
    const commandChecks = checks.filter((g) => g.startsWith(COMMAND_GATE_PREFIX));
    const check = method === "check" && named === undefined && commandChecks.length === 1 ? commandChecks[0] : named;
    const text = (v: unknown) => typeof v === "string" && v.trim() !== "";
    if (typeof ac_id !== "string" || !AC_ID.test(ac_id) || seen.has(ac_id) || !text(given) || !text(when) || !text(then) || typeof priority !== "string" || !PRIORITIES.has(priority) || (method !== undefined && method !== "behaviour" && method !== "rule" && method !== "check") || (method === "check" && (typeof check !== "string" || !checks.includes(check)))) {
      throw new DraftedCriteriaError(`${DRAFTED_CRITERIA_FILE} entry ${i + 1}${typeof ac_id === "string" ? ` (${ac_id})` : ""} needs a unique ac_id, given, when, then, a priority of must, should or could, and a method of behaviour, rule, or check with one of the project's checks (${checks.join(", ") || "none"})`);
    }
    seen.add(ac_id);
    const base = { ac_id, given: given as string, when: when as string, then: then as string, priority: priority as AcceptanceCriterion["priority"], drafted_by: "inspector" as const };
    return method === "check" ? { ...base, check: check as string } : { ...base, check: method === "rule" ? HOLDOUT_RULE_GATE : HOLDOUT_TEST_GATE, check_ref: ac_id };
  });
}

export interface HoldoutGateOptions {
  readonly store: EvidenceStore;
  readonly policy: TrustedPolicy;
  readonly consumerRoot: string;
  /** The builder's worktree: the commit copy is made from its repository, never inside it. */
  readonly worktree: string;
  readonly subject: EvidenceSubject;
  readonly inspection: Inspection;
  readonly station: string;
  readonly runId: string;
  readonly unitId: string;
  readonly traceId: string;
  readonly attemptNo: number;
  readonly timeoutMs: number;
  /** The ticket's text: a name it gives is the builder's to provide, never one the inspector invented. */
  readonly ticket?: string;
  /** A person approved the criteria the inspector drafted: until then they are evidence, never a red for the builder. */
  readonly criteriaApproved?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  /** Runs the holdout tests where the unit's runner runs sessions; on this host when absent. */
  readonly exec?: GateExec;
  /** Starts a holdout copy's own services, fresh for its run; absent where none can be started. */
  readonly services?: (copy: string) => ServiceProvider;
  /** The copies run on a network of their unit's own (a sandbox): their services need no turn on this machine's ports. */
  readonly servicesIsolated?: boolean;
  /** The project's secrets the inspector declares, by name: given to its holdout setup and tests. */
  readonly secrets?: (names: readonly string[]) => Readonly<Record<string, string>>;
}

/** Why a criterion's proof decided nothing, or ran in a way the report names. */
export type UndecidedReason = NonNullable<CriterionRun["reason"]>;

interface CriterionRun {
  readonly ac_id: string;
  readonly outcome: GateOutcome;
  readonly observed?: string;
  readonly reason?: "test_missing" | "not_configured" | "timed_out" | "rule_invalid" | "passes_on_base" | "base_not_run" | "setup_failed" | "not_kept" | "no_tests_ran" | "proof_broken" | "tool_missing" | "criteria_unapproved" | "dependency_missing" | "host_unreachable" | "stack_unsupported";
  /** The same proof's outcome on the base revision, when it ran there (ADR-071). */
  readonly base?: GateOutcome;
  /** What a proof of criteria nobody approved yet showed, held until a person approves them. */
  readonly held?: GateOutcome;
  /** The gate whose record carries this criterion's outcome. */
  readonly gate: typeof HOLDOUT_TEST_GATE | typeof HOLDOUT_RULE_GATE;
  /** A rule that guards what the change keeps: held before and after, so it proves nothing about the change. */
  readonly kept?: true;
  /** Why the test failed, read from its output. */
  readonly failure?: TestFailure;
  /** Why the same test failed on the base revision, when it did. */
  readonly base_failure?: TestFailure;
}

/**
 * The holdout gates for one attempt: the inspector's tests and rules on a
 * copy of the attempt's commit, one outcome per criterion. Each gate a
 * criterion names (`holdout.acceptance`, `holdout.rule`) gets one evidence
 * record with its criteria's results in `summary.tests`, so a criterion is
 * judged by its own proof; `holdout.acceptance` is recorded for every
 * inspection that has a test to run or failed. Returns the records and the builder's feedback: the
 * unmet criteria and what was observed, never the tests or rules.
 */
export async function runHoldoutGate(o: HoldoutGateOptions): Promise<{ readonly records: readonly EvidenceRecord[]; readonly feedback: string; readonly invented: string; readonly erroring: string }> {
  const commands = holdoutCommands(o.policy.config, gateRunners(o));
  const proven = o.inspection.kind === "written" ? o.inspection.criteria.filter(inspected) : [];
  const ruled = proven.some((c) => c.check === HOLDOUT_RULE_GATE);
  // A unit whose criteria are all rules has no test to record; any other inspection records holdout.acceptance, its NOT_RUN included.
  const gates = ruled && proven.every((c) => c.check === HOLDOUT_RULE_GATE) ? [HOLDOUT_RULE_GATE] : ruled ? [HOLDOUT_TEST_GATE, HOLDOUT_RULE_GATE] : [HOLDOUT_TEST_GATE];
  let all: Promise<CriterionRun[]> | undefined;
  let setup: HoldoutSetupRun | undefined;
  const runs = () => (all ??= o.inspection.kind === "written" ? redGreen(o, o.inspection, commands, (s) => (setup = s)).then((r) => unapproved(o, r)) : Promise.resolve([]));
  const records: EvidenceRecord[] = [];
  for (const gate of gates) {
    records.push(await runGate(
      o.store,
      {
        trace_id: o.traceId, run_id: o.runId, unit_id: o.unitId, attempt_no: o.attemptNo, gate_id: gate, station: o.station,
        required: o.policy.config.certify.required_gates.includes(gate),
        subject: o.subject,
        producer: { command: gate === HOLDOUT_RULE_GATE ? "terafactory holdout rule" : producerCommand(commands), tool: { name: "terafactory", version: terafactoryVersion() }, environment_id: environmentFingerprint(currentEnvironment()), policy_digest: o.policy.digest },
        inputs: [],
        freshness_ttl_s: o.policy.config.certify.freshness_ttl_s,
      },
      async (): Promise<GateRunResult> => {
        if (o.inspection.kind === "failed") return { outcome: "NOT_RUN", summary: { reason: "inspection_failed", failure_mode: o.inspection.failure_mode, detail: o.inspection.detail } };
        const mine = (await runs()).filter((r) => r.gate === gate);
        const results: TestResult[] = mine.map((r) => ({ name: r.ac_id, outcome: r.outcome === "PASS" ? "PASS" : r.outcome === "FAIL" ? "FAIL" : "NOT_RUN" }));
        return {
          outcome: overall(mine),
          summary: {
            criteria: mine.map((r) => ({ ac_id: r.ac_id, outcome: r.outcome, ...(r.base ? { base: r.base } : {}), ...(r.kept ? { kept: true } : {}), ...(r.held ? { held: r.held } : {}), ...(r.reason ? { reason: r.reason } : {}), ...(r.observed ? { observed: r.observed } : {}) })),
            drafted_criteria: o.inspection.drafted,
            tests: { format: "none", status: "parsed", results },
            ...(setup && gate === HOLDOUT_TEST_GATE ? { setup: { ...setup } } : {}),
          },
        };
      },
    ));
  }
  return { records, feedback: holdoutFeedback(o.inspection, await runs()), invented: inventedInProofs(o, await runs()), erroring: erroringProofs(o.inspection, await runs()) };
}

/**
 * Criteria the inspector drafted for a ticket that stated none decide
 * nothing until a person approves them: their failures
 * and passes are recorded as evidence (INCONCLUSIVE `criteria_unapproved`,
 * with what it showed as `held`), never sent to the builder, and hold
 * certification for the approval. Criteria put into form from the ticket's
 * own stated words decide at once (ADR-095).
 */
function unapproved(o: HoldoutGateOptions, runs: readonly CriterionRun[]): CriterionRun[] {
  if (o.inspection.kind !== "written" || !o.inspection.drafted || o.criteriaApproved === true) return [...runs];
  // Held only where the ticket stated no criteria at all: criteria put into form from the ticket's own words carry its meaning, so their passes count and their failures go to the builder (ADR-095).
  const invented = o.ticket === undefined || statedCriteria(o.ticket).length === 0;
  return runs.map((r) => (invented && (r.outcome === "FAIL" || r.outcome === "PASS") ? { ...r, outcome: "INCONCLUSIVE", reason: "criteria_unapproved", held: r.outcome } : r));
}

/**
 * Failing tests that raised the same error before the change as after it
 *: they never reached what they check, so they say nothing about
 * the change and are the inspector's to revise. "" when none. An error only
 * after the change, or a failed assertion, stays the builder's.
 */
export function erroringProofs(inspection: Inspection, runs: readonly CriterionRun[]): string {
  if (inspection.kind !== "written") return "";
  const errors = runs.filter((r) => r.outcome === "FAIL" && r.gate === HOLDOUT_TEST_GATE && r.failure?.kind === "error");
  const same = errors.filter((r) => r.base_failure && sameFailure(r.failure!, r.base_failure));
  // An error raised in the proof's own code, not an assertion and not the project's: the inspector's to look at before a builder round is spent on it (boutique #20).
  const own = errors.filter((r) => !same.includes(r) && inspection.tests[r.ac_id] !== undefined && raisedInProof(r.failure!, inspection.tests[r.ac_id]!));
  return [
    ...same.map((r) => `- ${inspection.tests[r.ac_id] ?? r.ac_id} (${r.ac_id}) fails the same way before and after the change, before it checks anything: ${failureText(r.failure!).replace(/\n/g, "; ")}`),
    ...own.map((r) => `- ${inspection.tests[r.ac_id]} (${r.ac_id}) raised an error in its own code, not in an assertion: ${failureText(r.failure!).replace(/\n/g, "; ")}. If the change's answer caused it, the proof is right: keep it. If your test reads a value it built itself wrongly, correct the test`),
  ].join("\n");
}

/**
 * Whether a failure was raised in the proof file itself: its innermost frame
 * in the project's files is the proof's (boutique #20: `TypeError: out.codes
 * is not iterable` at holdout/AC-4.test.js, reading the proof's own parse of
 * a child process's output). An error in the project's code stays the change's.
 */
export function raisedInProof(failure: TestFailure, proofFile: string): boolean {
  const innermost = failure.frames.at(-1)?.split(":")[0];
  return innermost !== undefined && (innermost === proofFile || innermost.endsWith(`/${proofFile}`) || proofFile.endsWith(`/${innermost}`));
}

/**
 * Failing proofs that import names, or require file names, that the ticket,
 * the repository and the change all lack, or that list a module's names to
 * find what they check: the inspector's to correct (ACQA-12 for a
 * file name, ACQA-17 for a listing). "" when none.
 */
function inventedInProofs(o: HoldoutGateOptions, runs: readonly CriterionRun[]): string {
  if (o.inspection.kind !== "written") return "";
  const written = o.inspection;
  const failing = runs.filter((r) => r.outcome === "FAIL" && r.gate === HOLDOUT_TEST_GATE && written.tests[r.ac_id]);
  const names = failing.flatMap((r) => {
    const file = written.tests[r.ac_id]!;
    const found = inventedNames(proofText(written.filesDir, file), file, o.worktree, o.ticket ?? "");
    return found.length > 0 ? [{ ac_id: r.ac_id, file, names: found }] : [];
  });
  const paths = failing.flatMap((r) => {
    const file = written.tests[r.ac_id]!;
    const found = inventedPaths(proofText(written.filesDir, file), file, o.worktree, o.ticket ?? "");
    return found.length > 0 ? [{ ac_id: r.ac_id, file, paths: found }] : [];
  });
  // A failing proof that lists a module's names to find what it checks fails on how the change is built, not on what it does (ACQA-17).
  const probing = failing.flatMap((r) => {
    const file = written.tests[r.ac_id]!;
    const how = probedStructure(proofText(written.filesDir, file));
    return how.length > 0 ? [`- ${probedStructureText(file, r.ac_id, how)}.`] : [];
  });
  return [...(names.length > 0 ? [inventedText(names, o.worktree)] : []), ...(paths.length > 0 ? [inventedPathText(paths)] : []), ...probing].join("\n");
}

/**
 * The runners the gate runs the hidden tests with: detected afresh from the base the inspector worked on, so a release
 * that corrects a runner corrects the next check of a kept inspection too (ADR-097); still read from the base, never the
 * change (FR-CERT-01). Those kept with the inspection when the base cannot be read; none when the policy declares its own.
 */
export function gateRunners(o: Pick<HoldoutGateOptions, "inspection" | "policy" | "consumerRoot">): StationTestCommand[] {
  if (o.inspection.kind !== "written") return [];
  const kept = [...(o.inspection.runners ?? [])];
  if (!o.inspection.baseCommit || holdoutCommandsDeclared(o.policy.config)) return kept;
  try {
    return detectHoldoutRunners(o.consumerRoot, o.inspection.baseCommit).flatMap((r) => (r.command ? [r.command] : []));
  } catch {
    // The base is not readable here (a shallow copy): the runners the inspection was written for.
    return kept;
  }
}

/** The inspector's `setup_command`, else the project's `install` check, else the install steps the holdout files in `root` need; null when there are none. */
function holdoutSetup(policy: TrustedPolicy, root: string, files: readonly string[] = []): string | null {
  const station = policy.config.factory.stations.find((s) => s.role === "inspector");
  if (station?.setup_command) return station.setup_command;
  const install = Object.hasOwn(policy.config.project.commands, "install") ? policy.config.project.commands["install"]!.run.trim() : "";
  if (install !== "") return install;
  return setupFromChecks(policy.config.project.commands, files, root);
}

// Which install steps a holdout file needs, by its language: a Python test needs the Python dependencies, not the dashboard's.
const SETUP_FOR: readonly (readonly [RegExp, RegExp])[] = [
  [/\.py$/, /\b(poetry|pip3?|uv|pipenv|pdm|python3?)\b/],
  [/\.(m?[jt]sx?|cjs)$/, /\b(npm|pnpm|yarn|bun|corepack)\b/],
  [/\.rb$/, /\b(bundle|gem)\b/],
  [/\.php$/, /\bcomposer\b/],
  [/\.exs?$/, /\bmix\b/],
];

/**
 * The install steps of the project's own checks (those marked setup, as its
 * CI prepares a machine) that the holdout files' languages need, each in
 * its folder; null when there are none (ACQA-81's hidden tests ran
 * in a copy with no dependencies, "Command not found: pytest").
 */
export function setupFromChecks(commands: Readonly<Record<string, ProjectCheck>>, files: readonly string[], root?: string): string | null {
  const wanted = SETUP_FOR.filter(([file]) => files.some((f) => file.test(f))).map(([, step]) => step);
  if (wanted.length === 0) return null;
  const steps = Object.values(commands).flatMap((c) => (c.steps ?? []).filter((s) => s.setup && wanted.some((w) => w.test(s.run))));
  const inDir = (dir: string, run: string): string => (dir !== "." ? `(cd ${shellQuote(dir)} && ${run})` : `(${run})`);
  // A test beside a manifest no check installs (a service the CI never builds) gets that folder's own install (ADR-095).
  const own = root === undefined ? [] : manifestInstalls(root, files).filter((m) => !steps.some((s) => (s.dir || ".") === m.dir && m.step.test(s.run)));
  const lines = [...new Set([...steps.map((s) => inDir(s.dir || ".", s.run.trim())), ...own.map((m) => inDir(m.dir, m.run))])];
  return lines.length === 0 ? null : `set -e\n${lines.join("\n")}`;
}

// A Python folder's install, by the lockfile or requirements it keeps; else by its pyproject.toml (pyprojectInstall).
const PYTHON_INSTALLS: readonly (readonly [file: string, install: string])[] = [
  ["poetry.lock", "poetry install --no-interaction"],
  ["uv.lock", "uv sync"],
  // A distribution's own Python refuses a system-wide install (PEP 668: externally-managed-environment); the holdout copy is
  // throwaway, so it may. pytest comes too: the hidden tests run on it whether or not the folder's requirements name it (ADR-097).
  ["requirements.txt", "PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install -q -r requirements.txt pytest"],
];

// The extras a project keeps its test tools in, by the names PEP 621 projects use for them.
const TEST_EXTRAS: ReadonlySet<string> = new Set(["test", "tests", "testing", "dev"]);

/**
 * A folder's install from its pyproject.toml alone, as a new project has it
 * before setup's checks name an install (demo-test's hidden tests
 * found no pytest): the dependencies and test extras it declares, not the
 * project itself, which a flat layout may not build. uv reads them from the
 * file; pip, where uv is absent, installs the project with them. Null when
 * the file declares no [project].
 */
function pyprojectInstall(root: string, dir: string): string | null {
  const path = join(root, dir, "pyproject.toml");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  if (!/^\[project\]\s*$/m.test(text)) return null;
  const optional = /^\[project\.optional-dependencies\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? "";
  const extras = [...optional.matchAll(/^([A-Za-z0-9_.-]+)\s*=/gm)].map((m) => m[1]!).filter((e) => TEST_EXTRAS.has(e.toLowerCase()));
  const uvExtras = extras.map((e) => ` --extra ${e}`).join("");
  const pipTarget = shellQuote(extras.length > 0 ? `.[${extras.join(",")}]` : ".");
  return `if command -v uv >/dev/null 2>&1; then uv pip install -q $([ -n "\${VIRTUAL_ENV:-}" ] || echo --system --break-system-packages) -r pyproject.toml${uvExtras} pytest; else PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install -q ${pipTarget} pytest; fi`;
}

/**
 * A Node install, then the same install without its packages' build scripts when it fails: a native add-on a test
 * never loads (a profiler's `node-gyp rebuild`) must not leave every test of the folder unrun (ADR-097, QA #2).
 */
function withoutBuildScripts(install: string): string {
  return `{ ${install} || ${install} --ignore-scripts; }`;
}

const PHP_INSTALL = "composer install --no-interaction --no-progress --prefer-dist";
// Hex and rebar first: a fresh Elixir home has neither, and deps.get asks for them interactively otherwise.
const ELIXIR_INSTALL = "mix local.hex --force && mix local.rebar --force && mix deps.get";
// A Python test with no Python manifest above it (a service in another language) still runs on pytest.
const PYTEST_ALONE = "PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install -q pytest";

/** A folder's install for a holdout file of `file`'s language, by the manifest it keeps there; null when it keeps none. */
function folderInstall(root: string, dir: string, file: string): string | null {
  const has = (name: string): boolean => existsSync(join(root, dir, name));
  if (file.endsWith(".py")) return PYTHON_INSTALLS.find(([f]) => has(f))?.[1] ?? pyprojectInstall(root, dir);
  if (file.endsWith(".rb")) return has("Gemfile") ? RUBY_INSTALL : null;
  if (file.endsWith(".php")) return has("composer.json") ? PHP_INSTALL : null;
  if (/\.exs?$/.test(file)) return has("mix.exs") ? ELIXIR_INSTALL : null;
  return has("package.json") ? withoutBuildScripts(installFor(root, dir)) : null;
}

/** For each holdout file, the install of the nearest folder above it with its language's manifest, in `root`; pytest alone for a Python one with none. */
function manifestInstalls(root: string, files: readonly string[]): { readonly dir: string; readonly run: string; readonly step: RegExp }[] {
  const found = new Map<string, { readonly dir: string; readonly run: string; readonly step: RegExp }>();
  for (const file of files) {
    const step = SETUP_FOR.find(([lang]) => lang.test(file))?.[1];
    if (!step) continue;
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      const run = folderInstall(root, dir, file) ?? (dir === "." && file.endsWith(".py") ? PYTEST_ALONE : null);
      if (run !== null) {
        found.set(`${dir}\0${run}`, { dir, run, step });
        break;
      }
      if (dir === ".") break;
    }
  }
  return [...found.values()];
}

/** How the holdout.acceptance gate runs one holdout file (`{file}`, its path from the repository root). */
export interface HoldoutCommands {
  /** The inspector's `test_commands`, else the runners detected from the base revision (ADR-083): the first whose glob matches the file runs it. */
  readonly byFiles: readonly StationTestCommand[];
  /** Any other file: `test_command` of the inspector, else the check named `test_unit` followed by the file; null when neither is set. */
  readonly fallback: string | null;
  /** The fallback is the inspector's own test_command, a person's choice, not the test_unit check guessed for any file. */
  readonly fallbackDeclared?: boolean;
}

/**
 * The inspector's holdout commands in `config`. A check that runs a whole CI
 * job cannot take one file, so no check but `test_unit` is guessed.
 */
export function holdoutCommands(config: LoadedConfig, detected: readonly StationTestCommand[] = []): HoldoutCommands {
  const station = config.factory.stations.find((s) => s.role === "inspector");
  const test = Object.hasOwn(config.project.commands, "test_unit") ? config.project.commands["test_unit"]!.run.trim() : "";
  // A policy that declares how its files run is followed; detection fills in only where it says nothing (ADR-083).
  const declared = (station?.test_commands?.length ?? 0) > 0 || station?.test_command !== null && station?.test_command !== undefined;
  return { byFiles: station?.test_commands ?? (declared ? [] : detected), fallback: station?.test_command ?? (test === "" ? null : `${test} {file}`), ...(station?.test_command ? { fallbackDeclared: true } : {}) };
}

/** True when the policy says how holdout files run, so nothing is detected for it. */
export function holdoutCommandsDeclared(config: LoadedConfig): boolean {
  const station = config.factory.stations.find((s) => s.role === "inspector");
  return (station?.test_commands?.length ?? 0) > 0 || (station?.test_command !== null && station?.test_command !== undefined);
}

/** The command that runs `file`, `{file}` still in it, and where it runs; null when none is configured for it. */
function commandFor(commands: HoldoutCommands, file: string): { readonly run: string; readonly dir: string } | null {
  const match = commands.byFiles.find((c) => globToRegExp(c.files).test(file));
  if (match) return { run: match.run, dir: match.dir ?? "." };
  return commands.fallback === null ? null : { run: commands.fallback, dir: "." };
}

/** The holdout record's producer: every command a holdout file may be run with. */
function producerCommand(commands: HoldoutCommands): string {
  return [...commands.byFiles.map((c) => c.run), ...(commands.fallback !== null ? [commands.fallback] : [])].join("\n");
}

/** For the inspector: the exact command each kind of holdout file is run with. */
function describeCommands(commands: HoldoutCommands): string {
  const lines = commands.byFiles.map((c) => {
    const root = globRoot(c.files);
    const where = root !== "" && root !== "holdout/" ? `, so write these under \`${root}\`` : "";
    return `- a file matching \`${c.files}\`: \`${c.run}\`${c.dir ? ` run in \`${c.dir}/\` with {file} relative to it` : ""}${where}`;
  });
  if (commands.fallback !== null) lines.push(`- ${lines.length > 0 ? "any other file" : "every file"}: \`${commands.fallback}\``);
  return lines.length > 0 ? lines.join("\n") : "(none configured: a holdout test cannot run, so prefer a rule where the criterion allows one)";
}

/** True when the run ran no test at all: it says nothing about the criterion either way. */
export function ranNoTests(exitCode: number, rawOutput: string): boolean {
  const output = stripAnsi(rawOutput);
  return (exitCode === PYTEST_NO_TESTS && /pytest|collected 0 items/i.test(output)) || NO_TESTS_RAN.some((p) => p.test(output));
}

/**
 * The proof on the attempt's commit, judged against the same proof on the
 * base (ADR-071 D1): a criterion passes only if its proof fails there and
 * passes here. One that already passes on the base shows nothing about the
 * change (INCONCLUSIVE `passes_on_base`); a base run that decided nothing
 * leaves it INCONCLUSIVE `base_not_run`. A rule that `keeps` something
 * must hold on both and is marked kept; one that did not hold on the base
 * describes a change, not a keep, and is INCONCLUSIVE `not_kept`,
 * whether or not it holds after the change.
 * The base runs once per unit, kept beside the inspection.
 */
async function redGreen(o: HoldoutGateOptions, inspection: Extract<Inspection, { kind: "written" }>, commands: HoldoutCommands, setupSeen: (s: HoldoutSetupRun) => void): Promise<CriterionRun[]> {
  const change = await runCriteria(o, inspection, commands, o.subject.commit, CHANGE_COPY, setupSeen);
  const base = await baseRuns(o, inspection, commands);
  const keeps = await keptRules(inspection);
  return change.map((r) => {
    const b = base.get(r.ac_id);
    // A keep that did not hold before the change either is a broken rule, never the builder's to fix (AW-100).
    if (r.outcome === "FAIL" && keeps.has(r.ac_id) && b?.outcome === "FAIL") return { ...r, outcome: "INCONCLUSIVE", base: "FAIL", reason: "not_kept" };
    // How it failed before the change, to tell a test that errors either way from a change that broke something.
    if (r.outcome === "FAIL" && b?.outcome === "FAIL") return { ...r, base: "FAIL", ...(b.failure ? { base_failure: b.failure } : {}) };
    if (r.outcome !== "PASS") return r;
    if (keeps.has(r.ac_id) && b?.outcome === "PASS") return { ...r, base: "PASS", kept: true };
    if (keeps.has(r.ac_id) && b?.outcome === "FAIL") return { ...r, outcome: "INCONCLUSIVE", base: "FAIL", reason: "not_kept" };
    if (b?.outcome === "FAIL") return { ...r, base: "FAIL" };
    // A rule over a place the change creates: nothing was in scope before it, something is now and the rule holds there.
    if (b?.outcome === "PASS" && b.observed === NOTHING_IN_SCOPE && r.observed !== NOTHING_IN_SCOPE) return { ...r, base: "FAIL" };
    if (b?.outcome === "PASS") return { ...r, outcome: "INCONCLUSIVE", base: "PASS", reason: "passes_on_base" };
    return { ...r, outcome: "INCONCLUSIVE", ...(b ? { base: b.outcome } : {}), reason: "base_not_run" };
  });
}

/** The criteria that keep something: a rule declaring `keeps`, or a test-proven criterion listed in `holdout/keeps.json`. */
async function keptRules(inspection: Extract<Inspection, { kind: "written" }>): Promise<Set<string>> {
  const keeps = new Set<string>();
  for (const c of inspection.criteria.filter((c) => c.check === HOLDOUT_RULE_GATE || provenByRule(inspection, c.ac_id))) {
    const file = inspection.tests[c.ac_id];
    const loaded = file ? await loadRule(join(inspection.filesDir, file), c.ac_id) : null;
    if (loaded?.ok && loaded.rule.keeps === true) keeps.add(c.ac_id);
  }
  const listed = new Set(keptTests(inspection.filesDir));
  for (const c of inspection.criteria.filter((c) => c.check === HOLDOUT_TEST_GATE)) if (listed.has(c.ac_id)) keeps.add(c.ac_id);
  return keeps;
}

/** The ids `holdout/keeps.json` lists; anything else in it is ignored, so an unlisted criterion is judged red-green. */
function keptTests(filesDir: string): string[] {
  const path = listFiles(filesDir).find((p) => basename(p) === KEEPS_FILE);
  if (!path) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(filesDir, path), "utf8"));
  } catch {
    // Not JSON: no test is kept, and each is judged as proof of the change.
    return [];
  }
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
}

/** The inspector's proof on the base revision, run once and kept in `base.json` beside the inspection. */
async function baseRuns(o: ProofRunOptions, inspection: Extract<Inspection, { kind: "written" }>, commands: HoldoutCommands): Promise<Map<string, CriterionRun>> {
  const kept = join(inspection.filesDir, "..", BASE_RUNS);
  if (existsSync(kept)) {
    const runs = JSON.parse(readFileSync(kept, "utf8")) as CriterionRun[];
    // A base run kept from before a criterion had a proof (one a release since reads, ADR-097), or one the machine
    // kept from deciding (kept from a sandbox that refused the install, every later attempt was base_not_run), is made again.
    const stale = runs.some((r) => (r.reason === "test_missing" && inspection.tests[r.ac_id]) || (r.reason !== undefined && BASE_MACHINE_FAULTS.has(r.reason)));
    if (!stale) return new Map(runs.map((r) => [r.ac_id, r]));
  }
  // An inspection kept from before its base was recorded has nothing to compare with.
  if (!inspection.baseCommit) return new Map();
  const runs = await runCriteria(o, inspection, commands, inspection.baseCommit, BASE_COPY, () => undefined);
  atomicWriteFileSync(kept, JSON.stringify(runs, null, 2) + "\n");
  return new Map(runs.map((r) => [r.ac_id, r]));
}

/** How the holdout copy's dependencies were set up for an attempt: installed, or reused from an earlier attempt with the same lockfiles. */
interface HoldoutSetupRun {
  readonly ms: number;
  readonly reused: boolean;
}

/** `runtime/holdout-worktrees/<unit>-<label>`: outside every station's worktree. */
function holdoutCopyPath(consumerRoot: string, unitId: string, label: string): string {
  return join(runtimeDir(consumerRoot), "holdout-worktrees", `${unitId.replace(/[^A-Za-z0-9._-]/g, "_")}-${label}`);
}

/** Removes the unit's holdout copies once its pass ends; a copy kept across attempts goes with its unit. */
export function removeHoldoutCopies(consumerRoot: string, unitId: string): void {
  for (const label of [CHANGE_COPY, BASE_COPY]) {
    const copy = holdoutCopyPath(consumerRoot, unitId, label);
    if (existsSync(copy)) git(consumerRoot, ["worktree", "remove", "--force", copy]);
    rmSync(`${copy}${SETUP_MARK}`, { force: true });
  }
}

/** What a setup's result depends on: the command and every dependency manifest and lockfile at `commit`. */
function setupDigest(copy: string, commit: string, setup: string): string {
  const manifests = git(copy, ["ls-tree", "-r", commit]).split("\n").filter((l) => DEPENDENCY_FILES.test(l.slice(l.indexOf("\t") + 1)));
  return `sha256:${createHash("sha256").update(setup).update("\0").update(manifests.join("\n")).digest("hex")}`;
}

/**
 * The inspector's tests and rules on `commit`, in a copy of it with the
 * holdout files added. The change's copy is kept across the unit's
 * attempts and moved to each commit, so the setup (its dependency install)
 * runs again only when the setup command or a dependency manifest or
 * lockfile changed; the base's copy is used once.
 */
/** Why a criterion has no proof, when the inspection dropped it: the words the report shows beside "not run". */
function droppedNote(inspection: Extract<Inspection, { kind: "written" }>, acId: string): { observed?: string } {
  try {
    const notes = JSON.parse(readFileSync(join(dirname(inspection.filesDir), DROPPED_PROOFS), "utf8")) as Record<string, unknown>;
    return typeof notes[acId] === "string" ? { observed: `its proof was dropped: ${notes[acId] as string}` } : {};
  } catch {
    // No note: the criterion simply has no file.
    return {};
  }
}

async function runCriteria(o: ProofRunOptions, inspection: Extract<Inspection, { kind: "written" }>, commands: HoldoutCommands, commit: string, label: string, setupSeen: (s: HoldoutSetupRun) => void): Promise<CriterionRun[]> {
  // On this machine the copy waits its turn for the services' ports, as checks do.
  return withServicePorts(o.services && !o.servicesIsolated ? imageNeeds(o.policy) : [], () => runCriteriaNow(o, inspection, commands, commit, label, setupSeen));
}

async function runCriteriaNow(o: ProofRunOptions, inspection: Extract<Inspection, { kind: "written" }>, commands: HoldoutCommands, commit: string, label: string, setupSeen: (s: HoldoutSetupRun) => void): Promise<CriterionRun[]> {
  const copy = holdoutCopyPath(o.consumerRoot, o.unitId, label);
  // Both copies are kept for the unit, so the base is not checked out and installed again for every proof run and revision (QA 2026-10-16); they go with the unit.
  const keep = label === CHANGE_COPY || label === BASE_COPY;
  const mark = `${copy}${SETUP_MARK}`;
  if (keep && existsSync(join(copy, ".git"))) git(copy, ["checkout", "--force", "--detach", commit]);
  else {
    rmSync(copy, { recursive: true, force: true });
    rmSync(mark, { force: true });
    git(o.worktree, ["worktree", "prune"]);
    mkdirSync(join(copy, ".."), { recursive: true });
    git(o.worktree, ["worktree", "add", "--detach", copy, commit]);
  }
  // The copy's own services, fresh for this run: never one the other copy or a check can see.
  const needs = imageNeeds(o.policy);
  const services = o.services && needs.length > 0 ? await o.services(label).start(needs, (ns) => unreachableNeeds(ns, copy, o.env ?? process.env, o.exec)) : undefined;
  // The inspector's declared secrets, and no others, join the copy's environment.
  const declared = o.policy.config.factory.stations.find((s) => s.role === "inspector")?.secrets ?? [];
  const base = { ...(o.env ?? process.env), ...(declared.length > 0 && o.secrets ? o.secrets(declared) : {}) };
  const env = services ? services.env(base) : base;
  try {
    cpSync(inspection.filesDir, copy, { recursive: true });
    const sources = sourceLines(inspection.filesDir);
    // A fresh copy has none of the project's dependencies: the setup installs them once, before any test.
    const setup = holdoutSetup(o.policy, copy, Object.values(inspection.tests));
    const tested = inspection.criteria.filter(inspected).filter((c) => c.check !== HOLDOUT_RULE_GATE && !provenByRule(inspection, c.ac_id));
    if (setup !== null && tested.length > 0) {
      const digest = setupDigest(copy, commit, setup);
      const started = Date.now();
      if (keep && existsSync(mark) && readFileSync(mark, "utf8").trim() === digest) {
        setupSeen({ ms: 0, reused: true });
      } else {
        rmSync(mark, { force: true });
        const first = await (o.exec ?? runShell)(setup, copy, o.timeoutMs, env);
        // An install that failed once (a registry's blip) is tried again before any criterion is left untested.
        const ran = first.timedOut || first.exitCode !== 0 ? await (o.exec ?? runShell)(setup, copy, o.timeoutMs, env) : first;
        setupSeen({ ms: Date.now() - started, reused: false });
        if (ran.timedOut || ran.exitCode !== 0) {
        // The environment, not the change, failed: no criterion is judged on it.
        const why = observedOutput(redactText(ran.output), sources, "");
        const untested: CriterionRun[] = tested.map((c) => ({ ac_id: c.ac_id, gate: HOLDOUT_TEST_GATE, outcome: "INCONCLUSIVE", reason: "setup_failed", ...(why ? { observed: why } : {}) }));
        return [...untested, ...(await rulesOnly(copy, inspection))];
        }
        if (keep) atomicWriteFileSync(mark, `${digest}\n`);
      }
    }
    const runs: CriterionRun[] = [];
    for (const c of inspection.criteria.filter(inspected)) {
      const gate = c.check === HOLDOUT_RULE_GATE ? HOLDOUT_RULE_GATE : HOLDOUT_TEST_GATE;
      const file = inspection.tests[c.ac_id];
      if (!file) {
        runs.push({ ac_id: c.ac_id, gate, outcome: "NOT_RUN", reason: "test_missing", ...droppedNote(inspection, c.ac_id) });
        continue;
      }
      if (gate === HOLDOUT_RULE_GATE || provenByRule(inspection, c.ac_id)) {
        // Recorded under the criterion's own gate, which the certificate reads it from.
        runs.push({ ...(await ruleRun(copy, c.ac_id, file)), gate });
        continue;
      }
      // A test in a stack no sandbox carries yet is the machine's to leave unrun, said with the stack, never run by a guessed check.
      const unsupported = !commands.fallbackDeclared && !commands.byFiles.some((x) => globToRegExp(x.files).test(file)) ? UNSUPPORTED_STACKS.find((u) => u.ext.test(file)) : undefined;
      if (unsupported) {
        runs.push({ ac_id: c.ac_id, gate, outcome: "INCONCLUSIVE", reason: "stack_unsupported", observed: `terafactory cannot run ${unsupported.stack} tests in its sandbox yet` });
        continue;
      }
      const template = commandFor(commands, file);
      if (template === null) {
        runs.push({ ac_id: c.ac_id, gate, outcome: "NOT_RUN", reason: "not_configured" });
        continue;
      }
      const cwd = join(copy, template.dir);
      const command = collectsHoldout(template.run, cwd).replaceAll("{file}", shellQuote(template.dir === "." ? file : relative(template.dir, file)));
      const once = await (o.exec ?? runShell)(command, cwd, o.timeoutMs, env);
      // A program the setup put on the path in its own shell (a virtualenv it activated) is found when both run in one.
      const run = setup !== null && !once.timedOut && once.exitCode !== null && once.exitCode !== 0 && toolMissing(once.exitCode, once.output)
        ? await (o.exec ?? runShell)(`{ ${setup}\n} && cd ${shellQuote(cwd)} && ${command}`, copy, o.timeoutMs, env)
        : once;
      if (run.timedOut || run.exitCode === null) runs.push({ ac_id: c.ac_id, gate, outcome: "INCONCLUSIVE", reason: "timed_out" });
      // A run of no test is the command's or the file's fault, not the change's: never a red, never feedback.
      else if (ranNoTests(run.exitCode, run.output)) runs.push({ ac_id: c.ac_id, gate, outcome: "INCONCLUSIVE", reason: "no_tests_ran", observed: observedOutput(redactText(run.output), sources, file) });
      else if (run.exitCode === 0) runs.push({ ac_id: c.ac_id, gate, outcome: "PASS" });
      // Its program is not installed in the sandbox: nothing was tested, and the agent cannot fix the environment.
      else if (toolMissing(run.exitCode, run.output)) runs.push({ ac_id: c.ac_id, gate, outcome: "INCONCLUSIVE", reason: "tool_missing", observed: observedOutput(redactText(run.output), sources, file) });
      // A proof that breaks in its own setup is the inspector's to fix, never a red for the change.
      else if (PROOF_BROKEN.some((p) => p.test(run.output)) || brokenDouble(run.output, proofText(inspection.filesDir, file)) !== null || undefinedInProof(run.output, proofText(inspection.filesDir, file), file) !== null) runs.push({ ac_id: c.ac_id, gate, outcome: "INCONCLUSIVE", reason: "proof_broken", observed: observedOutput(redactText(run.output), sources, file) });
      else {
        // What raised or which assertion failed, and where in the project's code: what the builder needs to act on.
        const output = redactText(run.output);
        // A declared dependency not installed here, or a host it could not resolve: nothing the change can fix, so never a red for it (QA 2026-10-16).
        const fault = environmentFault(output, copy);
        if (fault) {
          runs.push({ ac_id: c.ac_id, gate, outcome: "INCONCLUSIVE", reason: fault.reason, observed: observedOutput(output, sources, file) });
          continue;
        }
        const failure = testFailure(output, copy);
        runs.push({ ac_id: c.ac_id, gate, outcome: "FAIL", observed: observedOutput(output, sources, file, failure), ...(failure ? { failure } : {}) });
      }
    }
    return runs;
  } finally {
    services?.stop();
    if (!keep) git(o.worktree, ["worktree", "remove", "--force", copy]);
  }
}

/** Every rule criterion on the revision in `root`; rules need no setup, so they are judged when the tests cannot be. */
async function rulesOnly(root: string, inspection: Extract<Inspection, { kind: "written" }>): Promise<CriterionRun[]> {
  const runs: CriterionRun[] = [];
  for (const c of inspection.criteria.filter((c) => c.check === HOLDOUT_RULE_GATE || provenByRule(inspection, c.ac_id))) {
    const file = inspection.tests[c.ac_id];
    const gate = c.check === HOLDOUT_RULE_GATE ? HOLDOUT_RULE_GATE : HOLDOUT_TEST_GATE;
    runs.push(file ? { ...(await ruleRun(root, c.ac_id, file)), gate } : { ac_id: c.ac_id, gate, outcome: "NOT_RUN", reason: "test_missing", ...droppedNote(inspection, c.ac_id) });
  }
  return runs;
}

/** Whether a criterion's proof is a rule file, whatever gate it names (ADR-097). */
function provenByRule(inspection: Extract<Inspection, { kind: "written" }>, acId: string): boolean {
  return (inspection.tests[acId] ?? "").endsWith(RULE_SUFFIX);
}

/** One rule on the revision in `root`: PASS when it holds, FAIL with where it does not; an invalid rule decides nothing. */
async function ruleRun(root: string, acId: string, file: string): Promise<CriterionRun> {
  const loaded = await loadRule(join(root, file), acId);
  if (!loaded.ok) return { ac_id: acId, gate: HOLDOUT_RULE_GATE, outcome: "INCONCLUSIVE", reason: "rule_invalid", observed: redactText(loaded.detail) };
  const result = evaluateRule(root, loaded);
  if (result.holds) return { ac_id: acId, gate: HOLDOUT_RULE_GATE, outcome: "PASS", ...(loaded.rule.must_be === "absent" && result.scanned === 0 ? { observed: NOTHING_IN_SCOPE } : {}) };
  const observed = loaded.rule.must_be === "absent" ? `Still found at:\n${result.matches.join("\n")}` : "Not found in any file it applies to.";
  return { ac_id: acId, gate: HOLDOUT_RULE_GATE, outcome: "FAIL", observed };
}

/** FAIL if any criterion failed; PASS only when every criterion passed; INCONCLUSIVE when one could not decide; else NOT_RUN. */
function overall(runs: readonly CriterionRun[]): GateOutcome {
  if (runs.some((r) => r.outcome === "FAIL")) return "FAIL";
  if (runs.length > 0 && runs.every((r) => r.outcome === "PASS")) return "PASS";
  if (runs.some((r) => r.outcome === "INCONCLUSIVE" || r.outcome === "PASS")) return "INCONCLUSIVE";
  return "NOT_RUN";
}

/** Every non-trivial line of the holdout files, trimmed: an output line containing one would show the builder the test. */
function sourceLines(filesDir: string): string[] {
  return [...new Set(listFiles(filesDir).flatMap((f) => readFileSync(join(filesDir, f), "utf8").split("\n").map((l) => l.trim()).filter((l) => l.length >= MIN_SOURCE_LINE_CHARS)))];
}

/** Every file under `dir`, as paths relative to it; none when it does not exist. */
function listFiles(dir: string): string[] {
  const walk = (rel: string): string[] => readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(rel, e.name)) : [join(rel, e.name)]));
  return existsSync(dir) ? walk("") : [];
}

/**
 * What a failing holdout test showed, for the builder: the output's last
 * lines, less any line that quotes the test's source or names its file, so
 * the builder learns what behaviour was wrong and never what the test is.
 */
export function observedOutput(output: string, sources: readonly string[], file: string, failure: TestFailure | null = null): string {
  const name = file === "" ? "" : basename(file);
  const hides = (line: string): boolean => {
    const t = line.trim();
    if (t === "" || (name !== "" && line.includes(name)) || /holdout[\\/]/.test(line)) return true;
    return sources.some((s) => t.includes(s) || (t.length >= MIN_SOURCE_LINE_CHARS && s.includes(t)));
  };
  const kept = output.split("\n").map((l) => l.trimEnd()).filter((line) => !hides(line));
  // What was expected and what came back says what to fix; a runner's stack frames and totals do not.
  const telling = kept.filter((line) => TELLING_LINE.test(line));
  const excerpt = (telling.length > 0 ? telling.slice(0, OBSERVED_MAX_LINES) : kept.slice(-OBSERVED_MAX_LINES)).join("\n");
  // The cause first, in words, unless saying it would quote the test.
  const cause = failure ? failureText(failure).split("\n").filter((l) => !hides(l)).join("\n") : "";
  const shown = cause !== "" ? `${cause}\n\n${excerpt}`.trimEnd() : excerpt;
  return shown.length > OBSERVED_MAX_CHARS ? shown.slice(0, OBSERVED_MAX_CHARS) : shown;
}

function holdoutFeedback(inspection: Inspection, runs: readonly CriterionRun[]): string {
  if (inspection.kind === "failed") return "";
  const failed = runs.filter((r) => r.outcome === "FAIL");
  if (failed.length === 0) return "";
  const byId = new Map(inspection.criteria.map((c) => [c.ac_id, c]));
  const items = failed.map((r) => {
    const c = byId.get(r.ac_id)!;
    const observed = r.observed ? `\n\n  Observed:\n\n  \`\`\`\n${r.observed.split("\n").map((l) => `  ${l}`).join("\n")}\n  \`\`\`` : "";
    return `- ${c.ac_id}: given ${c.given}, when ${c.when}, then ${c.then}.${observed}`;
  });
  return ["### Acceptance criteria an independent inspection found unmet", "", "Another agent checked this change against the ticket. These criteria do not hold yet; make them hold.", "", ...items].join("\n");
}


function git(cwd: string, args: readonly string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (run.status !== 0 || run.error) throw Object.assign(new Error(`git ${args.join(" ")} failed: ${(run.stderr || run.error?.message || String(run.status)).trim()}`), { failure_mode: "git_error" });
  return run.stdout.trim();
}

