// ADR-083 (FR-INSPECT-01, FR-CERT-01): the holdout runners a
// repository's stacks imply, one command per stack that runs one test file
// from the stack's own directory, read from a git revision so the change
// under test never chooses its own runner.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describeRunners, detectHoldoutRunners, runnerOf, runnersFor } from "../../cli/src/loop/holdout-runners.ts";
import { gitTreeView, stacksOf, type StackFound } from "../../cli/src/services/repo-survey.ts";
import { globToRegExp } from "../../cli/src/routing/ticket-class.ts";
import { holdoutClass } from "../../cli/src/loop/inspection.ts";

const stack = (s: Partial<StackFound> & Pick<StackFound, "language">): StackFound => ({ dir: ".", manager: null, test: [], ...s });

describe("the runner a stack implies", () => {
  it("runs node files with the project's own runner through its package manager", () => {
    assert.deepEqual(runnerOf(stack({ language: "typescript", manager: "pnpm", test: ["vitest"] })).command, { files: "holdout/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}", run: "pnpm exec vitest run {file}" });
    assert.equal(runnerOf(stack({ language: "javascript", manager: "yarn", test: ["jest"] })).command?.run, "yarn jest {file}");
    assert.equal(runnerOf(stack({ language: "javascript", manager: "npm", test: ["mocha", "cypress"] })).command?.run, "npx mocha {file}", "cypress is never a holdout runner");
    assert.equal(runnerOf(stack({ language: "javascript", manager: "bun", test: ["node:test"] })).command?.run, "node --test {file}");
    assert.equal(runnerOf(stack({ language: "javascript", manager: "npm" })).command?.run, "node --test {file}", "plain JavaScript with no runner listed runs with node's own");
    assert.equal(runnerOf(stack({ language: "typescript", manager: "npm", test: ["node:test", "tsx"] })).command?.run, "node --import tsx --test {file}", "a project that loads TypeScript through tsx is run that way, on any Node");
    assert.match(runnerOf(stack({ language: "typescript", manager: "npm", test: ["node:test"] })).command?.run ?? "", /--experimental-strip-types/, "without tsx, types are stripped");
    assert.equal(runnerOf(stack({ language: "typescript", manager: "pnpm + turbo" })).command, null, "TypeScript with no runner cannot be run by node alone");
  });

  it("runs python files inside the project's environment", () => {
    assert.equal(runnerOf(stack({ language: "python", manager: "poetry", test: ["pytest"] })).command?.run, "poetry run pytest {file}");
    assert.equal(runnerOf(stack({ language: "python", manager: "uv", test: ["pytest"] })).command?.run, "uv run pytest {file}");
    assert.equal(runnerOf(stack({ language: "python", manager: "pip", test: ["unittest"] })).command?.run, "python -m unittest {file}");
    assert.equal(runnerOf(stack({ language: "python", manager: "pip" })).command?.run, "python -m pytest {file}", "pytest is the default python runner");
    assert.equal(runnerOf(stack({ language: "python", manager: "poetry", test: ["pytest"] })).command?.files, "holdout/**/*.py");
  });

  it("covers go, rust, rspec and phpunit, and says when a stack has no runner it knows", () => {
    assert.equal(runnerOf(stack({ language: "go" })).command?.run, 'go test "./$(dirname {file})"');
    assert.equal(runnerOf(stack({ language: "rust" })).command?.run, 'cargo test --test "$(basename {file} .rs)"');
    assert.equal(runnerOf(stack({ language: "ruby", test: ["rspec"] })).command?.run, "bundle exec rspec {file}");
    assert.equal(runnerOf(stack({ language: "php", test: ["phpunit"] })).command?.run, "vendor/bin/phpunit {file}");
    assert.equal(runnerOf(stack({ language: "ruby" })).command, null);
    assert.match(describeRunners([runnerOf(stack({ language: "ruby", manager: "bundler" }))])[0]!, /ruby \(bundler\): no runner known; add a factory\.stations\.inspector\.test_commands entry/);
  });

  // Tier 2 (ADR-097): a Spring or ASP.NET service had no runner, so its behaviour criteria were never run and never certified.
  it("runs a JVM test class from the module's test sources with Maven or Gradle, wrapper first", () => {
    assert.deepEqual(runnerOf(stack({ language: "java", manager: "maven" })).command, { files: "src/test/java/holdout/**/*.java", run: 'mvn -q -Dtest="$(basename {file} .java)" -Dsurefire.failIfNoSpecifiedTests=false test' });
    assert.equal(runnerOf(stack({ language: "java", manager: "maven (wrapper)" })).command?.run, 'sh ./mvnw -q -Dtest="$(basename {file} .java)" -Dsurefire.failIfNoSpecifiedTests=false test');
    assert.deepEqual(runnerOf(stack({ language: "java", manager: "gradle (wrapper)" })).command, { files: "src/test/java/holdout/**/*.java", run: 'sh ./gradlew -q test --tests "holdout.$(basename {file} .java)"' });
    assert.deepEqual(runnerOf(stack({ language: "kotlin", manager: "gradle", dir: "api" })).command, { files: "api/src/test/kotlin/holdout/**/*.kt", run: 'gradle -q test --tests "holdout.$(basename {file} .kt)"', dir: "api" });
    assert.ok(globToRegExp(runnerOf(stack({ language: "java", manager: "maven" })).command!.files).test("src/test/java/holdout/Holdout_AC_1Test.java"));
  });

  it("runs a module of a multi-module build from the build's root, where its sibling modules resolve", () => {
    const runners = runnersFor([stack({ language: "java", manager: "maven (wrapper)" }), stack({ language: "java", manager: "maven", dir: "services/orders" })]);
    assert.deepEqual(runners.map((r) => r.command), [
      { files: "services/orders/src/test/java/holdout/**/*.java", run: 'sh ./mvnw -q -pl services/orders -am -Dtest="$(basename {file} .java)" -Dsurefire.failIfNoSpecifiedTests=false test' },
      { files: "src/test/java/holdout/**/*.java", run: 'sh ./mvnw -q -Dtest="$(basename {file} .java)" -Dsurefire.failIfNoSpecifiedTests=false test' },
    ]);
    const gradle = runnersFor([stack({ language: "java", manager: "gradle (wrapper)", dir: "backend" }), stack({ language: "java", manager: "gradle", dir: "backend/billing/core" })]);
    assert.deepEqual(gradle[0]!.command, { files: "backend/billing/core/src/test/java/holdout/**/*.java", run: 'sh ./gradlew -q :billing:core:test --tests "holdout.$(basename {file} .java)"', dir: "backend" });
  });

  it("runs a .NET test project's holdout file by the class it declares, from the test project (ADR-097)", () => {
    assert.deepEqual(runnerOf(stack({ language: "dotnet", manager: "dotnet", dir: "src/cart", testProject: "src/cart/tests" })).command, { files: "src/cart/tests/holdout/**/*.cs", run: 'dotnet test --filter "FullyQualifiedName~$(sed -nE "s/^[[:space:]]*((public|internal|sealed|static|partial|abstract)[[:space:]]+)*class[[:space:]]+([A-Za-z_][A-Za-z0-9_]*).*/\\3/p" {file} | head -1 | grep . || basename {file} .cs)"', dir: "src/cart/tests" });
    // acme-site #2: with no test project the hidden tests were never compiled, and a filter matching nothing read as a pass.
    assert.equal(runnerOf(stack({ language: "dotnet", manager: "dotnet", dir: "src/cart" })).command, null, "a solution with no test project has nowhere a hidden test is compiled");
  });

  // acme-site #2: the solution in src/cartservice, its test project one folder down in tests/.
  it("finds the test project below a .NET solution and runs a hidden test there by its class", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-runners-dotnet-"));
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.invalid");
      git("config", "user.name", "t");
      mkdirSync(join(root, "src", "cart", "src"), { recursive: true });
      mkdirSync(join(root, "src", "cart", "tests"), { recursive: true });
      writeFileSync(join(root, "src", "cart", "cart.sln"), "");
      writeFileSync(join(root, "src", "cart", "src", "cart.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk.Web\"/>");
      writeFileSync(join(root, "src", "cart", "tests", "cart.tests.csproj"), "<Project><ItemGroup><PackageReference Include=\"Microsoft.NET.Test.Sdk\" Version=\"18.9.0\" /></ItemGroup></Project>");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      const dotnet = detectHoldoutRunners(root, "main").filter((r) => r.stack.startsWith("dotnet"));
      assert.deepEqual(dotnet.map((r) => [r.dir, r.command?.files, r.command?.dir]), [["src/cart/tests", "src/cart/tests/holdout/**/*.cs", "src/cart/tests"]]);
      // The class the file declares, as the shell finds it; the file's name when it declares none.
      writeFileSync(join(root, "a.cs"), "namespace Holdout;\npublic class Holdout_2_AC1 { }\n");
      writeFileSync(join(root, "2-AC9.cs"), "// no class here\n");
      const run = dotnet[0]!.command!.run;
      const expr = run.slice(run.indexOf("~") + 1, run.lastIndexOf('"'));
      const cls = (file: string) => execFileSync("sh", ["-c", `echo "${expr.replaceAll("{file}", file)}"`], { cwd: root, encoding: "utf8" }).trim();
      assert.equal(cls("a.cs"), "Holdout_2_AC1");
      assert.equal(cls("2-AC9.cs"), "2-AC9");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs a sub-folder's stack from its own folder, and matches its files before the root's", () => {
    const runners = runnersFor([stack({ language: "python", manager: "poetry", test: ["pytest"] }), stack({ language: "typescript", dir: "dashboard", manager: "pnpm", test: ["vitest"] })]);
    assert.deepEqual(runners.map((r) => r.command), [
      { files: "dashboard/holdout/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}", run: "pnpm exec vitest run {file}", dir: "dashboard" },
      { files: "holdout/**/*.py", run: "poetry run pytest {file}" },
    ]);
    assert.ok(globToRegExp(runners[0]!.command!.files).test("dashboard/holdout/AC-2.test.tsx"));
    assert.ok(!globToRegExp(runners[0]!.command!.files).test("holdout/AC-1_test.py"));
    assert.ok(globToRegExp(runners[1]!.command!.files).test("holdout/AC-1_test.py"));
    assert.match(describeRunners(runners)[0]!, /typescript \(pnpm\) in dashboard\/: vitest \(`pnpm exec vitest run \{file\}`, run in dashboard\/\)/);
  });
});

