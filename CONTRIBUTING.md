# Contributing to terafactory

Thanks for your interest. Terafactory is pre-v1; the codebase
follows a strict discipline so the resulting product is
predictable. Please skim `CLAUDE.md` (the engineering principles)
and `docs/design.md` Part 1 before starting work.

---

## Quick start

```bash
git clone https://github.com/terafactory/terafactory.git
cd terafactory
npm install
npm run ci          # typecheck + lint + tests must pass
npm run ci:quick    # typecheck + lint + the tests your change touches, while working
```

Pre-commit hooks are recommended — they catch most CI failures
before push:

```bash
pip install pre-commit
pre-commit install
```

---

## Where to start

**Reading order:**

1. `README.md` — what it is and what works today.
2. `docs/terafactory-reset-prd.md` — the reset PRD: product definition, locked
   Full V1 requirements (`FR-*`, `NFR-*`), workstreams (`W0`–`W16`),
   work-unit contract and definition of done.
3. `docs/design.md` — Part 1 is the factory loop, Part 2 the layers on
   it, Part 3 the reference contracts; §6.2 maps workstreams to modules.
4. "Implementation patterns and CI gates" below.
5. `CLAUDE.md` — engineering principles (A-M) every change must
   satisfy.

**Where to find work:**

- `docs/terafactory-reset-prd.md` §9.9 (gap closure matrix) and §10.2
  (workstreams). A unit is declared per §10.3 before work starts and
  its PR names the `FR-*` and `W*` IDs it implements.
- `docs/decisions.md` lists trigger-gated items and open questions.
- GitHub issues labeled `good first issue` or `help wanted`.

---

## Recommended developer tools

**BMad-Method**, installed directly (not through `terafactory install`),
is available as a planning tool for contributors building terafactory
itself: `.agents/skills/bmad-*` (39 skills — `bmad-create-prd`,
`bmad-create-architecture`, `bmad-create-epics-and-stories`,
`bmad-dev-story`, `bmad-code-review`, and others) plus `_bmad/` and
`_bmad-output/`. This is a contributor tool, not part of the shipped
product — all three paths are gitignored and must never be committed.
Reinstall or update it with:

```bash
npx bmad-method@latest install --directory . --modules bmm,tea --tools codex -y
```

`--tools codex` targets `.agents/skills` rather than `.claude/skills`,
because CLAUDE.md's hard rules forbid creating `.claude/` in this repo
even for local, gitignored contributor use.

## Engineering principles

Every change must satisfy `CLAUDE.md` principles A through M. The
short list:

1. **No hardcoding.** Configs and project profile own all
   variability.
2. **Secrets only in env.** Never in committed files.
3. **Type safety.** `tsc --strict`, `mypy --strict`, `shellcheck`,
   `eslint --no-explicit-any`. Pure functions where possible.
4. **Tests are part of the change.** No code lands without tests.
   Coverage targets ≥85% line / ≥75% branch on shipped engine code.
5. **Errors fail loudly.** Structured failure modes; no silent
   swallowing.
6. **Observability.** Every adapter call, every workflow phase
   logs structured events with `trace_id`.
7. **Autonomy posture.** No human-approval prompts in workflow
   playbooks; safety lives in `policy.*` and quality gates.
8. **Project-agnostic.** No project-specific names (`ACME`,
   `sample-app`, etc.) in source.
9. **No corner-cutting.** No `--no-verify`, no `# pragma: no cover`
   without a documented reason, no commented-out code.
10. **Documentation discipline.** Comments explain WHY, not WHAT.
11. **File and directory naming.** Per `CLAUDE.md` §K — root
    metadata SCREAMING_CASE, docs/ kebab-lowercase, source per
    language convention.
12. **Reviewability.** Commits scoped to one concern; PR
    descriptions reference `docs/design.md` § for behavior changes.
13. **Reproducibility.** Pinned dependencies, deterministic
    builds, idempotent seeders.

---

## Naming conventions

