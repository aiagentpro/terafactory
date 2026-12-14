Each criterion says what done looks like from outside the code, as given /
when / then, and names the check that proves it. The plan is refused if a
criterion is proven by a person looking.

- **Observable.** "then the lead shows in the list with its next step",
  not "then the lead is saved in the database".
- **One thing per criterion.** "then X and Y" is two criteria.
- **The cases that go wrong.** For each story: input that is invalid or
  missing, an empty list or first use, and a user not allowed to do it,
  where the story has those cases.
- **Non-functional needs, only when real.** Say a limit the description
  asks for or the product plainly needs (personal data kept private, a
  page answering within two seconds on the test data, a public page usable
  with a keyboard) as a checkable criterion; never a general wish.
- **Never by searching the code for words.** "Nothing is preloaded", "no
  secrets in the code" or "no sample data" are proven by what a person sees
  (a fresh install shows an empty list), not by a rule that searches the
  source for words such as "sample", "seed" or "INSERT": such a search also
  finds the code the story needs, and fails it. A `holdout.rule` is for a
  file that must or must not exist, or a setting it must hold.
- **Which check.** `holdout.acceptance` for behaviour an independent
  inspector proves with a test the builder does not see;
  `holdout.rule` for what the code must or must not contain; a project
  check (`command.<name>`) only when the project already runs it. The
  walking skeleton's criteria include that its tests run in CI.
