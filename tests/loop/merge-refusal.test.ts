// ADR-097: a git host's refusal to merge a certified pull request, read in
// its own words: a review or a branch rule is a person's to give on the host
// (merge_blocked), anything else stays a git error.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { mergeBlockedDetail, mergeRefusal } from "../../cli/src/loop/merge-refusal.ts";

describe("what a merge refusal waits for (ADR-097)", () => {
  it("reads GitHub's words for a required review and for a branch rule", () => {
    assert.equal(mergeRefusal("GraphQL: Pull request Review required. At least 1 approving review is required by reviewers with write access. (mergePullRequest)"), "a person's approving review");
    assert.equal(mergeRefusal("X Pull request #5 is not mergeable: the base branch policy prohibits the merge."), "the branch's rules (a required check or policy the host still holds it on)");
    assert.equal(mergeRefusal('GraphQL: Required status check "build" is expected. (mergePullRequest)'), "the branch's rules (a required check or policy the host still holds it on)");
  });

  it("leaves anything else to be a git error", () => {
    assert.equal(mergeRefusal("HTTP 502: Bad Gateway"), null);
    assert.equal(mergeRefusal("could not resolve to a PullRequest"), null);
  });

  it("names the pull request, what it waits for and the host's words, on one line", () => {
    assert.equal(mergeBlockedDetail(7, "a person's approving review", "Review\nrequired"), "PR #7 is certified and waits for a person's approving review on the git host before it merges: give it there, then press Resume to merge. The host said: Review required");
  });
});
