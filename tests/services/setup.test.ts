// (NFR-INSTALL-01): setting a repository up from the browser. The
// service detects the name and branch, refuses what it cannot commit
// cleanly, writes what init writes with the repository's own branch, and
// commits it naming who set it up, on a policy branch when there is a remote
// to review it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { chooseSetupBase, planSetupDefaults, runSetup, setupStatus, SetupError } from "../../cli/src/services/setup.ts";
import { rulesFromProtection, rulesUnknown } from "../../cli/src/services/merge-rules.ts";
import { publishDirect } from "../../cli/src/services/policy-publish.ts";
import { stepsScript, loadConfig } from "../../cli/src/config/config-loader.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { attemptPromptPath } from "../../cli/src/loop/prompt.ts";
import { proofCheck } from "../../cli/src/config/checks.ts";
import { readFindings } from "../../cli/src/bootstrap/findings.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const WHO = { id: "priya", roles: ["admin" as const, "engineering_lead" as const] };

function repo(branch = "trunk") {
  const root = mkdtempSync(join(tmpdir(), "tera-setup-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", branch);
  // Repo-local identity: runSetup commits with plain `git commit`, and CI runners have no global identity.
  git("config", "user.name", "CI");
  git("config", "user.email", "ci@test");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@acme/billing" }));
  writeFileSync(join(root, "README.md"), "# Billing\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const refused = (fn: () => Promise<unknown>, mode: SetupError["failure_mode"]) => assert.rejects(fn, (e: unknown) => e instanceof SetupError && e.failure_mode === mode);

describe("setup from the browser (KT-175)", () => {
  it("reads the repository: its name, its branch, what is uncommitted, what setup writes", async () => {
    const r = repo();
    try {
      assert.deepEqual(setupStatus(r.root), { git: true, configured: false, name: "billing", branch: "trunk", dirty: [], writes: ["agentic.config.yaml", "WORKFLOW.md", "AGENTS.md", ".terafactory-narrative.md", "AGENTS.memory.md", ".gitignore", ".env.example.tera"], branches: [] });
    } finally {
      r.cleanup();
    }
  });

  it("writes what init writes, with this repository's branch as the default base, and commits it naming who set it up", async () => {
    const r = repo();
    try {
      const done = await runSetup(r.root, WHO);
      assert.equal(done.committed, true);
      for (const f of ["agentic.config.yaml", "WORKFLOW.md", "AGENTS.md", "AGENTS.memory.md", ".gitignore"]) assert.ok(existsSync(join(r.root, f)), f);
      const config = await loadConfig(r.root, ROOT);
      assert.deepEqual([config.project.name, config.project.default_base], ["billing", "trunk"]);
      assert.deepEqual(config.project.languages, ["javascript"], "the languages the manifests show, not the template's (KT-399)");
      assert.match(r.git("log", "-1", "--format=%B").stdout, /^Set up terafactory \(terafactory floor\)\n\nTera-Operator: priya\nTera-Roles: admin, engineering_lead/);
      assert.equal(r.git("status", "--porcelain").stdout.trim(), "", "everything setup wrote is committed");
      await refused(() => runSetup(r.root, WHO), "setup.already_set_up");
    } finally {
      r.cleanup();
    }
  });

  it("with a remote, commits the setup on a policy branch it leaves checked out, not on the default branch (KT-195)", async () => {
    const r = repo();
    try {
      const origin = `${r.root}-origin.git`;
      spawnSync("git", ["clone", "-q", "--bare", r.root, origin]);
      r.git("remote", "add", "origin", origin);
      r.git("fetch", "-q", "origin");
      const trunk = r.git("rev-parse", "trunk").stdout;
      assert.equal((await runSetup(r.root, WHO)).committed, true);
      assert.equal(r.git("rev-parse", "trunk").stdout, trunk, "the default branch is unchanged");
      assert.match(r.git("branch", "--show-current").stdout.trim(), /^tera\/policy-\d{8}-\d{6}$/, "the floor runs on the setup's branch until it is merged");
      assert.match(r.git("log", "-1", "--format=%s").stdout, /^Set up terafactory/);
      assert.equal((await loadConfig(r.root, ROOT)).project.default_base, "trunk");
      rmSync(origin, { recursive: true, force: true });
    } finally {
      r.cleanup();
    }
  });

  it("leaves a file the person had not committed out of the setup commit", async () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, "notes.txt"), "mine\n");
      await runSetup(r.root, WHO);
      assert.equal(r.git("status", "--porcelain").stdout.trim(), "?? notes.txt");
      assert.doesNotMatch(r.git("show", "--name-only", "--format=", "HEAD").stdout, /notes\.txt/);
    } finally {
      r.cleanup();
    }
  });

  it("writes every language the repository's manifests show, and guesses none when they show none (KT-399, KT-727)", async () => {
    const r = repo();
    try {
      writeFileSync(join(r.root, "tsconfig.json"), "{}");
      writeFileSync(join(r.root, "pyproject.toml"), "[tool.poetry]\nname = \"api\"\n");
      r.git("add", "-A");
      r.git("commit", "-q", "-m", "two stacks");
      await runSetup(r.root, WHO);
      assert.deepEqual((await loadConfig(r.root, ROOT)).project.languages, ["typescript", "python"]);
    } finally {
      r.cleanup();
    }
    const docs = repo();
    try {
      rmSync(join(docs.root, "package.json"));
      docs.git("add", "-A");
      docs.git("commit", "-q", "-m", "docs only");
      await runSetup(docs.root, WHO);
      assert.deepEqual((await loadConfig(docs.root, ROOT)).project.languages, ["other"], "never typescript for code that is not there");
    } finally {
      docs.cleanup();
    }
  });

  it("takes the name the person typed", async () => {
    const r = repo();
    try {
      await runSetup(r.root, WHO, "payments");
      assert.match(readFileSync(join(r.root, "agentic.config.yaml"), "utf8"), /name: "payments"/);
    } finally {
      r.cleanup();
    }
  });

  it("refuses outside a repository, with uncommitted changes, and on a detached HEAD, writing nothing", async () => {
    const outside = mkdtempSync(join(tmpdir(), "tera-setup-none-"));
    try {
      assert.equal(setupStatus(outside).git, false);
      await refused(() => runSetup(outside, WHO), "setup.not_a_repository");
      assert.equal(existsSync(join(outside, "agentic.config.yaml")), false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    const r = repo();
    try {
      writeFileSync(join(r.root, "README.md"), "# Billing, edited\n");
      assert.deepEqual(setupStatus(r.root).dirty, ["README.md"]);
      await refused(() => runSetup(r.root, WHO), "setup.dirty");
      assert.equal(existsSync(join(r.root, "agentic.config.yaml")), false);
      r.git("checkout", "-q", "README.md");
      r.git("checkout", "-q", "--detach");
      await refused(() => runSetup(r.root, WHO), "setup.no_branch");
    } finally {
      r.cleanup();
    }
  });
});

describe("setup decides the defaults it can (KT-188)", () => {
  const ready = (agent: string) => ({ agent, installed: agent === "claude-code", ready: agent === "claude-code", version: "2.1.0" });
  let home = "";
  let saved: string | undefined;
  const withHome = async (fn: () => Promise<void>): Promise<void> => {
    home = mkdtempSync(join(tmpdir(), "tera-setup-home-"));
    saved = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      await fn();
    } finally {
      if (saved === undefined) delete process.env["HOME"];
      else process.env["HOME"] = saved;
      rmSync(home, { recursive: true, force: true });
    }
  };
  const CI = "on:\n  pull_request:\n    branches: [dev]\njobs:\n  ci:\n    services:\n      postgres:\n        image: postgres:16\n        ports: ['5432:5432']\n    defaults:\n      run:\n        working-directory: app\n    steps:\n      - uses: actions/setup-node@v4\n      - run: npm i -g pnpm\n      - run: npm ci\n      - run: npx tsc --noEmit\n      - run: npm run lint\n      - run: npm test\n  e2e:\n    steps:\n      - run: npx playwright test\n  automerge:\n    needs: [ci]\n    steps:\n      - uses: pascalgn/automerge-action@v0.16.4\n";

  const withCi = (r: ReturnType<typeof repo>) => {
    spawnSync("mkdir", ["-p", join(r.root, ".github", "workflows"), join(r.root, "app")]);
    writeFileSync(join(r.root, ".github", "workflows", "ci.yml"), CI);
    writeFileSync(join(r.root, "app", "package.json"), JSON.stringify({ scripts: { test: "vitest run", lint: "eslint ." } }));
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "ci");
    r.git("remote", "add", "origin", "git@github.com:acme/billing.git");
  };

  it("on GitHub with a pull request CI, certifies on the CI's own runs, adds its test report upload, and keeps the local checks optional (ADR-066 D7)", async () => {
    await withHome(async () => {
      const r = repo("dev");
      try {
        withCi(r);
        const plan = planSetupDefaults(r.root, ROOT, { readiness: ready, githubSignedIn: () => true, installed: () => true });
        assert.deepEqual(plan.decisions.map((d) => [d.setting, d.value]), [
          ["Agent", "claude-code"], ["Git host", "GitHub"], ["Certified on", "your CI: ci, e2e"],
          ["Test report", "ci: junit-xml, uploaded by your CI as terafactory-report-ci"], ["Local checks (optional)", "command.ci"],
          ["Merged by your CI", "ci.yml automerge"], ["Signing", "on"], ["Merging", "by the factory, once certified"], ["Repository", "javascript, javascript in app/"],
          ["Inspection", "every change, by the builder's agent in a separate session"], ["Holdout tests", "javascript (npm) in app/: node:test (`node --test {file}`, run in app/); javascript (npm): node:test (`node --test {file}`)"],
          ["Its own guidance", "none found"], ["Environment", "proven next"], ["Codebase narrative", "from the survey, in .terafactory-narrative.md"],
        ]);
        const done = await runSetup(r.root, WHO, undefined, plan);
        assert.equal(done.committed, true);
        assert.equal(r.git("status", "--porcelain").stdout.trim(), "", "one commit holds the setup, the CI change included");
        assert.match(r.git("show", "--stat", "HEAD").stdout as string, /\.github\/workflows\/ci\.yml/, "the CI change is in the setup's own commit, for review");
        const config = await loadConfig(r.root, ROOT);
        assert.deepEqual(config.certify.required_gates, ["ci", "e2e"], "the CI's jobs certify, not this machine");
        assert.deepEqual(config.certify.ci_reports, { ci: { artifact: "terafactory-report-ci", file: "test-results.xml", format: "junit-xml" } });
        assert.ok(config.project.commands["ci"], "the job is still there to run here, as an optional pre-check");
        const workflow = readFileSync(join(r.root, ".github", "workflows", "ci.yml"), "utf8");
        assert.match(workflow, /- run: npm test -- --reporter=default --reporter=junit --outputFile\.junit=test-results\.xml\n {6}- name: Upload the test report for terafactory\n {8}if: always\(\)\n {8}uses: actions\/upload-artifact@v4\n {8}with:\n {10}name: terafactory-report-ci\n {10}path: app\/test-results\.xml\n/);
        assert.equal(workflow.replace(/ -- --reporter=default --reporter=junit --outputFile\.junit=test-results\.xml/, "").replace(/ {6}- name: Upload the test report for terafactory\n(.*\n){6}/, ""), CI, "nothing else in the CI changed");
        assert.equal(proofCheck(config), "ci", "a new criterion names the CI job whose report is read");
      } finally {
        r.cleanup();
      }
    });
  });

  it("sets merging by the branch's rules: a required review has a person merge, written as auto_merge off, with the checks the branch requires named (KT-400)", async () => {
    await withHome(async () => {
      const r = repo("dev");
      try {
        withCi(r);
        const rules = rulesFromProtection("dev", { required_pull_request_reviews: { required_approving_review_count: 1 }, required_status_checks: { contexts: ["ci", "security"] } }, null);
        const plan = planSetupDefaults(r.root, ROOT, { readiness: ready, githubSignedIn: () => true, installed: () => true, mergeRules: rules });
        assert.equal(plan.autoMerge, false);
        const merging = plan.decisions.find((d) => d.setting === "Merging")!;
        assert.equal(merging.value, "by a person, each certified change");
        assert.match(merging.why, /^dev requires 1 approving review, 2 required checks \(ci, security\): the factory's merge would be refused/);
        assert.deepEqual(plan.decisions.find((d) => d.setting === "Required by dev")?.value, "security", "a required check the CI's gates do not cover is named");
        assert.equal(plan.decisions.find((d) => d.setting === "Codebase narrative")?.value, "from the survey, in .terafactory-narrative.md", "said before anything is written (KT-406)");
        await runSetup(r.root, WHO, undefined, plan);
        assert.equal((await loadConfig(r.root, ROOT)).factory.auto_merge, false);
        // A first narrative from the survey, after the survey block, for every agent session and the inspector.
        const agents = readFileSync(join(r.root, "AGENTS.md"), "utf8");
        assert.doesNotMatch(agents, /terafactory:narrative:start/, "the narrative is not written into AGENTS.md");
        assert.match(readFileSync(join(r.root, ".terafactory-narrative.md"), "utf8"), /^<!-- terafactory:narrative:start -->\n## About this codebase \(written \d{4}-\d{2}-\d{2}, base [0-9a-f]{12}, by the survey\)\n\n### What it is\n\nA repository of javascript \(npm\), javascript in `app\/` \(npm\)\./);
        const open = planSetupDefaults(r.root, ROOT, { readiness: ready, githubSignedIn: () => true, installed: () => true, mergeRules: rulesFromProtection("dev", null, null) });
        assert.deepEqual([open.autoMerge, open.decisions.find((d) => d.setting === "Merging")?.value], [true, "by the factory, once certified"]);
        const unknown = planSetupDefaults(r.root, ROOT, { readiness: ready, githubSignedIn: () => true, installed: () => true, mergeRules: rulesUnknown("dev", null, "no answer") });
        assert.equal(unknown.autoMerge, true, "rules the host could not give decide nothing (ADR-084)");
        assert.match(unknown.decisions.find((d) => d.setting === "Merging")!.why, /could not be read \(no answer\)/);
      } finally {
        r.cleanup();
      }
    });
  });

  it("on the hosted platform, probes nothing of the server, certifies on the CI, and keeps the signing key in the organization's folder (KT-354)", async () => {
    await withHome(async () => {
      const r = repo("dev");
      const keys = mkdtempSync(join(tmpdir(), "tera-org-keys-"));
      try {
        withCi(r);
        let probed = 0;
        const plan = planSetupDefaults(r.root, ROOT, { readiness: (a) => { probed += 1; return ready(a); }, githubSignedIn: () => { probed += 1; return false; }, installed: () => { probed += 1; return false; }, hosted: { keyDir: keys } });
        assert.equal(probed, 0, "the server's agents, gh sign-in and tools say nothing of the organization's");
        assert.deepEqual(plan.decisions.map((d) => [d.setting, d.value]), [
          ["Agent", "chosen in Settings"], ["Git host", "GitHub"], ["Certified on", "your CI: ci, e2e"],
          ["Test report", "ci: junit-xml, once your CI uploads it as terafactory-report-ci"],
          ["Merged by your CI", "ci.yml automerge"], ["Signing", "on"], ["Merging", "by the factory, once certified"], ["Sandbox", "terafactory's own image (Node, git, Python 3)"], ["Repository", "javascript, javascript in app/"],
          ["Inspection", "every change, by the builder's agent in a separate session"], ["Holdout tests", "javascript (npm) in app/: node:test (`node --test {file}`, run in app/); javascript (npm): node:test (`node --test {file}`)"],
          ["Its own guidance", "none found"], ["Environment", "proven next"], ["Codebase narrative", "from the survey, in .terafactory-narrative.md"],
        ]);
        assert.match(plan.decisions.find((d) => d.setting === "Agent")!.why, /Connections/);
        assert.doesNotMatch(JSON.stringify(plan.decisions), /this machine|gh auth login|~\/\.config/);
        assert.equal(plan.harness, "none");
        assert.equal((await runSetup(r.root, WHO, undefined, plan)).committed, true);
        assert.ok(existsSync(join(keys, "billing-ed25519")), "the organization's key, in its own folder");
        assert.ok(!existsSync(join(home, ".config", "terafactory", "keys")), "nothing in the server's home");
        assert.match(readFileSync(join(r.root, ".env"), "utf8"), new RegExp(`TERA_SIGNING_SSH_KEY=${join(keys, "billing-ed25519").replace(/[/.]/g, "\\$&")}`));
      } finally {
        r.cleanup();
        rmSync(keys, { recursive: true, force: true });
      }
    });
  });

  it("on the platform writes nothing to the repository: what it decided is kept with the settings, and the checkout is as it was (KT-432, ADR-090)", async () => {
    await withHome(async () => {
      const r = repo("dev");
      const data = mkdtempSync(join(tmpdir(), "tera-platform-data-"));
      const keys = mkdtempSync(join(tmpdir(), "tera-org-keys-"));
      const saved = process.env["TERA_PLATFORM_DATA"];
      try {
        withCi(r);
        mkdirSync(join(data, "orgs", "o1", "repos"), { recursive: true });
        const checkout = join(data, "orgs", "o1", "repos", "billing");
        symlinkSync(r.root, checkout);
        process.env["TERA_PLATFORM_DATA"] = data;
        const head = r.git("rev-parse", "HEAD").stdout;
        const plan = planSetupDefaults(checkout, ROOT, { readiness: ready, githubSignedIn: () => false, installed: () => false, hosted: { keyDir: keys } });
        const done = await runSetup(checkout, WHO, undefined, plan);
        assert.deepEqual([done.committed, done.created], [false, []]);
        assert.equal(r.git("status", "--porcelain").stdout, "", "nothing written, staged or not");
        assert.equal(r.git("rev-parse", "HEAD").stdout, head, "nothing committed");
        assert.deepEqual([r.git("branch", "--show-current").stdout.trim(), r.git("branch", "--list", "tera/policy-*").stdout.trim()], ["dev", ""], "no policy branch");
        for (const f of ["agentic.config.yaml", "WORKFLOW.md", "renovate.json", "docs/decisions", ".terafactory-keyring.json", ".env.example.tera"]) assert.ok(!existsSync(join(r.root, f)), `${f} is not in the repository`);
        assert.equal(readFileSync(join(r.root, ".github", "workflows", "ci.yml"), "utf8"), CI, "the CI is not edited");
        const kept = join(data, "orgs", "o1", "settings", "billing");
        for (const f of ["agentic.config.yaml", "WORKFLOW.md", "AGENTS.md", "keyring.json"]) assert.ok(existsSync(join(kept, f)), `${f} is kept with the settings`);
        assert.match(readFileSync(join(kept, "AGENTS.md"), "utf8"), /terafactory:repository:start[\s\S]*terafactory:narrative:start/, "the survey and narrative are terafactory's notes");
        assert.match(readFileSync(join(kept, "keyring.json"), "utf8"), /"current": "billing-/);
        assert.match(readFileSync(join(r.root, ".git", "info", "exclude"), "utf8"), /^\.terafactory\/$[\s\S]*^\.env$/m, "the checkout's own files are ignored here only");
        assert.ok(existsSync(join(r.root, ".env")), "the signing key's path stays beside the checkout, unseen by git");
        assert.equal(setupStatus(checkout).configured, true, "set up");
        assert.doesNotMatch(readFileSync(join(kept, "agentic.config.yaml"), "utf8"), /ci_reports/, "no report is read that the CI does not upload yet (KT-435)");
        const proposed = readFindings(checkout).findings.find((f) => f.kind === "ci_report_upload");
        assert.equal(proposed?.fix.change?.kind, "open_ci_pull_request", "the upload step is offered as a pull request to open");
        assert.match(JSON.stringify(proposed?.fix.change), /terafactory-report-ci/);
      } finally {
        if (saved === undefined) delete process.env["TERA_PLATFORM_DATA"];
        else process.env["TERA_PLATFORM_DATA"] = saved;
        r.cleanup();
        for (const d of [data, keys]) rmSync(d, { recursive: true, force: true });
      }
    });
  });

  it("leaves the repository as it was when the setup cannot be committed, so it is not taken for set up (KT-354)", async () => {
    await withHome(async () => {
      const r = repo("dev");
      try {
        withCi(r);
        const hook = join(r.root, ".git", "hooks", "pre-commit");
        writeFileSync(hook, "#!/bin/sh\necho refused by a hook >&2\nexit 1\n");
        chmodSync(hook, 0o755);
        const head = r.git("rev-parse", "HEAD").stdout;
        await refused(() => runSetup(r.root, WHO, undefined, planSetupDefaults(r.root, ROOT, { readiness: ready, githubSignedIn: () => true, installed: () => true })), "setup.write_failed");
        assert.equal(r.git("status", "--porcelain").stdout.trim(), "", "nothing written is left, staged or not");
        assert.equal(r.git("rev-parse", "HEAD").stdout, head);
        assert.equal(r.git("branch", "--show-current").stdout.trim(), "dev");
        assert.equal(setupStatus(r.root).configured, false, "not set up");
        assert.equal(readFileSync(join(r.root, ".github", "workflows", "ci.yml"), "utf8"), CI, "the CI file is restored");
        rmSync(hook);
        assert.equal((await runSetup(r.root, WHO)).committed, true, "and set up once the cause is gone");
      } finally {
        r.cleanup();
      }
    });
  });

  it("never requires a check whose program the sandbox will never have (helm for a repository with no chart toolchain), so no ticket waits on it (ADR-095)", async () => {
    await withHome(async () => {
      const r = repo("dev");
      try {
        spawnSync("mkdir", ["-p", join(r.root, ".github", "workflows")]);
        writeFileSync(join(r.root, ".github", "workflows", "charts.yml"), "name: charts\non:\n  push:\n    branches: [dev]\njobs:\n  chart:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: helm lint charts/app\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test\n");
        r.git("add", "-A");
        r.git("commit", "-q", "-m", "charts");
        const plan = planSetupDefaults(r.root, ROOT, { readiness: ready, githubSignedIn: () => false, installed: () => true, docker: () => false });
        await runSetup(r.root, WHO, undefined, plan);
        const config = await loadConfig(r.root, ROOT);
        assert.ok(config.certify.required_gates.includes("command.unit"), "the test job is required");
        assert.ok(!config.certify.required_gates.includes("command.chart"), "a helm check is never required where no sandbox has helm");
      } finally {
        r.cleanup();
      }
    });
  });

  it("without GitHub, runs the CI's jobs here as the checks, with their report, services and toolchain named", async () => {
    await withHome(async () => {
      const r = repo("dev");
      try {
        withCi(r);
        // npx is not on this (pretend) machine: setup names it before any ticket runs (AC3).
        const plan = planSetupDefaults(r.root, ROOT, { readiness: ready, githubSignedIn: () => false, installed: (tool) => tool !== "npx", docker: () => false });
        assert.deepEqual(plan.decisions.map((d) => [d.setting, d.value]), [
          ["Agent", "claude-code"], ["Git host", "none"], ["Checks", "command.ci"],
          ["Test report", "ci: junit-xml at app/test-results.xml"], ["Needs running", "ci: postgres at localhost:5432"],
          ["Not installed here", "npx (command.ci)"],
          ["Not checked here", "e2e (a deploy, release, merge or end-to-end job, not a check of one change); automerge (a deploy, release, merge or end-to-end job, not a check of one change)"],
          ["Merged by your CI", "ci.yml automerge"], ["Left to this machine", "npm i -g pnpm"],
          ["Signing", "on"], ["Merging", "by the factory, once certified"], ["Repository", "javascript, javascript in app/"],
          ["Inspection", "every change, by the builder's agent in a separate session"], ["Holdout tests", "javascript (npm) in app/: node:test (`node --test {file}`, run in app/); javascript (npm): node:test (`node --test {file}`)"],
          ["Its own guidance", "none found"], ["Environment", "proven next"], ["Codebase narrative", "from the survey, in .terafactory-narrative.md"],
        ]);
        const done = await runSetup(r.root, WHO, undefined, plan);
        assert.equal(done.committed, true);
        const config = await loadConfig(r.root, ROOT);
        assert.deepEqual([config.factory.harness, config.project.git_host, config.project.default_base, config.signing.provider, config.factory.auto_merge], ["claude-code", "none", "dev", "ssh", true]);
        assert.deepEqual(config.certify.required_gates, ["command.ci"]);
        // The job's steps as the check's steps (ADR-066 D9): npm ci prepares the machine; the rest check the change.
        const steps = [
          { name: "npm ci", run: "npm ci", dir: "app", setup: true },
          { name: "npx tsc --noEmit", run: "npx tsc --noEmit", dir: "app" },
          { name: "npm run lint", run: "npm run lint", dir: "app" },
          { name: "npm test", run: "npm test -- --reporter=default --reporter=junit --outputFile.junit=test-results.xml", dir: "app" },
        ];
        assert.deepEqual(config.project.commands["ci"], {
          run: stepsScript(steps),
          steps,
          env: { CI: "true", GITHUB_OUTPUT: "/dev/null", GITHUB_STEP_SUMMARY: "/dev/null" },
          report: { format: "junit-xml", path: "app/test-results.xml" },
          // The service's CI image and port survive setup's write, so terafactory can start it (AC2).
          needs: [{ name: "postgres", host: "localhost", port: 5432, image: "postgres:16", container_port: 5432 }],
        }, "the job as it runs, its report and its service");
        assert.equal(readFileSync(join(r.root, ".github", "workflows", "ci.yml"), "utf8"), CI, "the CI is left alone when it does not certify");
        assert.ok(r.git("ls-files").stdout.includes(config.signing.keyring), "the public keyring is committed");
        assert.ok(existsSync(join(home, ".config", "terafactory", "keys")), "the private key is outside the repository");
      } finally {
        r.cleanup();
      }
    });
  });

  it("offers the checks in the CI's toolchain image when a tool is missing here, and pins it when set up (KT-200 R2)", async () => {
    await withHome(async () => {
      const r = repo("dev");
      const bin = mkdtempSync(join(tmpdir(), "tera-setup-docker-"));
      const path = process.env["PATH"];
      try {
        spawnSync("mkdir", ["-p", join(r.root, ".github", "workflows")]);
        writeFileSync(join(r.root, ".github", "workflows", "ci.yml"), "on:\n  pull_request:\n    branches: [dev]\njobs:\n  backend:\n    steps:\n      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.12'\n      - run: poetry install\n      - run: poetry run pytest\n");
        r.git("add", "-A");
        r.git("commit", "-q", "-m", "ci");
        const plan = planSetupDefaults(r.root, ROOT, { readiness: ready, githubSignedIn: () => false, installed: (tool) => tool !== "poetry", docker: () => true });
        assert.equal(plan.checksImage, "python:3.12-slim");
        assert.deepEqual(plan.decisions.find((d) => d.setting === "Checks in a container")?.value, "python:3.12-slim");
        assert.equal(plan.decisions.some((d) => d.setting === "Not installed here"), false, "the container provides them");
        // A docker that pulls and answers each image's digest.
        writeFileSync(join(bin, "docker"), `#!/bin/sh\nif [ "$1" = image ]; then case "$5" in python*) echo "python@sha256:${"c".repeat(64)}";; *) echo "node@sha256:${"d".repeat(64)}";; esac; fi\nexit 0\n`);
        chmodSync(join(bin, "docker"), 0o755);
        process.env["PATH"] = `${bin}:${path}`;
        await runSetup(r.root, WHO, undefined, plan);
        const config = await loadConfig(r.root, ROOT);
        assert.deepEqual(config.runner.checks_container, { image: `python@sha256:${"c".repeat(64)}`, proxy_image: `node@sha256:${"d".repeat(64)}`, egress: [], cache: true });
      } finally {
        process.env["PATH"] = path;
        rmSync(bin, { recursive: true, force: true });
        r.cleanup();
      }
    });
  });

  it("in a project with no checks yet, the first change also sets up the CI, and halts as the first change for a person to merge (KT-200 R4)", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-first-change-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: none\n");
      writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}.\n");
      writeFileSync(join(root, "kanban.md"), "## Ready\n- [NEW-1] Start the todo API\n");
      writeFileSync(join(root, ".gitignore"), ".terafactory/\n");
      spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "add", "-A"], { cwd: root });
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qm", "c0"], { cwd: root });
      const none = new NoneHarnessClient();
      const builds: HarnessClient = { run: async (u, w, p, d) => { writeFileSync(join(w, "app.py"), "print('todo')\n"); return none.run(u, w, p, d); }, resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i) };
      const { dispatched } = await runOnce({ repoRoot: root, terafactoryRoot: ROOT, harness: builds });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "halted" && unit.reason, "not_certified");
      if (unit.kind === "halted") assert.match(unit.detail, /^first change: no check existed yet to certify it; review it and press Merge the first change/, "with no git host there is no pull request to merge (ADR-110, ADR-112)");
      const prompt = readFileSync(attemptPromptPath(join(root, ".terafactory", "runtime", "runs", unit.runId), "NEW-1", 1), "utf8");
      assert.match(prompt, /NEW-1-AC-CI: given a pull request into main, when the repository's CI runs, then it installs the project and runs its linter, its type checker where the stack has one, and its tests \(check: NOT_ASSESSED\)\./);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("decides nothing it cannot see: no agent ready, no GitHub sign-in, no CI or package.json", async () => {
    const r = repo();
    try {
      rmSync(join(r.root, "package.json"));
      r.git("commit", "-qam", "no package");
      r.git("remote", "add", "origin", "https://github.com/acme/billing.git");
      const plan = planSetupDefaults(r.root, ROOT, { readiness: (agent) => ({ agent, installed: false, ready: false }), githubSignedIn: () => false, installed: () => true });
      assert.deepEqual([plan.harness, plan.gitHost, plan.checks.checks], ["none", "none", {}]);
      const why = Object.fromEntries(plan.decisions.map((d) => [d.setting, d.why]));
      assert.match(why["Git host"]!, /gh is not signed in: run gh auth login/);
      // Only a readme: no code yet, so the first ticket sets up the CI the checks come from (R4).
      assert.match(why["Checks"]!, /no code yet: the first ticket also sets up a CI workflow that lints and tests on pull requests/);
      assert.match(why["Agent"]!, /choose one in Settings/);
      writeFileSync(join(r.root, "main.py"), "print('hi')\n");
      r.git("add", "-A");
      r.git("commit", "-qm", "code");
      const withCode = planSetupDefaults(r.root, ROOT, { readiness: (agent) => ({ agent, installed: false, ready: false }), githubSignedIn: () => false, installed: () => true });
      assert.match(withCode.decisions.find((d) => d.setting === "Checks")!.why, /add the checks in Settings/, "code but no checks: the person adds them");
    } finally {
      r.cleanup();
    }
  });
});


