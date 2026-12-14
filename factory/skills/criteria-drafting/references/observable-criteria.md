A criterion says what done looks like from outside the code, so anyone can
check it without reading the change.

- **Observable.** "then GET /health answers 200 with `{"ok": true}`", not
  "then the health handler is refactored".
- **One thing per criterion.** "then X and Y" is two criteria, each proven
  on its own.
- **The ticket's meaning, unchanged.** Make a vague criterion precise
  ("fast" → "answers within 200 ms on the test data"); never narrow it to
  what is easy to prove.
- **Behaviour or code?** What a user or caller sees is behaviour. What the
  code must or must not contain — a removed call, a retired setting, a
  banned import, a deleted route — is a rule when an inspector proves
  criteria: removal tickets are mostly rules. What code *does* — what it
  asserts, calls or returns — is behaviour even when a text search could
  approximate it: "no test asserts the field" is behaviour, because a test
  that checks the field is gone still names it.
- **A new place, and what it may hold, are two criteria.** "platforms/
  modules hold URL signatures only" is true before platforms/ exists, so it
  proves nothing alone. Say that the new place exists with what it must hold
  ("platforms/ has one module per provider, each with its URL signatures",
  behaviour) and, separately, what it must not hold (a rule).
- **A removal names where the removed thing lives now.** "No code path can
  fetch a business website" is proven where the fetching code is today
  (`extractor/**`), and leaves out the tests that prove the removal, which
  must name what was removed.
- **A process step, not a criterion.** What a person does around the
  change — "approved per the release rule", "reviewed by security", "signed
  off by the founder", "demoed to the team" — says how the work is
  governed, not what done looks like. It is set aside as not a criterion,
  naming who takes it (the person who merges the pull request, when a
  person merges), never marked unprovable.
- **Not provable here?** A judgement of the product ("reads well") or
  something outside the repository ("the vendor confirms") is unprovable:
  say so, rather than invent a check.
- **Kept, not changed?** A criterion the code already meets and must keep
  meeting ("positive amounts are unchanged") is proven by the project's own
  checks, not by a new test: a new test of it would already pass before the
  change and prove nothing. Name the check that runs the existing tests.
