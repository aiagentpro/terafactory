// the default branch's merge rules, read from the host's branch
// protection and the repository's CODEOWNERS, decide whether the factory
// merges certified work or a person does; rules the host could not give
// decide nothing and are said to be unknown.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describeRules, findCodeowners, forgetMergeRules, keptMergeRules, MERGE_RULES_KEEP_MS, mergeAdvice, mergeDecision, rulesFromProtection, rulesUnknown } from "../../cli/src/services/merge-rules.ts";

const PROTECTED = {
  required_status_checks: { strict: true, contexts: ["ci"], checks: [{ context: "ci", app_id: 15368 }, { context: "lint", app_id: 15368 }] },
  enforce_admins: { enabled: true },
  required_pull_request_reviews: { dismiss_stale_reviews: true, require_code_owner_reviews: true, required_approving_review_count: 2 },
};

describe("the default branch's merge rules (KT-400)", () => {
  it("reads reviews, code owners, required checks and administrators from a protection answer, and nothing from an unprotected branch", () => {
    assert.deepEqual(rulesFromProtection("main", PROTECTED, ".github/CODEOWNERS"), {
      branch: "main", protected: true, required_reviews: 2, code_owner_reviews: true, required_checks: ["ci", "lint"], enforce_admins: true, codeowners: ".github/CODEOWNERS",
    });
    assert.deepEqual(rulesFromProtection("main", { required_pull_request_reviews: {} }, null).required_reviews, 1, "a review rule with no count still wants one review");
    assert.deepEqual(rulesFromProtection("dev", null, null), { branch: "dev", protected: false, required_reviews: 0, code_owner_reviews: false, required_checks: [], enforce_admins: false, codeowners: null });
  });

  it("has a person merge when a review or owners are required, and the factory otherwise; unknown rules keep the factory merging and say so", () => {
    const reviewed = mergeDecision(rulesFromProtection("main", PROTECTED, null), ["ci"]);
    assert.equal(reviewed.auto_merge, false);
    assert.match(reviewed.why, /^main requires 2 approving reviews, a code owner's review, 2 required checks \(ci, lint\), administrators included: the factory's merge would be refused, so a person merges/);
    assert.deepEqual(reviewed.checks_not_gated, ["lint"], "a required check the factory does not wait for is named");
    const owners = mergeDecision(rulesFromProtection("main", null, "CODEOWNERS"), []);
    assert.equal(owners.auto_merge, false);
    assert.match(owners.why, /^main is not protected, and CODEOWNERS names reviewers: the factory's merge would be refused/);
    const open = mergeDecision(rulesFromProtection("main", { required_status_checks: { contexts: ["ci"] } }, null), ["ci"]);
    assert.equal(open.auto_merge, true);
    assert.match(open.why, /^main requires 1 required check \(ci\): a change is merged into main only when terafactory certifies it/);
    assert.deepEqual(open.checks_not_gated, []);
    const unknown = mergeDecision(rulesUnknown("main", null, "gh_api_failed: 401"), []);
    assert.equal(unknown.auto_merge, true, "nothing is guessed from a host that did not answer: ADR-084's default holds");
    assert.match(unknown.why, /^main's rules could not be read \(gh_api_failed: 401\)/);
  });

  it("tells a person beside the switch when it disagrees with the rules", () => {
    const rules = rulesFromProtection("main", PROTECTED, null);
    assert.match(mergeAdvice(rules, true), /The factory's merge would be refused: turn merging off so a person merges each certified change, or relax the rule\.$/);
    assert.match(mergeAdvice(rules, false), /: a person merges each certified change, and the certificate is on the pull request\.$/);
    assert.equal(mergeAdvice(rulesFromProtection("main", null, null), true), "main is not protected.");
    assert.equal(mergeAdvice(rulesUnknown("main", null, "no answer"), true), "main's rules could not be read (no answer); merging is as set here.");
    assert.equal(describeRules(rulesFromProtection("main", { enforce_admins: { enabled: false } }, null)), "main requires nothing beyond protection");
  });

  it("finds CODEOWNERS where GitHub reads it, in GitHub's order", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-codeowners-"));
    try {
      assert.equal(findCodeowners(root), null);
      writeFileSync(join(root, "CODEOWNERS"), "* @acme/core\n");
      assert.equal(findCodeowners(root), "CODEOWNERS");
      mkdirSync(join(root, ".github"));
      writeFileSync(join(root, ".github", "CODEOWNERS"), "* @acme/core\n");
      assert.equal(findCodeowners(root), ".github/CODEOWNERS");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a branch's rules a few minutes for Settings, then asks the host again, and forgets them on a rules change (KT-818)", async () => {
    let asked = 0;
    const read = async () => { asked += 1; return rulesFromProtection("main", PROTECTED, null); };
    const opts = { consumerRoot: "/kept-rules-test", branch: "main", gitHost: "github" };
    await keptMergeRules(opts, 1_000, read);
    await keptMergeRules(opts, 1_000 + MERGE_RULES_KEEP_MS - 1, read);
    assert.equal(asked, 1, "read once while kept");
    await keptMergeRules(opts, 1_000 + MERGE_RULES_KEEP_MS, read);
    assert.equal(asked, 2, "read again once the time is up");
    forgetMergeRules("/kept-rules-test");
    await keptMergeRules(opts, 1_000 + MERGE_RULES_KEEP_MS + 1, read);
    assert.equal(asked, 3, "read again after a change through terafactory");
  });
});
