// found on ACQA-81: the inspection's hidden tests ran in a fresh
// copy with none of the project's dependencies ("Command not found: pytest",
// Poetry's words), and that was scored FAIL. A project with no install check
// gets the install steps of its own checks that the tests' language needs,
// and Poetry's and Python's words for a missing tool are the environment's.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ranNoTests, setupFromChecks, toolMissing } from "../../cli/src/loop/inspection.ts";

// The install a Python hidden test gets when no Python manifest is above it.
const PYTEST_ALONE = "PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install -q pytest";

const COMMANDS = {
  "python-checks": { run: "x", steps: [
    { name: "Install dependencies", run: "poetry install --no-interaction\npoetry run pip install -r agents/webagent/requirements.txt", setup: true },
    { name: "Unit tests", run: "make test-unit" },
  ] },
  "dashboard-checks": { run: "y", steps: [{ name: "Install dependencies", run: "pnpm install --frozen-lockfile", dir: "dashboard", setup: true }, { name: "Lint", run: "pnpm lint", dir: "dashboard" }] },
};

describe("the hidden tests' setup from the project's own checks (KT-382)", () => {
  it("installs what a Python test needs, and not the dashboard's packages", () => {
    assert.equal(setupFromChecks(COMMANDS, ["holdout/test_ac1.py"]), "set -e\n(poetry install --no-interaction\npoetry run pip install -r agents/webagent/requirements.txt)");
  });
  it("installs the Node packages, in their folder, for a TypeScript test; both for both", () => {
    assert.equal(setupFromChecks(COMMANDS, ["holdout/ac1.test.ts"]), "set -e\n(cd 'dashboard' && pnpm install --frozen-lockfile)");
    assert.match(setupFromChecks(COMMANDS, ["a.py", "b.test.ts"])!, /poetry install[\s\S]*pnpm install/);
  });
  it("is nothing for a test it has no install for, or a project with no setup steps", () => {
    assert.equal(setupFromChecks(COMMANDS, ["holdout/rule.json"]), null);
    assert.equal(setupFromChecks({ lint: { run: "make lint" } }, ["t.py"]), null);
  });
});

