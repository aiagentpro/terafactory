// (ADR-090 D9): a hosted project set up before ADR-090, as a consumer project
// was on QA, keeps working. Its checkout was left on setup's policy branch
// with the keyring, the workflow and terafactory's notes on it, and the
// setup pull request is open. The first read takes them in, puts the
// checkout back on the default branch, and the floor names the pull request
// as no longer needed instead of waiting on it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parse as parseYaml } from "yaml";

import { runInit } from "../../cli/src/cli/init.ts";
import { configPathFor, writeSettingsVersion } from "../../cli/src/config/managed-settings.ts";
import { secretsChosen, withOrganizationRules, withPlatformDefaults } from "../../cli/src/config/organization-rules.ts";
import { adoptHostedProject } from "../../cli/src/services/hosted-adoption.ts";
import { policyStatus } from "../../cli/src/services/policy-publish.ts";
import { readFindings, writeFindings, type Finding } from "../../cli/src/bootstrap/findings.ts";
import { readAgentNotes } from "../../cli/src/services/agent-notes.ts";
import { REPOSITORY_FENCE_END, REPOSITORY_FENCE_START } from "../../cli/src/services/repo-survey.ts";

const KEYRING = { schema_version: 1, current: "web-20261010", keys: [{ key_id: "web-20261010", public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL7lzxV5iaehTp1BvwSGuC4Z6eAKcSoxDMf5lD511wwe terafactory-web", valid_from: "2026-10-10T23:16:40.814Z", revoked: false }] };

describe("a hosted project set up before ADR-090 keeps working (KT-438)", () => {
  it("takes in what setup left on its policy branch, goes back to the default branch, and names the setup pull request as not needed", () => {
    const data = mkdtempSync(join(tmpdir(), "tera-adopt-"));
    const checkout = join(data, "orgs", "o1", "repos", "web");
    const origin = join(data, "origin.git");
    const git = (...args: string[]) => spawnSync("git", args, { cwd: checkout, encoding: "utf8" });
    const saved = process.env["TERA_PLATFORM_DATA"];
    try {
      spawnSync("git", ["init", "-q", "--bare", "-b", "dev", origin]);
      mkdirSync(checkout, { recursive: true });
      git("init", "-q", "-b", "dev");
      git("config", "user.email", "ci@test");
      git("config", "user.name", "CI");
      writeFileSync(join(checkout, "AGENTS.md"), "# Team\n\nBe kind.\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      git("remote", "add", "origin", origin);
      git("push", "-q", "origin", "dev");
      git("remote", "set-head", "origin", "dev");
      // What setup did before ADR-090: its files committed on a policy branch, left checked out, its pull request open.
      git("checkout", "-q", "-b", "tera/policy-20261010-231640");
      writeFileSync(join(checkout, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n---\n{{ standard_work }}\n");
      writeFileSync(join(checkout, ".terafactory-keyring.json"), JSON.stringify(KEYRING, null, 2));
      writeFileSync(join(checkout, "AGENTS.md"), `# Team\n\nBe kind.\n\n${REPOSITORY_FENCE_START}\n## This repository\n\n- \`frontend/\`: typescript\n${REPOSITORY_FENCE_END}\n`);
      git("add", "-A");
      git("commit", "-q", "-m", "Set up terafactory (terafactory floor)");
      // The settings were the platform's already (ADR-085): never in the repository.
      writeFileSync(join(checkout, "agentic.config.yaml"), "project:\n  name: web\n  default_base: dev\n  tracker: none\n  git_host: none\nsigning:\n  provider: ssh\n");
      mkdirSync(join(checkout, ".terafactory", "runtime"), { recursive: true });
      writeFileSync(join(checkout, ".terafactory", "runtime", "policy-publication.json"), JSON.stringify({ kind: "pull_request", branch: "tera/policy-20261010-231640", number: 558, url: "https://git.test/pr/558" }));
      process.env["TERA_PLATFORM_DATA"] = data;

      adoptHostedProject(checkout);
      const kept = join(data, "orgs", "o1", "settings", "web");
      assert.deepEqual(JSON.parse(readFileSync(join(kept, "keyring.json"), "utf8")), KEYRING, "the keyring the certificates were signed with");
      assert.match(readFileSync(join(kept, "WORKFLOW.md"), "utf8"), /\{\{ standard_work \}\}/);
      assert.match(readAgentNotes(checkout)!, /- `frontend\/`: typescript/);
      assert.equal(git("branch", "--show-current").stdout.trim(), "dev", "the line runs on the default branch again");
      assert.ok(!existsSync(join(checkout, "WORKFLOW.md")), "the repository's own files, as its default branch holds them");
      assert.deepEqual(policyStatus(checkout), { pending: false, trusted: null, obsolete_pull_request: { number: 558, url: "https://git.test/pr/558" } });
      // setup's proposal of the project's checks is said on the floor until a person applies it.
      const proposal = { kind: "no_checks", status: "open" } as unknown as Finding;
      writeFindings(checkout, { schema_version: readFindings(checkout).schema_version, findings: [proposal] });
      assert.equal(policyStatus(checkout).checks_proposed, true);
      writeFindings(checkout, { schema_version: readFindings(checkout).schema_version, findings: [{ ...proposal, status: "applied" }] });
      assert.equal(policyStatus(checkout).checks_proposed, undefined, "applied: nothing more to say");

      adoptHostedProject(checkout);
      assert.ok(!existsSync(join(kept, "file-versions", "keyring.json", "2.json")), "taken in once");
    } finally {
      if (saved === undefined) delete process.env["TERA_PLATFORM_DATA"];
      else process.env["TERA_PLATFORM_DATA"] = saved;
      rmSync(data, { recursive: true, force: true });
    }
  });
});

// (ADR-117 D5): setup wrote init's secrets: none, so no hosted project took the platform's default secret scanning.
describe("a hosted project scans for secrets unless a person chose otherwise (KT-802)", () => {
  const TEMPLATE = "project:\n  name: web\nsecurity:\n  sast: none\n  secrets: none                   # gitleaks or trivy\n  deps: none\ncertify:\n  required_gates: [command.test_unit]\n";
  const withProject = (body: (checkout: string, kept: string) => void): void => {
    const data = mkdtempSync(join(tmpdir(), "tera-secrets-"));
    const checkout = join(data, "orgs", "o1", "repos", "web");
    const saved = process.env["TERA_PLATFORM_DATA"];
    try {
      mkdirSync(checkout, { recursive: true });
      process.env["TERA_PLATFORM_DATA"] = data;
      body(checkout, join(data, "orgs", "o1", "settings", "web"));
    } finally {
      if (saved === undefined) delete process.env["TERA_PLATFORM_DATA"];
      else process.env["TERA_PLATFORM_DATA"] = saved;
      rmSync(data, { recursive: true, force: true });
    }
  };
  const inForce = (checkout: string): { secrets: unknown; required: unknown } => {
    const doc = parseYaml(withOrganizationRules(checkout, readFileSync(configPathFor(checkout), "utf8"))) as { security?: { secrets?: unknown }; certify?: { required_gates?: unknown } };
    return { secrets: doc.security?.secrets, required: doc.certify?.required_gates };
  };

  it("writes settings from setup's template that leave the secret scanner to the platform's default", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-init-"));
    try {
      runInit({ cwd: dir, projectName: "web" });
      const text = readFileSync(join(dir, "agentic.config.yaml"), "utf8");
      assert.equal(secretsChosen(text), false, "init names no secret scanner");
      assert.match(withPlatformDefaults(text), /^ {2}secrets: gitleaks$/m, "so the platform's default applies");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes the default once for a project whose none came from setup, as a version by terafactory, other lines untouched", () => {
    withProject((checkout, kept) => {
      writeSettingsVersion(checkout, TEMPLATE, "terafactory", "set up by terafactory");
      writeSettingsVersion(checkout, TEMPLATE.replace("[command.test_unit]", "[command.test_unit, command.lint]"), "priya", "Change factory settings: required_gates");
      assert.equal(inForce(checkout).secrets, "none", "before: setup's none in force");
      adoptHostedProject(checkout);
      const v3 = JSON.parse(readFileSync(join(kept, "versions", "3.json"), "utf8")) as { changed_by: string; summary: string };
      assert.deepEqual([v3.changed_by, /^Secrets scanned by the platform.s default/.test(v3.summary)], ["terafactory", true]);
      assert.equal(readFileSync(configPathFor(checkout), "utf8"), TEMPLATE.replace("[command.test_unit]", "[command.test_unit, command.lint]").replace("  secrets: none                   # gitleaks or trivy\n", ""));
      assert.deepEqual(inForce(checkout), { secrets: "gitleaks", required: ["command.test_unit", "command.lint", "security.secrets"] });
      adoptHostedProject(checkout);
      assert.ok(!existsSync(join(kept, "versions", "4.json")), "once");
    });
  });

  it("reads a version 1 kept before its record was, as QA's oldest projects have it", () => {
    withProject((checkout, kept) => {
      writeSettingsVersion(checkout, TEMPLATE, "terafactory", "set up by terafactory");
      rmSync(join(kept, "versions", "1.json"));
      writeSettingsVersion(checkout, `${TEMPLATE}  # inspector changed\n`, "priya", "Change factory settings: inspector");
      adoptHostedProject(checkout);
      assert.equal(inForce(checkout).secrets, "gitleaks", "setup's none, carried unchanged through a person's save, is not their choice");
    });
  });

  it("keeps a none a person saved, however many versions later", () => {
    withProject((checkout, kept) => {
      writeSettingsVersion(checkout, "project:\n  name: web\n", "terafactory", "set up by terafactory");
      writeSettingsVersion(checkout, "project:\n  name: web\nsecurity:\n  secrets: none\n", "priya", "Change factory settings: security");
      writeSettingsVersion(checkout, "project:\n  name: web\n  default_base: dev\nsecurity:\n  secrets: none\n", "sam", "Change factory settings: default_base");
      adoptHostedProject(checkout);
      assert.ok(!existsSync(join(kept, "versions", "4.json")), "no new version");
      assert.equal(inForce(checkout).secrets, "none", "the lead's choice stands");
    });
  });
});