describe("JVM and .NET detection from a revision (Tier 2, ADR-097)", () => {
  it("finds a Maven multi-module build and a .NET test project, and names a criterion's class", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-runners-jvm-"));
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.invalid");
      git("config", "user.name", "t");
      writeFileSync(join(root, "pom.xml"), "<project><modules><module>orders</module></modules></project>");
      writeFileSync(join(root, "mvnw"), "#!/bin/sh\n");
      mkdirSync(join(root, "orders"));
      writeFileSync(join(root, "orders", "pom.xml"), "<project/>");
      mkdirSync(join(root, "web", "Shop.Tests"), { recursive: true });
      writeFileSync(join(root, "web", "Shop.Tests", "Shop.Tests.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><PackageReference Include=\"Microsoft.NET.Test.Sdk\" Version=\"18.9.0\" /></ItemGroup></Project>");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      const commands = detectHoldoutRunners(root, "main").map((r) => r.command);
      assert.deepEqual(commands, [
        { files: "web/Shop.Tests/holdout/**/*.cs", run: 'dotnet test --filter "FullyQualifiedName~$(sed -nE "s/^[[:space:]]*((public|internal|sealed|static|partial|abstract)[[:space:]]+)*class[[:space:]]+([A-Za-z_][A-Za-z0-9_]*).*/\\3/p" {file} | head -1 | grep . || basename {file} .cs)"', dir: "web/Shop.Tests" },
        { files: "orders/src/test/java/holdout/**/*.java", run: 'sh ./mvnw -q -pl orders -am -Dtest="$(basename {file} .java)" -Dsurefire.failIfNoSpecifiedTests=false test' },
        { files: "src/test/java/holdout/**/*.java", run: 'sh ./mvnw -q -Dtest="$(basename {file} .java)" -Dsurefire.failIfNoSpecifiedTests=false test' },
      ]);
      assert.equal(holdoutClass("AC-1"), "Holdout_AC_1");
      assert.equal(holdoutClass("2-AC6"), "Holdout_2_AC6", "a digit-first id still makes a class name");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("detection reads a revision, never the working tree", () => {
  it("sees the base revision's runner while the working tree has swapped it", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-runners-"));
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.invalid");
      git("config", "user.name", "t");
      writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
      writeFileSync(join(root, "pnpm-lock.yaml"), "");
      mkdirSync(join(root, "api"));
      writeFileSync(join(root, "api", "pyproject.toml"), "[tool.poetry]\nname='x'\n[tool.poetry.dev-dependencies]\npytest='*'\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      // The change under test replaces the runner with one that always passes: detection at the base still sees vitest.
      writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { jest: "1" }, scripts: { test: "true" } }));
      const view = gitTreeView(root, "main");
      assert.deepEqual(stacksOf(view).map((s) => [s.language, s.dir, s.manager, [...s.test]]), [["javascript", ".", "pnpm", ["vitest"]], ["python", "api", "poetry", ["pytest"]]]);
      assert.deepEqual(detectHoldoutRunners(root, "main").map((r) => r.command), [
        { files: "api/holdout/**/*.py", run: "poetry run pytest {file}", dir: "api" },
        { files: "holdout/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}", run: "pnpm exec vitest run {file}" },
      ]);
      assert.deepEqual([...view.list(".")].sort((a, b) => a.name.localeCompare(b.name)), [{ name: "api", dir: true }, { name: "package.json", dir: false }, { name: "pnpm-lock.yaml", dir: false }]);
      assert.equal(view.read("missing.txt"), "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ADR-097 (acme-site #2): a kept inspection recorded the .NET runner as it was before a release corrected it.
  it("runs a kept inspection's hidden tests with the runners its base implies today, not the ones recorded with it", async () => {
    const { gateRunners } = await import("../../cli/src/loop/inspection.ts");
    const root = mkdtempSync(join(tmpdir(), "tera-runners-kept-"));
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.invalid");
      git("config", "user.name", "t");
      mkdirSync(join(root, "src", "cart", "tests"), { recursive: true });
      writeFileSync(join(root, "src", "cart", "cart.sln"), "");
      writeFileSync(join(root, "src", "cart", "tests", "cart.tests.csproj"), "<Project><ItemGroup><PackageReference Include=\"Microsoft.NET.Test.Sdk\" Version=\"18.9.0\" /></ItemGroup></Project>");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      const base = git("rev-parse", "HEAD").trim();
      const recorded = [{ files: "src/cart/holdout/**/*.cs", run: 'dotnet test --filter "FullyQualifiedName~$(basename {file} .cs)"', dir: "src/cart" }];
      const policy = { config: { factory: { stations: [] }, project: { commands: {} } } } as never;
      const inspection = { kind: "written", filesDir: root, tests: {}, criteria: [], drafted: false, baseCommit: base, runners: recorded } as never;
      const now = gateRunners({ inspection, policy, consumerRoot: root });
      assert.deepEqual(now.map((r) => [r.files, r.dir]), [["src/cart/tests/holdout/**/*.cs", "src/cart/tests"]]);
      assert.deepEqual(gateRunners({ inspection: { ...(inspection as object), baseCommit: undefined } as never, policy, consumerRoot: root }), recorded, "no base to read: the recorded runners");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("runners for the stacks the sandbox carries from their own images (KT-756)", () => {
  /** A committed repository of `files` on main. */
  const committed = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), "tera-runners-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: root });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.invalid");
    git("config", "user.name", "t");
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    return root;
  };
  const commands = (files: Record<string, string>) => {
    const root = committed(files);
    try {
      return detectHoldoutRunners(root, "main").map((r) => [r.stack, r.command]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("runs each stack's hidden tests with its own test tool, where that tool finds them", () => {
    assert.deepEqual(commands({ "deno.json": "{}" }), [["deno", { files: "holdout/**/*.{ts,tsx,js,mjs}", run: "deno test -A {file}" }]]);
    assert.deepEqual(commands({ "pubspec.yaml": "name: app\n" }), [["dart", { files: "test/holdout/**/*_test.dart", run: "dart test {file}" }]]);
    assert.deepEqual(commands({ "pubspec.yaml": "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n" }), [["flutter", { files: "test/holdout/**/*_test.dart", run: "flutter test {file}" }]], "a Flutter app, not a pure Dart package");
    assert.deepEqual(commands({ "mix.exs": "" }), [["elixir", { files: "test/holdout/**/*_test.exs", run: "mix test {file}" }]]);
    assert.deepEqual(commands({ "stack.yaml": "", "app.cabal": "" }), [["haskell", { files: "holdout/**/*.hs", run: "stack build --silent && stack runghc {file}" }]]);
    assert.deepEqual(commands({ "app.cabal": "" }), [["haskell", { files: "holdout/**/*.hs", run: "cabal build -v0 all && cabal exec -v0 -- runghc {file}" }]]);
    assert.deepEqual(commands({ "Package.swift": "", "Tests/AppTests/AppTests.swift": "", "Tests/BTests/B.swift": "" }), [["swift", { files: "Tests/AppTests/Holdout/**/*.swift", run: 'swift test --filter "$(basename {file} .swift)"' }]]);
  });

  it("gives a Swift package with no test target no runner, and says what adds one", () => {
    const root = committed({ "Package.swift": "" });
    try {
      const runners = detectHoldoutRunners(root, "main");
      assert.deepEqual(runners.map((r) => [r.stack, r.command]), [["swift", null]]);
      assert.match(describeRunners(runners).join("\n"), /swift: no runner known; add a factory\.stations\.inspector\.test_commands entry/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("routes each test of a polyglot repository to its own stack's runner, the subfolder's run there, and a Deno project's before Node's", () => {
    assert.deepEqual(commands({ "package.json": JSON.stringify({ devDependencies: { vitest: "1" } }), "mobile/pubspec.yaml": "name: m\nflutter:\n  uses-material-design: true\n", "svc/mix.exs": "" }), [
      ["flutter", { files: "mobile/test/holdout/**/*_test.dart", run: "flutter test {file}", dir: "mobile" }],
      ["elixir", { files: "svc/test/holdout/**/*_test.exs", run: "mix test {file}", dir: "svc" }],
      ["javascript (npm)", { files: "holdout/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}", run: "npx vitest run {file}" }],
    ]);
    assert.deepEqual(commands({ "deno.json": "{}", "package.json": "{}" }).map(([stack]) => stack)[0], "deno");
  });

});

