A rule proves a criterion about what the code contains, not what it does:
something removed, retired, banned or newly required. It must be false on
the code as it is now and true once the criterion holds.

- **Name the thing, not its neighbourhood.** `validate_widgets?\(` finds
  the call; `widget` finds every comment and variable that mentions it.
- **Scope `paths` to where the thing lives**, e.g. `["src/**", "app/**"]`,
  and `exclude` what may legitimately keep the word: tests that assert the
  removal, migrations, changelogs, documentation, fixtures.
- **`absent`** for a removal: no line of a matching file matches.
  **`present`** for something that must exist: at least one line matches.
- **Forbid only what the criterion forbids.** A criterion that no test
  *asserts* a field is not one that no test *mentions* it: a test checking
  the field is gone must name it. If the pattern cannot tell an assertion
  from a mention (`assert .*x-field` against `"x-field" not in tool`), the
  criterion is about what code does: write a test, not a rule.
- **A secret, token or forbidden value: match a real one, where real ones
  would be.** "No real secret is committed" forbids a value with the shape
  of a real one (its prefix *and* its length and alphabet,
  `sq0csp-[A-Za-z0-9_-]{40,}`), not a bare prefix a sample shares, and
  `exclude`s where samples and placeholders live: tests, fixtures,
  `holdout/`, `.env.example`, unless the criterion names them. Your own
  tests will use sample values; a rule that forbids them cannot hold.
- **A rule pair must be able to hold together.** If one rule needs a file
  to mention a name ("the PRD says x-field is withdrawn"), `exclude` that
  file from any rule forbidding the name.
- **Something that stays** ("the install package remains") is a `present`
  rule with `"keeps": true`: it holds before and after, and is reported as
  kept, not as proof of the change.
- **One rule per criterion.** A criterion that needs two patterns ("the call
  and its setting are gone") is usually two criteria; if not, write one
  alternation, `(validate_widget\(|WIDGET_TTL)`.
- **Check it against the workspace you are in.** It is the base: an
  `absent` rule must match here, a `present` rule must not. An `absent` rule
  over a place the change creates (a new folder or module) matches nothing
  here because there is nothing to match: it proves nothing. Prove the new
  place with a test of what it holds, and point the rule at where the
  forbidden thing lives today.

Examples:

```json
{ "schema_version": 1, "ac_id": "AC-1", "must_be": "absent", "pattern": "os\\.environ(\\.get)?\\(\\s*[\"']LEGACY_SEARCH_KEY", "paths": ["**/*.py"], "exclude": ["tests/**"] }
{ "schema_version": 1, "ac_id": "AC-2", "must_be": "absent", "pattern": "^\\s*(from|import)\\s+legacy_scraper\\b", "paths": ["**/*.py"] }
{ "schema_version": 1, "ac_id": "AC-3", "must_be": "present", "pattern": "tenant_credentials", "paths": ["schemas/**", "migrations/**"] }
```
