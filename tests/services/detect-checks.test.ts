// (ADR-066 D2, D5): each CI job that runs on a pull request into the
// default branch is one check, run as the job runs it, in any stack; a job
// this machine cannot run is listed with the reason; the job's services are
// what its check needs; the unit test step writes a per-test report
// for vitest, jest, node --test or pytest. With no CI job, the
// package.json. Nothing is invented.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { coveredByRequiredJob, detectChecks, duplicatedLocalChecks } from "../../cli/src/services/detect-checks.ts";
import { runCheck } from "../../cli/src/evidence/command-gate.ts";
import { stepsScript, type CheckStep, type ProjectCheck } from "../../cli/src/config/config-loader.ts";

function repo(files: Record<string, string>): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-detect-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// A job's check: its steps (ADR-066 D9), their script for reading, CI=true and the job's plain environment.
const CI_ENV = { CI: "true", GITHUB_OUTPUT: "/dev/null", GITHUB_STEP_SUMMARY: "/dev/null" };
const checkOf = (steps: CheckStep[], env: Record<string, string> = {}, rest: Partial<ProjectCheck> = {}): ProjectCheck => ({ run: stepsScript(steps), steps, env: { ...CI_ENV, ...env }, ...rest });

// A Python backend and a Node dashboard in one CI, with its services and a merge job: the shape of a two-stack product.
const TWO_STACKS = `name: CI
on:
  pull_request:
    branches: [dev]
jobs:
  backend:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        ports: ["5433:5432"]
      cache:
        image: redis:7
        ports: [6380:6379]
    env:
      APP_ENV: test
      DATABASE_URL: postgresql://app:app@localhost:5433/app
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
      - run: pip install poetry
      - name: Install dependencies
        run: |
          poetry install --with dev
          poetry run pip install -r worker/requirements.txt
      - run: make lint
      - run: make migrate
      - run: make test-unit
  dashboard:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: dashboard
    steps:
      - uses: pnpm/action-setup@v4
      - run: pnpm install --frozen-lockfile
      - run: pnpm lint
  auto-merge:
    needs: [backend, dashboard]
    runs-on: ubuntu-latest
    steps:
      - run: gh pr merge --squash
`;
const MAKEFILE = "PYTEST := poetry run pytest\n\ntest-unit:\n\t$(PYTEST) tests/ -m \"not integration\"\n\nlint:\n\tpoetry run ruff check .\n";