- Adapter functions: `tera_<category>_<operation>` (snake_case;
  POSIX shell forbids hyphens in function names).
- Env vars: `TERA_<NAME>` (SCREAMING_SNAKE_CASE).
- Files under `docs/`: lowercase-kebab.md.
- Test files: `*.test.ts` (TypeScript), `*.test.sh` (Bash).
- Logical bmad skill names: lowercase-kebab (`test-design`,
  `analyst`, etc.).
- Never use `tf_` / `TF_` (Terraform collision). Per ADR-015.

---

## Workflow

`main` is the default, stable branch. It only ever changes through a
pull request; nobody pushes to it directly. Everyday development happens
on `qa`, either directly or on a feature branch cut from `qa`; every
push to `qa` deploys QA (ADR-119).

1. **Open an issue** describing the change. For non-trivial work,
   confirm direction before sinking time into implementation.
2. **Work on `qa`**, or **branch from `qa`**:
   `feature/<short-slug>` or `fix/<short-slug>`, merging back into
   `qa` when done.
3. **Write tests first** when adding a new contract. Update tests
   when changing behavior. Run `npm run ci:quick` while working and
   `npm run ci` before promoting `qa` to `main`.
4. **Commit** with a message body that states the WHY, not the
   WHAT (the diff shows the what). One commit = one concern.
5. **Open a PR from `qa` into `main`** when `qa` is ready to
   promote. Reference the relevant `docs/design.md` §, ADR, or PRD
   workstream in the description. Reference any updated docs.
6. **Address review** — push fixes as new commits; squash on merge
   per project convention (`merge_strategy: squash`).
7. **Wait for CI** — the full CI runs only on the `qa` -> `main` pull
   request (typecheck + lint + tests + secret scan +
   forbidden-pattern grep + doc-naming). Each push to `qa` runs
   quick CI and deploys QA.

Note: this repository is private and on GitHub's free plan, so
classic branch protection / rulesets are not available to technically
block direct pushes to `main` (GitHub returns 403 and asks for a paid
plan or a public repo). The rule above is enforced by convention, not
by GitHub — everyone with push access needs to actually follow it.

---

## Adding a new ADR

When you make an architectural decision worth preserving:

1. Add a short entry to `docs/decisions.md` under "Key decisions" if
   it is foundational; otherwise record it in `docs/decisions.md`.
2. Sections: **Status**, **Decision**, **Why it matters**.
3. Reference the ADR number in your PR description and any code
   comment that depends on the decision.
4. Don't reuse ADR numbers; superseded ADRs are noted inline.

---

## Adding a new skill mapping

Skill frameworks (BMad, gstack, etc.) are **not vendored** inside
terafactory (ADR-032). If you need a new logical skill name:

1. Ensure the framework is declared in the consumer's
   `agentic.config.yaml.skills.*` and installed via
   `terafactory install`.
2. Reference the skill by bare logical name (`analyst`) or with a
   namespace prefix (`bmad:analyst`) in the workflow playbook.
3. Update `docs/design.md` §20.7 skill index with the skill's
   purpose + which workflow phase uses it.
4. If the unified resolver (`cli/src/skills/resolver.ts`) needs a
   non-default lookup pattern for the framework, update it there.
5. Update `THIRD_PARTY_NOTICES.md` if you are adding a new
   framework whose runtime license must be attributed.

---

## Adding a new adapter implementation

See `docs/design.md` §16.8 for the adapter authoring guide. Short
version:

1. Read the contract at `factory/adapters/<category>/CONTRACT.md`.
2. Implement `factory/adapters/<category>/<impl>.sh` to satisfy
   the contract.
3. Reuse the parameterized golden tests at
   `tests/adapters/<category>-*.test.ts`.
4. Update `cli/src/cli/doctor.ts` to add a doctor check if the
   impl needs specific secrets or config.

---

## Implementation patterns and CI gates

Three patterns apply to every work unit (they enforce `CLAUDE.md`
principles C, H and D automatically):

