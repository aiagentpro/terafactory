// What a git host's refusal to merge a certified pull request asks for
// (ADR-097): a person's review, or a branch rule. Neither is a git error to
// repair; the unit waits for a person, then resumes and merges.

// GitHub's own words for a merge a review must allow.
const REVIEW = /review required|approving review|changes requested|code owner review/i;
// Its words for a branch rule that holds the merge: a policy, a required check, a merge queue.
const RULE = /base branch policy prohibits|required status check|is expected|protected branch|merge queue|not mergeable/i;

/** What the host's refusal waits for, in words, or null when the words name neither a review nor a branch rule. */
export function mergeRefusal(detail: string): string | null {
  if (REVIEW.test(detail)) return "a person's approving review";
  if (RULE.test(detail)) return "the branch's rules (a required check or policy the host still holds it on)";
  return null;
}

/** The stop's detail: what the merge waits for on the pull request, and how to go on. */
export function mergeBlockedDetail(prNumber: number | undefined, waitsFor: string, said: string): string {
  return `${prNumber !== undefined ? `PR #${prNumber}` : "the pull request"} is certified and waits for ${waitsFor} on the git host before it merges: give it there, then press Resume to merge. The host said: ${said.replace(/\s+/g, " ").trim().slice(0, 300)}`;
}