describe("each CI job is a check, run as the job runs it (KT-197)", () => {
  it("reads a two-stack CI into one check per job with its environment, folder, services and pytest's report", () => {
    const r = repo({ ".github/workflows/ci.yml": TWO_STACKS, Makefile: MAKEFILE, "dashboard/package.json": JSON.stringify({ scripts: { lint: "next lint" } }) });
    try {
      assert.deepEqual(detectChecks(r.root, "dev"), {
        checks: {
          backend: checkOf([
            { name: "Install dependencies", run: "poetry install --with dev\npoetry run pip install -r worker/requirements.txt", setup: true },
            { name: "make lint", run: "make lint" },
            { name: "make migrate", run: "make migrate" },
            { name: "make test-unit", run: "PYTEST_ADDOPTS=--junitxml=test-results.xml make test-unit" },
          ], { APP_ENV: "test", DATABASE_URL: "postgresql://app:app@localhost:5433/app" }, {
            report: { format: "junit-xml", path: "test-results.xml" },
            needs: [{ name: "postgres", host: "localhost", port: 5433, image: "postgres:16", container_port: 5432 }, { name: "cache", host: "localhost", port: 6380, image: "redis:7", container_port: 6379 }],
          }),
          dashboard: checkOf([{ name: "pnpm install --frozen-lockfile", run: "pnpm install --frozen-lockfile", dir: "dashboard", setup: true }, { name: "pnpm lint", run: "pnpm lint", dir: "dashboard" }]),
        },
        skipped: [{ file: "ci.yml", job: "auto-merge", reason: "a deploy, release, merge or end-to-end job, not a check of one change" }],
        toolchain: ["pip install poetry"],
        merges_itself: [{ file: "ci.yml", job: "auto-merge", reason: "it merges the pull request it runs on" }],
        ci_jobs: [
          { file: "ci.yml", job: "backend", gate: "backend", report: { original: "make test-unit", run: "PYTEST_ADDOPTS=--junitxml=test-results.xml make test-unit", format: "junit-xml", path: "test-results.xml" } },
          { file: "ci.yml", job: "dashboard", gate: "dashboard" },
        ],
        source: ".github/workflows/ci.yml",
      });
    } finally {
      r.cleanup();
    }
  });

  it("takes a job in a stack it has no pattern for as it is (go reports its tests, cargo is run as it is)", () => {
    const ci = "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-go@v5\n      - uses: dtolnay/rust-toolchain@stable\n      - run: go test ./...\n      - run: cargo test --workspace\n";
    const r = repo({ ".github/workflows/test.yml": ci });
    try {
      assert.deepEqual(detectChecks(r.root, "main").checks, { test: checkOf([{ name: "go test ./...", run: "set -o pipefail && go test -v ./... 2>&1 | tee test-results.txt" }, { name: "cargo test --workspace", run: "cargo test --workspace" }], {}, { report: { format: "go-test", path: "test-results.txt" } }) });
    } finally {
      r.cleanup();
    }
  });

  it("lists each job it cannot run here with the reason, and makes no check of it", () => {
    const job = (steps: string, extra = "") => `    runs-on: ubuntu-latest\n${extra}    steps:\n${steps}`;
    const ci = `on: pull_request
jobs:
  secret:
${job("      - run: npm test\n        env:\n          TOKEN: ${{ secrets.NPM_TOKEN }}\n")}
  action:
${job("      - uses: docker/build-push-action@v5\n      - run: npm test\n")}
  boxed:
${job("      - run: npm test\n", "    container: node:20\n")}
  windows:
    runs-on: windows-latest
    steps:
      - run: npm test
  gated:
${job("      - run: npm test\n        if: github.event_name == 'push'\n")}
  expression:
${job("      - run: npm test -- --shard=${{ matrix.shard }}\n")}
  powershell:
${job("      - run: npm test\n        shell: pwsh\n")}
  deploy-preview:
${job("      - run: vercel deploy\n")}
`;
    const r = repo({ ".github/workflows/ci.yml": ci });
    try {
      const d = detectChecks(r.root, "main");
      assert.deepEqual(d.checks, {});
      assert.deepEqual(d.skipped.map((s) => [s.job, s.reason]), [
        ["secret", "it uses secrets"],
        ["action", "it uses docker/build-push-action@v5, which runs only on the CI"],
        ["boxed", "it runs in a container"],
        ["windows", `it runs on "windows-latest"`],
        ["gated", "a step runs only when github.event_name == 'push'"],
        ["expression", "a step uses ${{ }} expressions it cannot resolve here"],
        ["powershell", "a step runs in pwsh"],
        ["deploy-preview", "a deploy, release, merge or end-to-end job, not a check of one change"],
      ]);
    } finally {
      r.cleanup();
    }
  });

  it("runs every step a change-detection step would gate, drops it and failure-only steps, and knows the pull request's base", () => {
    const ci = `on: pull_request
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - id: changes
        run: echo "code=true" >> "$GITHUB_OUTPUT"
        env:
          BASE_SHA: \${{ github.event.pull_request.base.sha }}
      - run: npm run lint
        if: steps.changes.outputs.code == 'true'
      - run: bash scripts/check.sh --base "origin/\${{ github.base_ref || 'dev' }}"
      - run: cat logs/*.log
        if: failure()
      - run: npm run build
        if: \${{ always() }}
`;
    const r = repo({ ".github/workflows/ci.yml": ci });
    try {
      assert.deepEqual(detectChecks(r.root, "develop").checks, { ci: checkOf([{ name: "npm run lint", run: "npm run lint" }, { name: 'bash scripts/check.sh --base "origin/develop"', run: 'bash scripts/check.sh --base "origin/develop"' }, { name: "npm run build", run: "npm run build" }]) });
    } finally {
      r.cleanup();
    }
  });

  it("reads only workflows whose pull requests go into the default branch, else those that run on a push to it", () => {
    const pr = (branch: string) => `on:\n  pull_request:\n    branches: [${branch}]\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${branch}\n`;
    const r = repo({ ".github/workflows/ci.yml": pr("dev"), ".github/workflows/ci-qa.yml": pr("qa"), ".github/workflows/release.yml": "on:\n  push:\n    branches: ['release/**']\njobs:\n  unit:\n    steps:\n      - run: echo release\n" });
    try {
      assert.deepEqual(detectChecks(r.root, "dev").checks, { unit: checkOf([{ name: "echo dev", run: "echo dev" }]) });
      assert.deepEqual(detectChecks(r.root, "qa").checks, { unit: checkOf([{ name: "echo qa", run: "echo qa" }]) });
      assert.deepEqual(detectChecks(r.root, "release/2.0").checks, { unit: checkOf([{ name: "echo release", run: "echo release" }]) }, "no pull request CI: the push CI");
    } finally {
      r.cleanup();
    }
  });

  it("runs a job that is the same in two workflows once, and keeps two different ones apart by workflow", () => {
    const job = (cmd: string) => `on: pull_request\njobs:\n  unit:\n    steps:\n      - run: ${cmd}\n`;
    const same = repo({ ".github/workflows/a.yml": job("npm test"), ".github/workflows/b.yml": job("npm test") });
    const different = repo({ ".github/workflows/a.yml": job("npm test"), ".github/workflows/b.yml": job("npm run test:slow") });
    try {
      assert.deepEqual(Object.keys(detectChecks(same.root).checks), ["unit"]);
      assert.deepEqual(Object.keys(detectChecks(different.root).checks), ["unit", "unit-b"]);
    } finally {
      same.cleanup();
      different.cleanup();
    }
  });

  it("keeps a step's own folder and environment to that step, and every step runs even after one fails (ADR-066 D9)", async () => {
    const ci = `on: pull_request
jobs:
  mixed:
    runs-on: ubuntu-latest
    steps:
      - run: echo root > where.txt
      - run: pwd > where.txt
        working-directory: web
        env:
          GREETING: it's here
      - run: echo "$GREETING" >> web/where.txt
      - run: exit 3
      - run: echo after > after.txt
`;
    const r = repo({ ".github/workflows/ci.yml": ci, "web/.keep": "" });
    try {
      const check = detectChecks(r.root).checks["mixed"]!;
      assert.deepEqual(check.steps?.map((st) => [st.name, st.dir ?? "."]), [["echo root > where.txt", "."], ["pwd > where.txt", "web"], ['echo "$GREETING" >> web/where.txt', "."], ["exit 3", "."], ["echo after > after.txt", "."]]);
      const ran = await runCheck(check, r.root, 20_000, process.env);
      assert.equal(ran.exitCode, 3, "the failing step fails the check");
      assert.deepEqual(ran.steps?.map((st) => st.outcome), ["PASS", "PASS", "PASS", "FAIL", "PASS"]);
      assert.equal(readFileSync(join(r.root, "web", "where.txt"), "utf8"), `${realpathSync(join(r.root, "web"))}\n\n`, "the step ran in its folder; its environment did not leak into the next");
      assert.equal(readFileSync(join(r.root, "after.txt"), "utf8"), "after\n", "the step after the failure ran");
    } finally {
      r.cleanup();
    }
  });
});

