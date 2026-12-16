# Environment bootstrap loop (proposal)

Status: **implemented** (2026-10-10; FR-BOOT-01..06). This document is
the loop's specification. Drafted from a review of
`services/setup.ts`, `services/repo-survey.ts`, `services/detect-checks.ts`,
`runtime/runner/toolchain.ts`, `runtime/runner/readiness.ts` and
`loop/holdout-runners.ts`. 

## 1. Problem

Setup today reads manifests and CI files and writes what it found
(`planSetupDefaults`, `services/setup.ts:268`). It never executes the
project. The only probe is `command -v <tool>` in a container with no
network and no repository (`readiness.ts`). So:

- An install that cannot work is found on the first ticket, as a
  `repair_environment` halt, not at onboarding.
- A stack with no detector (C/C++, Swift, Dart, Elixir, Scala, ...) is
  silently "no manifest found".
- A stack with a detector but no holdout runner (Java, Kotlin, .NET) is
  built and checked but never independently inspected.
- Versions float: Node from the session image; Go, Rust, Java from Debian.
- Whether `main` is green is learned per ticket, from host CI runs.

Listing these as warnings does not help a developer. The loop makes
Terafactory *fix* them, and proves the fix by running the project.

## 2. Goal and non-goals

**Goal.** From a repository URL, reach a **proven green baseline**
unattended for any stack the project's own tools can build and test in a
Linux container, and persist the recipe that got there as reviewed
configuration, so every later ticket starts from a known-good environment.

**Non-goals.**

- Changing project source, tests or lockfiles to make them pass.
- Making failing tests pass. A red base is *recorded*, not repaired.
- Provisioning production, GPU, hardware or macOS/Windows-only toolchains.
- Replacing `repair_environment` recovery; the loop is what it
  can invoke.
- Any approval prompt inside the loop (principle G.1). A person reviews the
  recipe as a settings change, as for every other setup change.
- A recipe that changes the sandbox's own image or egress, which stay the
  operator's.

## 3. Terms

| Term | Meaning |
|---|---|
| Recipe | The persisted description of how to build and test this repository in the sandbox (§5). Configuration, not code. |
| Seed | The recipe the existing deterministic detectors produce. A hint, never a gate. |
| Oracle | The project's own install, build and test exit codes and reports. The only judge of convergence. |
| Probe | One execution of the recipe's commands in the sandbox on the base commit. |
| Repair | An agent's typed patch to the recipe after a failed probe. |
| Baseline | The recorded result of the final probe, per gate and per test where a report exists. |
| Finding | A typed observation with a proposed fix (§9). |

## 4. The loop

```
 repo URL ─► clone ─► SEED ─► PROBE ─► converged? ──yes──► BASELINE ─► PERSIST ─► RECOMMEND
                        ▲       │            │no
                        │       ▼            ▼
                        └── REPAIR ◄── budget left? ──no──► UNCONVERGED (best partial recipe,
                         (typed patch)                        tiered result, findings)
```

1. **Seed.** Run the existing detectors. Output: a candidate recipe with
   `provenance.derived_by: seed`. An unknown stack seeds an empty recipe;
   the agent derives it from README, CONTRIBUTING, CI files and Makefile
   in step 4.
2. **Probe.** In the sandbox, on the base commit, run `install`, `build`
   (if present), then the test command, per workspace. Capture exit code,
   duration, redacted output tail, and any report the test step writes.
3. **Judge.** Convergence is decided by the oracle, deterministically (§6).
4. **Repair.** On a non-converged probe, the repair agent (§7) returns a
   typed recipe patch. The patch is validated and applied; go to 2.
5. **Baseline.** On convergence, the final probe is the baseline (§8).
6. **Persist.** Save the recipe as a settings version (§10).
7. **Recommend.** Emit findings for everything the loop could not or should
   not fix by itself (§9).

## 5. Recipe schema (`schema_version: 1`)

Lives in `agentic.config.yaml` under `runner.environment` (principle A.1:
project-specific values only in config). Names only for secrets (B.1).