1. **Schema-first.** Write the JSON Schema under `factory/schema/`
   before code; generate types; CI validates every produced artifact;
   schema changes bump `schema_version` with a migration test.
2. **Contract-first.** Every adapter category has `CONTRACT.md`, a
   `none` implementation and golden tests; real implementations reuse
   the golden suite unchanged.
3. **Golden-test-first.** For every loop behaviour, gate and CLI command:
   golden fixture → implementation → branch unit tests → integration
   test. Tests ship in the same PR; coverage ≥ 85% line / 75% branch;
   seeded RNG, frozen clock, fixed IDs.

CI gates: pre-commit runs shellcheck, ruff + mypy, `tsc --noEmit`,
eslint, gitleaks, the naming validator, the untracked-TODO and
commented-code checks, `.env*` rejection and the forbidden-pattern grep;
PR CI runs the full suite, coverage thresholds, schema validation,
adapter golden suites, the project-agnostic grep, the hard-rules linter
and the doc-lag check. Nightly runs credentialed integration suites and
the account-free reference run. `npm run test:integration`
(`TERA_INTEGRATION=1`) runs `tests/integration/`, including the packed-
artifact reference run (`npm pack` → install into an empty prefix → run
`examples/demo-spec`; needs registry access). The historical matrix with
rationale is in `docs/archive/build-plan.md` §3.

**Before a release or a demo**, the real-agent smoke run must pass
: install the build under test (`npm run try -- --install-only`),
start the mature repository's floor and line, then

```
node --import tsx scripts/smoke.ts --builder claude-code --inspector codex \
  --mature-dir <a mature repository> --mature-project <its tracker project> \
  --packed-from <the commit packed>
```

Both runs, a fresh copy of the reference project and one small ticket on
the mature repository, must end CERTIFIED, merged by the factory and
VERIFIED offline; the result is appended to `docs/benchmarks/smoke.md`.
The scripted suite never runs a real agent on a real project, so it cannot
stand in for this.

Every PR names the `FR-*` / `W*` IDs it implements and closes its unit
with the PRD §10.5 definition of done.

---

## What we don't accept

- Changes that violate any `CLAUDE.md` engineering principle
  without an explicit ADR justifying the violation.
- Changes that introduce hardcoded project names (the project-
  agnostic discipline grep CI gate will reject these anyway).
- Changes that ship workflow playbooks with inline gate definitions
  not referenced from `factory/guardrails.md`.
- Changes to upstream skill framework files (BMad, gstack, etc.).
  Open the issue against the upstream repo instead; terafactory
  picks up the fix via a version bump in `agentic.config.yaml`.
- Speculative abstractions for hypothetical future requirements.
  Three similar lines is better than a premature abstraction.
- Mixing refactor with feature work in the same PR.
- Work outside `docs/terafactory-reset-prd.md` §9–§10 without a PRD change and ADR
  first (ADR-039); implementation-time scope demotion, mock-only paths
  or weakened gates (PRD §1.1 quality rule).
- Harness bypass-all flags, agent-prompted commits or PRs, approve or
  drag controls, UI-owned state, or forking `cline/kanban` (PRD §10.9).
- Public claims (README, CLI help, docs) for adapters or capabilities
  without impl, golden tests and a credentialed integration test.
- `git push --force` to `main` or any protected branch.

---

## License and ownership

terafactory is proprietary (see `LICENSE` and ADR-076). Everything you
contribute is owned by the Terafactory authors under your employment,
contractor or founder agreement; outside contributions are not accepted.
Never add open-source licence text, licence badges or licence headers to
the repository. A new runtime dependency must be under a licence that
allows proprietary use (MIT, ISC, BSD, Apache-2.0, 0BSD and the like;
never GPL, AGPL or LGPL), and `npm run notices` regenerates
`THIRD_PARTY_NOTICES.md` in the same change.

---

## Reaching out

- Issues in the private repository's tracker for bugs, feature proposals
  and design discussions.
- Security reports go privately, as `SECURITY.md` says, never in an issue.
