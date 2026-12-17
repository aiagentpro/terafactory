// BOOT.4: a finding is what a bootstrap could not or should not fix, each
// with a proposed fix; fingerprinted so a re-run updates instead of repeating.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { compareVersions, detectHostToolchain, versionIn } from "../../cli/src/bootstrap/host-toolchain.ts";
import { blockedHosts, checksFromRecipe, findingsFrom, mergeFindings, scannersFor, toolchainDrafts, type Finding } from "../../cli/src/bootstrap/findings.ts";
import { parse as parseYaml } from "yaml";
import { configWithChange } from "../../cli/src/bootstrap/apply.ts";
import { runBootstrap } from "../../cli/src/bootstrap/loop.ts";
import { emptyRecipe, parseRecipe, type Recipe } from "../../cli/src/bootstrap/recipe.ts";
import { shippedSkillDir } from "../../cli/src/stations/skill.ts";
import { makeProject, repo } from "./helpers.ts";

const NOW = new Date("2026-10-10T10:00:00Z");
const ctx = (over: Partial<Parameters<typeof findingsFrom>[1]> = {}) => ({ configChecks: ["test_unit"], detectedHoldout: new Set<string>(), now: NOW, ...over });

async function bootstrap(files: Record<string, string>, start?: Recipe) {
  const fx = repo(files);
  try {
    return await runBootstrap({ root: fx.root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000 }, ...(start ? { start } : {}) });
  } finally {
    fx.cleanup();
  }
}