```yaml
runner:
  environment:
    schema_version: 1
    system_packages: ["libpq-dev"]                 # installed on top of every workspace's image
    toolchains:                                    # versions read from the repo when it states them
      - { name: node,  version: "20.11.1", source: ".nvmrc" }
      - { name: python, version: "3.12",   source: "pyproject.toml" }
    workspaces:                                    # one per service or package, each probed on its own
      - { dir: ".", stack: typescript, image: "node:20-bookworm" }   # image: only when the sandbox's own lacks the toolchain
      - { dir: "services/api", stack: python, image: "python:3.12-bookworm" }
    services:                                      # started per probe, from CI/compose images
      - { name: db, image: "postgres:16", container_port: 5432, env: { POSTGRES_PASSWORD: dummy } }
    env:                                           # name -> how it is satisfied; never a secret value
      DATABASE_URL: { kind: derived_from_service, service: db }
      STRIPE_KEY:   { kind: dummy }                # build/test only
      APP_MODE:     { kind: value, value: test }   # a plain value the repository's own CI states
      DEPLOY_TOKEN: { kind: external, why: "needed only by the deploy job" }
    commands:
      install: { run: "npm ci", dir: ".", timeout_s: 900 }
      build:   { run: "npm run build", dir: ".", timeout_s: 900 }
      test:    { run: "npm test", dir: ".", timeout_s: 1800, report: { format: junit-xml, path: test-results.xml } }
    holdout:
      - { dir: ".", files: "holdout/**/*.ts", run: "npx vitest run {file}", canary: "tests/example.test.ts" }
    provenance: { derived_by: agent, iterations: 3, base_revision: "abc123", recipe_digest: "sha256:…" }
```

`recipe_digest` names the cached image (the digest-keyed tagging in
`toolchain.ts` generalizes to the whole recipe).

## 6. Outcome and convergence (typed vocabulary)

The bootstrap outcome is its own enum, separate from the gate vocabulary
(`PASS | FAIL | INCONCLUSIVE | NOT_RUN`, which is unchanged).

