// BOOT.1/BOOT.2/BOOT.3: the seed reads what a repository shows, deeper and
// wider than the survey: any depth of workspace, stacks the survey does not
// know, the commands its own CI runs, and the versions it states.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { parseRecipe } from "../../cli/src/bootstrap/recipe.ts";
import { hoistExports, seedRecipe, seedWithNotes, toolchainSteps } from "../../cli/src/bootstrap/seed.ts";
import { toolVersionsIn, versionIn } from "../../cli/src/bootstrap/version-files.ts";
import { tree } from "./helpers.ts";

const dirsOf = (files: Record<string, string>) => {
  const t = tree(files);
  try {
    const r = seedRecipe(t.root);
    assert.equal(parseRecipe(r).ok, true, "a seed is always a valid recipe");
    return r;
  } finally {
    t.cleanup();
  }
};

describe("the seed finds a project wherever it is and whatever it is built with (BOOT.2)", () => {
  it("finds a service three folders deep, which the survey's depth of two cannot see", () => {
    const r = dirsOf({
      "services/payments/api/pyproject.toml": "[tool.poetry]\nname='api'\n[tool.pytest.ini_options]\n",
      "services/payments/api/tests/test_a.py": "def test_a(): pass\n",
    });
    assert.ok(r.workspaces.some((w) => w.dir === "services/payments/api" && w.stack === "python"), JSON.stringify(r.workspaces));
  });

  it("gives a test report's path from the workspace it runs in, since the probe reads it there", () => {
    const r = dirsOf({
      "py-pkg/pyproject.toml": "[project]\nname='p'\ndependencies=['pytest']\n",
      "py-pkg/tests/test_a.py": "def test_a(): pass\n",
      "svc/go.mod": "module x\n", "svc/a_test.go": "package x\n",
    });
    assert.deepEqual(r.workspaces.find((w) => w.dir === "py-pkg")?.test?.report, { format: "junit-xml", path: "test-results.xml" });
    assert.deepEqual(r.workspaces.find((w) => w.dir === "svc")?.test?.report, { format: "go-test", path: "test-results.txt" });
  });

  it("knows stacks the survey does not: C/C++, Swift, Dart, Elixir, Scala, Haskell, Zig", () => {
    const r = dirsOf({
      "native/CMakeLists.txt": "project(x)\n", "native/main.c": "int main(){return 0;}\n",
      "ios/Package.swift": "// swift-tools-version:5.9\n",
      "app/pubspec.yaml": "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n",
      "ex/mix.exs": "defmodule X.MixProject do\nend\n",
      "sc/build.sbt": "name := \"x\"\n",
      "hs/stack.yaml": "resolver: lts-22\n",
      "zig/build.zig": "pub fn build() void {}\n",
    });
    const by = Object.fromEntries(r.workspaces.map((w) => [w.stack, w]));
    assert.equal(by["c-cpp"]!.test!.run, "ctest --test-dir build --output-on-failure");
    assert.equal(by["swift"]!.test!.run, "swift test");
    assert.equal(by["swift"]!.image, "swift:5.10.1-bookworm", "the image the ticket sandbox copies Swift from (KT-724)");
    assert.equal(by["dart"]!.test!.run, "flutter test");
    assert.equal(by["elixir"]!.test!.run, "mix test");
    assert.equal(by["scala"]!.test!.run, "sbt -batch test");
    assert.equal(by["haskell"]!.test!.run, "stack test");
    assert.equal(by["zig"]!.test!.run, "zig build test");
    assert.ok(r.system_packages.includes("cmake") && r.system_packages.includes("build-essential"));
  });

  it("uses a Makefile's test target, and names a plain Makefile project make, or c-cpp with sources", () => {
    const r = dirsOf({ Makefile: "all:\n\tcc -o app main.c\ntest:\n\t./run-tests\n", "main.c": "int main(){return 0;}\n" });
    assert.equal(r.workspaces[0]!.stack, "c-cpp");
    assert.equal(r.workspaces[0]!.test!.run, "make test");
    assert.equal(r.workspaces[0]!.build!.run, "make");
  });

  it("leaves fixtures, examples and benchmarks out, and installs nothing for a folder that tests nothing", () => {
    const t = tree({
      "package.json": JSON.stringify({ name: "root", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
      "test/fixtures/app/package.json": JSON.stringify({ name: "fixture", scripts: { test: "jest" } }),
      "examples/demo/package.json": JSON.stringify({ name: "demo", scripts: { test: "jest" } }),
      "bench/corpus/package.json": JSON.stringify({ name: "corpus", scripts: { test: "jest" } }),
      "tools/gen/requirements.txt": "requests\n",
    });
    try {
      const { recipe, uncovered, build_only } = seedWithNotes(t.root);
      assert.deepEqual(recipe.workspaces.map((w) => w.dir), ["."]);
      assert.deepEqual(build_only.map((w) => w.dir), ["tools/gen"], "a Python folder with no tests is proven by compiling it, apart from the recipe (KT-759)");
      assert.deepEqual(uncovered, []);
    } finally {
      t.cleanup();
    }
  });

  it("installs once at the root of a JS workspace and tests each member", () => {
    const r = dirsOf({
      "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*"], scripts: { test: "vitest run" } }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      "packages/a/package.json": JSON.stringify({ name: "a", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
      "packages/b/package.json": JSON.stringify({ name: "b", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
    });
    assert.equal(r.workspaces.find((w) => w.dir === ".")!.install!.run, "corepack pnpm install --frozen-lockfile", "pnpm goes through corepack, which a node image has");
    for (const m of ["packages/a", "packages/b"]) {
      const w = r.workspaces.find((x) => x.dir === m)!;
      assert.equal(w.install, undefined, `${m} is installed by the root`);
      assert.ok(w.test);
    }
  });

  it("prefers the commands the project's own CI runs for its tests, with the CI's environment as values and its services", () => {
    const r = dirsOf({
      "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
      ".github/workflows/ci.yml": [
        "name: ci", "on: [pull_request]", "jobs:",
        "  unit:", "    runs-on: ubuntu-latest",
        "    services:", "      db:", "        image: postgres:16", "        ports: ['5432:5432']", "        env: { POSTGRES_PASSWORD: x }",
        "    env:", "      APP_MODE: test", "      API_SECRET_KEY: not-a-real-key-but-looks-like-one-1234567890",
        "    steps:", "      - uses: actions/checkout@v4", "      - run: npm ci", "      - run: npx vitest run --coverage", "",
      ].join("\n"),
    });
    const ws = r.workspaces.find((w) => w.dir === ".")!;
    assert.equal(ws.install!.run, "npm ci");
    assert.match(ws.test!.run, /vitest run --coverage/);
    assert.deepEqual(r.services.map((s) => `${s.name}:${s.image}`), ["db:postgres:16"]);
    assert.deepEqual(r.env["APP_MODE"], { kind: "value", value: "test" });
  });

  it("does not take a CI job that runs no tests (a lint or a typecheck) for the project's tests", () => {
    const r = dirsOf({
      "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run", typecheck: "tsc" }, devDependencies: { vitest: "1" } }),
      ".github/workflows/ci.yml": ["name: ci", "on: [pull_request]", "jobs:", "  typecheck:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: npm ci", "      - run: npm run typecheck", ""].join("\n"),
    });
    assert.match(r.workspaces[0]!.test!.run, /npm (run )?test|vitest/);
  });

  it("hoists plain exports into env values and turns anything secret-shaped into a dummy, so a recipe never carries a credential", () => {
    const h = hoistExports("export MODE='test'\nexport API_SECRET_KEY='sk-ant-" + "api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH'\nexport CI='true'\npytest -q");
    assert.equal(h.script, "pytest -q");
    assert.deepEqual(h.env["MODE"], { kind: "value", value: "test" });
    assert.deepEqual(h.env["API_SECRET_KEY"], { kind: "dummy" });
    assert.equal(h.env["CI"], undefined);
  });

  it("derives a variable from the service its name points at, and leaves every other example variable unset, as a clean machine has it", () => {
    const r = dirsOf({
      "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
      ".env.example": "DATABASE_URL=postgres://localhost/app\nFEATURE_X=on\n",
      "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n    ports: ['5432:5432']\n    environment:\n      POSTGRES_PASSWORD: dev\n  web:\n    build: .\n",
    });
    assert.deepEqual(r.env["DATABASE_URL"], { kind: "derived_from_service", service: "db" });
    assert.equal(r.env["FEATURE_X"], undefined, "a variable is set only when something says it must be: a dummy changes what a script does");
    assert.deepEqual(r.services.map((s) => s.name), ["db"], "the app itself is under test, not a service");
  });
});

describe("the versions a repository states itself are read (BOOT.3)", () => {
  it("reads a version number from each file, and nothing from a channel name", () => {
    assert.equal(versionIn("v20.11.1\n"), "20.11.1");
    assert.equal(versionIn(">=18.0.0"), "18.0.0");
    assert.equal(versionIn("3.12"), "3.12");
    for (const word of ["lts/*", "stable", "latest", "node"]) assert.equal(versionIn(word), null, word);
  });

  it(".nvmrc, engines, .python-version, go.mod, rust-toolchain, global.json and .tool-versions each state a toolchain", () => {
    const t = tree({
      ".nvmrc": "v20.11.1\n",
      ".python-version": "3.12.4\n",
      "go.mod": "module x\n\ngo 1.22.3\n",
      "rust-toolchain.toml": "[toolchain]\nchannel = \"1.78.0\"\n",
      "global.json": JSON.stringify({ sdk: { version: "8.0.100" } }),
      ".tool-versions": "ruby 3.3.0\njava 21\nnodejs 18.19.0\n",
    });
    try {
      const got = Object.fromEntries(toolVersionsIn(t.root, ".").map((v) => [v.name, `${v.version} (${v.source})`]));
      assert.deepEqual(got, {
        node: "20.11.1 (.nvmrc)", python: "3.12.4 (.python-version)", go: "1.22.3 (go.mod)", rust: "1.78.0 (rust-toolchain.toml)",
        dotnet: "8.0.100 (global.json)", ruby: "3.3.0 (.tool-versions)", java: "21 (.tool-versions)",
      });
    } finally {
      t.cleanup();
    }
  });

  it("uses a stated version to choose the image of a stack the default image lacks", () => {
    const r = dirsOf({ "go.mod": "module x\n\ngo 1.22.3\n", "main_test.go": "package main\n" });
    assert.equal(r.workspaces[0]!.image, "golang:1.22.3");
    assert.deepEqual(r.toolchains.map((t) => t.name), ["go"]);
  });
});

describe("what real repositories showed the seed got wrong (BOOT.2, from the corpus)", () => {
  const wf = (jobs: Record<string, string[]>): string => ["name: ci", "on: [pull_request]", "jobs:", ...Object.entries(jobs).flatMap(([name, steps]) => [`  ${name}:`, "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", ...steps.map((s) => `      - run: ${s}`)]), ""].join("\n");

  it("takes the job that runs the tests, not the one that type-checks or lints with a runner's name in it (click, monolog)", () => {
    const r = dirsOf({
      "pyproject.toml": "[project]\nname='x'\n[tool.pytest.ini_options]\n", "uv.lock": "",
      ".github/workflows/ci.yml": wf({ typing: ["uv run tox run -e typing"], tests: ["uv run pytest -q"], lint: ["php -l src/a.php"] }),
    });
    assert.match(r.workspaces[0]!.test!.run, /pytest/);
    assert.doesNotMatch(r.workspaces[0]!.test!.run, /typing/);
  });

  it("never takes a job that needs a Docker daemon of its own for the tests, and then the folders it mentioned are still seeded (fastapi-fullstack)", () => {
    const r = dirsOf({
      ".github/workflows/ci.yml": wf({ "test-docker-compose": ["docker compose build", "docker compose run backend pytest"] }),
      "backend/pyproject.toml": "[project]\nname='backend'\n[tool.pytest.ini_options]\n",
      "backend/tests/test_a.py": "def test_a(): pass\n",
    });
    assert.ok(r.workspaces.some((w) => w.dir === "backend" && w.test), JSON.stringify(r.workspaces.map((w) => w.dir)));
    assert.equal(r.workspaces.some((w) => /docker compose/.test(w.test?.run ?? "")), false);
  });

  it("keeps the steps that prepare or run tests and drops a secret scan, a type check and a lint bundled in front of them (a consumer project)", () => {
    const wf = [
      "name: ci", "on: [pull_request]", "jobs:", "  ci:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4",
      "      - name: Scan for secrets", "        run: |", "          export GITLEAKS_VERSION='8.30.1'", "          set -euo pipefail", "          curl -sSfL https://example.test/gitleaks.tgz | tar -xz gitleaks", "          ./gitleaks dir . --redact",
      "      - name: Install dependencies", "        run: npm ci",
      "      - name: Provide module resolution for testing", "        run: ./scripts/link-deps.sh",
      "      - name: Type-check (app)", "        run: npx tsc --noEmit",
      "      - name: Lint", "        run: npx eslint .",
      "      - name: Unit tests", "        run: npx vitest run --reporter=junit --outputFile.junit=test-results.xml", "",
    ].join("\n");
    const r = dirsOf({ "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }), ".github/workflows/ci.yml": wf });
    const run = r.workspaces[0]!.test!.run;
    assert.match(run, /vitest/);
    assert.match(run, /link-deps/, "a step that prepares the tests is kept");
    assert.doesNotMatch(run, /gitleaks|tsc --noEmit|eslint/);
  });

  it("builds a Maven reactor, a Cargo workspace, a .NET solution and a CMake tree from their root, not module by module (gson, serilog, cJSON)", () => {
    const maven = dirsOf({ "pom.xml": "<project><modules><module>a</module><module>b</module></modules></project>", "a/pom.xml": "<project/>", "b/pom.xml": "<project/>" });
    assert.deepEqual(maven.workspaces.map((w) => w.dir), ["."]);
    const cargo = dirsOf({ "Cargo.toml": '[workspace]\nmembers = ["crates/a", "crates/b"]\n', "crates/a/Cargo.toml": "[package]\nname='a'\n", "crates/b/Cargo.toml": "[package]\nname='b'\n" });
    assert.deepEqual(cargo.workspaces.map((w) => w.dir), ["."]);
    assert.match(cargo.workspaces[0]!.test!.run, /--workspace/);
    const dotnet = dirsOf({ "App.sln": "", "src/App/App.csproj": "<Project/>", "test/App.Tests/App.Tests.csproj": "<Project/>" });
    assert.deepEqual(dotnet.workspaces.map((w) => w.dir), ["."]);
    const cmake = dirsOf({ "CMakeLists.txt": "project(x)\nadd_subdirectory(tests)\n", "tests/CMakeLists.txt": "add_executable(t t.c)\n", "tests/Makefile": "test:\n\t./t\n", "tests/t.c": "int main(){return 0;}\n" });
    assert.deepEqual(cmake.workspaces.map((w) => w.dir), ["."]);
  });

  it("keeps a nested crate that is not a member of a workspace, and a nested Go module, each on its own (anyhow)", () => {
    const r = dirsOf({
      "Cargo.toml": "[package]\nname='x'\n", "tests/crate/Cargo.toml": "[package]\nname='t'\n",
      "tools/go.mod": "module x/tools\n\ngo 1.22\n", "tools/main_test.go": "package main\n",
    });
    assert.deepEqual(r.workspaces.map((w) => w.dir).sort(), [".", "tests/crate", "tools"]);
  });
});

describe("what the harder public repositories showed the seed got wrong (BOOT.2, from the second review)", () => {
  it("builds a .NET solution in the new .slnx format from its root, as eShop needs", () => {
    const r = dirsOf({ "App.slnx": "<Solution/>", "src/Api/Api.csproj": "<Project/>", "src/Web/Web.csproj": "<Project/>", "tests/Api.Tests/Api.Tests.csproj": "<Project/>" });
    assert.deepEqual(r.workspaces.map((w) => w.dir), ["."]);
    assert.equal(r.workspaces[0]!.test!.run, "dotnet test");
  });

  it("treats a project with both pom.xml and a Gradle build as one, run with Maven (petclinic)", () => {
    const r = dirsOf({ "pom.xml": "<project/>", "mvnw": "#!/bin/sh\n", "build.gradle": "plugins {}\n", "gradlew": "#!/bin/sh\n" });
    assert.equal(r.workspaces.length, 1);
    assert.match(r.workspaces[0]!.test!.run, /mvnw|mvn/);
  });

  it("starts a compose data service that publishes no port on the port its image listens on, with list-form environment (mastodon)", () => {
    const r = dirsOf({
      "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
      "docker-compose.yml": "services:\n  db:\n    image: postgres:14-alpine\n    environment:\n      - POSTGRES_HOST_AUTH_METHOD=trust\n  redis:\n    image: redis:7-alpine\n  web:\n    build: .\n",
    });
    assert.deepEqual(r.services.map((s) => [s.name, s.container_port]), [["db", 5432], ["redis", 6379]]);
    assert.deepEqual(r.services[0]!.env, { POSTGRES_HOST_AUTH_METHOD: "trust" });
  });

  it("does not take a browser or end-to-end suite for the tests, from CI or from a manifest script (eShop)", () => {
    const wf = ["name: e2e", "on: [pull_request]", "jobs:", "  playwright:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: npm ci", "      - run: npm run test:e2e", ""].join("\n");
    const r = dirsOf({ "package.json": JSON.stringify({ name: "x", scripts: { "test:e2e": "playwright test" } }), ".github/workflows/e2e.yml": wf });
    assert.equal(r.workspaces.some((w) => /e2e|playwright/.test(w.test?.run ?? "")), false);
  });

  it("leaves a package to its root when the root's test script is an orchestrator, and says so (n8n)", () => {
    const t = tree({
      "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*"], scripts: { test: "turbo run test" } }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      "packages/a/package.json": JSON.stringify({ name: "a", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
      "packages/b/package.json": JSON.stringify({ name: "b", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
    });
    try {
      const { recipe, covered_by_root } = seedWithNotes(t.root);
      assert.deepEqual(recipe.workspaces.map((w) => w.dir), ["."]);
      assert.deepEqual([...covered_by_root].sort(), ["packages/a", "packages/b"]);
    } finally {
      t.cleanup();
    }
  });
});

describe("each workspace is built with what its own files say (BOOT.2, from microservices-demo)", () => {
  it("gives each Go service the version of its own go.mod, and prefers a toolchain line", () => {
    const r = dirsOf({
      "src/a/go.mod": "module a\n\ngo 1.25.0\n", "src/a/main_test.go": "package main\n",
      "src/b/go.mod": "module b\n\ngo 1.25.8\n\ntoolchain go1.27.1\n", "src/b/main_test.go": "package main\n",
    });
    const by = Object.fromEntries(r.workspaces.map((w) => [w.dir, w.image]));
    assert.equal(by["src/a"], "golang:1.25.0");
    assert.equal(by["src/b"], "golang:1.27.1");
  });

  it("targets the .NET SDK a project file names, and Node and Python from a Dockerfile's FROM", () => {
    const r = dirsOf({
      "src/cart/cart.sln": "", "src/cart/src/cart.csproj": "<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>",
      "src/pay/package.json": JSON.stringify({ name: "pay", scripts: { test: "mocha" }, devDependencies: { mocha: "1" } }), "src/pay/Dockerfile": "FROM node:20-alpine@sha256:abc AS base\nFROM base\n",
      "src/gen/requirements.txt": "pytest\n", "src/gen/Dockerfile": "FROM python:3.12-slim\n",
    });
    const by = Object.fromEntries(r.workspaces.map((w) => [w.dir, w.image]));
    assert.equal(by["src/cart"], "mcr.microsoft.com/dotnet/sdk:10.0");
    assert.equal(by["src/pay"], "node:20-bookworm");
    assert.equal(by["src/gen"], "python:3.12-bookworm");
  });

  it("does not take pytest for a dependency because a requirements file mentions it in a comment", () => {
    const r = dirsOf({ "requirements.txt": "# This file was autogenerated\nlocust==2.0\n    # via pytest\n" });
    assert.equal(r.workspaces.some((w) => /pytest/.test(w.test?.run ?? "")), false);
  });
});

describe("the steps a CI leaves to its machine are what a sandbox must run (BOOT.2, from a consumer project)", () => {
  it("turns apt and pip lines into system packages and a user install, and drops what is only about a developer's machine", () => {
    const t = toolchainSteps(["python3 -m pip install --quiet pyyaml", "sudo apt-get install -y jq libxml2-utils", "npm install -g bun", "brew install shellcheck", "pip install -r requirements.txt"]);
    assert.deepEqual(t.packages, ["jq", "libxml2-utils"]);
    assert.deepEqual(t.install, ["python3 -m pip install --quiet --user pyyaml", 'npm install --silent --no-audit --no-fund --global --prefix "$HOME/.local" bun']);
  });

  it("puts them in the seeded install, before the project's own", () => {
    const wf = ["name: ci", "on: [pull_request]", "jobs:", "  ci:", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4",
      "      - run: python3 -m pip install --quiet pyyaml", "      - run: npm ci", "      - run: npx vitest run", ""].join("\n");
    const r = dirsOf({ "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }), ".github/workflows/ci.yml": wf });
    assert.match(r.workspaces[0]!.install!.run, /^python3 -m pip install --quiet --user pyyaml\nnpm ci/);
  });
});

describe("npm's placeholder is not a test command (found by microservices-demo)", () => {
  it("does not seed `echo \"Error: no test specified\" && exit 1` as the project's tests", () => {
    const r = dirsOf({ "package.json": JSON.stringify({ name: "svc", scripts: { test: 'echo "Error: no test specified" && exit 1', build: "tsc" }, devDependencies: { typescript: "5" } }) });
    assert.equal(r.workspaces.some((w) => w.test), false);
    assert.ok(r.workspaces[0]!.build, "what it does have is kept");
  });
});

describe("a service with a build but no tests (KT-759)", () => {
  it("is given the build its own build file implies, apart from the recipe, for each stack, and a JS service with no build stays uncovered", () => {
    const t = tree({
      "package.json": JSON.stringify({ name: "root", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
      "services/checkout/go.mod": "module checkout\n\ngo 1.22\n",
      "services/ads/build.gradle": "plugins { id 'java' }\n",
      "services/ads/gradlew": "#!/bin/sh\n",
      "services/cart/cart.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\"/>",
      "services/web/package.json": JSON.stringify({ name: "web", dependencies: { typescript: "5" }, scripts: { test: "echo \"Error: no test specified\" && exit 1" } }),
      "services/web/tsconfig.json": "{}",
      "services/currency/package.json": JSON.stringify({ name: "currency", scripts: { test: "echo \"Error: no test specified\" && exit 1" } }),
      "platform/payments/api/go.mod": "module api\n",
    });
    try {
      const { recipe, uncovered, build_only } = seedWithNotes(t.root);
      // Go's and .NET's own test commands compile what they test, so those services are tested workspaces of the recipe, three folders deep too.
      assert.deepEqual(recipe.workspaces.map((w) => w.dir), [".", "platform/payments/api", "services/cart", "services/checkout"]);
      assert.deepEqual(build_only.map((w) => [w.dir, w.build?.run]), [
        ["services/ads", "sh ./gradlew --no-daemon -q classes"],
        ["services/web", "npx --no-install tsc --noEmit -p ."],
      ], "the builds are never part of the recipe the verdict is made on; a wrapper without its execute bit still runs");
      assert.deepEqual(uncovered, ["services/currency"], "a placeholder test script is no test, and plain JavaScript has no build to prove");
    } finally {
      t.cleanup();
    }
  });

  it("proves nothing apart when the repository tests nothing: the recipe keeps every folder as it was", () => {
    const t = tree({ "package.json": JSON.stringify({ name: "root" }), "tools/gen/requirements.txt": "requests\n" });
    try {
      assert.deepEqual(seedWithNotes(t.root).build_only, []);
    } finally {
      t.cleanup();
    }
  });
});

