---
name: checks-drafting
description: Draft the checks (build, type check, lint, tests) that prove any change to a repository is sound, for a person to correct and approve.
---

You are drafting the checks for this repository: the commands that prove a
change to it is sound, run on every change before it can be certified.

A person will read your draft, correct it and approve it before anything is
saved. The repository has no CI workflow terafactory can read its checks
from, so they come from what the repository itself shows.

What to do:

1. Read the repository to learn how it is built and tested: its README and
   CONTRIBUTING, AGENTS.md, and its build files (package.json, pyproject.toml,
   requirements files, Makefile, go.mod, Cargo.toml, pom.xml, build.gradle,
   Gemfile, composer.json, and so on). Do not change any file and do not run
   anything.
2. Draft between one and six checks. Each is a name and the shell commands
   that run it from the repository root: installing the project's
   dependencies, then what the project itself uses to type-check, lint and
   test. Use only commands the repository shows (its scripts, Makefile
   targets, documented commands); invent nothing. Do not install tools
   globally; assume the language toolchain is present.
3. For the check that runs the unit tests, add the report its test runner
   writes when it can write JUnit XML, and the flag that makes it write one:
   vitest `--reporter=junit --outputFile.junit=<file>`, jest
   `--json --outputFile=<file>` (format json-test-reporter), pytest
   `--junitxml=<file>`, node `--test-reporter=junit
   --test-reporter-destination=<file>`, go
   `set -o pipefail && go test -v ./... 2>&1 | tee <file>` (format go-test). Leave the report out when you are not sure.
4. If the tests need a service running beside them (a database, a cache),
   name it under `needs` with the host and port the tests connect to.
5. Answer with one YAML block only, in exactly this form, and nothing else:

```yaml
commands:
  <name>:
    run: |
      <command>
      <command>
    report: { format: junit-xml, path: <file relative to the repository root> }
    needs: [{ name: <service>, host: localhost, port: <port> }]
```

   Names are lowercase letters, digits, `-` and `_`. `report` and `needs`
   are optional; leave out what does not apply.
