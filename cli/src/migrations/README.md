# Schema compatibility, migration and deprecation rules

Status: v1 (W1-CONTRACT-011, frozen). Normative text: `docs/design.md`
§14.4. This directory holds the migration modules this document
requires (today `agentic-config/`: commands to checks, roles v1 to v2,
pack setup).

## Rule

Every persisted document (runtime state, events, evidence records,
certificates, provenance records, routing decisions, pack manifests)
carries a `schema_version` integer field.

- **Additive change** (a new optional field, a new enum value that
  existing readers can ignore): bump the minor version in the schema
  file's own changelog comment. `schema_version` does not change. Old
  readers keep working unmodified.
- **Breaking change** (a required field added, a field removed, a type
  changed, an enum value removed): `schema_version` increments by
  exactly 1. The change ships with all three of:
  1. a migration module here, named `<schema-name>/v<old>-to-v<new>.ts`,
     exporting a pure function `migrate(doc: OldShape): NewShape`;
  2. a compatibility fixture under `tests/fixtures/migrations/<schema-name>/`
     pairing one real `v<old>` document with its expected `v<new>` output;
  3. every consumer of the schema updated to read `v<new>` in the same
     integration train (`docs/terafactory-reset-prd.md` §10.4) — a
     schema change and its consumers never ship in separate PRs.

A frozen contract (`docs/design.md` §15) changes only through an ADR,
the schema-version decision above, updated conformance fixtures, and an
impact list of every dependent work unit (ADR-049). Implementers do not
invent a new field on a frozen schema without going through this file.

## Migration module contract

```ts
export interface Migration<Old, New> {
  readonly schema: string;       // e.g. "unit"
  readonly fromVersion: number;  // e.g. 1
  readonly toVersion: number;    // e.g. 2
  migrate(doc: Old): New;
}
```

`migrate` must be pure (no I/O, no clock, no randomness) so the
compatibility fixture is deterministic and the same migration can run
inside a test, a one-off backfill script, or lazily on read.

## Worked example

No breaking change has shipped yet. When one does, this section is
replaced with the first real example: the exact old and new shapes, the
migration function, and the fixture path — not a hypothetical one, per
principle I.4 (no speculative code for a change that hasn't happened).
