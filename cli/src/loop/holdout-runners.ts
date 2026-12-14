// The holdout runners a repository's stacks imply (ADR-083): for
// each stack the survey finds, the command that runs one holdout test file
// with the stack's own runner, from the stack's directory. Read from the
// base revision the inspector worked on, never the change, so the revision
// under test never chooses how it is verified (FR-CERT-01). A stack with no
// runner this knows gets none; doctor and Settings say so.

import type { StationTestCommand } from "../config/stations.ts";
import { copiedStacksIn, type CopiedStack } from "../runtime/runner/stack-images.ts";
import { gitTreeView, stacksOf, surveyedFolders, type StackFound, type TreeView } from "../services/repo-survey.ts";

/** One stack's detected runner, or the stack with none, for doctor and Settings. */
export interface DetectedRunner {
  /** The stack as the survey names it: language and manager. */
  readonly stack: string;
  readonly dir: string;
  readonly runner: string | null;
  readonly command: StationTestCommand | null;
}

// The package manager's way to run a dev dependency's binary.
const EXEC: Readonly<Record<string, string>> = { pnpm: "pnpm exec", yarn: "yarn", bun: "bunx", npm: "npx" };
// A Python project's way to run inside its environment.
const PY: Readonly<Record<string, string>> = { poetry: "poetry run", uv: "uv run", pipenv: "pipenv run", pdm: "pdm run", pip: "" };
// Node runners in the order one is preferred when a project lists several; cypress drives a browser against a server, so it is not a holdout runner.
const NODE_RUNNERS: readonly (readonly [string, (exec: string) => string])[] = [
  ["vitest", (x) => `${x} vitest run {file}`],
  ["jest", (x) => `${x} jest {file}`],
  ["mocha", (x) => `${x} mocha {file}`],
  ["ava", (x) => `${x} ava {file}`],
  ["playwright", (x) => `${x} playwright test {file}`],
  ["node:test", () => "node --test {file}"],
];
const NODE_FILES = "holdout/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}";
// Node's runner for a TypeScript project that tests with it: types stripped, the experimental warning kept out of the report.
const NODE_TS_TEST = "node --experimental-strip-types --disable-warning=ExperimentalWarning --test {file}";
// The same runner for a project that loads TypeScript through tsx, which needs no recent Node.
const NODE_TSX_TEST = "node --import tsx --test {file}";
// A JVM test class is compiled from its module's test sources, so a holdout file sits in a `holdout` package there and runs by its class name, the file's.
const JVM: Readonly<Record<string, { readonly files: string; readonly ext: string }>> = {
  java: { files: "src/test/java/holdout/**/*.java", ext: ".java" },
  kotlin: { files: "src/test/kotlin/holdout/**/*.kt", ext: ".kt" },
};

/**
 * The runner one stack implies, with the files it takes. `build` is the outer Maven or Gradle build a module belongs to,
 * when there is one: the module is run from there (`-pl` / `:module:test`), since a module alone cannot resolve its
 * sibling modules.
 */
