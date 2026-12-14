// (ADR-066 D10) — errors read from a check's output in the formats
// mypy, tsc, ruff and eslint print by default, keyed without line numbers.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { diagnosticKey, parseDiagnostics } from "../../cli/src/evidence/diagnostics.ts";

describe("parseDiagnostics (KT-208)", () => {
  it("reads mypy, tsc, ruff and eslint errors, and nothing else", () => {
    const output = [
      "api/routes/analytics.py:12: error: Incompatible types in assignment  [assignment]",
      "api/routes/analytics.py:40: note: See https://mypy.rtfd.io",
      "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "app/api.py:12:5: F401 `os` imported but unused",
      "/w/src/b.js:3:7: 'x' is assigned a value but never used. [Error/no-unused-vars]",
      "/w/src/c.js: line 4, col 1, Error - Unexpected var (no-var)",
      "/w/src/d.js:9:1: Missing semicolon. [Warning/semi]",
      "Found 21 errors in 5 files (checked 109 source files)",
    ].join("\n");
    assert.deepEqual(parseDiagnostics(output).map(diagnosticKey), [
      "api/routes/analytics.py|assignment|Incompatible types in assignment",
      "src/a.ts|TS2322|Type 'string' is not assignable to type 'number'.",
      "app/api.py|F401|`os` imported but unused",
      "/w/src/b.js|no-unused-vars|'x' is assigned a value but never used.",
      "/w/src/c.js|no-var|Unexpected var",
    ]);
  });

  it("keys a diagnostic without its line, so code added above an old error does not make it new", () => {
    const before = parseDiagnostics("app.py:10: error: Name 'x' is not defined  [name-defined]");
    const after = parseDiagnostics("app.py:25: error: Name 'x' is not defined  [name-defined]");
    assert.deepEqual(after.map(diagnosticKey), before.map(diagnosticKey));
  });
});