// QA (acme-site billing-service): the CI installs its gems through setup-ruby's bundler-cache, so the check read from it ran `bundle exec rspec` alone and found no rspec.
describe("a job whose ruby/setup-ruby installs the gems", () => {
  const job = (inputs: string): string => `on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: ruby/setup-ruby@v1\n${inputs}      - run: bundle exec rspec\n`;

  it("keeps that install as its check's setup step, in the action's folder, and adds none without bundler-cache", () => {
    const cached = repo({ ".github/workflows/ci.yml": job("        with:\n          bundler-cache: true\n") });
    const inApi = repo({ ".github/workflows/ci.yml": job("        with:\n          bundler-cache: 'true'\n          working-directory: api\n") });
    const plain = repo({ ".github/workflows/ci.yml": job("") });
    try {
      const install = 'bundle config set --local path "${BUNDLE_PATH:-vendor/bundle}" && bundle install --jobs 4 --retry 2';
      assert.deepEqual(detectChecks(cached.root, "main").checks["test"]!.steps, [{ name: "bundle install", run: install, setup: true }, { name: "bundle exec rspec", run: "bundle exec rspec" }]);
      assert.deepEqual(detectChecks(inApi.root, "main").checks["test"]!.steps![0], { name: "bundle install", run: install, setup: true, dir: "api" });
      assert.deepEqual(detectChecks(plain.root, "main").checks["test"]!.steps, [{ name: "bundle exec rspec", run: "bundle exec rspec" }]);
    } finally {
      cached.cleanup();
      inApi.cleanup();
      plain.cleanup();
    }
  });
});

