A holdout test is one file per criterion under `holdout/`, named after the
criterion id, run alone by the command named for it under "How each
holdout test file is run" above. It passes only when the criterion holds,
and must fail on the code as it is now, by an assertion, not by failing to
run.

- **Through the public interface.** Call what a user or a caller would: the
  HTTP route, the exported function, the CLI. Never import a private helper
  the builder may rename; the builder never sees your test and owes it no
  names.
- **One behaviour, stated by the criterion.** Assert the "then"; set up the
  "given"; do the "when". Nothing the criterion does not say: "every
  advertised verb is live" holds when none is advertised, so never also
  assert the list is non-empty.
- **Self-contained.** Build the fixtures the test needs inside it. Use the
  project's own test helpers and conventions (`AGENTS.md`, existing tests)
  where they exist.
- **Deterministic.** No network, no clock, no ordering you do not control.
- **The project's own test command, run from a test, starts clean.** A
  criterion about what `npm test` or `pytest` reports runs it in a child
  process whose environment drops the variables your own runner set for
  its workers: under `node --test` a child `node --test` sees
  `NODE_TEST_CONTEXT` and reports to yours instead of printing, so it
  never shows a result. Keep `holdout/` out of that run: the project's
  runner collects every test file it finds, your hidden tests included,
  and a proof that runs it would start itself again without end. Pass it
  the project's own test files, or an ignore pattern for `holdout/`.

By ecosystem:

- **Python (pytest):** `holdout/AC-1_test.py` or `holdout/test_AC-1.py` as
  the project's collection pattern requires (`pytest.ini`, `pyproject.toml`
  `[tool.pytest.ini_options] python_files`). Plain `def test_...():` with
  `assert`; use the project's `conftest.py` fixtures by name.
- **JavaScript / TypeScript:** `holdout/AC-1.test.ts` (or `.js`), with the
  runner the project uses — `vitest`, `jest` or `node:test` — imported the
  way its existing tests import it. Import the module under test by the
  path its callers use.
- **Go:** `holdout/ac1_test.go` in a package that imports the module's
  public package; `func TestAC1(t *testing.T)`. Go test files must sit in
  a package directory, so make `holdout/` its own package.
- **Java / Kotlin (Maven, Gradle):** a class cannot hold a `-` or start
  with a digit, so the file is `Holdout_` and the criterion id with `_`
  for every other character, then `Test`: `AC-1` is
  `src/test/java/holdout/Holdout_AC_1Test.java` (`.kt` under
  `src/test/kotlin/holdout/`), in the module the command names, declared
  `package holdout;`, with the project's own test framework (JUnit 5,
  TestNG) as its existing tests use it.
- **C# (.NET):** the same name, `holdout/Holdout_AC_1Tests.cs`, in the
  `holdout/` folder of the test project the command runs in (a project
  compiles every file under its folder), with the project's own framework
  (xUnit, NUnit, MSTest) and a `namespace` of your choosing.