describe("findings say what could not be fixed, with a fix (BOOT.4)", () => {
  it("a project whose tests ran and one of them failed has a red-base finding naming the failing tests", async () => {
    const r = await bootstrap(makeProject("echo '9 passed, 1 failed'; exit 1"));
    const f = findingsFrom(r, ctx());
    const red = f.find((x) => x.kind === "red_base");
    assert.ok(red);
    assert.equal(red!.fix.type, "repo_change");
    assert.equal(red!.fix.auto_applicable, false);
    assert.equal(red!.status, "open");
  });

  // QA (acme-site): checkoutservice did not build under Go 1.27's vet, so no test was named, and the finding said "Some tests fail" with no evidence.
  it("a workspace red on the base with no test named gets a finding of its own, its output, and a criterion a ticket can prove", async () => {
    const r = await bootstrap(makeProject("echo './main.go:240:45: non-constant format string in call to status.Errorf'; echo '--- FAIL: TestCheckout'; echo 'FAIL [build failed]'; exit 1"));
    const red = findingsFrom(r, ctx()).filter((x) => x.kind === "red_base");
    assert.equal(red.length, 1, "one finding, for the workspace, not a nameless one beside it");
    assert.equal(red[0]!.workspace, ".");
    assert.match(red[0]!.title, /^the project's tests fail on the default branch$/);
    assert.ok(red[0]!.evidence.some((e) => /non-constant format string/.test(e)), "the failure's own words travel with it");
    assert.equal(red[0]!.acceptance, "given the default branch, when `make test` runs in the project, then it passes");
    const { storyOf } = await import("../../cli/src/bootstrap/recommend.ts");
    assert.match(storyOf(red[0]!).description, /Acceptance criteria\n- given the default branch, when `make test` runs in the project, then it passes\./);
  });

  it("offers a red-base workspace's tests as a check, but never as one required to certify", async () => {
    const r = await bootstrap(makeProject("echo '--- FAIL: TestCheckout'; echo FAIL; exit 1"));
    const nc = findingsFrom(r, ctx({ configChecks: [] })).find((x) => x.kind === "no_checks")!;
    const change = nc.fix.change!;
    if (change.kind === "set_checks") {
      assert.ok(change.checks["test_unit"], "kept as a check");
      assert.deepEqual(change.require, [], "not required while it fails on the base");
    }
    assert.match(nc.detail, /fail on the default branch, so they are kept as checks but not required until they pass/);
  });

  it("a project with no tests, and one with no checks configured, each say so; the second can be applied by terafactory itself", async () => {
    const none = findingsFrom(await bootstrap(makeProject("echo 'collected 0 items'")), ctx());
    assert.ok(none.find((x) => x.kind === "no_tests" && x.severity === "high"));
    const ok = await bootstrap(makeProject("echo '3 passed'"));
    const f = findingsFrom(ok, ctx({ configChecks: [] }));
    const nc = f.find((x) => x.kind === "no_checks")!;
    assert.equal(nc.fix.auto_applicable, true);
    assert.equal(nc.fix.type, "config_change");
    const change = nc.fix.change!;
    assert.equal(change.kind, "set_checks");
    if (change.kind === "set_checks") {
      assert.deepEqual(change.require, ["command.test_unit"]);
      assert.equal(change.checks["test_unit"]!.run, "make test");
    }
    assert.equal(findingsFrom(ok, ctx({ configChecks: ["test_unit"] })).some((x) => x.kind === "no_checks"), false, "a project that has checks is not told it has none");
  });

  it("a detected runner whose holdout canary was not collected is a high finding naming the runner and its output (KT-470)", async () => {
    const r = await bootstrap(makeProject("echo '3 passed'"));
    const step = { step: "holdout_canary" as const, workspace: ".", run: "npx vitest run --config .tera-holdout.vitest.config.mts 'holdout/tera-canary.test.ts'", exit_code: 1, class: "no_tests" as const, duration_ms: 1, output_tail: "No test files found, exiting with code 1", signature: "no test files found", runner: "vitest" };
    const shown = { ...r, probe: { ...r.probe, workspaces: r.probe.workspaces.map((w) => ({ ...w, steps: [...w.steps, step] })) } };
    const f = findingsFrom(shown, ctx()).find((x) => x.title.includes("not collected"))!;
    assert.equal(f.kind, "no_holdout_runner");
    assert.equal(f.severity, "high");
    assert.match(f.evidence.join("\n"), /No test files found/);
    assert.match(f.fix.detail, /vitest.*test\.include/);
  });

  it("an environment that did not converge is one high finding with the reasons; a variable only a person has is its own", async () => {
    const r = await bootstrap({ x: "1" }, parseOk({ schema_version: 1, workspaces: [{ dir: ".", stack: "sh", install: { run: "echo 'E: Unable to locate package nope' >&2; exit 100" }, test: { run: "echo 1 passed" } }] }));
    const f = findingsFrom(r, ctx());
    const u = f.find((x) => x.kind === "unconverged")!;
    assert.equal(u.severity, "high");
    assert.match(u.evidence.join("\n"), /install in \. could not run/);
    const ext = await bootstrap(makeProject('[ -n "$STRIPE_KEY" ] || { echo "STRIPE_KEY is required" >&2; exit 1; }'), parseOk({ schema_version: 1, workspaces: [{ dir: ".", stack: "make", test: { run: "make test" } }], env: { STRIPE_KEY: { kind: "external", why: "needs a live key" } } }));
    const e = findingsFrom(ext, ctx()).find((x) => x.kind === "missing_external_input")!;
    assert.match(e.title, /STRIPE_KEY/);
    assert.equal(e.fix.type, "external_input");
  });

  it("says once, with each job as evidence, that CI jobs cannot be reproduced, not once per job", async () => {
    const r = await bootstrap(makeProject("echo '3 passed'"));
    const f = findingsFrom(r, ctx({ ciSkipped: [{ job: "deploy", reason: "a deploy job" }, { job: "e2e", reason: "an end-to-end job" }, { job: "scan", reason: "it uses secrets" }] }));
    const jobs = f.filter((x) => x.kind === "ci_job_not_reproducible");
    assert.equal(jobs.length, 1);
    assert.match(jobs[0]!.title, /^3 CI jobs cannot be reproduced here$/);
    assert.deepEqual(jobs[0]!.evidence, ["deploy: a deploy job", "e2e: an end-to-end job", "scan: it uses secrets"]);
  });

  it("does not say changes cannot be inspected when a runner is detected in a folder below the workspace (a consumer project: the CI job is the root, the package is frontend/)", async () => {
    const r = await bootstrap(makeProject("echo '3 passed'"));
    assert.ok(findingsFrom(r, ctx()).some((x) => x.kind === "no_holdout_runner"), "with no runner anywhere, it says so");
    assert.equal(findingsFrom(r, ctx({ detectedHoldout: new Set(["frontend"]) })).some((x) => x.kind === "no_holdout_runner"), false);
  });

  it("never carries a secret in its evidence", async () => {
    const r = await bootstrap(makeProject("printf 'token gh%s_%s\\n' p abcdefghijklmnopqrstuvwxyz0123456789; echo '1 passed, 1 failed'; exit 1"));
    const text = JSON.stringify(findingsFrom(r, ctx()));
    assert.doesNotMatch(text, /ghp_abcdefghijklmnopqrstuvwxyz/);
  });

  it("derives checks from a recipe: one per workspace and step, and requires only the tests", () => {
    const r = parseOk({ schema_version: 1, workspaces: [
      { dir: ".", stack: "ts", install: { run: "npm ci" }, test: { run: "npm test", report: { format: "junit-xml", path: "r.xml" } } },
      { dir: "services/api", stack: "py", install: { run: "pip install -e ." }, test: { run: "pytest" } },
    ] });
    const c = checksFromRecipe(r);
    assert.deepEqual(Object.keys(c.checks).sort(), ["install", "services_api_install", "services_api_test_unit", "test_unit"]);
    assert.equal(c.checks["services_api_test_unit"]!.run, 'cd "services/api" && pytest');
    assert.deepEqual([...c.require].sort(), ["command.services_api_test_unit", "command.test_unit"]);
  });

  it("gives every check the plain values and placeholders the proof ran with, and writes them as the check's env", () => {
    const r = parseOk({ schema_version: 1, workspaces: [{ dir: ".", stack: "ruby", install: { run: "bundle install" }, test: { run: "bundle exec rake" } }],
      env: { BUNDLE_PATH: { kind: "value", value: "vendor/bundle" }, API_KEY: { kind: "dummy" }, DB_URL: { kind: "external" } } });
    const c = checksFromRecipe(r);
    assert.deepEqual(c.checks["test_unit"]!.env, { BUNDLE_PATH: "vendor/bundle", API_KEY: "dummy" });
    assert.deepEqual(c.checks["install"]!.env, { BUNDLE_PATH: "vendor/bundle", API_KEY: "dummy" });
    const text = configWithChange("project:\n  name: t\n  commands: {}\ncertify:\n  required_gates: []\n", c);
    assert.deepEqual((parseYaml(text) as { project: { commands: Record<string, { run: string; env: Record<string, string> }> } }).project.commands["test_unit"], { run: "bundle exec rake", env: { BUNDLE_PATH: "vendor/bundle", API_KEY: "dummy" } });
  });

  // QA (acme-site shop-demo): src/loadgenerator's pytest collected nothing at setup, exit 5, yet was required, so SHOPDEMO-4 halted no_progress on a service it never touched.
  it("never makes a check of a workspace whose tests ran nothing, required or not", () => {
    const r = parseOk({ schema_version: 1, workspaces: [
      { dir: "src/recommend", stack: "py", install: { run: "pip install -r requirements.txt" }, test: { run: "python -m pytest" } },
      { dir: "src/loadgen", stack: "py", install: { run: "pip install -r requirements.txt" }, test: { run: "python -m pytest" } },
    ] });
    const c = checksFromRecipe(r, new Set(), [], new Set(["src/loadgen"]));
    assert.deepEqual(Object.keys(c.checks).sort(), ["src_loadgen_install", "src_recommend_install", "src_recommend_test_unit"]);
    assert.deepEqual(c.require, ["command.src_recommend_test_unit"]);
  });

  it("leaves out of the proposed checks a workspace setup found had no tests to run", async () => {
    const ran = await bootstrap(makeProject("echo '3 passed'"));
    const empty = { ...ran, probe: { ...ran.probe, workspaces: ran.probe.workspaces.map((w) => ({ ...w, steps: w.steps.map((s) => (s.step === "test" ? { ...s, class: "no_tests" as const } : s)) })) } };
    const change = findingsFrom(empty, ctx({ configChecks: [] })).find((x) => x.kind === "no_checks")?.fix.change;
    assert.ok(change && change.kind === "set_checks");
    if (change.kind === "set_checks") {
      assert.equal(change.checks["test_unit"], undefined);
      assert.deepEqual(change.require, []);
    }
  });
});

describe("setup proposes the security scanners a project has none of (KT-770, ADR-117)", () => {
  const NONE = { sast: "none", secrets: "none", deps: "none" };

  it("proposes secrets for every project, code scanning where terafactory's scanners read a language, and dependencies where there are packages, each required", () => {
    const poly = parseOk({ schema_version: 1, workspaces: [{ dir: "api", stack: "python", install: { run: "pip install -r requirements.txt" }, test: { run: "pytest" } }, { dir: "web", stack: "typescript", test: { run: "npm test" } }] });
    assert.deepEqual(scannersFor(poly), { kind: "set_security", scanners: { secrets: "gitleaks", sast: "terafactory", deps: "trivy" }, require: ["security.secrets", "security.sast", "security.deps"] });
    const rust = parseOk({ schema_version: 1, workspaces: [{ dir: ".", stack: "rust", test: { run: "cargo test" } }] });
    assert.deepEqual(scannersFor(rust).scanners, { secrets: "gitleaks" }, "no static analyser reads Rust yet, and nothing installs");
  });

  it("is a finding a lead applies with one press, and never over a scanner a person chose", async () => {
    const r = await bootstrap(makeProject("echo '3 passed'"));
    const none = findingsFrom(r, ctx({ security: NONE })).find((f) => f.kind === "no_scanners")!;
    assert.equal(none.fix.auto_applicable, true);
    assert.equal(none.fix.change!.kind, "set_security");
    assert.match(none.title, /No change is scanned for security flaws/);
    assert.equal(findingsFrom(r, ctx({ security: { ...NONE, secrets: "trivy" } })).some((f) => f.kind === "no_scanners"), false, "a lead's choice stands");
    assert.equal(findingsFrom(r, ctx()).some((f) => f.kind === "no_scanners"), false, "unknown: nothing proposed");
  });
});

describe("a re-run updates findings instead of repeating them", () => {
  const f = (over: Partial<Finding>): Finding => ({ id: "bf-1", fingerprint: "fp1", kind: "red_base", severity: "medium", title: "t", detail: "d", evidence: [], fix: { type: "repo_change", detail: "x", auto_applicable: false }, status: "open", first_seen: "2026-10-01T00:00:00Z", last_seen: "2026-10-01T00:00:00Z", ...over });

  it("keeps a finding's status, ticket and first sight, and refreshes its evidence", () => {
    const kept = [f({ status: "raised", ticket: "KT-9" })];
    const seen = [f({ evidence: ["new"], last_seen: "2026-10-10T00:00:00Z", first_seen: "2026-10-10T00:00:00Z" })];
    const m = mergeFindings(kept, seen);
    assert.equal(m.length, 1);
    assert.equal(m[0]!.status, "raised");
    assert.equal(m[0]!.ticket, "KT-9");
    assert.equal(m[0]!.first_seen, "2026-10-01T00:00:00Z");
    assert.deepEqual(m[0]!.evidence, ["new"]);
  });

  it("marks an open finding that stopped being true as resolved, and reopens a resolved one that is back", () => {
    const gone = mergeFindings([f({})], []);
    assert.equal(gone[0]!.status, "resolved");
    const back = mergeFindings(gone, [f({})]);
    assert.equal(back[0]!.status, "open");
  });

  it("leaves a dismissed finding dismissed when it is seen again", () => {
    const m = mergeFindings([f({ status: "dismissed", dismissed: { by: "a", reason: "ok", at: "t" } })], [f({})]);
    assert.equal(m[0]!.status, "dismissed");
    assert.equal(m[0]!.dismissed!.reason, "ok");
  });
});

function parseOk(r: unknown): Recipe {
  const p = parseRecipe(r);
  if (!p.ok) throw new Error(p.problems.join());
  return p.recipe;
}

describe("a host the sandbox refused is a finding with a fix, never a silent allow (BOOT.4, from microservices-demo)", () => {
  const GO = 'go: google.golang.org/api@v0.200.0: Get "https://storage.googleapis.com/golang-modproxy/api-v0.200.0.zip?Expires=1": Forbidden';

  it("names the hosts a failing step reached for, and not the package registries or a local address", () => {
    assert.deepEqual(blockedHosts([GO, 'npm error network request to https://registry.npmjs.org/x failed', "dial tcp: lookup nuget.example.org on 10.0.0.1:53: no such host", "Get http://127.0.0.1:8080/health: refused"].join("\n")), ["nuget.example.org", "storage.googleapis.com"]);
    assert.deepEqual(blockedHosts("error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json."), ["api.nuget.org"]);
    assert.deepEqual(blockedHosts("[ERROR] Could not transfer artifact x from/to central (https://repo.example.test/maven2): connect timed out"), ["repo.example.test"]);
    assert.deepEqual(blockedHosts("error: linker `cc` not found"), []);
  });

  it("is offered only in a container, with the hosts as a change a person applies", async () => {
    const fx = repo(makeProject(`echo '${GO}' >&2; exit 1`));
    try {
      const r = await runBootstrap({ root: fx.root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000, execution: "container" } });
      const e = findingsFrom(r, ctx()).find((x) => x.kind === "egress_blocked")!;
      assert.ok(e, "a finding");
      assert.equal(e.fix.auto_applicable, true);
      assert.deepEqual(e.fix.change, { kind: "add_egress", hosts: ["storage.googleapis.com"] });
      assert.match(e.detail, /policy change/);
      const onHost = await runBootstrap({ root: fx.root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000 } });
      assert.equal(findingsFrom(onHost, ctx()).some((x) => x.kind === "egress_blocked"), false, "on the host there is no egress allowlist to extend");
    } finally {
      fx.cleanup();
    }
  });
});