describe("setup's branch and how its commit lands (KT-354)", () => {
  /** A repository cloned from a bare origin with main and develop, set up for GitHub. */
  function cloned(): { readonly root: string; readonly origin: string; readonly git: (...a: string[]) => { stdout: string; status: number | null }; readonly cleanup: () => void } {
    const r = repo("main");
    r.git("branch", "develop");
    const origin = `${r.root}-origin.git`;
    spawnSync("git", ["clone", "-q", "--bare", r.root, origin]);
    const root = `${r.root}-clone`;
    spawnSync("git", ["clone", "-q", origin, root]);
    const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
    git("config", "user.name", "CI");
    git("config", "user.email", "ci@test");
    return { root, origin, git, cleanup: () => { r.cleanup(); rmSync(origin, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); } };
  }

  it("offers origin's branches and switches to the one chosen, which certification then trusts", () => {
    const c = cloned();
    try {
      assert.deepEqual(setupStatus(c.root).branches, ["develop", "main"]);
      assert.throws(() => chooseSetupBase(c.root, "nope"), (e: unknown) => e instanceof SetupError && e.failure_mode === "setup.no_such_branch");
      const s = chooseSetupBase(c.root, "develop");
      assert.equal(s.branch, "develop");
      assert.equal(c.git("symbolic-ref", "--short", "refs/remotes/origin/HEAD").stdout.trim(), "origin/develop", "the trusted policy is read from it");
    } finally {
      c.cleanup();
    }
  });

  it("commits straight to the default branch when asked, and pushes it", async () => {
    const c = cloned();
    try {
      const done = await runSetup(c.root, WHO, undefined, undefined, false, true);
      assert.equal(done.committed, true);
      assert.equal(c.git("branch", "--show-current").stdout.trim(), "main", "no policy branch");
      assert.match(c.git("log", "-1", "--format=%s").stdout, /^Set up terafactory/);
      const pub = await publishDirect(c.root, "set up terafactory", WHO, { ...process.env, PATH: process.env["PATH"] });
      assert.deepEqual(pub, { kind: "not_published", how: `push main to origin: certification reads the policy from origin/main` }, "no git host connected: said, not guessed");
      spawnSync("sh", ["-c", "sed -i.bak 's/^  git_host: none/  git_host: github/' agentic.config.yaml && git commit -qam host"], { cwd: c.root });
      assert.deepEqual(await publishDirect(c.root, "set up terafactory", WHO), { kind: "pushed", branch: "main" });
      assert.equal(spawnSync("git", ["rev-parse", "main"], { cwd: c.origin, encoding: "utf8" }).stdout, c.git("rev-parse", "HEAD").stdout, "origin has it");
    } finally {
      c.cleanup();
    }
  });

  it("opens a pull request instead when the branch refuses the push, leaving the default branch as origin has it", async () => {
    const c = cloned();
    try {
      const hook = join(c.origin, "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\nwhile read old new ref; do [ \"$ref\" = refs/heads/main ] && { echo 'protected branch' >&2; exit 1; }; done; exit 0\n");
      chmodSync(hook, 0o755);
      await runSetup(c.root, WHO, undefined, undefined, false, true);
      spawnSync("sh", ["-c", "sed -i.bak 's/^  git_host: none/  git_host: github/' agentic.config.yaml && git commit -qam host"], { cwd: c.root });
      const before = c.git("rev-parse", "origin/main").stdout;
      const pub = await publishDirect(c.root, "set up terafactory", WHO, { PATH: process.env["PATH"], GH_TOKEN: "" });
      assert.match(c.git("branch", "--show-current").stdout.trim(), /^tera\/policy-/, "the commit moved to a pull request branch");
      assert.equal(c.git("rev-parse", "main").stdout, before, "the default branch is origin's again");
      assert.match(c.git("ls-remote", "--heads", "origin").stdout, /refs\/heads\/tera\/policy-/, "its branch was pushed for the pull request");
      assert.ok(pub.kind === "pull_request" || pub.kind === "not_published", "a pull request, or why one could not be opened here (no GitHub in a test)");
    } finally {
      c.cleanup();
    }
  });
});