// QA, tera-demo-boutique #2: the hidden tests sat in src/paymentservice, whose
// packages no CI check installs, and "Cannot find module 'simple-card-validator'"
// went to the builder as the change's failure.
describe("the hidden tests' setup from their own folder's manifest (ADR-095)", () => {
  const repo = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), "holdout-setup-"));
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    return root;
  };

  it("installs the nearest package.json above a test by its lockfile, when no check installs that folder", () => {
    const root = repo({ "src/paymentservice/package.json": "{}", "src/paymentservice/package-lock.json": "{}", "src/paymentservice/holdout/2-AC1.test.js": "" });
    assert.equal(setupFromChecks({ lint: { run: "make lint" } }, ["src/paymentservice/holdout/2-AC1.test.js"], root), "set -e\n(cd 'src/paymentservice' && { npm ci --no-audit --no-fund || npm ci --no-audit --no-fund --ignore-scripts; })");
  });
  it("keeps a check's own install of that folder, and adds only the folders it leaves out", () => {
    const root = repo({ "dashboard/package.json": "{}", "dashboard/pnpm-lock.yaml": "", "api/package.json": "{}", "dashboard/holdout/a.test.ts": "", "api/holdout/b.test.ts": "" });
    assert.equal(setupFromChecks(COMMANDS, ["dashboard/holdout/a.test.ts", "api/holdout/b.test.ts"], root), "set -e\n(cd 'dashboard' && pnpm install --frozen-lockfile)\n(cd 'api' && { npm install --no-audit --no-fund || npm install --no-audit --no-fund --ignore-scripts; })");
  });
  it("installs a new project's declared dependencies and test extras from its pyproject.toml alone, and pytest alone for one that declares no project (KT-752, KT-755)", () => {
    const project = "[project]\nname = \"app\"\ndependencies = [\"django>=5.2,<6\"]\n\n[project.optional-dependencies]\ndev = [\n    \"pytest>=8\",\n]\ndocs = [\"mkdocs\"]\n\n[tool.pytest.ini_options]\ntestpaths = [\"app\"]\n";
    const root = repo({ "pyproject.toml": project, "holdout/test_ac1.py": "" });
    const setup = setupFromChecks({}, ["holdout/test_ac1.py"], root)!;
    assert.match(setup, /uv pip install -q .* -r pyproject\.toml --extra dev pytest/, "the dependencies and the dev extra, not the docs one");
    assert.match(setup, /python3 -m pip install -q '\.\[dev\]' pytest/, "pip installs them where there is no uv");
    assert.doesNotMatch(setup, /--extra docs/);
    const tooling = repo({ "pyproject.toml": "[tool.ruff]\nline-length = 100\n", "holdout/test_ac2.py": "" });
    assert.equal(setupFromChecks({}, ["holdout/test_ac2.py"], tooling), `set -e\n(${PYTEST_ALONE})`, "a pyproject.toml of tool settings only gives pytest alone (KT-755)");
    const locked = repo({ "pyproject.toml": project, "requirements.txt": "", "holdout/test_ac1.py": "" });
    assert.match(setupFromChecks({}, ["holdout/test_ac1.py"], locked)!, /-r requirements\.txt pytest/, "the folder's requirements still come first");
  });

  it("installs a Python folder's requirements, and pytest alone for a Python test with no manifest above it (KT-755)", () => {
    const root = repo({ "svc/requirements.txt": "", "svc/holdout/test_ac1.py": "", "bare/holdout/test_ac2.py": "" });
    assert.equal(setupFromChecks({}, ["svc/holdout/test_ac1.py"], root), "set -e\n(cd 'svc' && PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install -q -r requirements.txt pytest)");
    assert.equal(setupFromChecks({}, ["bare/holdout/test_ac2.py"], root), `set -e\n(${PYTEST_ALONE})`, "a service's hidden tests: 'No module named pytest'");
  });

  it("installs a Ruby folder's gems in the copy, a PHP folder's Composer packages and an Elixir folder's deps, each where its manifest is (KT-755)", () => {
    const root = repo({ "api/Gemfile": "", "api/spec/holdout/ac1_spec.rb": "", "web/composer.json": "{}", "web/holdout/Ac2Test.php": "", "apps/billing/mix.exs": "", "apps/billing/test/holdout/ac3_test.exs": "" });
    const setup = setupFromChecks({}, ["api/spec/holdout/ac1_spec.rb", "web/holdout/Ac2Test.php", "apps/billing/test/holdout/ac3_test.exs"], root)!;
    assert.match(setup, /\(cd 'api' && bundle config set --local path "\$\{BUNDLE_PATH:-vendor\/bundle\}" && bundle install --jobs 4 --retry 2\)/);
    assert.match(setup, /\(cd 'web' && composer install --no-interaction --no-progress --prefer-dist\)/);
    assert.match(setup, /\(cd 'apps\/billing' && mix local\.hex --force && mix local\.rebar --force && mix deps\.get\)/, "an umbrella's app installs from its own folder");
  });

  it("installs once per folder, leaves a check's own install of that folder alone, and installs nothing for a Ruby or PHP test with no manifest (KT-755)", () => {
    const root = repo({ "Gemfile": "", "spec/holdout/a_spec.rb": "", "spec/holdout/b_spec.rb": "", "lone/holdout/C3Test.php": "", "node/package.json": "{}", "node/holdout/t_test.py": "" });
    assert.equal(setupFromChecks({}, ["spec/holdout/a_spec.rb", "spec/holdout/b_spec.rb"], root)!.match(/bundle install/g)?.length, 1);
    const own = { ruby: { run: "x", steps: [{ name: "gems", run: "bundle install", setup: true }] } };
    assert.equal(setupFromChecks(own, ["spec/holdout/a_spec.rb"], root), "set -e\n(bundle install)", "the check's own install of the folder, not a second");
    assert.equal(setupFromChecks({}, ["lone/holdout/C3Test.php"], root), null, "nothing to install from: the runner says what is missing");
    assert.equal(setupFromChecks({}, ["node/holdout/t_test.py"], root), `set -e\n(${PYTEST_ALONE})`, "a Python test in a Node-only folder still gets pytest");
  });
});

describe("a missing tool, in each tool's own words (KT-382)", () => {
  it("is the shell's, Poetry's or Python's, never a failing assertion", () => {
    assert.equal(toolMissing(127, ""), true);
    assert.equal(toolMissing(1, "sh: 1: poetry: not found"), true);
    assert.equal(toolMissing(1, "[WARN  tini (2)] Tini is not running as PID 1\n\nCommand not found: pytest"), true, "ACQA-81's hidden tests");
    assert.equal(toolMissing(1, "/usr/local/bin/python3: No module named pytest"), true);
    assert.equal(toolMissing(1, "FAILED holdout/test_ac1.py::test_card - AssertionError: assert 404 == 200"), false);
    assert.equal(toolMissing(9, "node: bad option: --experimental-strip-types"), true, "Node 20 cannot take the strip-types flag: nothing was tested");
    assert.equal(toolMissing(1, "not ok 1 - node: bad option is rejected by the parser"), false, "a test's own words are not the runtime's");
    // ADR-097 (acme-site #3): gradlew committed without its execute bit.
    assert.equal(toolMissing(126, "sh: 1: ./gradlew: Permission denied"), true);
    assert.equal(toolMissing(1, "[WARN  tini (2)] Tini is not running as PID 1\nsh: 1: ./gradlew: Permission denied"), true);
  });
});

describe("a filter that matches no test (ADR-097)", () => {
  it("is a run of no test, never a pass, as dotnet test words it", () => {
    assert.equal(ranNoTests(0, "No test matches the given testcase filter `FullyQualifiedName~2-AC1` in /w/src/cart/tests/bin/Debug/net10.0/cart.tests.dll"), true);
    assert.equal(ranNoTests(0, "Passed!  - Failed:     0, Passed:     1, Skipped:     0, Total:     1"), false);
  });
});
