// A criterion that says something stays as it is ("output is unchanged", "still
// works as before") is proven by a test that already passes before the change:
// a characterization test, listed as a keep. The words are only a hint put to
// the inspector, never a verdict: whether a proof counts as a keep stays the
// inspector's declaration (`holdout/keeps.json`, or a rule's `keeps`), and a
// keep must still hold after the change.

// Phrases for no-regression, as tickets word them; deliberately narrow, so a change that merely mentions "as before" is not renamed a keep.
const KEEP_PHRASES: readonly RegExp[] = [
  /\b(stays?|remains?|is|are)\s+(the\s+same|unchanged|as\s+(it\s+was|before|is))\b/i,
  /\bunchanged\b/i,
  /\b(still|continues?\s+to)\s+(works?|passes|returns?|behaves?|holds?)\b/i,
  /\bas\s+before\b/i,
  /\bno\s+regressions?\b/i,
  /\b(does\s+not|doesn't|must\s+not|never)\s+(change|break|regress|affect)\b/i,
  /\bkeeps?\s+working\b/i,
];

/** Whether a criterion's own words read as one that something must keep holding, rather than a change to prove. */
export function readsAsKeep(c: { readonly given: string; readonly when: string; readonly then: string }): boolean {
  const text = `${c.given}. ${c.when}. ${c.then}`;
  return KEEP_PHRASES.some((p) => p.test(text));
}

/** What the inspector is told beside a criterion that reads as a keep. */
export const KEEP_HINT = "reads as a keep: write a characterization test of today's behaviour, which passes before the change, and list this id in holdout/keeps.json";