describe("a duplicated required check is a finding with a fix that drops it (KT-450)", () => {
  it("is medium, applicable, names the CI job that already certifies it, and says what a named test then needs", async () => {
    const r = await bootstrap(makeProject("echo '3 passed in 0.1s'"));
    const f = findingsFrom(r, ctx({ duplicatedChecks: [{ check: "command.ci", gate: "Lint · Type-check · Test · Build", job: "ci" }] })).find((x) => x.kind === "duplicated_check")!;
    assert.ok(f);
    assert.equal(f.severity, "medium");
    assert.match(f.title, /command\.ci runs here again the CI job "Lint · Type-check · Test · Build", which is already required/);
    assert.deepEqual([f.fix.type, f.fix.auto_applicable, f.fix.change], ["config_change", true, { kind: "drop_required_gates", gates: ["command.ci"] }]);
    assert.match(f.detail, /certify\.ci_reports/);
    assert.equal(findingsFrom(r, ctx()).some((x) => x.kind === "duplicated_check"), false);
  });
});

describe("what the sandbox refused is a finding, even in a run that went green (KT-454)", () => {
  it("names the refused hosts, medium when no step's own output named them", async () => {
    const r = await bootstrap(makeProject("echo '3 passed in 0.1s'"));
    const container = { ...r, probe: { ...r.probe, execution: "container" as const, egress_refused: ["n8n-qa.example.com"] } };
    const f = findingsFrom(container, ctx()).find((x) => x.kind === "egress_blocked")!;
    assert.ok(f);
    assert.equal(f.severity, "medium");
    assert.match(f.title, /could not reach n8n-qa\.example\.com/);
    assert.ok(f.evidence.some((l) => l.includes("refused by the sandbox's egress proxy: n8n-qa.example.com")));
    assert.deepEqual(f.fix.change, { kind: "add_egress", hosts: ["n8n-qa.example.com"] });
    assert.equal(findingsFrom(r, ctx()).some((x) => x.kind === "egress_blocked"), false, "nothing refused, no finding");
  });
});

