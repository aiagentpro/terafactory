# Changelog

All notable changes to terafactory are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Merged to main (2026-10-21, pull request #10)

Everything below from 2026-10-12 to 2026-10-17, as one promotion of `dev`.

- **Agents at full strength in a sandbox (ADR-092, ADR-093).** Each ticket
  runs in its own gVisor sandbox behind an egress proxy; the builder and the
  inspector run their own autonomous mode there, and the per-call permission
  tiers apply only with no sandbox. The agent asks a person only when it has
  no way to proceed, and the answer restarts the ticket.
- **Faster execution.** The board reads evidence already parsed instead of
  re-reading every record per request (pages took 8–10 s), git host reads
  are retried, and a retry names the failed steps, tests and lint errors.
- **Hidden tests never stop a ticket before its pull request (ADR-097).**
  Rounds count against a ticket only when the change was at fault; a hidden
  test that cannot run goes back to the inspector; a deadlock reveals the
  test to the builder and marks it so on the certificate.
- **Stations are Building, Testing and Certified (ADR-098)**, and the
  inspector runs by default at full strength.
- **Tickets are built whole first (ADR-095)** and split only after an
  attempt did not fit; tickets that change the same code wait for each
  other (ADR-094), and a run's time budget counts working time.
- **Any ticket can be certified (ADR-097):** proof readiness, builder
  parity, and Java, Kotlin and .NET hidden tests.
- **Completely hosted (ADR-096).** Nothing runs on the customer's side; the
  package is an internal build unit for the server and runner images.
- **EU AI Act pack 0.2.0 (ADR-099):** switched on from the Compliance page
  through a setup terafactory fills in from the repository, with a proposed
  answer for every part only the provider can state.
- **GitHub issues are sent by the `terafactory` label (ADR-100)**, not by
  an assignee; issues already taken by assignment keep their place, and a
  merged ticket closes its issue.

### Fixed (2026-10-10, onboarding a brownfield repository, sample-app smoke)

- **`terafactory install` writes the repository's own default branch.** It wrote
  `default_base: main` for a repository whose default is `dev`, and the first
  bootstrap then failed on a reference that did not exist. It now takes origin's
  HEAD, else the first conventional name present, else `main`.
- **`bootstrap apply` works on a fresh install's config.** `install` writes
  `commands: {}   # ...`; the config editor did not see an empty map behind its
  trailing comment and refused ("project.commands is not a map"), so the
  headline fix for "the project has no checks" failed on the first try.

### Fixed (2026-10-10, the hosted line, ACQA-16)

- **A save of settings no longer turns the hosted line "stopped".** Saving
  settings or a connection rebuilt the floor's context and controls without the
  platform's worker fleet, so the line read "stopped" with a Start button whose
  click launched a loop inside the platform's own container (which crashed at
  once, leaving nothing visible). A floor whose line is the fleet now keeps the
  fleet as its line, and holds no control that starts a loop, across a reload
  (`keepFleet`, `cli/src/cli/floor.ts`).
- **A unit that ended with nothing to check no longer holds the slot for the
  inspector.** A ticket the builder said it could not build, a unit a person
  stopped, one with no change, or a refused plan ended its inspector's session
  at once (`inspection.unit_ended`) instead of the pass waiting minutes for it.
  A unit halted for any other reason keeps its inspection for the recovery.

### Added (2026-10-10, attempts and the inspector's fairness, ADR-087)

- **The same failure repeated stops the unit.** `factory.repeat_failure_limit`
  (default 3, 0 is off): the same failed checks with the same words on that
  many attempts in a row halt the unit `no_progress` for a person, with the
  failure in the halt, instead of spending the rest of `max_attempts` (ACQA-101
  spent eight sessions on one failure; a project at the default budget of 3 is
  unaffected).
- **Each rejection says whose miss it was.** `attempt.feedback` carries
  `cause`: `change`, `inspector`, `agent` or `pr_checks`.
