// doctor says whether the default branch's rules let the factory
// merge. A rule wanting a person's review with merging on is a warning, so
// the person turns merging off or relaxes the rule; rules the host could not
// give are said, never guessed.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { mergeRulesChecks } from "../../cli/src/cli/doctor.ts";
import { rulesFromProtection, rulesUnknown } from "../../cli/src/services/merge-rules.ts";

describe("doctor compares the branch's merge rules with factory.auto_merge (KT-400)", () => {
  it("warns when a review is required and the factory would merge, passes when they agree, and says when the rules could not be read", () => {
    const reviewed = rulesFromProtection("main", { required_pull_request_reviews: { required_approving_review_count: 1 } }, null);
    const [warn] = mergeRulesChecks(reviewed, true);
    assert.deepEqual([warn!.name, warn!.ok, warn!.advisory], ["main's merge rules and factory.auto_merge agree", true, true]);
    assert.match(warn!.detail!, /^warning: main requires 1 approving review\. The factory's merge would be refused: turn merging off/);
    const [agree] = mergeRulesChecks(reviewed, false);
    assert.deepEqual([agree!.ok, agree!.advisory], [true, undefined]);
    assert.match(agree!.detail!, /a person merges each certified change/);
    const [open] = mergeRulesChecks(rulesFromProtection("main", null, null), true);
    assert.equal(open!.detail, "main is not protected.");
    const [unknown] = mergeRulesChecks(rulesUnknown("main", null, "gh_api_failed: 401"), true);
    assert.match(unknown!.detail!, /^not checked: main's rules could not be read \(gh_api_failed: 401\)/);
  });
});
