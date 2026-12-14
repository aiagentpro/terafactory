// ADR-085: on the platform a project's settings are kept
// by it. The repository's file is imported once as version 1; the line, the
// floor and the certifier read the kept version; a save in Settings is a new
// version applied at once, recorded with who made it, with no commit, branch
// or pull request. Off the platform nothing changes.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { configPathFor, settingsDigest, settingsDirFor } from "../../cli/src/config/managed-settings.ts";
import { keepRepositorySettings } from "../../cli/src/services/settings-history.ts";
import { withPlatformDefaults } from "../../cli/src/config/organization-rules.ts";
import { describeSettings, saveSettings, type SettingsDeps } from "../../cli/src/services/settings.ts";
import { resolveTrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { certifyResolved } from "../../cli/src/certify/certify.ts";
import { policyStatus, syncBase } from "../../cli/src/services/policy-publish.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import type { AgentReadiness } from "../../cli/src/harness/readiness.ts";
import type { SettingsVersion } from "../../cli/src/config/managed-settings.ts";

const v1Summary = (h: readonly SettingsVersion[]): string => h.find((v) => v.version === 1)!.summary;

const ROOT = resolve(import.meta.dirname, "../..");
const CONFIG = `project:
  name: web
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: none
  commands:
    test_unit: "npm test"
factory:
  harness: codex
  max_attempts: 3
  models:
    codex:
      model: gpt-5.5
certify:
  required_gates: [command.test_unit]
`;
const WHO = { id: "priya", roles: ["admin" as const, "engineering_lead" as const] };
const ready = (agent: string): AgentReadiness => ({ agent, installed: true, signedIn: true, ready: true, version: "1.0" });
const DEPS: SettingsDeps = { readiness: ready, runnerBin: () => true, server: true, catalogs: () => ({}) };

describe("settings kept on the platform (ADR-085)", () => {
  const data = mkdtempSync(join(tmpdir(), "tera-platform-"));
  const origin = mkdtempSync(join(tmpdir(), "tera-origin-"));
  const checkout = join(data, "orgs", "org-1", "repos", "web");
  const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
  const saved = process.env["TERA_PLATFORM_DATA"];

  before(() => {
    git(origin, "init", "-q", "--bare", "-b", "main");
    mkdirSync(checkout, { recursive: true });
    git(checkout, "init", "-q", "-b", "main");
    git(checkout, "config", "user.email", "ci@test");
    git(checkout, "config", "user.name", "CI");
    writeFileSync(join(checkout, "agentic.config.yaml"), CONFIG);
    writeFileSync(join(checkout, "WORKFLOW.md"), "---\ntracker:\n  active_states: [Ready]\n---\nWork.\n");
    writeFileSync(join(checkout, ".gitignore"), ".terafactory/runtime/\n");
    git(checkout, "add", "-A");
    git(checkout, "commit", "-q", "-m", "init");
    git(checkout, "remote", "add", "origin", origin);
    git(checkout, "push", "-q", "origin", "main");
    git(checkout, "remote", "set-head", "origin", "main");
    process.env["TERA_PLATFORM_DATA"] = data;
  });
  after(() => {
    if (saved === undefined) delete process.env["TERA_PLATFORM_DATA"];
    else process.env["TERA_PLATFORM_DATA"] = saved;
    rmSync(data, { recursive: true, force: true });
    rmSync(origin, { recursive: true, force: true });
  });

  it("knows the project of a checkout, its unit worktrees and copies, and nothing off the platform", () => {
    const dir = join(data, "orgs", "org-1", "settings", "web");
    assert.equal(settingsDirFor(checkout), dir);
    assert.equal(settingsDirFor(join(checkout, ".terafactory", "runtime", "worktrees", "WEB-1")), dir);
    assert.equal(settingsDirFor(join(data, "elsewhere")), null);
    assert.equal(settingsDirFor(checkout, {}), null, "off the platform");
    assert.equal(configPathFor(checkout), join(checkout, "agentic.config.yaml"), "not kept yet: the repository's file");
  });

  it("imports the repository's file once as version 1, recorded, and reads the kept version from then on", async () => {
    const v1 = keepRepositorySettings(checkout);
    assert.equal(v1?.version, 1);
    assert.match(v1!.summary, /^imported from the repository's agentic\.config\.yaml at [0-9a-f]{7}/);
    assert.equal(keepRepositorySettings(checkout), null, "once");
    assert.equal(configPathFor(checkout), join(data, "orgs", "org-1", "settings", "web", "agentic.config.yaml"));
    // The repository's file is no longer read on the platform.
    writeFileSync(join(checkout, "agentic.config.yaml"), CONFIG.replace("max_attempts: 3", "max_attempts: 9"));
    assert.equal((await loadConfig(checkout, ROOT)).factory.max_attempts, 3);
    git(checkout, "checkout", "--", "agentic.config.yaml");
    const recorded = loadFactoryEvents(checkout).filter((e) => e.type === "operator_action");
    assert.deepEqual(recorded.map((e) => [(e.payload as { action: string }).action, (e.payload as { target: string }).target]), [["change_settings", "settings v1"], ["change_settings", "WORKFLOW.md v1"], ["change_settings", "AGENTS.md v1"]], "the workflow and notes are taken in with it (ADR-090)");
  });

  it("applies a save at once as a new version, recorded with who made it, with no commit, branch or pull request", async () => {
    const commits = git(checkout, "rev-list", "--count", "HEAD").stdout.trim();
    const view = describeSettings(checkout, await loadConfig(checkout, ROOT), DEPS);
    assert.equal(view.managed, true);
    assert.deepEqual(view.isolation, { level: "gvisor", why: "The platform runs every organization's tickets in their own gVisor sandbox and refuses a weaker one." }, "the platform's sandbox, whatever the kept settings name as the runner (KT-462)");
    const r = await saveSettings(checkout, ROOT, { max_attempts: 4 }, WHO, DEPS);
    assert.deepEqual([r.changed, r.committed, r.settings_version], [["max_attempts"], false, 2]);
    assert.equal((await loadConfig(checkout, ROOT)).factory.max_attempts, 4, "the next ticket uses it");
    assert.equal(git(checkout, "rev-list", "--count", "HEAD").stdout.trim(), commits, "nothing committed");
    assert.equal(git(checkout, "branch", "--show-current").stdout.trim(), "main", "no policy branch");
    assert.equal(readFileSync(join(checkout, "agentic.config.yaml"), "utf8"), CONFIG, "the repository's file untouched");
    const dir = join(data, "orgs", "org-1", "settings", "web");
    assert.ok(existsSync(join(dir, "versions", "1.yaml")) && existsSync(join(dir, "versions", "2.yaml")), "every version kept");
    assert.equal(readFileSync(join(dir, "versions", "1.yaml"), "utf8"), CONFIG, "a version is never rewritten");
    const change = loadFactoryEvents(checkout).filter((e) => e.type === "operator_action").at(-1)!;
    assert.deepEqual([change.actor.id, (change.payload as { target: string }).target, (change.payload as { outcome: string }).outcome, (change.payload as { roles: string[] }).roles], ["priya", "settings v2", "Change factory settings: max_attempts", ["admin", "engineering_lead"]]);
    assert.equal(policyStatus(checkout).pending, false, "no policy change waiting: there is no pull request");
    const after = describeSettings(checkout, await loadConfig(checkout, ROOT), DEPS);
    assert.deepEqual(after.history?.map((v) => [v.version, v.changed_by, v.summary]), [[2, "priya", "Change factory settings: max_attempts"], [1, "terafactory", v1Summary(after.history!)]], "the versions, newest first (KT-378)");
  });

  it("certifies under the kept version, against the default branch's commit on the host", async () => {
    const trusted = await resolveTrustedPolicy({ repoRoot: checkout, terafactoryRoot: ROOT });
    assert.equal(trusted.ref, "terafactory:settings@v2");
    // The policy certified under is the kept version under the platform's defaults, its digest theirs too (as minimums are).
    assert.equal(trusted.digest, settingsDigest(withPlatformDefaults(readFileSync(configPathFor(checkout), "utf8"))));
    assert.deepEqual([trusted.config.security.secrets, trusted.config.certify.required_gates.includes("security.secrets")], ["gitleaks", true], "secrets scanned by default");
    assert.equal(trusted.commit, git(checkout, "rev-parse", "origin/main").stdout.trim());
    assert.equal(trusted.config.factory.max_attempts, 4);
  });

  it("certifies a unit under the version it was verified under, named by its label, never read as a git branch (ACQA-81)", async () => {
    const again = await resolveTrustedPolicy({ repoRoot: checkout, terafactoryRoot: ROOT, policyRef: "terafactory:settings@v2" });
    assert.equal(again.ref, "terafactory:settings@v2");
    assert.equal(again.config.factory.max_attempts, 4);
    const first = await resolveTrustedPolicy({ repoRoot: checkout, terafactoryRoot: ROOT, policyRef: "terafactory:settings@v1" });
    assert.equal(first.config.factory.max_attempts, 3, "that version as written, though a later one is in force");
  });

  // QA internal-test: a project kept on the platform has no remote, and its first merge stopped certify.policy_unresolvable.
  it("certifies a project kept on the platform, with no remote, against its local default branch", async () => {
    const kept = join(data, "orgs", "org-1", "repos", "kept");
    mkdirSync(kept, { recursive: true });
    git(kept, "init", "-q", "-b", "main");
    git(kept, "config", "user.email", "ci@test");
    git(kept, "config", "user.name", "CI");
    writeFileSync(join(kept, "agentic.config.yaml"), CONFIG);
    writeFileSync(join(kept, "WORKFLOW.md"), "---\ntracker:\n  active_states: [Ready]\n---\nWork.\n");
    git(kept, "add", "-A");
    git(kept, "commit", "-q", "-m", "init");
    assert.equal(keepRepositorySettings(kept)?.version, 1);
    const subject = { commit: git(kept, "rev-parse", "HEAD").stdout.trim(), tree: git(kept, "rev-parse", "HEAD^{tree}").stdout.trim(), base: git(kept, "rev-parse", "HEAD").stdout.trim() };
    const opts = { repoRoot: kept, policyRef: "terafactory:settings@v1", verifierIdentity: "terafactory@test" };
    await assert.rejects(certifyResolved(subject, opts), /origin\/HEAD is unset/, "with no base named, a missing remote is a setup error");
    const done = await certifyResolved(subject, { ...opts, localBaseBranch: "main" });
    assert.equal(done.certificate.policy.ref, "terafactory:settings@v1");
  });

  it("refuses a version that is no longer kept rather than certify the current settings under its label (KT-416)", async () => {
    await assert.rejects(resolveTrustedPolicy({ repoRoot: checkout, terafactoryRoot: ROOT, policyRef: "terafactory:settings@v99" }), (e: Error & { failure_mode?: string }) => /version 99 is not kept/.test(e.message));
  });

  it("leaves a policy branch that changed only the settings, now kept here, for the default branch", () => {
    git(checkout, "checkout", "-q", "-b", "tera/policy-20261009-112540");
    writeFileSync(join(checkout, "agentic.config.yaml"), CONFIG.replace("max_attempts: 3", "max_attempts: 5"));
    git(checkout, "commit", "-q", "-am", "Change factory settings: max_attempts");
    assert.equal(syncBase(checkout).kind, "policy_merged");
    assert.equal(git(checkout, "branch", "--show-current").stdout.trim(), "main");
    assert.equal(git(checkout, "branch", "--list", "tera/policy-*").stdout.trim(), "", "the branch is gone");
  });

  // (ADR-117 D5): every hosted project's changes are scanned for secrets until its lead says otherwise.
  it("scans a hosted project for secrets by default, keeps it on a save that only changes the required gates, and lets a lead turn it off, recorded", async () => {
    const config = await loadConfig(checkout, ROOT);
    assert.deepEqual([config.security.secrets, config.certify.required_gates.includes("security.secrets")], ["gitleaks", true]);
    await saveSettings(checkout, ROOT, { required_gates: ["command.test_unit", "security.secrets"] }, WHO, DEPS);
    assert.match(readFileSync(configPathFor(checkout), "utf8"), /secrets: gitleaks/, "the lead's first choice under the default is written out, never the raw file's none");
    assert.equal((await loadConfig(checkout, ROOT)).security.secrets, "gitleaks");
    await saveSettings(checkout, ROOT, { security: { sast: "none", secrets: "none", deps: "none", fail_at: "high" }, required_gates: ["command.test_unit"] }, WHO, DEPS);
    const off = await loadConfig(checkout, ROOT);
    assert.deepEqual([off.security.secrets, off.certify.required_gates.includes("security.secrets")], ["none", false], "off, as the lead chose");
    const history = describeSettings(checkout, off, DEPS).history!;
    assert.match(history[0]!.summary, /security/);
    assert.equal(history[0]!.changed_by, "priya", "who turned it off is recorded");
  });

  it("keeps a project's own choice of secret scanner, none included, and adds the default only where it has made none", () => {
    assert.equal(withPlatformDefaults("security:\n  secrets: none\n"), "security:\n  secrets: none\n", "a choice of none stands");
    assert.equal(withPlatformDefaults("security:\n  secrets: trivy\n"), "security:\n  secrets: trivy\n");
    const defaulted = withPlatformDefaults("certify:\n  required_gates: [command.test_unit]\n");
    assert.match(defaulted, /^ {2}secrets: gitleaks$/m);
    assert.match(defaulted, /required_gates: \[ command\.test_unit, security\.secrets \]/);
  });
});