- **A test double a proof defines is the proof's fault.** `TypeError: 'X' object
  does not support the (asynchronous) context manager protocol` where `class X`
  is in the inspector's own proof is `proof_broken`, not a red for the change
  (ACQA-101).
- **The benchmark measures the inspector, not only the builder.** Each proof the
  inspector writes is run against the ticket's reference solution; the report
  adds proofs written, proofs a correct solution fails, tickets rejected with
  one, sessions per certified change, first-session certifications and
  rejections by cause (`cli/src/loop/proof-validity.ts`). The bench's
  terafactory arm now approves the criteria an inspector drafted, as a person
  does, so a ticket with none is no longer reported not certified for want of
  an approver.

### Fixed (2026-10-10)

- **A signature certifies the revision on the checks it already passed, and the
  Floor says so (ACQA-12).** A unit held `not_certified` for a sign-off went
  back to building on the signature and ran every check again, hidden proofs
  included (about 100 s), though the code had not changed. A unit resumed on a
  signature now passes its first re-check on the evidence of the same commit and
  tree when every check it runs passed there, under the same policy and
  environment, and is still fresh; anything else runs the checks. A second
  signature by the same person on the same revision records nothing and says it
  was already signed. The unit page no longer shows "Not certified yet" or the
  Sign button for a unit that is being checked again.

### Added (2026-10-10)

- **Setup proves a project by running it: `terafactory bootstrap` (BOOT.1..BOOT.5, ADR-086).**
  Setup reads files; it never ran the project, so an install that could not
  work was found on the first ticket and a stack with no detector was "no
  manifest found". The bootstrap seeds a recipe from the repository
  (workspaces up to five folders down, C/C++, Swift, Dart, Elixir, Scala and
  more, the commands its own CI runs for tests, the versions it states),
  runs install, build and tests in the sandbox on the default branch, and
  judges the result from the project's own exit codes: `green`,
  `green_with_baseline` for a red base, `needs_input`, or `unconverged`.
  When it does not converge, the project's agent proposes typed patches to
  the recipe (never to the project), proven by the next run. The proven
  recipe is written under `runner.environment` on the policy branch and the
  sandbox's toolchain reads it. Holdout runners for any stack are proposed
  and kept only when a canary passes through them.
- **What it could not fix is a finding with a fix.** Each is applied (the
  proven commands become the project's checks), raised as a story in the
  tracker or kanban Backlog, or dismissed; `bootstrap.recommendations.mode`
  `auto_raise` raises them for you, once each, up to a cap. The floor's
  Settings has an Environment section; `terafactory bootstrap findings`
  lists them.
- **Run in a container, it repairs what a clean sandbox lacks without an agent.**
  A program a project's tests call that the image lacks (`jq`, `python3-pip`),
  or a Python package its output names, is added to the recipe and proven by
  the next run; a host the sandbox refused is a finding with a fix to apply.
  The egress proxy no longer proxies loopback, which had made tests that start
  a local server and curl it fail in the checks container only. sample-app:
  6,050 tests, 0 failing in the sandbox after two automatic repairs.
- **A conformance corpus** of pinned public repositories per language
  (`tests/integration/bootstrap-corpus.json`, `scripts/bootstrap-corpus.ts`)
  reports the share proven unattended.

### Fixed (2026-10-08)

- **A line takes in only its own project's tickets.** When two
  projects share a Jira site and terafactory's account, a line asked for
  every ticket assigned to that account, so a QA project took in another
  project's tickets and stopped on each. Jira and Linear now ask for the
  project's own key, and the loop drops any other. Units already taken in
  from another project end at the next pass, without changing that
  project's tickets.

### Changed (2026-10-04)

- **A person who signs need not be an operator.** A unit held
  for a sign-off is visible to a person whose `signs_for` holds a role it
  waits for, whatever their floor role, and they can sign it. They see
  that unit alone, with its report; the rest of its run, its transcript
  and its evidence stay under their role's rules. The sidebar lists the
  units waiting for their signature.
- **A pack's sign-offs are asked for only on the changes they are about
  (ADR-075).** A pack control may apply only when a change
  touches the paths one of the pack's settings names. The EU AI Act
  pack's risk acceptance and conformity sign-offs now apply only to
  changes to the model or its data (`risk_management.covers`). Any other
  change certifies on the automatic checks, its certificate sealing the
  two controls as not applicable. When the changed files cannot be
  computed, the controls apply.
- **A signer keeps reading what they signed.** After a person
  who is not an operator signs a control, the unit stays visible to them
  at the report's level, through certification and merge, and the
  sidebar lists it under "You signed". It comes from their intact signed
  record on disk; an edited one grants nothing.
- **The Agents view leads with certified work.** One row per
  agent with its models beneath. Each cell shows certified of built, then
  cost and median time per certified change. The first-attempt rate is
  secondary, and shown only once an agent has `routing.min_samples`
  tickets of that kind. An attempt the inspector's revised proofs caused
  no longer counts against the builder. Inspections show the units each
  inspector caught before merge.

### Changed (2026-10-03)

- **People & Teams is now Access & roles.** The page decides who may sign
  in to the floor and in which roles, which the old name blurred with the
  Team view. Its address stays `/people`. In the sidebar's Manage section,
  Team now follows Connections, Settings and Access & roles.

### Added (2026-09-25 to 2026-09-29)

- **An EU AI Act worked example.** `examples/ai-system` is a
  small credit-decision system with the pack pinned: decisions logged and
  open to a person's override, its data, evaluation and Annex IV
  documentation, and a ticket that changes the model. Its README walks
  through the hold for sign-offs and the certificate that follows.
- **Regulatory packs: EU AI Act, AI change management, EU CRA.** Three packs ship with terafactory
  (`source: terafactory:<id>`). The EU AI Act pack checks, per change, that
  the risk file, datasheet and Annex IV documentation are updated when what
  they cover changes, that logging and oversight tests pass and evaluations
  meet their thresholds, and needs the risk owner's and compliance
  officer's sign-offs. The change management pack traces every commit to
  its ticket for SOC 2 / ISO/IEC 42001 and needs a change approver. The CRA
  pack binds an SBOM, needs a disclosure policy and the project's scanners.
  `docs/compliance/` maps each control to its evidence and to what stays
  yours. Evidence for an assessment, never a claim of compliance.
- **Packs and regulatory controls.** A policy can pin a pack;
  its oracles run as gates that must state a typed verdict, and the checks
  its controls name become required. Every certificate now records, per
  control, whether its evidence proves it (proven, not proven, not
  assessed), including named-person sign-offs bound to the revision; a
  control not proven is never certified, and `certify verify` recomputes
  the coverage. A pack's retention is a minimum a policy cannot lower.
  A person who holds the role a control names (People & Teams `signs_for`)
  signs it from the unit's page, and a unit held only for sign-offs then
  resumes and is certified with no agent asked. The auditor view and the
  export list each control with what proved it, or its gap. This is
  evidence for an audit, never a claim of compliance.
- **Cost for every agent.** Policy may declare a rate card,
  `factory.rate_card`, with a price per million input and output tokens
  per agent and model. An attempt whose agent reports tokens and no
  dollars, as Codex does, is priced from it and marked
  `usd_source: rate_card`; reported dollars always win, and with no card
  the cost stays not reported. Telemetry, the Agents view, the unit
  report and budgets use priced cost, and say it is priced.
- **A team view for managers.** The floor's new Team page shows,
  per requester and per team from People & Teams, the tickets built,
  first-pass rate, cost per certified change and stops by whose fault.
  Test-integrity findings that recur across tickets are listed with those
  tickets. Only the manager and operator roles may read it; every other
  role is refused by the server.
- **Settings proposes an inspector from another vendor.** When
  two agents are ready, Settings offers the one from a different model
  vendor than the builder as the inspector, with one click, and says what
  certificates will record: a different vendor, or only a different
  session. Requiring an independent inspection is a switch beside it;
  nothing is turned on without the person's choice.
- **One index of certificates across repositories.**
  `terafactory index --repo <dir> ...` (or `--repos <file.yaml>`) lists
  every certificate in each repository with its ticket, commit, agent and
  verdict, searchable by any of them. `--verify` checks each one as
  `certify verify` does and each audit chain as `audit verify` does; a
  tampered certificate is refused and the others still verify.
  `--export` writes one file that `terafactory index verify` checks
  offline, with no repository at hand; nothing leaves the repositories
  otherwise.
- **Where a ticket's time goes, and fewer repeated installs.**
  The unit's Timeline now shows its time per stage: the agent's sessions,
  the inspector, each check and its runs, the wait for the inspector and
  the dependency setup. The inspector's tests reuse their dependency
  install across a unit's attempts while the lockfiles are unchanged,
  instead of installing again in a fresh copy every attempt.
- **Tests removed with the code they test are not called weakened
.** Removing a package as the ticket asks also removes its
  tests; `test.integrity` flagged them as deleted. They are now named
  `removed_with_code` and fail nothing; a test deleted while its code stays
  still fails.
- **Drafting accounts for every line instead of halting on ones that are
  not criteria.** The lines terafactory reads as a ticket's own
  criteria are a safety net over the AI drafter, and a misread one (a
  heading, a link, a note) used to halt drafting. The drafter, and the
  inspector, now set such a line aside with why; it is recorded with the
  approval and shown on the ticket, and only a line neither carried nor set
  aside is asked about again.
- **A Jira ticket's own criteria end at its next heading (AW-14).** Jira
  headings and bullet lists were flattened to plain lines, so a
  "References" heading and the note under it were read as two more
  acceptance criteria, and drafting stopped asking how to prove
  "References". The Jira adapter now keeps headings (`### References`) and
  list items (`- …`) as markdown.