describe("the unit test step's per-test report (KT-187, ADR-066 D5)", () => {
  it("adds vitest's through a bun script with its own environment, and jest's after npm's --", () => {
    const vitest = repo({
      ".github/workflows/ci.yml": "on: pull_request\njobs:\n  ci:\n    defaults:\n      run:\n        working-directory: frontend\n    steps:\n      - run: bun install\n      - run: bun run test:unit\n        env:\n          VITE_URL: http://localhost\n",
      "frontend/package.json": JSON.stringify({ scripts: { "test:unit": "vitest run --config vitest.unit.config.ts" } }),
    });
    const jest = repo({ ".github/workflows/ci.yml": "on: pull_request\njobs:\n  t:\n    steps:\n      - run: npm ci\n      - run: npm test\n", "package.json": JSON.stringify({ scripts: { test: "jest --ci" } }) });
    try {
      assert.deepEqual(detectChecks(vitest.root).checks["ci"], checkOf([
        { name: "bun install", run: "bun install", dir: "frontend", setup: true },
        { name: "bun run test:unit", run: "export VITE_URL='http://localhost'\nbun run test:unit --reporter=default --reporter=junit --outputFile.junit=test-results.xml", dir: "frontend" },
      ], {}, { report: { format: "junit-xml", path: "frontend/test-results.xml" } }));
      assert.deepEqual(detectChecks(jest.root).checks["t"], checkOf([{ name: "npm ci", run: "npm ci", setup: true }, { name: "npm test", run: "npm test -- --json --outputFile=test-results.json" }], {}, { report: { format: "json-test-reporter", path: "test-results.json" } }));
    } finally {
      vitest.cleanup();
      jest.cleanup();
    }
  });

  it("promises no pytest report it cannot find: a recipe that changes folder or writes its own, or a target that is not pytest", () => {
    const ci = "on: pull_request\njobs:\n  t:\n    steps:\n      - run: make test\n";
    for (const recipe of ["cd api && poetry run pytest", "poetry run pytest --junitxml=out/report.xml", "go test ./..."]) {
      const r = repo({ ".github/workflows/ci.yml": ci, Makefile: `test:\n\t${recipe}\n` });
      try {
        assert.deepEqual(detectChecks(r.root).checks["t"], checkOf([{ name: "make test", run: "make test" }]), recipe);
      } finally {
        r.cleanup();
      }
    }
  });
});

describe("go's per-test report", () => {
  it("lists each test with -v into a file and keeps go test's exit status, for the module's own check and for a CI step", () => {
    const mod = repo({ "go.mod": "module example.com/m\n\ngo 1.21\n" });
    const ci = repo({ "go.mod": "module example.com/m\n", ".github/workflows/ci.yml": "on: pull_request\njobs:\n  t:\n    steps:\n      - run: go test ./...\n" });
    try {
      assert.deepEqual(detectChecks(mod.root).checks["test_unit"], { run: "set -o pipefail && go test -v ./... 2>&1 | tee test-results.txt", report: { format: "go-test", path: "test-results.txt" } });
      assert.deepEqual(detectChecks(ci.root).checks["t"]?.report, { format: "go-test", path: "test-results.txt" });
    } finally {
      mod.cleanup();
      ci.cleanup();
    }
  });

  it("leaves a go test that already pipes, writes json or chains commands as it is", () => {
    for (const run of ["go test -json ./... > out.json", "go test ./... | cat", "go test ./... && go vet ./..."]) {
      const r = repo({ ".github/workflows/ci.yml": `on: pull_request\njobs:\n  t:\n    steps:\n      - run: ${run}\n` });
      try {
        assert.equal(detectChecks(r.root).checks["t"]?.report, undefined, run);
      } finally {
        r.cleanup();
      }
    }
  });
});

