// setup learns a repository it has never seen. It finds
// the guidance its people wrote for agents (CLAUDE.md, Cursor and Copilot
// rules, GEMINI.md, CONTRIBUTING.md) and gives it to every agent session,
// whichever agent runs; it maps the repository's stacks from their
// manifests; and with no CI it finds checks for any stack and for a
// workspace's packages. Nothing a file does not show is invented.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { findGuidance, fsView, languagesOf, mapRepository, narrowCheck, runtimeLines, runtimeOf, stacksIn, surveyMarkdown, unsupportedStacksOf } from "../../cli/src/services/repo-survey.ts";
import { detectChecks } from "../../cli/src/services/detect-checks.ts";
import { assemblePrompt } from "../../cli/src/loop/prompt.ts";
import { planSetupDefaults, runSetup } from "../../cli/src/services/setup.ts";

const ROOT = resolve(import.meta.dirname, "../..");

function tree(files: Readonly<Record<string, string>>): { readonly root: string; readonly cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-survey-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const checksOf = (root: string): Record<string, string> => Object.fromEntries(Object.entries(detectChecks(root).checks).map(([k, c]) => [k, c!.run]));

describe("setup learns the repository's own guidance (KT-355)", () => {
  it("finds every kind of agent and contributor guidance, with its title, and nothing else", () => {
    const t = tree({
      "CLAUDE.md": "# Billing service\n\nUse poetry.\n",
      "GEMINI.md": "Prefer small functions.\n",
      ".github/copilot-instructions.md": "## Copilot rules\n",
      ".cursor/rules/api.mdc": "---\ndescription: API conventions\nglobs: api/**\n---\nReturn problem+json.\n",
      ".cursor/rules/db/migrations.md": "# Migrations\n",
      ".github/instructions/tests.instructions.md": "# Tests\n",
      ".cursorrules": "Always type everything.\n",
      "CONTRIBUTING.md": "# Contributing to Billing\n",
      "README.md": "# Billing\n",
      "docs/notes.md": "# Not guidance\n",
    });
    try {
      assert.deepEqual(findGuidance(t.root).map((g) => [g.path, g.title]), [
        ["CLAUDE.md", "Billing service"], ["GEMINI.md", "Prefer small functions."], [".github/copilot-instructions.md", "Copilot rules"],
        [".cursorrules", "Always type everything."], ["CONTRIBUTING.md", "Contributing to Billing"],
        [".cursor/rules/api.mdc", "API conventions"], [".cursor/rules/db/migrations.md", "Migrations"], [".github/instructions/tests.instructions.md", "Tests"],
      ]);
      assert.deepEqual(findGuidance(tree({ "README.md": "# x\n" }).root), [], "a readme is not guidance");
    } finally {
      t.cleanup();
    }
  });

  it("gives every agent session the guidance whole within its budget, cut at a heading past it, whichever agent runs (KT-402)", () => {
    // A brownfield CLAUDE.md of 20,000 characters arrives whole; a 40,000-character rule file is cut where a section starts, and says what was left out.
    const big = `# Big\n\n${"x".repeat(20_000)}\n\n## Middle\n\n${"y".repeat(10_000)}\n\n## Late section\n\n${"z".repeat(10_000)}\n`;
    const t = tree({ "AGENTS.md": "# Agents\n", "CLAUDE.md": `# Billing\n\nRun \`make test\`.\n\n${"c".repeat(20_000)}\n`, ".cursor/rules/big.mdc": big });
    try {
      const prompt = assemblePrompt({ issue: { id: "1", native_ref: null, identifier: "B-1", title: "t", description: "d", priority: null, state: "Ready", branch_name: null, url: null, assignee_id: null, labels: [], blocked_by: [], dispatchable: true, created_at: null, updated_at: null }, workflow: { config: {}, promptTemplate: "Work on {{ issue.identifier }}." }, worktree: t.root, attempt: 1 });
      assert.match(prompt, /## The repository's own guidance[\s\S]*### CLAUDE\.md\n\n# Billing\n\nRun `make test`\.\n\nc{20000}\n/, "a 20,000-character file arrives whole");
      assert.match(prompt, /### \.cursor\/rules\/big\.mdc\n\n# Big\n\nx{20000}\n\n## Middle\n\ny{10000}\n\n\(10,01\d more characters not included, from "Late section" on: read the rest in \.cursor\/rules\/big\.mdc when the ticket touches what it covers\.\)/, "cut at the heading past the budget, never mid-section");
      assert.doesNotMatch(prompt, /zzzz/);
      const tight = assemblePrompt({ issue: { id: "1", native_ref: null, identifier: "B-1", title: "t", description: "d", priority: null, state: "Ready", branch_name: null, url: null, assignee_id: null, labels: [], blocked_by: [], dispatchable: true, created_at: null, updated_at: null }, workflow: { config: {}, promptTemplate: "Work on {{ issue.identifier }}." }, worktree: t.root, attempt: 1, guidance: { file_chars: 8_000, total_chars: 10_000 } });
      assert.match(tight, /### CLAUDE\.md\n\n# Billing[\s\S]*\(12,0\d\d more characters not included: read the rest in CLAUDE\.md/, "a budget the policy sets is honoured, and a file with no later heading is cut at it");
      assert.match(tight, /### \.cursor\/rules\/big\.mdc\n\n# Big\n\nx{1993}\n\n\(38,0\d\d more characters not included, from "Middle" on/, "what is left of the total goes to the next file, cut at the budget when no heading falls in its latter half");
      assert.ok(tight.length < 12_000);
    } finally {
      t.cleanup();
    }
  });
});

describe("setup maps the repository's shape (KT-355)", () => {
  it("reads each stack from its manifest, its workspace and its CI", () => {
    const t = tree({
      "package.json": JSON.stringify({ workspaces: ["packages/*"], devDependencies: { vitest: "1", typescript: "5" } }),
      "pnpm-lock.yaml": "", "turbo.json": "{}", "tsconfig.json": "{}",
      "packages/web/package.json": "{}",
      "api/pyproject.toml": "[tool.poetry]\nname='api'\n[tool.poetry.group.dev.dependencies]\npytest='8'\n",
      "api/poetry.lock": "",
      "svc/go.mod": "module svc\n", "engine/Cargo.toml": "[workspace]\nmembers = [\"core\", \"cli\"]\n",
      "jvm/pom.xml": "<project/>", ".gitlab-ci.yml": "test: {}\n", ".github/workflows/ci.yml": "on: push\n",
    });
    try {
      const map = mapRepository(t.root);
      assert.deepEqual(map.stacks.map((s) => [s.dir, s.language, s.manager, s.test.join(",")]), [
        [".", "typescript", "pnpm + turbo", "vitest"], ["api", "python", "poetry", "pytest"], ["engine", "rust", "cargo", "cargo test"],
        ["jvm", "java", "maven", "mvn verify"], ["packages/web", "javascript", "npm", ""], ["svc", "go", "go modules", "go test"],
      ]);
      assert.deepEqual(map.stacks[0]!.workspace, ["packages/*"]);
      assert.deepEqual(map.stacks.find((s) => s.language === "rust")!.workspace, ["core", "cli"]);
      assert.deepEqual(map.ci, ["GitHub Actions (.github/workflows/ci.yml)", "GitLab CI (.gitlab-ci.yml)"]);
      const md = surveyMarkdown(map, [{ path: "CLAUDE.md", title: "Billing", bytes: 9 }]);
      assert.match(md, /^<!-- terafactory:repository:start -->\n## This repository/);
      assert.match(md, /- `api\/`: python, poetry; tests with pytest/);
      assert.match(md, /- `CLAUDE\.md`: Billing\n<!-- terafactory:repository:end -->$/);
    } finally {
      t.cleanup();
    }
  });

  it("writes the map and the guidance into AGENTS.md when it sets up, keeping what was there, and shows them first", async () => {
    const t = tree({ "AGENTS.md": "# Our agents\n\nBe kind.\n", "CLAUDE.md": "# House rules\n", "pyproject.toml": "[project]\nname='b'\n[project.optional-dependencies]\ndev=['pytest','ruff']\n", "requirements.txt": "fastapi\n" });
    const git = (...a: string[]) => spawnSync("git", a, { cwd: t.root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "CI");
    git("config", "user.email", "ci@test");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    try {
      const plan = planSetupDefaults(t.root, ROOT, { readiness: (a) => ({ agent: a, installed: false, ready: false }), githubSignedIn: () => false, installed: () => true });
      assert.deepEqual(plan.decisions.filter((d) => d.setting === "Repository" || d.setting === "Its own guidance").map((d) => d.value), ["python", "CLAUDE.md"]);
      await runSetup(t.root, { id: "priya", roles: ["admin"] }, undefined, plan);
      const agents = readFileSync(join(t.root, "AGENTS.md"), "utf8");
      assert.match(agents, /^# Our agents\n\nBe kind\.\n/, "the people's own text stays first");
      assert.match(agents, /- Root: python, pip; tests with pytest/);
      assert.match(agents, /- `CLAUDE\.md`: House rules/);
      assert.equal(agents.split("terafactory:repository:start").length, 2, "once");
      assert.equal(plan.decisions.some((d) => d.setting === "AGENTS.md says otherwise"), false, "nothing to flag in it");
    } finally {
      t.cleanup();
    }
  });
});

describe("setup inventories how the project runs and what it talks to (KT-401)", () => {
  it("reads containers, compose services, deploy manifests and example-environment names, never a value, and says it in words", () => {
    const t = tree({
      "Dockerfile": "FROM node:22\n", "Dockerfile.prod": "FROM node:22\n",
      "docker-compose.yml": "services:\n  db:\n    image: pgvector/pgvector:pg16\n  cache:\n    image: redis:7-alpine\n  app:\n    build: .\n",
      "fly.toml": "app = 'billing'\n", "terraform/main.tf": "", "k8s/deploy.yaml": "",
      ".env.example": "# comment\nDATABASE_URL=postgresql://user:hunter2@localhost/db\nexport STRIPE_SECRET_KEY=sk_live_abc\nSENTRY_DSN=https://x@sentry.io/1\nAPP_ENV=test\n",
      ".env.qa.example": "REDIS_URL=redis://localhost\n",
      "README.md": "# Billing\n",
    });
    try {
      const r = runtimeOf(fsView(t.root));
      assert.deepEqual(r.containers, ["Dockerfile", "Dockerfile.prod", "docker-compose.yml"]);
      assert.deepEqual(r.compose_services, ["db (pgvector/pgvector:pg16)", "cache (redis:7-alpine)", "app"]);
      assert.deepEqual(r.deploy, [{ file: "fly.toml", target: "Fly.io" }, { file: "k8s/", target: "Kubernetes" }, { file: "terraform/", target: "Terraform" }]);
      assert.deepEqual(r.env_files, [{ file: ".env.example", names: ["DATABASE_URL", "STRIPE_SECRET_KEY", "SENTRY_DSN", "APP_ENV"] }, { file: ".env.qa.example", names: ["REDIS_URL"] }]);
      assert.deepEqual(r.talks_to, [
        { service: "PostgreSQL", from: ["docker-compose.yml: db"] }, { service: "Redis", from: ["docker-compose.yml: cache", "REDIS_URL"] },
        { service: "Sentry", from: ["SENTRY_DSN"] }, { service: "Stripe", from: ["STRIPE_SECRET_KEY"] }, { service: "a database", from: ["DATABASE_URL"] },
      ]);
      const words = runtimeLines(r).join("\n");
      assert.match(words, /^Runs in containers: `Dockerfile`, `Dockerfile.prod`, `docker-compose.yml`; compose starts db \(pgvector\/pgvector:pg16\), cache \(redis:7-alpine\), app$/m);
      assert.match(words, /^Deploys with: Fly.io \(`fly.toml`\), Kubernetes \(`k8s\/`\), Terraform \(`terraform\/`\)$/m);
      assert.match(words, /^Talks to: PostgreSQL \(docker-compose.yml: db\); Redis \(docker-compose.yml: cache, REDIS_URL\); Sentry/m);
      assert.match(words, /^Environment \(`.env.example`, names only\): DATABASE_URL, STRIPE_SECRET_KEY, SENTRY_DSN, APP_ENV$/m);
      assert.doesNotMatch(words, /hunter2|sk_live|sentry\.io/, "no value of any variable is read");
      assert.match(surveyMarkdown(mapRepository(t.root), []), /- Talks to: PostgreSQL/);
    } finally {
      t.cleanup();
    }
    const none = tree({ "README.md": "# docs\n" });
    try {
      assert.deepEqual(runtimeLines(runtimeOf(fsView(none.root))), []);
      assert.doesNotMatch(surveyMarkdown(mapRepository(none.root), []), /Runs in|Deploys with|Talks to|Environment \(/);
    } finally {
      none.cleanup();
    }
  });
});

describe("setup names the repository's languages from its manifests (KT-399)", () => {
  it("lists each language once in the order found, in the config's own words, and nothing for a repository with no manifest", () => {
    const t = tree({ "package.json": JSON.stringify({ name: "web" }), "tsconfig.json": "{}", "pyproject.toml": "[tool.poetry]\nname = 'api'\n", "svc/Service.csproj": "<Project />", "svc/go.mod": "module svc\n" });
    try {
      assert.deepEqual(languagesOf(mapRepository(t.root).stacks), ["typescript", "python", "go", "csharp"]);
    } finally {
      t.cleanup();
    }
    const none = tree({ "README.md": "# docs only\n" });
    try {
      assert.deepEqual(languagesOf(mapRepository(none.root).stacks), []);
    } finally {
      none.cleanup();
    }
  });
});

describe("setup finds checks for any stack and monorepo with no CI (KT-356)", () => {
  const cases: readonly [string, Readonly<Record<string, string>>, Readonly<Record<string, string>>][] = [
    ["Python with poetry, ruff, mypy and pytest", { "pyproject.toml": "[tool.poetry]\n[tool.ruff]\n[tool.mypy]\n[tool.poetry.group.dev.dependencies]\npytest='8'\n", "poetry.lock": "" },
      { install: "poetry install --no-interaction", lint: "poetry run ruff check .", type_check: "poetry run mypy .", test_unit: "PYTEST_ADDOPTS=--junitxml=test-results.xml poetry run pytest" }],
    ["Python with uv and pytest only", { "pyproject.toml": "[project]\ndependencies=['pytest']\n", "uv.lock": "" }, { install: "uv sync", test_unit: "PYTEST_ADDOPTS=--junitxml=test-results.xml uv run pytest" }],
    ["Python with requirements and no tests", { "requirements.txt": "flask\n" }, { install: "python -m pip install -r requirements.txt" }],
    ["Go", { "go.mod": "module x\n" }, { install: "go mod download", lint: "go vet ./...", test_unit: "set -o pipefail && go test -v ./... 2>&1 | tee test-results.txt" }],
    ["a Rust workspace", { "Cargo.toml": "[workspace]\nmembers=['a']\n" }, { test_unit: "cargo test --workspace" }],
    ["Maven with its wrapper", { "pom.xml": "<project/>", mvnw: "" }, { test_unit: "./mvnw -B verify" }],
    ["Gradle", { "build.gradle.kts": "" }, { test_unit: "gradle check" }],
    [".NET", { "App.sln": "" }, { test_unit: "dotnet test" }],
    ["Ruby with rspec", { Gemfile: "", ".rspec": "" }, { install: "bundle install", test_unit: "bundle exec rspec" }],
    ["PHP with a test script", { "composer.json": JSON.stringify({ scripts: { test: "phpunit" } }) }, { install: "composer install --no-interaction", test_unit: "composer test" }],
    ["nothing", { "README.md": "# x\n" }, {}],
  ];
  for (const [name, files, expected] of cases) {
    it(`for ${name}`, () => {
      const t = tree(files);
      try {
        assert.deepEqual(checksOf(t.root), expected);
      } finally {
        t.cleanup();
      }
    });
  }

  it("names checks by stack when a repository has several, from the folder each lives in", () => {
    const t = tree({ "web/package.json": JSON.stringify({ scripts: { test: "vitest run" } }), "web/package-lock.json": "{}", "api/go.mod": "module api\n" });
    try {
      assert.deepEqual(checksOf(t.root), { web_install: "cd web && npm ci --no-audit --no-fund", web_test_unit: "cd web && npm test -- --reporter=default --reporter=junit --outputFile.junit=test-results.xml", go_api_install: "cd api && go mod download", go_api_lint: "cd api && go vet ./...", go_api_test_unit: "cd api && set -o pipefail && go test -v ./... 2>&1 | tee test-results.txt" });
      assert.equal(detectChecks(t.root).source, "web/package.json, api/go.mod");
    } finally {
      t.cleanup();
    }
  });

  it("runs a workspace's packages' tests when the root runs none, and the root's scripts when it does", () => {
    const ws = tree({ "package.json": JSON.stringify({ workspaces: ["packages/*"] }), "pnpm-lock.yaml": "", "packages/a/package.json": JSON.stringify({ scripts: { test: "node --test" } }), "packages/b/package.json": JSON.stringify({ scripts: { build: "tsc" } }) });
    const rooted = tree({ "package.json": JSON.stringify({ workspaces: ["packages/*"], scripts: { test: "turbo run test" } }), "packages/a/package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
    try {
      assert.deepEqual(checksOf(ws.root), { install: "pnpm install --frozen-lockfile", test_packages_a: "cd packages/a && node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml" }, "its test run directly, with its report");
      assert.deepEqual(checksOf(rooted.root), { install: "npm install --no-audit --no-fund", test_unit: "npm test" });
    } finally {
      ws.cleanup();
      rooted.cleanup();
    }
  });
});

describe("setup says when the repository's AGENTS.md contradicts the loop (KT-355)", () => {
  it("names the lines before anything is written", () => {
    const t = tree({ "AGENTS.md": "# Agents\n\n- **One branch per epic**, one commit per story, one PR per epic.\n- Use 4 spaces.\n" });
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: t.root });
    try {
      const plan = planSetupDefaults(t.root, ROOT, { readiness: (a) => ({ agent: a, installed: false, ready: false }), githubSignedIn: () => false, installed: () => true });
      const flag = plan.decisions.find((d) => d.setting === "AGENTS.md says otherwise");
      assert.equal(flag?.value, "1 line: line 3");
      assert.match(flag!.why, /one branch per ticket[\s\S]*every agent reads AGENTS\.md on every ticket/);
    } finally {
      t.cleanup();
    }
  });
});

describe("the survey names the narrow command that checks a change (KT-449)", () => {
  const stack = (over: Partial<Parameters<typeof narrowCheck>[0]>) => ({ language: "typescript", dir: ".", manager: "npm" as string | null, test: [] as string[], ...over });

  it("for each runner it knows, run from the stack's folder with the manager's way of running a tool", () => {
    assert.equal(narrowCheck(stack({ dir: "frontend", manager: "npm", test: ["vitest"] })), "cd frontend && npx vitest related --run <the files you changed>");
    assert.equal(narrowCheck(stack({ manager: "pnpm", test: ["jest"] })), "pnpm exec jest --findRelatedTests <the files you changed>");
    assert.equal(narrowCheck(stack({ manager: "bun", test: ["vitest"] })), "bunx vitest related --run <the files you changed>");
    assert.equal(narrowCheck(stack({ language: "python", manager: "pip", test: ["pytest"] })), "pytest <the test files of what you changed>");
    assert.equal(narrowCheck(stack({ language: "go", manager: null })), "go test ./<the package you changed>/...");
    assert.equal(narrowCheck(stack({ language: "rust", manager: "cargo" })), "cargo test <the name of a test of what you changed>");
    assert.equal(narrowCheck(stack({ language: "ruby", manager: "bundler", test: ["rspec"] })), "bundle exec rspec <the spec files of what you changed>");
  });

  it("is none for a runner it has no narrow command for", () => {
    assert.equal(narrowCheck(stack({ test: ["mocha"] })), null);
    assert.equal(narrowCheck(stack({ language: "python", test: [] })), null);
    assert.equal(narrowCheck(stack({ language: "elixir" })), null);
  });

  it("is a line of the notes, once per stack, saying the factory runs the whole suite", () => {
    const md = surveyMarkdown({ stacks: [stack({ dir: "frontend", test: ["vitest"] }), stack({ language: "python", dir: "api", manager: "pip", test: ["pytest"] })], extension: null, ci: [], folders: [], runtime: { containers: [], compose_services: [], deploy: [], talks_to: [], env_files: [] } }, []);
    assert.match(md, /- Check a change narrowly in `frontend\/`: `cd frontend && npx vitest related --run <the files you changed>`; the factory runs the whole suite on your final state\./);
    assert.match(md, /- Check a change narrowly in `api\/`: `cd api && pytest <the test files of what you changed>`/);
  });
});

describe("stacks no sandbox carries yet (KT-762)", () => {
  it("names each with every folder it is in, and nothing for the stacks terafactory runs", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-unsupported-"));
    try {
      for (const [path, body] of Object.entries({ "build.sbt": "", "services/pricing/project.clj": "", "tools/zig/build.zig": "", "go.mod": "module x\n", "app/package.json": "{}", "node_modules/x/build.sbt": "" })) {
        mkdirSync(join(root, dirname(path)), { recursive: true });
        writeFileSync(join(root, path), body);
      }
      assert.deepEqual(unsupportedStacksOf(fsView(root)), [{ stack: "Scala", dirs: ["."] }, { stack: "Clojure", dirs: ["services/pricing"] }, { stack: "Zig", dirs: ["tools/zig"] }], "a dependency folder's files are not the project's");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("notes tsx when the project's own node:test script loads TypeScript through it", () => {
    const t = tree({ "package.json": JSON.stringify({ scripts: { test: "node --import tsx --test test/*.test.ts" }, devDependencies: { tsx: "4.0.0", typescript: "5.0.0" } }), "tsconfig.json": "{}" });
    try {
      const stack = stacksIn(t.root, ".").find((x) => x.language === "typescript");
      assert.deepEqual(stack?.test, ["node:test", "tsx"]);
    } finally {
      t.cleanup();
    }
  });
});