export function runnerOf(stack: StackFound, build?: StackFound): DetectedRunner {
  const dir = stack.dir;
  const prefix = dir === "." ? "" : `${dir}/`;
  const name = `${stack.language}${stack.manager ? ` (${stack.manager})` : ""}`;
  const at = (files: string, run: string, runner: string): DetectedRunner => ({ stack: name, dir, runner, command: { files: `${prefix}${files}`, run, ...(dir === "." ? {} : { dir }) } });
  const none: DetectedRunner = { stack: name, dir, runner: null, command: null };
  switch (stack.language) {
    case "javascript":
    case "typescript": {
      const exec = EXEC[(stack.manager ?? "npm").split(" ")[0]!] ?? "npx";
      const found = NODE_RUNNERS.find(([r]) => stack.test.includes(r)) ?? (stack.language === "javascript" ? NODE_RUNNERS.at(-1) : undefined);
      // Node's own runner reads TypeScript through tsx when the project's own tests do, else with its types stripped.
      if (found?.[0] === "node:test" && stack.language === "typescript") return at(NODE_FILES, stack.test.includes("tsx") ? NODE_TSX_TEST : NODE_TS_TEST, "node:test");
      return found ? at(NODE_FILES, found[1](exec), found[0]) : none;
    }
    case "python": {
      const run = PY[stack.manager ?? "pip"] ?? "";
      const inEnv = (cmd: string): string => (run === "" ? cmd : `${run} ${cmd}`);
      if (stack.test.includes("pytest")) return at("holdout/**/*.py", inEnv("pytest {file}"), "pytest");
      if (stack.test.includes("unittest")) return at("holdout/**/*.py", inEnv("python -m unittest {file}"), "unittest");
      return at("holdout/**/*.py", inEnv("python -m pytest {file}"), "pytest");
    }
    case "go":
      // A Go test runs with its package: the holdout file's folder.
      return at("holdout/**/*_test.go", 'go test "./$(dirname {file})"', "go test");
    case "rust":
      // An integration test under tests/ runs by name; holdout files are copied there by their own name.
      return at("holdout/**/*.rs", 'cargo test --test "$(basename {file} .rs)"', "cargo test");
    case "ruby":
      return stack.test.includes("rspec") ? at("holdout/**/*_spec.rb", "bundle exec rspec {file}", "rspec") : none;
    case "php":
      return stack.test.includes("phpunit") ? at("holdout/**/*Test.php", "vendor/bin/phpunit {file}", "phpunit") : none;
    case "java":
    case "kotlin": {
      const jvm = JVM[stack.language]!;
      const cls = `"$(basename {file} ${jvm.ext})"`;
      const outer = build ?? stack;
      const module = build ? (outer.dir === "." ? dir : dir.slice(outer.dir.length + 1)) : null;
      const command = (run: string, runner: string): DetectedRunner => ({ stack: name, dir, runner, command: { files: `${prefix}${jvm.files}`, run, ...(outer.dir === "." ? {} : { dir: outer.dir }) } });
      if (stack.manager?.startsWith("maven")) {
        // Through sh: a wrapper committed without its execute bit (mode 100644, as often) still runs.
        const mvn = outer.manager?.includes("wrapper") ? "sh ./mvnw" : "mvn";
        // Surefire runs the named class only; -am builds the modules it needs, which have no such class.
        return command(`${mvn} -q${module ? ` -pl ${module} -am` : ""} -Dtest=${cls} -Dsurefire.failIfNoSpecifiedTests=false test`, "maven surefire");
      }
      if (stack.manager?.startsWith("gradle")) {
        const gradle = outer.manager?.includes("wrapper") ? "sh ./gradlew" : "gradle";
        return command(`${gradle} -q ${module ? `:${module.replaceAll("/", ":")}:test` : "test"} --tests "holdout.$(basename {file} ${jvm.ext})"`, "gradle test");
      }
      return none;
    }
    case "dotnet": {
      // A project compiles every source file under its folder, so a holdout file must sit in the test project's own holdout/, and
      // it is run from there; a solution with no test project has nowhere a hidden test is compiled, so it gets no runner (ADR-097).
      if (!stack.testProject) return none;
      const tests = stack.testProject;
      // By the class the file declares (a file name like 2-AC1 is no C# name); the file's name when it declares none.
      const cls = '$(sed -nE "s/^[[:space:]]*((public|internal|sealed|static|partial|abstract)[[:space:]]+)*class[[:space:]]+([A-Za-z_][A-Za-z0-9_]*).*/\\3/p" {file} | head -1 | grep . || basename {file} .cs)';
      return { stack: name, dir: tests, runner: "dotnet test", command: { files: `${tests === "." ? "" : `${tests}/`}holdout/**/*.cs`, run: `dotnet test --filter "FullyQualifiedName~${cls}"`, ...(tests === "." ? {} : { dir: tests }) } };
    }
    default:
      return none;
  }
}

/** Every stack's runner, deeper folders first so a sub-project's files meet its own command before the root's. */
export function runnersFor(stacks: readonly StackFound[]): DetectedRunner[] {
  const depth = (dir: string): number => (dir === "." ? 0 : dir.split("/").length);
  const jvm = (s: StackFound): boolean => s.language === "java" || s.language === "kotlin";
  const tool = (s: StackFound): string => (s.manager ?? "").split(" ")[0]!;
  const within = (outer: string, dir: string): boolean => outer !== dir && (outer === "." || dir.startsWith(`${outer}/`));
  // A Maven or Gradle module is run from the outermost build of the same tool that holds it.
  const buildOf = (s: StackFound): StackFound | undefined => (jvm(s) ? stacks.filter((o) => jvm(o) && tool(o) === tool(s) && within(o.dir, s.dir)).sort((a, b) => depth(a.dir) - depth(b.dir))[0] : undefined);
  return [...stacks].sort((a, b) => depth(b.dir) - depth(a.dir) || a.dir.localeCompare(b.dir)).map((s) => runnerOf(s, buildOf(s)));
}

/**
 * The runner of a stack the sandbox carries from its own image, in
 * `dir` of `view`: each test placed where the stack's own test tool
 * finds it. A Swift package with no test target has none: a test it cannot
 * compile into one cannot run.
 */