describe("the per-test reports of Maven and Gradle", () => {
  it("reads every module's JUnit files by glob, for the module's own check and for a CI step, from the folder it is in", () => {
    const maven = repo({ "pom.xml": "<project/>" });
    const gradle = repo({ "svc/build.gradle.kts": "", "svc/gradlew": "" });
    const ci = repo({ ".github/workflows/ci.yml": "on: pull_request\njobs:\n  t:\n    steps:\n      - run: mvn -B test\n" });
    try {
      assert.deepEqual(detectChecks(maven.root).checks["test_unit"], { run: "mvn -B verify", report: { format: "junit-xml", path: "**/target/{surefire,failsafe}-reports/TEST-*.xml" } });
      assert.deepEqual(detectChecks(gradle.root).checks["test_unit"]?.report, { format: "junit-xml", path: "svc/**/build/test-results/test/TEST-*.xml" });
      assert.deepEqual(detectChecks(ci.root).checks["t"]?.report, { format: "junit-xml", path: "**/target/{surefire,failsafe}-reports/TEST-*.xml" });
    } finally {
      maven.cleanup();
      gradle.cleanup();
      ci.cleanup();
    }
  });
});

describe("the narrow command a test check is proposed with (KT-468)", () => {
  it("proposes the runner's own related-test selection, with the whole run's report, for a root test script that is the runner alone", () => {
    const pkg = repo({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }), "package-lock.json": "{}" });
    const ci = repo({ ".github/workflows/ci.yml": "on: pull_request\njobs:\n  t:\n    steps:\n      - run: pnpm install\n      - run: pnpm test\n", "package.json": JSON.stringify({ scripts: { test: "jest" } }), "pnpm-lock.yaml": "" });
    try {
      assert.equal(detectChecks(pkg.root).checks["test_unit"]?.narrow, "npx vitest related --run {files} --passWithNoTests --reporter=default --reporter=junit --outputFile.junit=test-results.xml");
      assert.equal(detectChecks(ci.root).checks["t"]?.narrow, "pnpm exec jest --findRelatedTests {files} --passWithNoTests --json --outputFile=test-results.json");
    } finally {
      pkg.cleanup();
      ci.cleanup();
    }
  });

  it("proposes none it would have to invent: a script with options of its own, a job that does more than test, a test in a folder", () => {
    const cases = [
      repo({ "package.json": JSON.stringify({ scripts: { test: "vitest run --config vitest.unit.config.ts" } }) }),
      repo({ ".github/workflows/ci.yml": "on: pull_request\njobs:\n  t:\n    steps:\n      - run: npm ci\n      - run: npm run lint\n      - run: npm test\n", "package.json": JSON.stringify({ scripts: { test: "vitest", lint: "eslint ." } }) }),
      repo({ "web/package.json": JSON.stringify({ scripts: { test: "vitest run" } }) }),
    ];
    try {
      for (const c of cases) assert.deepEqual(Object.values(detectChecks(c.root).checks).filter((k) => k.narrow !== undefined), []);
    } finally {
      for (const c of cases) c.cleanup();
    }
  });
});

