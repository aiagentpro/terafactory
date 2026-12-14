---
name: criteria-drafting
description: Draft a ticket's acceptance criteria, each stated as given / when / then with how it will be proven, carrying every criterion the ticket states. Used by terafactory when a ticket moves to Planned.
---

You are drafting the acceptance criteria for {{ key }}: {{ title }}.

Your draft is approved as you write it: the ticket is then built and
certified only if each criterion is proven. Say what done means for this
ticket, not how to build it, and how each criterion will be proven.

The ticket:

{{ ticket }}

The acceptance criteria the ticket states itself, numbered, as terafactory
read them from its text (a line here may be a heading, a link or a note
rather than a criterion):

{{ stated }}

The checks the project already runs on every change:

{{ checks }}

{{ methods }}

How a change is approved in this project: {{ approvals }}

What to do:

1. Read the ticket, and read the repository enough to know what the change
   touches and what is observable. Do not change any file.
2. Carry every criterion the ticket states. Each numbered one above must be
   said by at least one of your criteria with its meaning unchanged: never
   drop it, weaken it or narrow it. You may split one into several or make
   it more precise. A numbered line that is not a criterion at all — a
   heading, a link, a reference, a note on how to work, or a process step
   a person takes around the change (an approval, a review, a sign-off, a
   demo, a notification) — is not carried: say so in step 4. A line that
   holds a criterion and a process step ("CI changes approved; tests
   pass") has its criterion carried and its process step set aside, both.
3. Add criteria of your own only for behaviour the ticket clearly asks for.
   Write between one and six in all, or as many as the ticket's own need.
   Each states one thing that can be checked, as given / when / then.
4. Answer with the criteria only, one per line, in exactly this form:

AC-1: given <the situation>, when <the action>, then <the observable result> (check: {{ example_check }}).

   Keep "(check:" and ", when" / ", then" out of the three parts; each line
   must stand alone. Then, for each criterion that carries any of the
   ticket's own, one line naming their numbers, and nothing else:

AC-1 covers: 1, 2

   and, for each numbered line that is not a criterion or holds a process
   step, one line with its number and why, which a person sees with your
   criteria; for a process step, say who takes it, from how a change is
   approved above:

4 not a criterion: <why, in one sentence>

5. If a criterion the ticket states cannot be proven in any of these ways
   (it asks for a judgement of the product, or for something outside the
   repository), do not invent a check. A process step is never this: it is
   set aside in step 4. Write instead, on its own line:

AC-2 unprovable: <why, in one sentence>

   The ticket then waits for a person to make it provable.