- **The report shows each inspector criterion by its own result
.** One failing rule failed the whole holdout check, and every
  criterion it carried read "Failed" on the unit page, even those the
  change met.
- **A corrected ticket is inspected again.** A unit recovered
  with `correct_input` kept the inspector's tests for the old ticket. The
  kept inspection is now reused only while the ticket, its criteria and the
  inspector's standard work and agent are unchanged.
- **Inspector rules prove what the ticket says, not more.**
  The inspector's skill now says a rule may forbid only what its criterion
  forbids: "no test asserts the field" is a test, not a ban on every
  mention, since a test that checks the field is gone still names it.
- **Rules can say that something stays as it is.** A rule with
  `"keeps": true` guards what the change must keep: it must hold before
  and after, and the certificate and report show it as kept, not as proof
  of the change. Before, a rule like "the install package remains" was
  always inconclusive, because it already held before the change.
- **Inspector rules that contradict each other are caught before
  building.** On the testbed, one rule forbade a name anywhere in
  `docs/` while another required the PRD to mention it as withdrawn; no
  change could satisfy both, and the unit spent three attempts before
  halting. The inspector is now shown such a pair and asked to narrow one;
  if it does not, the inspection fails `inspection.rules_conflict` and the
  unit is certified on its other evidence.
- **No inspector test is silently skipped.** A Python
  holdout test named `AW-15-AC4_test.py`, as pytest expects, was not
  matched to its criterion and never ran. A holdout file may now follow
  its criterion id with `.` or `_`, and a criterion the inspector left
  without a file is named and asked for once more, then the inspection
  fails `inspection.tests_missing`.