describe("with no CI job to use, the package.json", () => {
  it("reads the package.json of the root or of the one app folder, with its package manager and node --test's report", () => {
    const r = repo({ "web/package.json": JSON.stringify({ scripts: { test: "node --test", typecheck: "tsc --noEmit" } }), "web/pnpm-lock.yaml": "" });
    try {
      assert.deepEqual(detectChecks(r.root), {
        checks: {
          install: { run: "cd web && pnpm install --frozen-lockfile" },
          type_check: { run: "cd web && pnpm run typecheck" },
          test_unit: { run: "cd web && node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml", report: { format: "junit-xml", path: "web/test-results.xml" } },
        },
        skipped: [],
        toolchain: [],
        merges_itself: [],
        ci_jobs: [],
        source: "web/package.json",
      });
    } finally {
      r.cleanup();
    }
  });

  it("falls back to it when the CI's jobs cannot run here, still saying which and why", () => {
    const r = repo({ ".github/workflows/ci.yml": "on: pull_request\njobs:\n  build:\n    steps:\n      - uses: docker/build-push-action@v5\n", "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
    try {
      const d = detectChecks(r.root);
      assert.deepEqual(Object.keys(d.checks), ["install", "test_unit"]);
      assert.equal(d.source, "package.json");
      assert.deepEqual(d.skipped.map((s) => s.job), ["build"]);
    } finally {
      r.cleanup();
    }
  });

  it("records each CI service's image, container port and plain environment, and leaves out an environment the CI resolves at run time (KT-200 AC2)", () => {
    const ci = "on: pull_request\njobs:\n  api:\n    runs-on: ubuntu-latest\n    services:\n      db:\n        image: postgres:16-alpine\n        env:\n          POSTGRES_PASSWORD: app\n          POSTGRES_DB: app\n        ports: [\"127.0.0.1:5434:5432/tcp\"]\n      queue:\n        image: rabbitmq:3\n        env:\n          RABBITMQ_DEFAULT_PASS: ${{ matrix.pass }}\n        ports: [5672]\n    steps:\n      - run: make test\n";
    const r = repo({ ".github/workflows/ci.yml": ci });
    try {
      assert.deepEqual(detectChecks(r.root).checks["api"]?.needs, [
        { name: "db", host: "localhost", port: 5434, image: "postgres:16-alpine", container_port: 5432, env: { POSTGRES_PASSWORD: "app", POSTGRES_DB: "app" } },
        { name: "queue", host: "localhost", port: 5672, image: "rabbitmq:3", container_port: 5672 },
      ]);
    } finally {
      r.cleanup();
    }
  });

  it("invents nothing: no CI and no package.json, or a test script it cannot rewrite, gives no check or no report", () => {
    const empty = repo({ "README.md": "hi\n" });
    const shell = repo({ "package.json": JSON.stringify({ scripts: { test: "node --test $(find test -name '*.test.js')" } }) });
    try {
      assert.deepEqual(detectChecks(empty.root), { checks: {}, skipped: [], toolchain: [], merges_itself: [], ci_jobs: [], source: null });
      assert.deepEqual(detectChecks(shell.root).checks["test_unit"], { run: "npm test" }, "run as the project runs it, with no report it cannot promise");
    } finally {
      empty.cleanup();
      shell.cleanup();
    }
  });
});

describe("a local check that re-runs a required CI job is found (KT-450)", () => {
  const ci = "on: pull_request\njobs:\n  ci:\n    name: Lint · Type-check · Test · Build\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint:docs\n";

  it("names the check, the job's gate and the job, when both are required", () => {
    const r = repo({ ".github/workflows/ci.yml": ci });
    try {
      const detected = detectChecks(r.root, "main");
      assert.deepEqual(duplicatedLocalChecks(detected, ["Lint · Type-check · Test · Build", "command.ci", "command.docs", "docs"]), [
        { check: "command.ci", gate: "Lint · Type-check · Test · Build", job: "ci" },
        { check: "command.docs", gate: "docs", job: "docs" },
      ]);
    } finally {
      r.cleanup();
    }
  });

  it("finds nothing when only one of the two is required, or the local check does not exist", () => {
    const r = repo({ ".github/workflows/ci.yml": ci });
    try {
      const detected = detectChecks(r.root, "main");
      assert.deepEqual(duplicatedLocalChecks(detected, ["command.ci"]), []);
      assert.deepEqual(duplicatedLocalChecks(detected, ["Lint · Type-check · Test · Build"]), []);
      assert.deepEqual(duplicatedLocalChecks(detected, ["Lint · Type-check · Test · Build", "command.other"]), []);
    } finally {
      r.cleanup();
    }
  });
});

describe("a suggested check whose CI job is already required is known (KT-453)", () => {
  it("maps each such check to the gate that certifies it, whether or not the local check is required", () => {
    const ci = "on: pull_request\njobs:\n  ci:\n    name: Lint · Test\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint:docs\n";
    const r = repo({ ".github/workflows/ci.yml": ci });
    try {
      const detected = detectChecks(r.root, "main");
      assert.deepEqual(coveredByRequiredJob(detected, ["Lint · Test"]), { ci: "Lint · Test" });
      assert.deepEqual(coveredByRequiredJob(detected, ["Lint · Test", "docs"]), { ci: "Lint · Test", docs: "docs" });
      assert.deepEqual(coveredByRequiredJob(detected, ["command.ci"]), {}, "a local check required, its job not, is not covered");
    } finally {
      r.cleanup();
    }
  });
});

// ADR-097: a job named by an expression reports as what it evaluates to, so it is no gate to require.
describe("a job whose name is an expression (ADR-097)", () => {
  it("is not proposed as a required CI gate, and a plainly named job beside it is", () => {
    const r = repo({ ".github/workflows/ci.yml": "on: pull_request\njobs:\n  build:\n    name: Build ${{ github.event_name }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: make build\n  test:\n    name: Tests\n    runs-on: ubuntu-latest\n    steps:\n      - run: make test\n" });
    try {
      assert.deepEqual(detectChecks(r.root).ci_jobs.map((j) => j.gate), ["Tests"]);
    } finally {
      r.cleanup();
    }
  });
});
