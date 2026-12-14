# Concepts

| Word | What it is |
|---|---|
| **Floor** | The browser view of the factory: a board of tickets by station (Building, Testing, Certified), and a page per ticket. It only shows what the event log records |
| **Line** | The loop that polls the tracker, builds each ready ticket in its own workspace, and certifies it. Start and stop it from the floor |
| **Unit** | One ticket going through the line, with its own branch, workspace, budget and evidence |
| **Builder** | The coding agent session that changes the code. terafactory ships no agent: it runs yours (Claude Code, Codex, OpenCode) |
| **Inspector** | An independent agent session, on by default, that never sees the builder's reasoning. It writes holdout tests from the acceptance criteria; the builder never sees them |
| **Holdout test** | A test the inspector wrote and the builder could not read. A change that passes only its own tests is not certified. Holdout tests never stop a ticket before its pull request: one still failing leaves it ready for review, not certified |
| **Check / gate** | A named command (tests, lint, a scanner) or a CI job that must pass. Each ends `PASS`, `FAIL`, `INCONCLUSIVE` or `NOT_RUN`; policy decides what each means |
| **Certificate** | A signed statement, per change, of what was proven: criteria, tests, gates, who inspected, under which policy. `CERTIFIED` is never production approval |
| **Policy** | The project's settings: agent, checks, limits, merging. Kept on the platform, where no agent can reach it, and never read from the change under test |
| **HALT** | A typed stop with one named recovery. Nothing retries past it silently |
| **Andon lane** | The floor's column of stopped tickets, each with its reason and recovery |
| **Roles** | Admin runs access, connections and keys; Engineering Lead sets projects up and chooses policy; Delivery Lead, Product Owner and Engineer send and follow work; QA, Reviewer, Auditor, Executive and Stakeholder read at their own level. The server enforces each |
| **Organization / project** | A company and its repositories, where several are served. Each project has its own floor |
| **Narrative** | A short account of the codebase, drafted by your agent and approved by a person, kept with the project's settings; every builder and inspector is given it. Your own `AGENTS.md` is read too, never edited |
| **Lesson** | What a builder learned on a ticket, recorded by the learn step on every outcome on terafactory's records branch, which every later session reads |

How it fits together, in order: a ticket is sent to the factory (assigned to its account on Jira and Linear, labelled `terafactory` on GitHub); the builder changes the code in its own sandbox; the checks run; the inspector's holdout tests run; a pull request opens; the certifier decides from recorded evidence; the line merges a certified change, unless policy leaves merging to a person. The design is in `docs/design.md`.