- **Holdout tests get the project's dependencies.** The
  inspector's tests run in a fresh copy of the commit, which had no
  `node_modules` or virtualenv, so they could not run in most real
  projects. The inspector's `setup_command` (default: the project's
  `install` check) now runs once in each copy first; a failed setup makes
  the tests inconclusive, not failed.
- **The inspector carries the ticket's own criteria and examples
.** An inspector that drafts criteria must say which of the
  ticket's own each one covers, and must use every worked example the
  ticket gives (`formatMoney(-500) is "-$5.00"`) verbatim in its tests; a
  gap is named and asked for once more, then the inspection fails. Its
  skill also asks for tests at the exact boundary of a rule.
- **An inspector session has a budget.** An inspector that goes
  round in circles (one ran 370 shell commands on a small ticket) is
  stopped after `max_tool_calls` (default 200) or `time_limit_minutes`
  (default 20); its inspection fails typed and the unit is certified on its
  other evidence instead of waiting.
- **A precision benchmark against the agent alone.**
  `scripts/bench-precision.ts` gives the same agent the same 20 tickets of
  a fixed corpus (`bench/precision/`) alone and through terafactory, and
  grades every result with a hidden judge neither sees. It reports, per
  agent and arm, how many changes declared done were right (precision),
  how many were wrong, what broke the suite or left the ticket's scope,
  and the cost. Published in `docs/benchmarks/precision.md`.
- **Station standard work ships as skills (ADR-073).** The
  inspector, criteria drafter and checks drafter run from skills in the
  Agent Skills format under `factory/skills/` (`acceptance-tests`,
  `criteria-drafting`, `checks-drafting`), with references for writing
  holdout tests per ecosystem, writing rules and stating observable
  criteria. terafactory inlines each skill into the station's prompt,
  naming it and its digest. A project uses its own with the station's
  `skill` (replacing `instructions`) or `factory.criteria_skill` /
  `factory.checks_skill`.
- **Telemetry stops counting platform halts against the agent.**
  A unit stopped by the agent's account limit, a red base, the
  environment, the tracker, the ticket or a person no longer lowers the
  agent's pass rate, so routing learns only from work the agent could
  have finished. Such units are shown in their own column.
- **Doctor flags AGENTS.md rules that contradict the loop.**
  AGENTS.md is sent whole to the builder on every attempt, so a rule from
  another pipeline ("one PR per epic", "commit and push when done", a
  pipeline's own roles and phases) gave it two sets of instructions.
  Doctor names each such line and why, and reports a file large enough to
  crowd the ticket out of the prompt, with its largest sections. It never
  edits the file.
- **Doctor says how criteria will be proven.** It names who
  proves criteria (an inspector, or the builder's own tests), flags a
  required check that writes no per-test report or whose last run did not
  write the declared one, and fails independent proof with no inspector.
  A criterion that names a test in a check without a report, or a holdout
  proof with no inspector, is refused where it is written, by the drafter
  or on the floor.
- **The builder's standard work names its scope, forbids weakening tests
  and gives it a way to refuse a ticket (ADR-072).** The
  standard work says done is the factory's certification, explains how
  each criterion is proven, forbids deleting or skipping tests, and keeps
  the agent to the ticket's planned files. A new `test.integrity` check
  records any test file deleted, test case removed or skip added; it
  sends the attempt back when the project requires it. A builder that
  finds the ticket cannot be built as written writes `cannot-build.yaml`,
  and the unit stops `ticket_not_buildable` for a person to correct it.
- **The inspector's proof must fail before the change (
  ADR-071).** Each holdout test and rule also runs once on the base the
  unit started from; a criterion is proven only if its proof fails there
  and passes on the change, and one that already passed is inconclusive
  rather than proven. `certify.criteria_proof: independent` stops a test
  the builder named from proving a must criterion on its own.
- **Each criterion names how it is proven, never a test (
  ADR-070).** Drafted criteria name a proof method instead of a test that
  does not exist yet: `holdout.acceptance` (the inspector writes a test),
  `holdout.rule` (the inspector writes a rule: a pattern that must be
  absent from, or present in, the code, which terafactory checks itself)
  or one of the project's checks. A draft naming a test is asked for
  again; a criterion that cannot be proven keeps the ticket at Planned
  with why. A bare check now proves its criterion by its outcome. A
  project with no inspector keeps drafting criteria proven by the tests
  the builder names, since nobody would run a holdout proof there.
- **OpenCode drafts criteria.** A ticket moved to Planned with OpenCode as
  the agent came back "answered without a criterion in the expected form":
  OpenCode's file searches asked permission in a read-only session, were
  refused, and OpenCode ended its turn with no answer. Searches inside the
  worktree are now allowed, at low autonomy everything else is denied in
  OpenCode's own config rather than asked, criteria written in markdown
  (bold ids, a check clause on its own line) are read, and an empty answer
  says so.
- **A resumed ticket says it waits to start.** Resumed on a
  stopped line, a ticket's card says the line is stopped and to press
  Start, instead of showing Building with its last attempt's activity.
- **Kimi Code is found where its installer put it.** A floor
  started without the shell profile saw Kimi as not installed; readiness
  and the unit's start command now look in `~/.kimi-code/bin` (or
  `KIMI_INSTALL_DIR`) when it is not on PATH. A plan that does not include
  the agent halts as an account limit, not as "not signed in".