export function copiedRunnerOf(stack: CopiedStack, dir: string, view: TreeView): DetectedRunner {
  const prefix = dir === "." ? "" : `${dir}/`;
  const at = (files: string, run: string, runner: string): DetectedRunner => ({ stack: stack, dir, runner, command: { files: `${prefix}${files}`, run, ...(dir === "." ? {} : { dir }) } });
  switch (stack) {
    case "deno":
      return at("holdout/**/*.{ts,tsx,js,mjs}", "deno test -A {file}", "deno test");
    case "dart":
      return at("test/holdout/**/*_test.dart", "dart test {file}", "dart test");
    case "flutter":
      return at("test/holdout/**/*_test.dart", "flutter test {file}", "flutter test");
    case "elixir":
      return at("test/holdout/**/*_test.exs", "mix test {file}", "mix test");
    case "haskell":
      // A program run against the built package: its exit code is the verdict.
      return view.isFile(`${prefix}stack.yaml`)
        ? at("holdout/**/*.hs", "stack build --silent && stack runghc {file}", "stack runghc")
        : at("holdout/**/*.hs", "cabal build -v0 all && cabal exec -v0 -- runghc {file}", "cabal runghc");
    case "swift": {
      const target = view.isDir(`${prefix}Tests`) ? view.list(`${prefix}Tests`).filter((e) => e.dir).map((e) => e.name).sort()[0] : undefined;
      return target ? at(`Tests/${target}/Holdout/**/*.swift`, 'swift test --filter "$(basename {file} .swift)"', "swift test") : { stack, dir, runner: null, command: null };
    }
  }
}

/** The copied stacks each folder the survey reads shows, with their runners. */
function copiedRunners(view: TreeView): DetectedRunner[] {
  return surveyedFolders(view).flatMap((dir) => {
    const names = view.list(dir).filter((e) => !e.dir).map((e) => e.name);
    const at = (f: string): string => (dir === "." ? f : `${dir}/${f}`);
    return copiedStacksIn(names, (f) => view.read(at(f))).map((st) => copiedRunnerOf(st, dir, view));
  });
}

/** The holdout commands a tree implies, in match order. */
export function detectedCommands(view: TreeView): StationTestCommand[] {
  return runnersFor(stacksOf(view)).flatMap((r) => (r.command ? [r.command] : []));
}

/**
 * How hidden tests run when the base shows no stack at all, a new project's
 * first change (ADR-112): commands terafactory ships, read from no part of
 * the change, so it never chooses how it is verified (FR-CERT-01).
 */
export const FIRST_CHANGE_RUNNERS: readonly DetectedRunner[] = [
  { stack: "JavaScript (a new project)", dir: ".", runner: "node:test", command: { files: "holdout/**/*.{js,mjs,cjs}", run: "node --test {file}" } },
  { stack: "Python (a new project)", dir: ".", runner: "pytest", command: { files: "holdout/**/*.py", run: "python3 -m pytest {file}" } },
];

/** The runners at `ref` of the repository at `repoRoot`: the base revision the inspector works on; on a base with no stack, terafactory's own. */
export function detectHoldoutRunners(repoRoot: string, ref: string): DetectedRunner[] {
  const view = gitTreeView(repoRoot, ref);
  return runnersOfTree(view);
}

/** The runners `view` implies: a copied stack's before the survey's in the same folder (a Deno project's package.json is not Node's), deeper folders first. */
export function runnersOfTree(view: TreeView): DetectedRunner[] {
  const stacks = stacksOf(view);
  const copied = copiedRunners(view);
  if (stacks.length === 0 && copied.length === 0) return [...FIRST_CHANGE_RUNNERS];
  const depth = (dir: string): number => (dir === "." ? 0 : dir.split("/").length);
  const all = [...copied, ...runnersFor(stacks)];
  return all.map((r, i) => ({ r, i })).sort((a, b) => depth(b.r.dir) - depth(a.r.dir) || a.i - b.i).map(({ r }) => r);
}

/** One line per stack for doctor and Settings: the runner each gets, or the line that would give it one. */
export function describeRunners(runners: readonly DetectedRunner[]): string[] {
  return runners.map((r) => (r.command
    ? `${r.stack}${r.dir === "." ? "" : ` in ${r.dir}/`}: ${r.runner} (\`${r.command.run}\`${r.command.dir ? `, run in ${r.command.dir}/` : ""})`
    : `${r.stack}${r.dir === "." ? "" : ` in ${r.dir}/`}: no runner known; add a factory.stations.inspector.test_commands entry for its files`));
}
