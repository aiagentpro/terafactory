# The team journey: a two-week sprint on terafactory

The exit test of the team product: a team, each person in
their company role, runs a two-week sprint on two of its repositories from
the browser only. `tests/e2e/team-journey.test.ts` runs the same journey
in minutes with no account and a scripted agent. This sprint runs it with
people, real accounts and the company's own agents.

## Before day 1

- The team's organization created and its first project set up
  (`docs/quickstart.md`). The setup checklist shows every step done.
- Two repositories added, each with CI, each set up from its setup screen.
  Setup writes nothing to either repository; the policy it proposes is
  kept with the project's settings.
- Sign-in on (GitHub, Google Workspace, Microsoft Entra ID or Okta). Teams
  given roles, and provider groups or GitHub teams named as their sources,
  so every person has their role, at least one per role:

  | Role | Does in the sprint |
  |---|---|
  | Admin | Invites people, maps teams or groups, connects the tracker and agent credentials (J13) |
  | Engineering Lead | Sets policy (checks, agents, limits), takes recoveries that change it (J2) |
  | Delivery Lead | Runs the flow: watches stops, stops and restarts the line, resumes and corrects input (J12) |
  | Product Owner | Orders the backlog, approves criteria, sends tickets (J11) |
  | Engineer | Diagnoses halts from the transcript and evidence (J4) |
  | Reviewer | Reviews and merges certified pull requests on the git host (J3) |
  | QA | Follows each criterion to its check, evidence and certificate (J5) |
  | Executive | Reads throughput, cost per certified change and stops (J6) |
  | Auditor | Verifies the signed history (J7) |
  | Stakeholder | Asks for work and follows their requests (J1) |

- Notifications: each person has chosen Slack or email on their profile.
- A sprint backlog of 10 to 20 tickets per repository in the tracker, of
  the size the team normally ships.

## During the sprint

- Day 1: the Product Owner sends the first tickets; the Delivery Lead
  checks the line runs on both repositories.
- Daily: nobody opens a terminal or edits a file by hand. Every action
  happens on the floor or in the tracker and git host. Note any time
  someone had to: that is a defect.
- Every stop is recovered by the role the matrix names. A refusal someone
  thinks wrong is recorded, not worked around.
- The floor's alerts (line not working, connection failed, an agent's
  account spent) reach the right people, and nobody else.

## Evidence to keep

| Evidence | Where it comes from |
|---|---|
| Certified changes per repository, and cost per certified change | Executive view; Export for audit |
| Every stop, who recovered it and how long it took | Floor history; the event log |
| Certificates verified offline | The certificate verifier, reading the keyring from the repository's records branch, on a machine that never reached terafactory |
| The signed history verified | Auditor view |
| Refusals by role, and whether each was right | The audit log of sensitive reads and actions |
| Times a terminal or a hand edit was needed | The team's notes; each one a defect |

## Passing

The sprint passes when:
- every role did its journey from the browser;
- every certified change verifies offline;
- no person needed a capability their role does not name;
- no terminal or hand edit was needed.

Each failure is a defect with a story before the epic closes.
