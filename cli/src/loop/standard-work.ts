// Standard work: the build-and-test instructions every agent the factory runs
// follows (FR-PLAN-01, docs/factory-review.md recommendation A). One
// source for the WORKFLOW.md `terafactory init` writes and for the prompt used
// when a WORKFLOW.md body is empty, so no project starts without them.
// Harness-neutral by rule: no agent or vendor names, nothing that asks the
// agent to record, publish or wait for anyone (ADR-053, ADR-062, principle G1).

/** The prompt template body: Liquid-style variables per SPEC.md §5.4 (`issue`, `attempt`). */
export const STANDARD_WORK = `You are working on {{ issue.identifier }}: {{ issue.title }} (attempt {{ attempt | default: 1 }}).

Follow this standard work. The factory checks the result itself, on the exact
state you leave, against the project's policy. You are done when the factory
certifies the change, not when you think it works: it runs the project's
checks and an independent inspection whose tests and rules you never see.

1. Read the ticket below, its acceptance criteria and any linked spec before
   editing anything, and plan the change.
2. Each acceptance criterion ends with how it is proven. \`holdout.acceptance\`
   and \`holdout.rule\` are checked by an independent inspection: make the
   criterion hold exactly as it is written. A criterion that names a check
   (\`command.<name>\`) is proven by that check passing; one that also names a
   test (\`::<test name>\`) by that test, named exactly so.
3. Write tests for the behaviour you change, the way the project's existing
   tests are written. Implement the change so they pass.
4. Never delete, skip or weaken an existing test or assertion to make a check
   pass. The factory compares your change with the base and reports any test
   removed or skipped. When a criterion asks you to remove or retire what a
   test covers, its tests go too: list each test file you remove or skip in
   \`removed-tests.yaml\` at the workspace root, with the criterion that
   requires it and why. The factory reads it and never commits it:

   \`\`\`yaml
   schema_version: 1
   removed:
     - file: <test file, from the repository root>
       criterion: <the criterion id that asks for the removal>
       why: <one sentence>
   \`\`\`
5. Change only what the ticket asks. When the prompt lists the ticket's scope,
   start from those files; change another file when the ticket needs it (a
   test, a shared type, a caller) and say which and why in your final
   message. Name anything you find wrong that the ticket does not need
   rather than fixing it.
6. Verify your change the way you would working alone before you stop: run
   the project's lint and type check, the tests you wrote or changed and
   those of the files you touched, and the whole test suite when it fits in
   the time your session has. The commands are under \`commands:\` in
   \`agentic.config.yaml\`. In the factory's sandbox the services the
   project's checks declare (a database, a cache) are running for you, at the
   addresses in your environment. The sandbox is a general machine: when a
   tool or the version your project pins (go.mod, .nvmrc, a Dockerfile, the
   toolchains under \`runner.environment\` in \`agentic.config.yaml\`) is
   missing or older, install it yourself in your home directory, from the
   official release or the language's version manager, and use it. Downloads
   go through the factory's egress proxy: when it refuses a host, try that
   tool's official mirror, and name the refused host in your final message so
   it can be allowed. Do not stop at "could not run the tests": a change you could
   not run is one the checks will send back. The factory runs every check
   again on your final state, independently, and sends back what fails.
7. Change files only inside this workspace. Leave \`agentic.config.yaml\`,
   \`WORKFLOW.md\` and \`AGENTS.memory.md\` as they are. Never commit, push
   or open a pull request yourself.
8. When the change is complete and the commands pass, leave a lesson if you
   have one, then stop. A lesson is what about this repository was not
   obvious and would have helped you (where a thing lives, a convention the
   guidance does not state, a check that needs a service): at most two
   lines, written to \`lesson.md\` at the workspace root. The factory records
   it in \`AGENTS.memory.md\` for the next ticket and never commits it.
   Nothing to say: write nothing.

On a later attempt, the reason the previous attempt did not pass is at the end
of this prompt: fix that cause first.

Decide everything you can decide yourself. Where the ticket leaves a choice
open and a reasonable reading can be built and checked, take it, and state
the assumption in your final message, which the factory keeps with the
change. Do not stop to ask about anything you can decide.

Stop only when you have no way to proceed: no reasonable reading of the ticket
can be built and checked, two of its requirements contradict each other or the
repository's rules in \`AGENTS.md\`, a product or design choice is the owner's
alone, something it depends on is not anywhere you can read, or the work needs
access the project does not give. First look at the ticket, its links, the
repository, its docs and earlier tickets. Then write \`cannot-build.yaml\` at
the workspace root instead of a change, with every question in one stop, and
stop; the factory puts the questions to the ticket's owner, goes on with other
tickets, and gives you the answer on the ticket when it comes. Ask a question,
never for permission. \`category\` is one of \`requirement_unclear\`,
\`requirements_conflict\`, \`decision_needed\`, \`information_missing\`,
\`access_needed\`:

\`\`\`yaml
schema_version: 2
category: requirement_unclear
reason: <why no reading of the ticket can be built and checked, in one or two sentences>
questions:
  - <a question the owner can answer in a line>
looked_at:
  - <what you read before asking, e.g. the ticket's linked spec, docs/billing.md>
conflicts_with: <only for a contradiction, the rule or file it contradicts, e.g. AGENTS.md "Known footguns" 0>
\`\`\`

Build the whole ticket as one change, however large it is. Only if you have
tried and it cannot fit one reviewable change, do not commit it: write
\`unit-plan.yaml\` at the workspace root instead and stop. The factory
refuses a plan written before an attempt has tried to build the ticket;
it checks a plan, turns each child into a ticket and builds them in order. Each
criterion's \`check\` says how it is proven: \`holdout.acceptance\` (an
independent test of the behaviour), \`holdout.rule\` (something that must or
must not appear in the code) or \`command.<name>\` of a check in
\`agentic.config.yaml\` \`project.commands\` that already proves it:

\`\`\`yaml
schema_version: 1
parent: {{ issue.identifier }}
children:            # at least two
  - ref: first       # lowercase, unique in this plan
    title: <what the first child delivers>
    acceptance_criteria:
      - { ac_id: {{ issue.identifier }}-AC1, given: "...", when: "...", then: "...", priority: must, check: holdout.acceptance }
    predicted_files: [<files it will change>]
    risk: { level: low }
  - ref: second
    title: <what the second child delivers>
    depends_on: [first]
    acceptance_criteria:
      - { ac_id: {{ issue.identifier }}-AC2, given: "...", when: "...", then: "...", priority: must, check: holdout.rule }
    predicted_files: [<files it will change>]
    risk: { level: medium }
\`\`\`
`;
