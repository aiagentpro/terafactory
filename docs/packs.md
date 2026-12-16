# Writing a pack

A pack adds rules of your own to certification without changing
terafactory. It is a folder with a manifest, `pack.yaml`, and one script per
rule, called an oracle. A project pins the pack in `agentic.config.yaml`;
each oracle then runs on every change as a gate, and its result is
evidence on the certificate like any other check.

This page covers a pack kept in your own repository, pinned by a `path:`
source. The manifest's format is `factory/schema/contracts/pack.schema.yaml`;
the loader is `cli/src/packs/load.ts` and the gate runner
`cli/src/packs/oracle-gate.ts`. The open edition ships the pack format and
its loader; it ships no regulatory pack.

## When to write a pack rather than a check

A named check (`project.commands.<name>`, required as `command.<name>`) is
one command whose exit code decides. Write a pack when the rule needs more:

- a verdict with a typed record of what was found (`exports_checked`,
  `missing`) rather than only an exit code;
- a rule about the change itself, which compares the revision with its base;
- a rule that proves a named control, so the certificate reports coverage
  per control and can ask a named person to sign it off.

## The folder

```
local-packs/since-rule/
  pack.yaml                    the manifest
  oracles/since-tag.sh         the rule: runs on the unit's worktree
  schema/since-tag.evidence.yaml   the shape its result must have
```

Commit it to the default branch. A pack is read from the default branch's
checkout and never from a unit's worktree, so a change cannot alter the rule
that judges it.

## pack.yaml

```yaml
schema_version: 1
id: since-rule                       # lowercase letters, digits, hyphens
version: 0.1.0                       # the pin in agentic.config.yaml must match
engine: { min: "0.1.0" }             # terafactory versions it works with; max is optional ("<1.0.0")
permissions: [read_repo]             # read_repo, run_declared_tools, or network:<host>; never a bare wildcard
oracles:
  - id: since-tag
    gate_id: pack.since-rule.since-tag   # always pack.<pack id>.<oracle id>
    entry: oracles/since-tag.sh          # inside the pack folder; run with sh
    inputs: [index.js]                   # the files it reads, for the record
    evidence_schema: schema/since-tag.evidence.yaml
    required_by_default: true            # a project that pins the pack requires this gate
controls:
  - control_id: since.every-export
    title: Every exported function documents the release that added it
    proven_by:
      checks: [pack.since-rule.since-tag]
```

`id`, `version`, `engine` and `permissions` are required. A pack that fails
the schema, whose id or version differs from its pin, or that needs another
Terafactory version, is refused at load with a typed `pack.*` failure, and
nothing is certified until it is fixed.

A control names what proves it: oracle gates in `checks`, and optionally
named people in `attestations` (`{ rule_id, role }`, a sign-off bound to the
revision). A control with only checks is `PROVEN` when they all pass.

## The oracle

An oracle is any program `sh` can run. It runs in the unit's worktree, with
these variables set:

| Variable | Value |
|---|---|
| `TERA_PACK_DIR` | the pack's folder |
| `TERA_GATE_ID` | the gate it answers, `pack.<pack>.<oracle>` |
| `TERA_SUBJECT_COMMIT` | the revision being judged |
| `TERA_BASE_COMMIT` | the revision it is judged against; empty when there is none |
| `TERA_PACK_SETTINGS` | the project's settings for the pack as JSON (`packs.<id>.settings`, defaults filled in) |
| `TERA_PACK_DOCUMENTS` | only for a pack that declares `documents`: the kept documents as JSON |

Its last line of output must be one JSON object:

```json
{"outcome": "PASS", "summary": {"exports_checked": 2, "missing": []}}
```

`outcome` is `PASS`, `FAIL`, `INCONCLUSIVE` or `NOT_RUN`. `summary` is
checked against the oracle's `evidence_schema`, a JSON Schema in YAML:

