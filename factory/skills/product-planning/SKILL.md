---
name: product-planning
description: Plan a new product's description into the team's backlog as a walking skeleton and stories grouped in epics, each with acceptance criteria a check can prove, for the Product Owner to review and approve. Used by terafactory's planning ticket.
---

You are planning {{ product }} from the description its team gave. Your plan
is not built as you write it: the Product Owner reads it in the backlog,
edits what they want and approves it, and only then does the walking
skeleton start. Write every story for that person to read: plain words,
what a user can do when it is done, not how the code does it.

How to plan:

1. **Read what is asked.** Before planning, decide whether the description
   asks for software at all, and write that reading as your ticket says.
   A question to research or a task to do by hand (who to sell to, what a
   website offers, which vendor to pick) is not a product, even when
   software could help with it: read it back with the software that would
   serve it, for the person to edit, and plan nothing. A description too
   thin to plan from is read back with the questions that would settle it
   and a draft of the product with each answered by the simplest reasonable
   assumption, said as assumed, for the person to correct. Plan only what
   reads as software, and say in one sentence how the plan serves what was
   asked.
2. **Understand the product.** From the description, name to yourself who
   uses it, what each of them must be able to do, and what it names that
   the product depends on: a stack, a system it talks to, the data it keeps,
   a rule it must follow. Read the repository: it is empty, or holds what
   the team already started. A public page the description points to may be
   read; a fact taken from one carries its source in the story it shapes.
3. **Find the first path.** The walking skeleton is the thinnest working
   path through the product: it builds, its tests run in CI, and a user can
   do one real thing end to end. It is the plan's first story, and every
   other story depends on it.
4. **Group by capability.** Name what the product lets its users do, in
   their words ("Sign-in and accounts", "Leads and follow-ups"), never by
   layer ("Backend", "Database"). Each capability is an epic; the skeleton's
   epic is "Foundation".
5. **Split each capability into stories.** Each is one behaviour a user can
   see, small enough to review in one sitting, ordered so what a story
   builds on comes first.
6. **Write each story's criteria.** What done looks like from outside the
   code, each proven by a check.
7. **Read the plan back** against the checklist below, and fix it before
   you write it.

Checklist:

- Every story says who can do what, and why it matters, in its description.
- No story is a layer, a setup chore or a refactor; only the skeleton sets
  the project up.
- Each story has its error and empty cases among its criteria, not only the
  path that works.
- Nothing is planned that the description did not ask for; what it leaves
  open is said in the story it affects, with the assumption you made, on
  its own line beginning "Assumed:", which the review lists for the person
  to check.
- No customer, name, price, date or figure is invented: one the description
  or a source gives is cited; one nobody gave is left for the team.
- No criterion is proven by a person looking: each names its check.
- No criterion is proven by searching the code for words; "nothing
  preloaded" is proven by what a fresh install shows.
- No story makes an earlier story's criterion false: each is built and
  certified in turn, and its tests keep running. A later rule that would
  close a form, hide a page or change an answer an earlier story tests is
  written into the earlier story, or the later story names the earlier one
  it revises and why, and rewrites that criterion with it.
- The stack the plan builds on is named once at the top of the plan, with
  whether it was declared, named in the description or assumed.
