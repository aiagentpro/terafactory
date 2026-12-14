// certification blocks the merge. `tera_git_branch_require_check`
// makes a branch require terafactory/certify: an unprotected branch gets
// protection with that rule, a protected one that requires checks has it
// added, one that requires none is left alone, and a token without the
// right is answered not_permitted. A stub `gh` answers as GitHub does.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { describeRules, readMergeRules, requireCertify } from "../../cli/src/services/merge-rules.ts";
import { SettingsForm } from "../../floor-client/src/components/SettingsPage.tsx";
import type { SettingsView } from "../../cli/src/services/settings.ts";

describe("git=github adapter — requiring terafactory/certify (golden, KT-413)", () => {
  let root: string;
  let repo: string;
  let log: string;
  let env: NodeJS.ProcessEnv;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-git-require-"));
    repo = join(root, "repo");
    log = join(root, "calls.log");
    const bin = join(root, "bin");
    mkdirSync(repo);
    mkdirSync(bin);
    // dev is not protected; main requires checks; rel is protected with no checks; locked refuses the token.
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "$*" >> ${log}
input=""; if [[ "$*" == *"--input -"* ]]; then input=$(cat); echo "input:$input" >> ${log}; fi
case "$*" in
  *"-X PUT"*branches/dev/protection*) echo '{}' ;;
  *branches/dev/protection*) echo 'gh: Branch not protected (HTTP 404)' >&2; exit 1 ;;
  *"-X POST"*branches/main/protection/required_status_checks/contexts*) echo '["ci","terafactory/certify"]' ;;
  *branches/main/protection*) echo '{"required_status_checks":{"strict":false,"contexts":["ci"]}}' ;;
  *branches/rel/protection*) echo '{"required_pull_request_reviews":{"required_approving_review_count":1}}' ;;
  *branches/free/protection*) echo 'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)' >&2; exit 1 ;;
  *) echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1 ;;
esac
`);
    chmodSync(join(bin, "gh"), 0o755);
    env = { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, GH_TOKEN: "stub", TERA_TRACE_ID: "00000000-0000-4000-8000-000000000413" };
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const require = (branch: string) => callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_require_check", args: [branch, "terafactory/certify"], repoRoot: repo, env });

  it("protects an unprotected branch with the one rule, and adds the check where checks are required", async () => {
    assert.deepEqual((await require("dev")).parsed, { ok: true, operation: "branch_require_check", branch: "dev", check: "terafactory/certify" });
    assert.match(readFileSync(log, "utf8"), /-X PUT[^\n]*branches\/dev\/protection --input -\ninput:\{"required_status_checks":\{"strict":false,"contexts":\["terafactory\/certify"\]\},"enforce_admins":null,"required_pull_request_reviews":null,"restrictions":null\}/);
    assert.deepEqual((await require("main")).parsed, { ok: true, operation: "branch_require_check", branch: "main", check: "terafactory/certify" });
    assert.match(readFileSync(log, "utf8"), /-X POST[^\n]*required_status_checks\/contexts --input -\ninput:\["terafactory\/certify"\]/);
  });

  it("leaves a protected branch that requires no checks as it is, and names a token without the right", async () => {
    assert.deepEqual([(await require("rel")).parsed as { reason: string }].map((p) => p.reason), ["status_checks_off"]);
    assert.equal(((await require("locked")).parsed as { reason: string }).reason, "not_permitted");
    const words = await requireCertify({ consumerRoot: repo, branch: "locked", gitHost: "github", env });
    assert.deepEqual([words.ok, /needs the Administration permission/.test(words.detail)], [false, true]);
    assert.deepEqual((await requireCertify({ consumerRoot: repo, branch: "dev", gitHost: "none", env })).ok, false);
  });

  // ADR-097: GitHub's 403 for a private repository on the free plan was shown raw, and read as a missing permission.
  it("says plainly that a private repository on the free plan can have no branch rules", async () => {
    assert.equal(((await require("free")).parsed as { reason: string }).reason, "plan_unsupported");
    const read = await callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_protection_get", args: ["free"], repoRoot: repo, env });
    assert.equal((read.parsed as { reason: string }).reason, "plan_unsupported");
    const rules = await readMergeRules({ consumerRoot: repo, branch: "free", gitHost: "github", env });
    assert.deepEqual([rules.protected, describeRules(rules)], [false, "free is not protected (a private repository on GitHub's free plan cannot have branch rules; terafactory's certificate still guards each merge it makes)"]);
    const words = await requireCertify({ consumerRoot: repo, branch: "free", gitHost: "github", env });
    assert.deepEqual([words.ok, words.detail], [false, "free cannot require terafactory/certify: a private repository on GitHub's free plan cannot have branch rules; terafactory's certificate still guards each merge it makes"]);
    assert.doesNotMatch(words.detail, /Administration|Upgrade to GitHub Pro|\{/, "no raw JSON, no wrong permission");
  });

  it("warns in Settings while the default branch does not require it, and says so once it does", () => {
    const view = { values: { harness: "codex", candidates: [], runner: "local", inspector: { enabled: false }, require_independent_inspection: false, checks: [], required_gates: [], max_attempts: 3, max_concurrent: 1, usd_per_ticket: 10, auto_merge: true, policy_changes: "pull_request", models: {}, packs: {}, security: { sast: "none", secrets: "none", deps: "none", fail_at: "high", allowed_licences: [] }, security_exceptions: [] }, security_options: { sast: ["none"], secrets: ["none"], deps: ["none"], fail_at: ["high"] }, security_accounts: {}, agent_defaults: {}, model_required: false, options: { harness: ["codex"], runner: ["local"], gates: [] }, agents: [], runners: [], inspector_proposal: null, inspector_default: false, inspector_runners: [], inspector_runners_source: "repository", inspector_independence: null, suggested_checks: [], suggested_from: null, base: "dev", can_commit: true, concurrency: { recommended_local: 2, max: 16 }, pack_options: [], packs_elsewhere: [], required_packs: [], repository_facts: [], merge_rules_words: null } as unknown as SettingsView;
    const rules = { branch: "dev", protected: false, required_reviews: 0, code_owner_reviews: false, required_checks: [], enforce_admins: false, codeowners: null };
    assert.match(renderToString(<SettingsForm view={{ ...view, merge_rules: rules }} onSaved={() => undefined} catalogs={{}} />), /dev does not require the terafactory\/certify check[\s\S]*Require terafactory\/certify on dev/);
    const html = renderToString(<SettingsForm view={{ ...view, merge_rules: { ...rules, protected: true, required_checks: ["terafactory/certify"] } }} onSaved={() => undefined} catalogs={{}} />);
    assert.match(html, /dev requires terafactory\/certify: a pull request merges only once it is certified/);
    assert.doesNotMatch(html, /does not require/);
    assert.doesNotMatch(renderToString(<SettingsForm view={{ ...view, merge_rules: { ...rules, protected: null } }} onSaved={() => undefined} catalogs={{}} />), /does not require/, "rules not read: nothing claimed");
  });
});