| Outcome | Condition |
|---|---|
| `green` | install and build exit 0; the test command ran (a report exists with ≥1 test, or the runner's own summary shows tests ran) and all passed. A project with no tests at all is `green` with `tests_ran: false` and a high `no_tests` finding. |
| `green_with_baseline` | as above, but some tests failed on the base. Failures are recorded and become baseline exceptions. |
| `needs_input` | blocked only by items typed `external` (a credential, a license, a private registry). One named ask per item. |
| `unconverged` | budget exhausted or no progress. Best partial recipe is saved; certification is tiered (§11). |

A proof starts from what the last proof of the repository learned: the kept recipe while the seed the files give is unchanged, only its
system packages once they have moved, and always the `--from-config` recipe
when one is asked for.

The repository's own CI is read before the proof. When it was
read, a sampled test step ends after `bootstrap.test_soft_cut_minutes`
(default 2) as soon as test files are seen finishing, and goes on to the
sample limit while none have; an unreadable CI leaves the sample at its limit.

A test step with no limit of its own is a sample: cut at
`bootstrap.test_smoke_minutes` (default 5; 0 runs it to the step limit). One
cut off while tests were running, with nothing wrong with the machine, is the
step class `unfinished`, not `timeout`; the outcome is `green`, the baseline
carries `tests_partial: true`, and the second run that finds flaky tests is
not made. The whole suite is the repository's CI's to run.

"Tests ran" is what separates a red base (`green_with_baseline`) from a
broken environment (`needs_input` / `unconverged`). A run that exits
non-zero before executing any test is an environment failure.

## 7. Repair agent contract

- **The agent is read-only** (`askReadOnly`: a throwaway worktree, autonomy
  low, no commands): it proposes, and the loop's probes, run in the sandbox,
  are what execute anything. Network for those probes only through the
  egress proxy to the package registries; private addresses refused.
- **Where commands run:** in a container per workspace image, with the
  worktree the only host mount, capabilities dropped and a scrubbed
  environment, when the project has `runner.checks_container`. Without one,
  off the platform, they run on this machine exactly as the project's own
  checks run here, with the scrubbed environment, and a
  `bootstrap.host_execution` event says so. A caller that must not run project
  code on the host (the platform, a server with a sandbox) gets
  `bootstrap.sandbox_unavailable` and nothing runs. The probe's worktree is
  under the project's runtime folder, so on the platform it is on the data
  volume the sandbox mounts. Before a container runs any of the project's
  commands, it must read a token the host wrote in that worktree and write
  beside it; if not, the bootstrap stops with `bootstrap.sandbox_unavailable`
  before any repair is asked for (an empty mount looks like a broken project).
- **Input** (redacted): the failing step and its last N lines; the current
  recipe; files it asks to read (read-only worktree, as `askReadOnly`);
  a digest of prior attempts so it does not repeat one.
- **Output**: one YAML block of typed patch operations, validated like
  `checksFromAnswer` validates drafted checks:
  `add_system_package`, `set_toolchain_version`, `set_env`, `add_service`,
  `set_command`, `set_dir`, `add_workspace`, `set_holdout`.
- **Cannot**: write to the repository, change `certify.*`, add or remove a
  required gate, put a secret value in the recipe (rejected by
  `detectSecretKinds`), or add a command that fails the allowlist.
- **Stops** on: iteration cap, token budget, wall-clock cap, or no-progress
  (the same failure signature twice with no recipe change) → `unconverged`.
- **Provenance**: each iteration is recorded with the model, prompt hash,
  patch and probe result.

Defaults (`bootstrap.*` in agentic.config.yaml), to be calibrated on the
corpus (BOOT.5), not validated: `max_iterations: 6`, `max_wall_minutes: 45`,
`step_timeout_minutes: 15`, `repair: true`. Repair tokens are the agent's own
budget (`factory.budget`).

## 8. Baseline

Per workspace: install/build/test exit codes and durations; per-test
results when a report exists; a flakiness probe (the test step run twice;
tests that differ are marked `flaky`, never `failing`). Stored with
`schema_version`, bound to the base revision and the recipe digest. The baseline is
the record of what was proven. A ticket's own comparison with its base
stays the existing one (`loop/baseline.ts` runs the check on the base,
`loop/ci-baseline.ts` reads the host's runs, ADR-066 D8, ADR-069): the
recipe's proven commands become the project's checks through the
`no_checks` finding, and then that mechanism excuses what fails on the base.

## 9. Findings and recommendations

Typed, deduplicated by a fingerprint of `(kind, workspace, evidence)`:

```yaml
finding:
  id: "…"
  kind: red_base | no_tests | flaky_tests | unpinned_toolchain | missing_external_input
        | ci_job_not_reproducible | matrix_not_gated | no_holdout_runner | uncovered_workspace
        | toolchain_mismatch   # proof ran on this machine: runtime older than stated, or a program not installed
  severity: high | medium | low
  evidence: [ { probe: "…", excerpt: "…" } ]          # redacted
  proposed_fix:
    type: recipe_patch | config_change | repo_change | external_input
    detail: "…"
    auto_applicable: true | false
```

Per finding the user gets three actions, never only a warning:

1. **Apply** (only `recipe_patch` / `config_change`): saved as a new
   version of the project's settings.
2. **Raise story**: creates a ticket through the tracker adapter
   (`tera_tracker_create_issue`, Jira and GitHub exist) with the evidence,
   a proposed fix, acceptance criteria, and a `terafactory-bootstrap`
   label; the factory can then build it through normal intake and
   certification.
3. **Dismiss**: recorded with who and why.

`repo_change` findings (fix a flaky test, add tests, pin a lockfile) are the
ones that become stories.

Config (all in `agentic.config.yaml`, none hardcoded):

```yaml
bootstrap:
  recommendations:
    mode: ask            # off | ask | auto_raise
    auto_raise_min_severity: medium
    max_stories_per_run: 10
```

`ask` is the default. `auto_raise` is opt-in per project, capped, and
deduplicated so re-running bootstrap never raises the same story twice.
Stories are raised outside the loop, so principle G.1 (no approval prompts
in the loop) holds. A story is a card in kanban.md's Backlog or a ticket
through the tracker adapter (`tera_tracker_create_issue`; the local `none`
tracker keeps it as a file); it never enters the factory's active state.
A finding Terafactory applies itself (`no_checks`) is not raised: applying
it is the fix.

When the proof runs on the machine itself (no sandbox), it compares the
machine's Node.js, Python, Go, JDK and Ruby with the versions the project
states and checks that the programs its commands call (Maven, Bundler, ...)
are installed; a mismatch is a `toolchain_mismatch` finding whose fix is to
install the tool or use a sandbox. Repairs that change a sandbox image
(`add_system_package`, `set_image`, `add_service`) are refused there, since
they would do nothing, and Python installs go into a virtual environment
kept outside the checkout, never the machine's own Python.

## 10. Persistence and trust boundary

- On the platform the recipe is saved as a new version of the project's
  settings, which the platform keeps and no agent can reach; nothing is
  committed to the repository (ADR-090; `commitPolicy` in
  `config-commit.ts` records the version). On the engine's own
  development path it is committed to the policy branch instead.
  Certification reads policy from that trusted source (FR-CERT-01), so a
  unit under test can never alter its own environment.
- A recipe describes *how to run*; it cannot change *which gates are
  required*. If a gate cannot run, the consequence follows existing policy
  (`NOT_ASSESSED`), and any loosening is an explicit, reviewed config
  change, never a side effect of the loop.
- ADR-082 stands: environment stops are never promoted. A changed
  `environmentFingerprint` (`evidence/binding.ts`) or a manifest change
  re-runs the loop; `repair_environment` can invoke it.

## 11. Tiered certification when unconverged

Certify what is runnable. Criteria whose checks cannot run are
`NOT_ASSESSED` with their policy consequences (FR-PLAN-02, existing). The
developer sees one named next action per blocker, and the project ships
certified work meanwhile.

## 12. Failure modes, events, observability

- Typed `failure_mode`s (E.1): `bootstrap.clone_failed`,
  `bootstrap.probe_timeout`, `bootstrap.patch_invalid`,
  `bootstrap.patch_refused`, `bootstrap.no_progress`,
  `bootstrap.budget_exhausted`, `bootstrap.sandbox_unavailable`,
  `bootstrap.secret_in_recipe`.
- Events (F.2): `bootstrap.started`, `bootstrap.probe_result`,
  `bootstrap.repair_proposed`, `bootstrap.repair_applied`,
  `bootstrap.converged`, `bootstrap.unconverged`,
  `bootstrap.finding_raised`. All carry `trace_id`.
- Also `bootstrap.discovered`, `bootstrap.step_started`,
  `bootstrap.step_finished`, `bootstrap.repair_refused`,
  `bootstrap.host_execution` and `bootstrap.finished` (BOOT.6).
  `bootstrap.step_progress` tells how many test files a running
  test step has finished, at most every five seconds and only when the count
  moved; `bootstrap.finished` records `first_pass` and `repairs`, and, for a
  proof that converged with a git host connected, `ci`: the repository's own
  CI on its default branch, read from the head commit's check runs
  (`ci-read.ts`), with each failing check a red-base finding. Every event is
  appended to the bootstrap's own validated, hash-chained log,
  `.terafactory/runtime/bootstrap/runs/<trace_id>/events.jsonl`, with a payload
  schema under `factory/schema/contracts/events/`; the log always ends with
  `bootstrap.finished`.
- What a person sees is a projection of that log: the floor's Environment
  page live over `/api/bootstrap/stream` (BOOT.7), the readiness sentence
  (BOOT.8), and the terminal's progress lines (BOOT.10). Settings shows the
  current outcome, recipe digest and findings from day one (F.4).

## 13. Test plan

- **Golden fixtures** (`none` adapters, no accounts): one tiny repo per
  stack class, including a stack with no detector, a monorepo, a repo
  needing a service, a repo needing a system package, and a red-base repo.
- **End-to-end** through the orchestrator (D.2): URL → green recipe → ticket
  1 runs on it.
- **Negative** (D.3): secret in a repair patch is refused; a patch that
  edits `certify.*` is refused; a repo install script that tries a private
  address is blocked; fail-closed when the baseline is missing or stale.
- **Determinism** (D.4): the repair agent is stubbed with recorded answers.
- **Corpus** (opt-in, `tests/integration/`): pinned public repos per
  language, reporting the share reaching `green` / `green_with_baseline`
  unattended.

## 14. Open questions

Decided while building: the recipe lives in `runner.environment` (a
referenced file is for when a monorepo's recipe is too large to review in
the policy file); the repair agent is the project's own agent in a read-only
session (a dedicated station is not needed while the loop's probes are what
run anything).

Still open:

1. ~~A bootstrap on a server: who runs it and who pays for repair tokens.~~
   Decided: it runs in the server's sandbox on the project's own model key.
2. Private registries and credentials during install: how a `needs_input`
   item is satisfied without putting a secret in the recipe (today: named,
   asked for, never stored).
3. The egress allowlist is the package registries; stacks that fetch from
   others (Packagist, NuGet, Hex, pub.dev) need hosts added to
   `runner.checks_container.egress`, which is policy and not a repair.
4. macOS/Windows-only projects: `needs_input`, or a documented
   out-of-scope?
5. A matrix CI job is not a required gate (`detect-checks.ts`): a recipe
   proves one configuration, not each cell of a matrix.
