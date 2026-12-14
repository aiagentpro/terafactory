// Golden tests for `tera_git_branch_protection_get` and the reading of the
// rules through it: a stub `gh` on PATH answers as GitHub does, so
// no network and no credentials; a 404 "Branch not protected" is an answer,
// any other refusal leaves the rules unknown.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { readMergeRules } from "../../cli/src/services/merge-rules.ts";

const PROTECTION = JSON.stringify({ required_status_checks: { strict: false, contexts: [], checks: [{ context: "ci", app_id: 15368 }] }, enforce_admins: { enabled: false }, required_pull_request_reviews: { required_approving_review_count: 1, require_code_owner_reviews: false } });

describe("git=github adapter — branch protection (golden, KT-400)", () => {
  let root: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-git-protection-"));
    repo = join(root, "repo");
    const binDir = join(root, "bin");
    mkdirSync(repo);
    mkdirSync(binDir);
    // The stub answers by branch: main is protected, dev is not, and api refuses.
    writeFileSync(join(binDir, "gh"), `#!/usr/bin/env bash
case "$*" in
  *branches/main/protection*) printf '%s\\n' '${PROTECTION}' ;;
  *branches/dev/protection*) printf 'gh: Branch not protected (HTTP 404)\\n' >&2; exit 1 ;;
  *) printf 'gh: Bad credentials (HTTP 401)\\n' >&2; exit 1 ;;
esac
`);
    chmodSync(join(binDir, "gh"), 0o755);
    env = { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}`, GH_TOKEN: "stub", TERA_TRACE_ID: "00000000-0000-4000-8000-000000000041" };
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("returns the branch's protection as the host gives it, and the host's refusal otherwise", async () => {
    const ok = await callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_protection_get", args: ["main"], repoRoot: repo, env });
    assert.deepEqual(ok.parsed, { ok: true, operation: "branch_protection_get", branch: "main", protection: JSON.parse(PROTECTION) });
    const refused = await callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_protection_get", args: ["dev"], repoRoot: repo, env });
    assert.deepEqual([(refused.parsed as { ok: boolean }).ok, (refused.parsed as { reason: string }).reason], [false, "gh_api_failed"]);
    assert.match((refused.parsed as { detail: string }).detail, /Branch not protected/);
  });

  it("reads the rules: protected with its reviews and checks, not protected as an answer, and unknown with the reason when the host refuses", async () => {
    const main = await readMergeRules({ consumerRoot: repo, branch: "main", gitHost: "github", env });
    assert.deepEqual(main, { branch: "main", protected: true, required_reviews: 1, code_owner_reviews: false, required_checks: ["ci"], enforce_admins: false, codeowners: null });
    const dev = await readMergeRules({ consumerRoot: repo, branch: "dev", gitHost: "github", env });
    assert.deepEqual([dev.protected, dev.required_reviews], [false, 0]);
    const api = await readMergeRules({ consumerRoot: repo, branch: "api", gitHost: "github", env });
    assert.equal(api.protected, null, "a refusal is not an unprotected branch");
    assert.match(api.detail ?? "", /^gh_api_failed: .*Bad credentials/);
    const other = await readMergeRules({ consumerRoot: repo, branch: "main", gitHost: "none", env });
    assert.deepEqual([other.protected, other.detail], [null, "no git host asked: project.git_host is none"]);
  });
});