```yaml
$schema: https://json-schema.org/draft/2020-12/schema
type: object
additionalProperties: false
required: [exports_checked, missing]
properties:
  exports_checked: { type: integer, minimum: 0 }
  missing: { type: array, items: { type: string } }
```

The gate fails closed. No JSON verdict on the last line, an unknown
outcome, a summary the schema rejects, or a run past its timeout all give
`INCONCLUSIVE` (with `reason` `untyped_verdict`, `evidence_invalid` or
`timed_out` in the record), which policy treats as not certified, never as a
pass. Output is redacted before it is kept, so a secret an oracle prints does
not reach the record.

The record is stored with the gate's other evidence: its `gate_id`, the
outcome, the oracle's `summary`, the producer (`pack <id>@<version> <entry>`)
and the subject commit.

## A worked example

The rule: every function a change adds to `index.js` needs a JSDoc block with
an `@since` line. The oracle compares `index.js` with the same file at the
base commit:

```sh
#!/bin/sh
# oracles/since-tag.sh
set -eu
node --input-type=module -e '
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const base = process.env.TERA_BASE_COMMIT;
const names = (s) => [...s.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)].map((m) => m[1]);
const now = readFileSync("index.js", "utf8");
let before = "";
if (base) { try { before = execFileSync("git", ["show", `${base}:index.js`], { encoding: "utf8" }); } catch {} }
const added = names(now).filter((n) => !names(before).includes(n));
const missing = added.filter((n) => {
  const i = now.search(new RegExp(`^export (?:async )?(?:function|const) ${n}\\b`, "m"));
  const head = now.slice(0, i).trimEnd();
  return !(head.endsWith("*/") && /@since\s+\S+/.test(head.slice(head.lastIndexOf("/**"))));
});
console.log(JSON.stringify({ outcome: missing.length ? "FAIL" : "PASS", summary: { exports_checked: added.length, missing } }));
'
```

Run by hand against a base commit and a change that adds `b` without a tag,
then with one:

```
$ TERA_BASE_COMMIT=$BASE sh local-packs/since-rule/oracles/since-tag.sh
{"outcome":"FAIL","summary":{"exports_checked":1,"missing":["b"]}}
$ TERA_BASE_COMMIT=$BASE sh local-packs/since-rule/oracles/since-tag.sh
{"outcome":"PASS","summary":{"exports_checked":1,"missing":[]}}
```

## Pinning it

In `agentic.config.yaml`:

```yaml
packs:
  since-rule:
    version: 0.1.0                     # must equal pack.yaml's version
    source: path:local-packs/since-rule   # relative to the repository root

certify:
  required_gates: [command.test_unit, pack.since-rule.since-tag]
```

`terafactory doctor` loads the pins and names a pack that cannot be read or
whose version does not match. Settings may be given as `settings:` under the
pin when the pack declares a `settings_schema`; a pack that takes none
refuses them.

A gate is required once a pack is pinned if its oracle has
`required_by_default: true` or a control of the pack names it in `checks`;
listing `pack.<pack>.<oracle>` in `certify.required_gates` requires it
explicitly, and is the way to require an oracle that is not required by
default. An oracle that is never required does not run.

## What the certificate shows

The gate is one entry in the certificate's `checks.required`:

```json
{ "gate_id": "pack.since-rule.since-tag", "outcome": "PASS", "evidence_id": "...", "evidence_digest": "..." }
```

and the pack's controls appear under `controls`, each with its framework, a
`coverage` of `PROVEN`, `NOT_PROVEN`, `NOT_ASSESSED` or `NOT_APPLICABLE`, the
gates and outcomes that give it, and any sign-offs. Coverage is evidence for
a control, never a claim of compliance.

While the gate is `FAIL`, `INCONCLUSIVE` or `NOT_RUN`, the change is not
certified. The loop reports the failure to the agent as feedback for the next
attempt, as it does for any check; `tests/loop/custom-gates-loop.test.ts`
runs exactly this, with a local pack, through the loop: the first attempt
fails the oracle, the second fixes it and certifies.
