# Changelog

All notable changes to terafactory are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0-alpha.7] - 2026-12-18

`terafactory run` in a terminal now opens the floor in the browser and starts the
line behind it, so one command (after `terafactory install`, or on its own in a
repository that is not set up) takes a person from nothing to the floor, and
Ctrl-C stops both. With no terminal, in CI, or with `--once`, `--no-ui` or
`--interval`, it is the loop alone as before.

Before 1.0 every release is published to npm as `latest`, so a plain
`npm install terafactory` or `npx terafactory` gives the newest alpha and not an
older one the `alpha` tag had left behind. From 1.0 a prerelease keeps its own tag.

## [0.1.0-alpha.6] - 2026-12-17

The README and quickstart install from npm (`npm install -g terafactory`) and keep
building from a clone as the way to run unreleased code. The README shows the
release from the npm registry, so it cannot drift from what is published, and a
test fails when a page names a release other than `package.json`'s.

## [0.1.0-alpha.5] - 2026-12-17

The package is named `terafactory` on npm, not `@terafactory/terafactory`, and the
next version is 0.1.0-alpha.5: npm never reuses the numbers 0.1.0-alpha.1 to
0.1.0-alpha.4 of an earlier `terafactory` that was withdrawn.

A version tag publishes the package to npm through trusted publishing, with no
stored token (`scripts/npm-trust.sh` sets the trust up once), and the README and
docs are served on GitHub Pages.

The README follows one ticket across the floor, from planned to certified,
through a refused first attempt, the audit trail and the signed certificate.

CI runs on `main` and on pull requests, no longer on each push to `dev`.
The README images show the new mark and floor, and the package description
and keywords say it is built for regulated engineering.

The README opens with regulated engineering and what each certificate answers,
centres its badges, and has short editions in six languages under `docs/i18n/`.

CI runs only the documentation checks for a change to documentation alone, and
everything for any other change.

A new mark: two interlocking corners, for the builder and the independent
inspector, replaces the slashes and the `tf` square in the floor, the sign-in
page, the README, the favicons and the social preview. The floor board drops
its boxed figures, columns and tinted policy gate, so colour marks what was
held, failed or stopped.

Before publishing: dependency updates clear every `npm audit` finding, and
`terafactory audit verify` says the halt log is empty when nothing has halted,
where it printed `no-chain`.

`npm run demo` runs the real loop on the reference project with a scripted
stand-in for the agent (`examples/demo-spec/scripted-agent/`). The builder's
first attempt passes its own tests and is refused by the inspector's hidden
ones; the second reaches a signed certificate. It verifies it, then edits the certificate and an evidence
record and shows verification refuse both. No account, key or model spend;
about eight seconds. CI runs it on every push, and the README leads with it.

Credentials wording for the open edition. docs/credentials.md has a
"Running locally" section (the agent's own sign-in, with each vendor's own
check and fix command, keys optional) and an "On a Team Server" section
(credentials the organization saves, tested before saving, stored
encrypted), and notes that vendor subscription terms are the operator's to
check. The README, quickstart, FAQ, Team Server guide and troubleshooting
agree.

Fixes from a brownfield run across Python, Go, Java, Ruby and a polyglot
repository, 2026-12-15.

### Changed

- The Agents view: the heading and the cost card start at the top in one row
  (the heading no longer sits low beside a card with an empty chart), a
  single day of cost is a sentence rather than a blank chart, "too few
  tickets for a first-attempt rate" is said once under each agent rather
  than in every cell, one kind of work shows one column rather than two
  identical ones, and on a phone each agent is a block with labelled cells.
- An agent usable on a key alone is ready: Settings and `terafactory doctor`
  show Claude Code (`ANTHROPIC_API_KEY`, a `CLAUDE_CODE_USE_*` switch) and
  Codex (`OPENAI_API_KEY`, the Azure OpenAI endpoint and key) as ready with
  no sign-in when the variable is set, or a credential is saved on
  Connections, saying what it runs on and never reading a key's value or
  asking the provider. A Team Server still refuses Codex and Claude Code with
  no saved credential.
