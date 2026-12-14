// setup reads the checks of a repository built by Azure
// Pipelines or GitLab CI from its pipeline, naming what it cannot resolve,
// leaves a repository with GitHub Actions as it was, and says when the CI
// systems a repository defines, or its CI and its manifests, disagree.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { azurePipelines, ciCoverage, ciDefinitions, ciGaps, gitlabCi, stepReaches } from "../../cli/src/services/ci-pipelines.ts";
import { detectChecks } from "../../cli/src/services/detect-checks.ts";
import { ciConsistencyDraft } from "../../cli/src/bootstrap/findings.ts";

function repo(files: Readonly<Record<string, string>>): { readonly root: string; readonly done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-ci-pipelines-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

const PACKAGE = JSON.stringify({ name: "web", scripts: { build: "tsc -b", lint: "eslint .", test: "vitest run" } });

const AZURE = `trigger: [main]
pool: { vmImage: ubuntu-latest }
variables:
  buildConfiguration: Release
stages:
  - stage: Build
    jobs:
      - job: web
        displayName: Web app
        steps:
          - checkout: self
          - task: NodeTool@0
            inputs: { versionSpec: '20.x' }
          - script: npm ci
            displayName: Install dependencies
          - script: npm run lint
          - bash: npm test -- --reporter=junit
            workingDirectory: $(Build.SourcesDirectory)
          - task: PublishTestResults@2
            condition: always()
      - job: api
        steps:
          - task: DotNetCoreCLI@2
            inputs: { command: build, projects: 'src/Api.csproj', arguments: '-c $(buildConfiguration)' }
      - job: tools
        pool: { vmImage: windows-latest }
        steps:
          - script: build.cmd
      - job: shared
        steps:
          - template: steps/common.yml
      - job: docs
        steps:
          - pwsh: ./make-docs.ps1
      - job: temp
        steps:
          - script: cp out $(Agent.TempDirectory)
  - stage: Ship
    jobs:
      - deployment: prod
        environment: production
`;

const GITLAB = `include:
  - project: platform/ci-templates
    file: /node.yml
default:
  before_script:
    - npm ci
variables:
  NODE_ENV: test
.node:
  image: node:20
  variables:
    FORCE_COLOR: "0"
lint:
  extends: .node
  stage: test
  script:
    - npm run lint
unit:
  extends: .node
  stage: test
  script: npm test
deploy:
  stage: deploy
  script: ./deploy.sh
  when: manual
downstream:
  trigger: platform/other
broken:
  extends: .missing
  script: echo
`;

describe("checks from Azure Pipelines and GitLab CI (KT-746)", () => {
  it("reads an Azure pipeline's script, bash and known task steps, resolving its variables and naming what it cannot read", () => {
    const fx = repo({ "azure-pipelines.yml": AZURE, "package.json": PACKAGE });
    try {
      const read = azurePipelines(fx.root);
      assert.deepEqual(read.jobs.map((j) => [j.id, j.name, j.commands.map((c) => [c.name, c.run, c.dir])]), [
        ["Build-web", "Web app", [["Install dependencies", "npm ci", "."], ["npm run lint", "npm run lint", "."], ["npm test -- --reporter=junit", "npm test -- --reporter=junit", "."]]],
        ["Build-api", "api", [["dotnet build src/Api.csproj -c Release", "dotnet build src/Api.csproj -c Release", "."]]],
      ]);
      assert.deepEqual(read.skipped.map((s) => [s.job, s.reason]), [
        ["Build.tools", 'it runs on {"vmImage":"windows-latest"}'],
        ["Build.shared", "it uses the step template steps/common.yml, not read here"],
        ["Build.docs", "a step runs in PowerShell"],
        ["Build.temp", "a step uses the pipeline variable Agent.TempDirectory, which it cannot resolve here"],
        ["Ship.prod", "it is a deployment, not a check of one change"],
      ]);
    } finally {
      fx.done();
    }
  });

  it("reads a GitLab pipeline's jobs with their before_script and what they extend in the file, naming what it cannot", () => {
    const fx = repo({ ".gitlab-ci.yml": GITLAB });
    try {
      const read = gitlabCi(fx.root);
      assert.deepEqual(read.jobs.map((j) => [j.id, j.commands.map((c) => c.run), j.env]), [
        ["lint", ["npm ci", "npm run lint"], { NODE_ENV: "test", FORCE_COLOR: "0" }],
        ["unit", ["npm ci", "npm test"], { NODE_ENV: "test", FORCE_COLOR: "0" }],
      ]);
      assert.deepEqual(read.skipped.map((s) => [s.job, s.reason]), [
        ["include", "jobs it includes from other files are not read here"],
        ["deploy", "it runs only when a person starts it"],
        ["downstream", "it starts another pipeline"],
        ["broken", "it extends .missing, which is not in this file"],
      ]);
    } finally {
      fx.done();
    }
  });

  it("makes an Azure-built repository's checks its pipeline's jobs, the install a setup step, with the jobs left out said", () => {
    const fx = repo({ "azure-pipelines.yml": AZURE, "package.json": PACKAGE });
    try {
      const d = detectChecks(fx.root, "main");
      assert.equal(d.source, "azure-pipelines.yml");
      assert.deepEqual(Object.keys(d.checks), ["build-web", "build-api"]);
      assert.deepEqual(d.checks["build-web"]!.steps!.map((s) => [s.name, s.run.split("\n").at(-1)!.split(" -- ")[0], s.setup ?? false]), [["Install dependencies", "npm ci", true], ["npm run lint", "npm run lint", false], ["npm test -- --reporter=junit", "npm test", false]], "each command a step; the test step may carry a per-test report, as a workflow's does");
      assert.deepEqual(d.ci_jobs, [], "no Azure job is a gate: the host names its runs its own way");
      assert.ok(d.skipped.some((s) => s.job === "Ship.prod"));
    } finally {
      fx.done();
    }
  });

  it("reads a repository with GitHub Actions from its workflows alone, as before, whatever other CI it also has", () => {
    const workflow = "on: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: npm test\n";
    const fx = repo({ ".github/workflows/ci.yml": workflow, "azure-pipelines.yml": AZURE, "package.json": PACKAGE });
    const only = repo({ ".github/workflows/ci.yml": workflow, "package.json": PACKAGE });
    try {
      const both = detectChecks(fx.root, "main");
      assert.deepEqual(both, detectChecks(only.root, "main"), "an Azure pipeline beside GitHub Actions changes nothing about the checks");
      assert.equal(both.source, ".github/workflows/ci.yml");
    } finally {
      fx.done();
      only.done();
    }
  });

  it("falls back to the manifests when a pipeline has no job it can run here, keeping why", () => {
    const fx = repo({ "azure-pipelines.yml": "extends:\n  template: corp/pipeline.yml\n", "package.json": PACKAGE });
    try {
      const d = detectChecks(fx.root, "main");
      assert.equal(d.source, "package.json");
      assert.deepEqual(d.skipped.map((s) => s.reason), ["it extends a template, not read here"]);
    } finally {
      fx.done();
    }
  });
});

describe("whether the CI systems and the manifests agree (KT-747)", () => {
  const GH_LINT_TEST = "on: [pull_request]\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: npm run lint\n      - run: npm test\n";

  it("lists every CI system the repository defines", () => {
    const fx = repo({ ".github/workflows/ci.yml": GH_LINT_TEST, "azure-pipelines.yml": AZURE, "Jenkinsfile": "pipeline {}", ".circleci/config.yml": "version: 2.1\n" });
    try {
      assert.deepEqual(ciDefinitions(fx.root).map((d) => [d.system, d.file]), [["GitHub Actions", ".github/workflows/ci.yml"], ["Azure Pipelines", "azure-pipelines.yml"], ["Jenkins", "Jenkinsfile"], ["CircleCI", ".circleci/config.yml"]]);
    } finally {
      fx.done();
    }
  });

  it("says which system runs what, and what one runs that another does not, with a CI it cannot read named", () => {
    const azureTestOnly = "pool: { vmImage: ubuntu-latest }\nsteps:\n  - script: npm ci\n  - script: npm test\n";
    const fx = repo({ ".github/workflows/ci.yml": GH_LINT_TEST, "azure-pipelines.yml": azureTestOnly, "Jenkinsfile": "pipeline {}", "package.json": PACKAGE });
    try {
      const draft = ciConsistencyDraft(ciCoverage(fx.root))!;
      assert.equal(draft.kind, "ci_inconsistent");
      assert.equal(draft.severity, "medium");
      assert.equal(draft.title, "3 CI systems are defined, and they check different things");
      assert.deepEqual(draft.evidence, [
        "GitHub Actions (.github/workflows/ci.yml): runs lint, tests",
        "Azure Pipelines (azure-pipelines.yml): runs tests",
        "Jenkins (Jenkinsfile): its steps are not read here",
        "Azure Pipelines runs no lint, which GitHub Actions runs",
        "package.json declares build, which no CI runs",
      ]);
    } finally {
      fx.done();
    }
  });

  it("says when the one CI leaves out a check the manifests declare, and says nothing when it runs them all", () => {
    const testOnly = "on: [pull_request]\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
    const gap = repo({ ".github/workflows/ci.yml": testOnly, "package.json": PACKAGE });
    const whole = repo({ ".github/workflows/ci.yml": `${GH_LINT_TEST}      - run: npm run build\n`, "package.json": PACKAGE });
    const none = repo({ "package.json": PACKAGE });
    try {
      const draft = ciConsistencyDraft(ciCoverage(gap.root))!;
      assert.equal(draft.title, "Your CI leaves out a check the project declares");
      assert.deepEqual(draft.evidence.slice(1), ["package.json declares build, which no CI runs", "package.json declares lint, which no CI runs"]);
      assert.equal(ciConsistencyDraft(ciCoverage(whole.root)), null, "one CI that runs what the project declares");
      assert.equal(ciConsistencyDraft(ciCoverage(none.root)), null, "no CI: nothing to compare");
    } finally {
      gap.done();
      whole.done();
      none.done();
    }
  });

  it("compares the CI with a Python project's pytest, linter and type checker configuration, naming the file that declares each (KT-748)", () => {
    const pyproject = "[project]\nname = \"svc\"\n\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n\n[tool.ruff]\nline-length = 100\n\n[tool.mypy]\nstrict = true\n";
    const pytestOnly = "on: [pull_request]\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pip install -e .[dev]\n      - run: pytest -q\n";
    const fx = repo({ "pyproject.toml": pyproject, ".github/workflows/ci.yml": pytestOnly });
    const viaFiles = repo({ "setup.cfg": "[flake8]\nmax-line-length = 100\n", "mypy.ini": "[mypy]\n", "tests/unit/test_api.py": "def test_ok(): pass\n", ".gitlab-ci.yml": "unit:\n  script: tox -e py312\n" });
    try {
      assert.deepEqual(ciCoverage(fx.root).declared, [{ kind: "type_check", by: "pyproject.toml", dir: "." }, { kind: "lint", by: "pyproject.toml", dir: "." }, { kind: "test", by: "pyproject.toml", dir: "." }]);
      assert.deepEqual(ciConsistencyDraft(ciCoverage(fx.root))!.evidence.slice(1), ["pyproject.toml declares type check, which no CI runs", "pyproject.toml declares lint, which no CI runs"]);
      assert.deepEqual(ciCoverage(viaFiles.root).declared, [{ kind: "type_check", by: "mypy.ini", dir: "." }, { kind: "lint", by: "setup.cfg", dir: "." }, { kind: "test", by: "tests/", dir: "." }], "configuration in its own files, and tests found by their files");
      assert.deepEqual(ciConsistencyDraft(ciCoverage(viaFiles.root))!.evidence.slice(1), ["mypy.ini declares type check, which no CI runs", "setup.cfg declares lint, which no CI runs"], "a tox run counts as the tests");
    } finally {
      fx.done();
      viaFiles.done();
    }
  });

  it("compares the CI with a .NET solution's build and its test project, never looking in what was installed or built (KT-748)", () => {
    const testProject = "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><PackageReference Include=\"Microsoft.NET.Test.Sdk\" Version=\"17.11.0\" /></ItemGroup></Project>";
    const buildOnly = "pool: { vmImage: ubuntu-latest }\nsteps:\n  - task: DotNetCoreCLI@2\n    inputs: { command: build, projects: Bank.sln }\n";
    const fx = repo({ "Bank.sln": "", "src/Bank.Api/Bank.Api.csproj": "<Project Sdk=\"Microsoft.NET.Sdk.Web\" />", "test/Bank.Checks/Bank.Checks.csproj": testProject, "azure-pipelines.yml": buildOnly, "node_modules/x/Y.Tests.csproj": testProject, "src/Bank.Api/obj/Z.Tests.csproj": testProject });
    const whole = repo({ "Bank.sln": "", "tests/Bank.Tests/Bank.Tests.csproj": "<Project />", "azure-pipelines.yml": "pool: { vmImage: ubuntu-latest }\nsteps:\n  - script: dotnet build Bank.sln\n  - script: dotnet test Bank.sln\n" });
    try {
      assert.deepEqual(ciCoverage(fx.root).declared, [{ kind: "build", by: "Bank.sln", dir: "." }, { kind: "test", by: "test/Bank.Checks/Bank.Checks.csproj", dir: "." }], "a test project by its test SDK, whatever its name");
      assert.deepEqual(ciConsistencyDraft(ciCoverage(fx.root))!.evidence, ["Azure Pipelines (azure-pipelines.yml): runs build", "test/Bank.Checks/Bank.Checks.csproj declares tests, which no CI runs"]);
      assert.deepEqual(ciCoverage(whole.root).declared.map((d) => d.by), ["Bank.sln", "tests/Bank.Tests/Bank.Tests.csproj"], "or by its name");
      assert.equal(ciConsistencyDraft(ciCoverage(whole.root)), null, "a CI that builds and tests what the solution declares");
    } finally {
      fx.done();
      whole.done();
    }
  });

  it("knows Google Cloud Build, Travis and Drone by what they run, and names TeamCity as not read (KT-749)", () => {
    const fx = repo({
      "cloudbuild.yaml": "steps:\n- name: gcr.io/k8s-skaffold/skaffold:v2\n  entrypoint: bash\n  args: ['-c', 'skaffold run -f=skaffold.yaml']\n",
      ".travis.yml": "language: python\nscript:\n  - pytest\n",
      ".drone.yml": "kind: pipeline\nsteps:\n  - name: lint\n    commands: [ruff check .]\n",
      ".teamcity/settings.kts": "version = \"2024.03\"",
    });
    try {
      assert.deepEqual(ciCoverage(fx.root).systems.map((x) => [x.system, x.kinds]), [["Google Cloud Build", ["build"]], ["Travis CI", ["test"]], ["Drone", ["lint"]], ["TeamCity", null]]);
    } finally {
      fx.done();
    }
  });

  it("compares each folder of a monorepo with what the CI runs there: in it, naming it, in a loop over it, or by a wildcard over its parent (KT-749)", () => {
    const workflow = [
      "on: [pull_request]", "jobs:", "  ci:", "    runs-on: ubuntu-latest", "    steps:",
      "      - run: |", "          for SVC in \"shipping\" \"catalog\"; do", "            pushd src/$SVC", "            go test", "            popd", "          done",
      "      - run: dotnet test src/cart/",
      "      - run: npm test", "        working-directory: web",
      "      - run: for d in libs/*; do (cd $d && npm run lint); done",
    ].join("\n");
    const fx = repo({
      ".github/workflows/ci.yml": workflow,
      "src/shipping/go.mod": "module shipping", "src/shipping/quote_test.go": "package main",
      "src/catalog/go.mod": "module catalog", "src/catalog/catalog_test.go": "package main",
      "src/checkout/go.mod": "module checkout", "src/checkout/money/money_test.go": "package money",
      "src/cart/cart.sln": "", "src/cart/tests/cart.tests.csproj": "<Project />",
      "web/package.json": JSON.stringify({ scripts: { test: "vitest run", lint: "eslint ." } }),
      "libs/ui/package.json": JSON.stringify({ scripts: { lint: "eslint ." } }),
      "src/email/pyproject.toml": "[tool.pytest.ini_options]\n",
    });
    try {
      const cov = ciCoverage(fx.root);
      assert.ok(cov.workspaces.length > 1);
      assert.deepEqual(ciGaps(cov), [
        "web/package.json declares lint, which no CI runs there",
        "src/email/pyproject.toml declares tests, which no CI runs there",
        "src/checkout/money/*_test.go declares tests, which no CI runs there",
      ], "the Go loop, the .NET path, the working directory and the wildcard each reach their folders; what none reaches is named with its folder");
    } finally {
      fx.done();
    }
  });

  it("reaches a folder by Go's recursive pattern, from where the step runs or changes into, and a root step only the root (KT-749)", () => {
    const ws = ["src/api", "src/api/money", "web"];
    assert.equal(stepReaches({ text: "go test ./...", dir: "src/api" }, "src/api/money", ws), true);
    assert.equal(stepReaches({ text: "cd src/api && go test ./...", dir: "." }, "src/api/money", ws), true);
    assert.equal(stepReaches({ text: "go test ./src/...", dir: "." }, "src/api/money", ws), true);
    assert.equal(stepReaches({ text: "cd src/api && go test", dir: "." }, "src/api/money", ws), false, "a bare go test runs one folder");
    assert.equal(stepReaches({ text: "npm test", dir: "." }, "web", ws), false);
    assert.equal(stepReaches({ text: "npm test --workspaces", dir: "." }, "web", ws), true);
  });
});