describe("a required check no sandbox of the project can run is a finding with a fix that drops it (ADR-095)", () => {
  it("is high, applicable, names the missing programs, and is absent when every required check can run", async () => {
    const r = await bootstrap(makeProject("echo '3 passed in 0.1s'"));
    const f = findingsFrom(r, ctx({ unrunnableRequired: [{ gate: "command.helm-chart-ci", tools: ["helm", "kustomize"] }] })).find((x) => x.kind === "required_check_unrunnable")!;
    assert.ok(f);
    assert.equal(f.severity, "high");
    assert.match(f.title, /command\.helm-chart-ci is required but needs helm, kustomize, which the sandbox does not have/);
    assert.deepEqual([f.fix.type, f.fix.auto_applicable, f.fix.change], ["config_change", true, { kind: "drop_required_gates", gates: ["command.helm-chart-ci"] }]);
    assert.equal(findingsFrom(r, ctx()).some((x) => x.kind === "required_check_unrunnable"), false);
  });
});

describe("a proof that ran on this machine compares its toolchain with the project's (host mode)", () => {
  const recipe = (toolchains: Recipe["toolchains"]): Recipe => ({ ...emptyRecipe(), toolchains });

  it("an older runtime than the project states is a typed finding whose fix says install it or use a sandbox", () => {
    const drafts = toolchainDrafts(recipe([{ name: "java", version: "17", source: "pom.xml" }]), { runtimes: { java: "11.0.2" }, missing: [] });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.kind, "toolchain_mismatch");
    assert.match(drafts[0]!.title, /the JDK 11\.0\.2.*17/);
    assert.match(drafts[0]!.fix.detail, /Install the JDK 17 on this machine.*or run the checks in a sandbox/);
    assert.equal(drafts[0]!.fix.auto_applicable, false);
  });

  it("a newer runtime than a stated minimum is fine; a different exact pin is a low finding", () => {
    assert.deepEqual(toolchainDrafts(recipe([{ name: "go", version: "1.21", source: "go.mod" }]), { runtimes: { go: "1.23.4" }, missing: [] }), []);
    const pinned = toolchainDrafts(recipe([{ name: "node", version: "20", source: ".nvmrc" }]), { runtimes: { node: "22.1.0" }, missing: [] });
    assert.equal(pinned[0]!.severity, "low");
  });

  it("a runtime that is not installed, and programs the commands call that are missing, are findings", () => {
    const drafts = toolchainDrafts(recipe([{ name: "ruby", version: "3.2" }]), { runtimes: { ruby: null }, missing: ["mvn"] });
    assert.deepEqual(drafts.map((d) => d.title), ["Ruby 3.2 is not installed on this machine", "Maven (mvn) is not installed on this machine"]);
    assert.match(drafts[1]!.fix.detail, /Install Maven \(mvn\) on this machine, or run the checks in a sandbox/);
  });

  it("versions are read from each tool's own words", () => {
    assert.equal(versionIn("go version go1.22.1 darwin/arm64"), "1.22.1");
    assert.equal(versionIn('openjdk version "17.0.9" 2023-10-17'), "17.0.9");
    assert.equal(versionIn("v22.1.0"), "22.1.0");
    assert.equal(versionIn("Python 3.12.1"), "3.12.1");
    assert.equal(versionIn("ruby 3.2.2p53 (2023-03-30 revision e51014f9c0) [arm64-darwin23]"), "3.2.2");
    assert.equal(compareVersions("java", "1.8.0", { name: "java", version: "11" }), "older");
    assert.equal(versionIn("zsh: command not found: java"), null);
  });

  it("a probe of this machine reports what is missing", async () => {
    const r = recipe([{ name: "node", version: "20" }]);
    const found = await detectHostToolchain({ ...r, workspaces: [{ dir: ".", stack: "java", install: { run: "mvn -B install" }, test: { run: "mvn -B verify" } }] as Recipe["workspaces"] }, async (command) => (command.startsWith("node") ? { exitCode: 0, timedOut: false, output: "v22.1.0\n" } : { exitCode: 1, timedOut: false, output: "" }));
    assert.deepEqual(found, { runtimes: { node: "22.1.0" }, missing: ["mvn"] });
  });
});