- **An agent that dies mid-write no longer crashes the line.** Writing to
  an agent that had stopped reading its input raised an uncaught EPIPE;
  it now fails that unit's waiting request.
- **Re-reads are audited once.** The same person re-reading the
  same unit's transcript within five minutes is one recorded read, not one
  per page refresh.

- **OpenCode and Kimi Code as agents.** Both run over
  their own ACP entry points (`opencode acp`, `kimi acp`) with no
  WORKFLOW.md command, and Settings offers them with their own models.
  Every OpenCode session is forced to ask terafactory before each tool,
  whatever the repository's `opencode.json` says. OpenCode completes the
  conformance reference unit, as Codex and Claude Code do. Kimi Code not
  signed in halts `agent_limit` naming `kimi login`. The conformance suite
  now certifies the reference unit on its own tests and judges the unit's
  branch.

- **People & Teams has its own page.** Who may sign in to the
  floor, and in which roles, moved out of Settings to `/people`, linked
  in the sidebar directly below Settings and shown only to those who may
  change policy. Each save is still a policy change naming who made it.

- **The factory chooses each agent's model and reasoning effort.**
  `factory.models` (and a station's own `model` / `reasoning_effort`) is
  policy, set in Settings: Codex and Claude Code run on it instead of the
  machine's personal agent settings. An agent that refuses it halts
  `harness_policy_unsupported` rather than running on another model; the
  provenance record names what was asked and what ran, and a mismatch is
  never CERTIFIED (`model_not_as_asked`). With nothing set, the agent's
  own default applies and Settings names the model it last ran on.
  Settings offers dropdowns of what each installed agent lists (Codex's
  `model/list`, Claude Code's own model and effort options), so new models
  appear when the agent updates; the first choice is the agent's default,
  named, and each model shows only the efforts it supports.
  `harness: auto` can choose between models as between agents:
  `routing.candidates: [claude-code@opus, claude-code@sonnet]` routes on
  each pair's own record, kept apart in telemetry and the Agents view.

- **Certified on your own CI (ADR-066 D7).** On GitHub with a
  pull request CI, setup makes your CI's jobs the required checks, so
  nothing needs installing or running on this machine. Setup's pull
  request adds one reviewed step that uploads the unit tests' report, and
  certification reads it from the CI run (`tera_git_run_artifact`), so
  each criterion is still proven by the test it names.

- **With no CI, the agent drafts the checks (ADR-066).** Settings
  has **Ask the agent to draft the checks**: the project's agent reads the
  repository read-only on a throwaway worktree and proposes checks in the
  config's own shape, validated as the config is; the person corrects them
  and saves, and the commit names the agent that drafted them and the
  person who approved them.

- **Testing it yourself.** `docs/factory-test.md` walks through the factory
  end to end from the browser. `terafactory` in an empty folder offers
  **Start with the example project**: the reference project,
  which now ships in the package, committed with the chosen agent and
  signing on. The signed record re-checks its evidence on disk and has a
  **See what tampering does** button that runs the real checks on copies
  changed in memory. `npm run try` and `npm run try:proof` are the
  scripted version.
- **Your own repository without hand edits.** Settings sets the commands the
  checks run, suggested from `package.json`, and whether certified
  work is merged; Add work takes acceptance criteria, and a held
  ticket says why on its card and page.
- **From a fresh clone to a pull request in the browser.** Setup decides the
  agent, GitHub, the checks the repository's CI runs (with a per-test
  report), signing and merging; Jira connects from its login only
; dropping a ticket starts the line; a prose ticket's
  acceptance criteria are drafted by the agent and approved by a person
  before anything is built.
- **Policy changes reach the trusted branch by pull request.** terafactory never commits on your default branch: Setup,
  Connections, signing and Settings saves are committed on a
  `tera/policy-<time>` branch, which stays checked out, and offered as a pull
  request (later saves join it while it is open); the floor says when
  certification still uses older rules. Without a remote the branch is merged
  at once. Once the pull request is merged, the checkout returns to the
  default branch, catches up by itself when that is safe, and deletes the
  policy branch.
- **The loop (Epic 2).** `terafactory run`: tracker intake, workspace per
  ticket, Codex app-server and ACP (Claude Code) clients with permission
  tiers, retries with feedback, loop-owned commits, PRs through the git
  adapter, dependency scheduler, merge queue, stop and typed recovery, ticket
  splitting, continuous mode.
- **Proof (Epic 3).** Evidence store, fail-closed certifier, signed
  certificates, in-toto statement, hash-chained audit, redaction, lessons.
- **The floor (Epic 4).** Board, unit pages, Git view, History, a view
  per role, search, export, Connections, signing setup, drag-and-drop intake.
- **Standard work and inspection.** `init` writes `WORKFLOW.md`;
  each criterion proven by its named test; scanners as gates.
- **The moat (Epic 5).** Provenance per attempt; live agent activity;
  builder and inspector stations with holdout tests and "independently
  inspected by <agent>" certificates; the `review` adapter; context
  providers; outcome telemetry, `harness: auto` and the Agents view; local,
  Docker, GitHub Actions and Kubernetes runners (Fargate built); opt-in
  telemetry sharing; the data inventory; the routing-lift benchmark.

### Changed

- **A clearer floor (FR-FLOOR-01, W6).** The ticket key is now the link to
  the ticket in its tracker everywhere a unit is shown, instead of a
  separate "Jira" chip. The sidebar lists the views with icons, opens the
  floor from the brand and from a project card that shows the line's state,
  groups Team, Connections, Settings and People & Teams under Manage, names
  agents as their makers do ("Claude Code"), and says what the line runs
  ("Standard work", "Tickets from Jira") instead of a bare digest. The
  header's metrics are cards; "People needed" reads "Needed a person: 1 of
  2". Backlog counts the tickets it shows, and a ticket's summary skips
  markdown headings. The policy gate shows its day's tally, opens the
  policy, and keeps its version in the tooltip. Certified cards show
  "PR #18 merged" beside the pull request, empty columns say so, the DAG
  tab is Dependencies, and the unit page is headed by the ticket's title.
  The empty `terafactory/certify` panel is gone until W10 records pull
  requests from outside the loop.

### Fixed

- **A ticket given back can be sent again from the floor.** The
  Backlog left out every ticket that had ever had a unit, so a given-back
  ticket never showed again and Send to factory refused it. It is listed
  again once it is back in a backlog state.

- **An inspector rule against secrets no longer forbids its own test data
.** For "no real secret is committed" the inspector could ban a
  bare prefix such as `sq0csp-` everywhere, including in the sample values
  its own tests use, so the inspection failed. Its standard work now has
  such a rule match a real value's shape and exclude tests, fixtures,
  `holdout/` and `.env.example`, and the conflict turn names that fix.

- **A ticket starts as soon as a slot is free.** The line took
  new tickets only when every unit of the pass before had finished, so a
  ticket sent while one long unit ran waited for it, even with free slots.
  The line now polls on its interval while units run, and a ready ticket
  starts the moment a slot frees, within `factory.max_concurrent` and the
  limits across the whole line.

- **An approval in a ticket no longer stops it from starting.**
  Drafting treated "approved per the release rule" as a criterion no check
  could prove, so a ticket that also said "lint and tests pass" waited for
  a person. An approval, review, sign-off or demo is now set aside as a
  process step, naming who takes it (the person who merges, when a person
  merges), and the rest of the line is carried as a criterion.

- **A holdout test that never ran is not a failure.** A run of
  the inspector's test that collected no test (pytest's "no tests ran",
  vitest's "No test files found" and the like) is now INCONCLUSIVE
  `no_tests_ran` on the change and on the base, instead of a FAIL the
  builder was asked to fix and a "red" the base seemed to prove. The
  inspector may run each kind of holdout file with its own command
  (`factory.stations.inspector.test_commands`, by path glob, before
  `test_command`), for a repository with more than one test runner, and
  its prompt names the command each file is run with.

- **A rebased unit with an inspector no longer fails certification.** The
  merge queue reran only the project's checks on a rebased commit, so a
  unit whose holdout evidence went stale when its base moved came back
  FAILED. The holdout gates and the new `test.integrity` gate are now
  rerun on the rebased commit too.

- **A ticket waits for your CI, and your CI's red base is not the agent's
.** Found on the first real ticket: a PR with no checks
  registered yet (the seconds after it opens) counted as passed, so the
  unit went to certification without waiting for the CI or giving the
  agent another attempt; a failing CI check was not compared with the
  default branch's own result; and the tracker poll wrote two events for
  a running ticket every 30 seconds (a requester that is also a `.env`
  value compared unredacted against its redacted record). The loop now
  waits for every required CI check; a CI failure the base shows too
  (from its own run, or the merged pull request's with the same code)
  halts `baseline_failing` or is named as not the agent's; a re-poll
  records nothing unless something changed.
- **A red default branch is named, and not the agent's to fix (
  ADR-066 D8).** A check that already fails on the base made every ticket
  fail, and the agent spent its attempts on errors it did not make. A
  failing local check is now compared with the same check on the base:
  only what the change broke goes to the agent (by test, with per-test
  reports), and a unit whose only failures are the base's halts
  `baseline_failing`. The header names a required check that fails on the
  setup's own pull request, which changes no project code.
- **GitHub works as your own sign-in (ADR-066 D6).** A token
  saved on Connections took the place of a working `gh` sign-in, and one
  GitHub refused broke every GitHub call with gh's raw error. Connections
  now says who terafactory works as and asks for no token when your
  sign-in works; a typed token is checked with GitHub before it is saved;
  a refused saved token is named as the cause with **Remove the saved
  token**, which takes effect at once. Setup names a CI that merges its
  own pull requests.
- **A database that is down stops the ticket for repair, not the agent
.** A check can declare the services it needs (a database, a
  cache; `needs` with a host and port, editable in Settings). They are
  probed where the check runs, before and after it: one that does not
  answer makes the check `INCONCLUSIVE` and halts the unit
  `environment_unavailable` with **Repair environment**, instead of the
  agent spending attempts changing code for a service that is not
  running. `terafactory doctor` probes them too, so a repair is refused
  while one is still down, and a repaired unit's last commit is checked
  again before any new attempt.
- **Setup checks every job your CI runs, in any language (
  ADR-066).** Detection matched CI steps against a list of known tools, so
  a stack not on the list got no checks and a Python backend beside a Node
  dashboard was certified on the dashboard alone. Each CI job that runs on
  a pull request into the default branch is now one check, running the
  job's steps as the job does, with its environment and its services as
  what the check needs. Jobs this machine cannot run are listed with the
  reason; steps that install the CI machine's own tools are left to this
  machine; change-detection steps and conditions are resolved for a change
  under test; the unit test step writes a report for vitest, jest,
  `node --test` or pytest.
- **A criterion's named test is really checked.** With no test
  report read, a criterion naming a test was certified on the whole suite
  passing; it is now NOT_CERTIFIED (`criterion_no_test_report`), and
  Settings sets the report, with the flags for `node --test` offered.

### Changed

- **Checks are named (ADR-066).** `project.commands` holds the
  project's own checks by name, each a command or `{ run, report }`, and
  each is its own gate `command.<name>` with its own per-test report, so a
  backend and a dashboard check fail and are proven apart. The five fixed
  kinds and the shared `test_output_format` / `test_output_path` are gone;
  a config that still has them is migrated when it is read. Settings adds,
  renames and removes checks and offers the ones the repository shows; a
  new criterion names the check that reports each test.
- A unit's worktree is removed when its pass ends; `runner.retain_halted`
  keeps a halted one.


### Removed

- **The reset (2026-09-25, ADR-052..055).** Deleted the phase pipeline and
  its playbooks (`factory/workflows/`, `factory/agents/`), the step-walker
  protocol (`step`, `verify-step`, `next-step`), the workflow runner, chain
  and deterministic dispatcher, the headless LLM driver and providers, the
  gate engine and verification manifest, thirteen gate-result schemas, the
  `plan`/`build`/`verify`/`release` commands and the `terafactory <input>`
  chain, `status --drift`, and the old example plan outputs. `guardrails.md`
  and `branching.md` v1 are archived under `docs/archive/`.

### Added

- `factory/guardrails.md` v2: loop HALT codes, permission tiers, trust
  boundaries, budgets, stop and memory. `cli/src/loop/README.md` marks where
  the Symphony implementation goes. `CLAUDE.md`, `AGENTS.md`, `README.md`
  and the init `AGENTS.md` block describe only what exists.

### Fixed

- The learn step never archives the delta it is writing, whatever the wall
  clock says (`protectTraceIds`); the three clock-dependent memory tests
  also pass a frozen `now` (principle D.4). `npm run ci` is green and
  `npm pack` works.

### Changed

- **Documentation reset (2026-09-25).** `docs/competitive-review.md` is
  renamed `docs/terafactory-reset-prd.md` and is the source of truth for what is built
  and what counts as done (ADR-035, ADR-047). `docs/design.md`,
  `docs/decisions.md` (ADRs 035–051 mirrored), `docs/build-plan.md`,
  `docs/execution-model.md`, `docs/overview.md`, `CLAUDE.md`, `AGENTS.md`,
  `CONTRIBUTING.md`, `README.md` and the CLI help text are reconciled to it.
  Public status claims now state what exists at HEAD: the chain is
  harness-driven, the headless driver is artifact-only, certification is
  fail-open pending workstream W2, `release` is scaffolded, and no
  end-to-end run is committed. No runtime behaviour changed.
- **Phase 0A — Sequential PRD elicitation via `bmad:create-prd`.** The
  prd-quality-gate agent now drives `bmad:create-prd`'s 12-step interview
  one question per `NEEDS_INPUT` round, then drives `bmad:validate-prd`'s
  certification with the existing `bmad:edit-prd` auto-fix loop. The agent
  no longer authors PRD content itself, no longer batches questions, and
  no longer accepts empty replies as silent acceptance of inferred
  defaults. Every `NEEDS_INPUT` carries a concrete `suggestion`; the
  operator must reply `accept` or paste their own answer. Brief and spec
  inputs flow through the same path — the existing brief / `PRD.md` is
  passed as an `inputDocument` to `bmad:create-prd` Step 1. Resume tracks
  `prd_creation_step` in `plan-status.yaml`.
- **`pre_creation_path` enum.** `prd-quality-result.schema.yaml` replaces
  the `brief_to_prd | spec_validated` enum with `bmad_create_prd | skipped`
  to reflect the unified elicitation path. Old values are rejected by the
  schema validator.
- **`tracker_create_failed` HALT.** Plan Phase 2 (epic create) and Phase 4
  (story create) HALT immediately when the tracker adapter returns
  `ok: false`. Workflows no longer continue with `jira_epic_key: null` or
  fabricated story slugs when `tracker != none`. Phase 9 also validates
  that `epic_id` and `story_keys[]` match the standard tracker key
  pattern (`<KEY>-<n>`) before writing the chain handoff.
- **Configurable Jira issue type names.**
  `agentic.config.yaml.project.tracker_issue_types` now maps the
  terafactory logical types (`epic | story | task | bug | test`) to the
  names the tracker expects. Defaults match standard Jira (`Epic`,
  `Story`, etc.); teams that customised their issue types (e.g. renamed
  `Epic` → `Initiative`) override per project. The Jira adapter
  translates logical names via `TERA_TRACKER_TYPE_*` env vars and, on
  create failures that look issue-type-shaped, auto-discovers the
  project's available issue types via the Jira REST API and surfaces
  them in the structured failure output.

### Removed

- Inferred-default `[<section> | <suggestion>]` shortcut in `NEEDS_INPUT`
  (replaced by the explicit-accept format with separate `question:` and
  `suggestion:` fields).

## [0.1.0-alpha.1] — 2026-05-04

First published release.

### Added

- **Plan workflow** (Phases 0A–9): operator-certified PRD via BMad `validate-prd`
  with unconditional `NEEDS_INPUT` human stop; gap pre-fill with inferred suggestions;
  progressive tracker writes (epics + stories created as BMad phases complete);
  architecture diagram generation (Phase 3A); implementation readiness gate G18
  (Phase 3B); Phase 9 chain handoff to build.
- **Build workflow**: `tera_git_branch_exists`, `branch_list_with_pattern`,
  `pr_list_for_branch`; `terafactory run-command` deterministic executor returning
  structured JSON.
- **Verify workflow**: deterministic phase executor wired for all 6 new adapter
  categories (security, test, perf, db, container, observability).
- **Release workflow**: scaffolded; not yet end-to-end tested.
- **Multi-provider LLM routing** at phase, workflow, and provider level;
  streaming to stderr in headless mode; token tracking.
- **Harness mode**: auto-activates when no `llm` block configured; `--harness`
  flag emits structured JSON playbook and exits; mandatory state-write protocol
  surfaced in `AGENTS.md`.
- **Adapter layer**: production-grade Jira, Linear, GitHub (tracker); GitHub (git);
  Vercel, Fly (deploy); Sentry (observability); Slack, Discord (notify);
  Semgrep, Trufflehog, Trivy (security — all local CLI, no keys); `.env` auto-load
  in `common.sh`.
- **Chain**: artifact-driven chain; resume semantics; 24h chain lock; drift detection
  (S4/S5); adversarial review gate G11; cross-chain file-touch conflict registry G19.
- **CLI commands**: `init`, `install`, `plan`, `build`, `verify`, `release`, `skill`,
  `adapter`, `run-command`, `record-outcome`, `status` (`--drift`), `doctor`,
  `uninstall`.
- **Skill frameworks**: BMad 6.6.0 installer; gstack installer (global symlink +
  git-clone fallback); caveman and codebase-memory installers.
- **Config**: `project.tracker_key` for Jira/Linear; `project.languages` (array,
  multi-language); `.env.example.tera` generated on init; Jira/Linear doctor checks.
- **Factory layout** per ADR-032/ADR-033: all shippable content under `factory/`;
  skill frameworks not vendored; unified resolver (`cli/src/llm/resolver.ts`).
- **Live dashboard**: `terafactory status --watch` streams chain progress.
- **CI gates**: ESLint, TypeScript strict (`tsc --noEmit`), forbidden-pattern grep
  (ADR-014, ADR-015, H), shellcheck, node:test, secret-pattern scan,
  documentation naming (principle K).

[0.1.0-alpha.1]: https://github.com/terafactory/terafactory/releases/tag/v0.1.0-alpha.1