- Brand refresh: the floor, README and docs take the Terafactory identity.
  The floor draws on the brand's ink and paper scale with cyan as its one
  accent, status colours for state only, square corners, hairline borders,
  no gradients or shadows, Geist for the interface and JetBrains Mono for
  identifiers and numbers, both served from the floor itself (no font
  service is called; the JetBrains Mono licence is in the floor's notices).
  The wordmark, the `tf` mark and the favicons are in `docs/brand`, not
  under Apache-2.0 (see its README). The name is "Terafactory" in prose;
  the command, package and paths stay `terafactory`. The README shows the
  branded floor from a real run of Claude Code, Codex and OpenCode on the
  reference project, with a "Works with your agent" section stating what ran.

- Contributor and security terms: `SECURITY.md` names GitHub's private
  vulnerability reporting (Security tab, "Report a vulnerability") with
  response targets a single maintainer can keep; `CLA.md` is version 1.0,
  modelled on the Apache individual agreement (copyright and patent licence,
  right to relicense, original-work and authority representations), accepted
  through the CLA Assistant app, which is not enabled yet, and says it has not
  had legal review. README, CONTRIBUTING, GOVERNANCE and the pull request
  template no longer call it a draft and do not claim it is enforced.
- Approving the codebase narrative on the floor writes terafactory's own file,
  `.terafactory-narrative.md`, and commits it; it never edits `AGENTS.md`. Setup's
  first narrative goes there too, and the builder prompt, the inspector's brief
  and Settings read it. A narrative an earlier version wrote into `AGENTS.md` is
  still read as a fallback, and the file wins over it; on a hosted project the
  narrative stays in terafactory's own kept notes, as before.
- `terafactory install` no longer fails when BMad cannot be fetched: BMad is
  optional and the loop never uses it, so install warns with the cause and how to
  retry (`--only bmad`) or skip (`--skip bmad`), still writes the project files and
  exits 0. `--skip <framework>` is new and repeatable.
- `terafactory install` and `terafactory init` never edit an existing
  `AGENTS.md`: the block they would add is printed for you to paste. They no
  longer create `renovate.json` or an empty decisions folder under `docs`.
- A `#` inside a word of a `kanban.md` ticket title (`String#visible_length`) is
  text, not a label; a label is a whole word that starts with `#`.
- A criterion that reads as "stays the same" ("unchanged", "still works as
  before", "no regression") is put to the inspector as a keep: write a
  characterization test of today's behaviour and list it in
  `holdout/keeps.json`. A passing proof left unlisted is told how to be
  listed, and is still `INCONCLUSIVE` (`passes_on_base`); the words never make
  a keep on their own.

### Added

- A bootstrap that runs on the machine itself compares its Node.js, Python, Go,
  JDK and Ruby with the versions the project states, and checks that the
  programs its commands call (Maven, Bundler, ...) are installed. A mismatch is
  a typed `toolchain_mismatch` finding whose fix says to install the tool or
  use a sandbox.
- Docs: the README's tested stacks table gives each run's result (certified counts, baselines, which were self-certified, toolchain needs) and the cost per change.
- Docs: the quickstart's existing-project part says `--policy-ref` must be the
  default branch, that bootstrap installs in its own worktree only, and where
  signing fits; the README gains tested stacks, known limitations,
  troubleshooting, configuration and licensing sections.

### Fixed

- A BMad install that did not take (its `tea` module could not be fetched) is
  reported as failed with its cause and exits 1, instead of printing an ENOENT
  under an exit 0.
- Python installs and checks that run on the machine go into a virtual
  environment kept outside the checkout, and `pip --user` is dropped; a
  bootstrap on the host no longer writes into the machine's Python.
- Repairs that only change a sandbox image (`add_system_package`, `set_image`,
  `add_service`) are refused when the proof runs on the machine itself, since
  they do nothing there.
- A failure's signature is its message, not the stack frames under it, and
  Ruby's location prefix is dropped, so a Ruby failure names its gem.

### Not done

- A per-test report and a hidden-test runner for JavaScript projects that test
  with ava and for Ruby on minitest. Recorded under Known limitations in the
  README.
- Deciding "stays the same" criteria without the inspector's declaration.

## [0.1.0-alpha] - 2026-12-15

First release of the open edition. It is pre-v1: interfaces may change
between alpha versions.

### Added

- The loop: tracker poll (GitHub, Jira, Linear), a workspace per ticket,
  Codex app-server and ACP coding agents under permission tiers, publish
  through a git adapter, CI and review feedback, a merge queue, and typed
  stops with typed recovery.
- Proof: an evidence store, four-outcome gates (`PASS`, `FAIL`,
  `INCONCLUSIVE`, `NOT_RUN`), a trusted-policy resolver, a deterministic
  certifier that fails closed, in-toto certificates with signing, a
  hash-chained audit trail, and a provenance record for every attempt.
  Certificates can be verified offline.
- Certificate extensions: an optional `extensions` object on the
  certificate, sealed with the verdict. A verifier that does not know a
  section's extension refuses the certificate as not verified.
- The floor: an event log, a deterministic read model, a browser view per
  role with server-side authorization, and sign-in with OIDC, GitHub or
  local accounts.
- Adapters for trackers, git hosts, scanners, tests, notifications and
  secrets; local, Docker and Kubernetes runners; the Team Server image.
- The pack format and its loader, and `examples/demo-spec`, an account-free
  reference project.
