// Diagnostics in a check's output (ADR-066 D10): the errors a type
// checker or linter prints, read in the formats the common tools print by
// default (mypy, tsc, ruff, eslint's unix and compact formatters), so a
// failure can be compared with the base's run of the same check. A
// diagnostic is keyed by file, code and message, never by line: lines move
// when the change adds code above an old error. Only errors are read;
// warnings do not fail a check.

// A check that prints more than this many errors is compared on the first ones; the rest say nothing new.
const MAX_DIAGNOSTICS = 1000;

export interface Diagnostic {
  readonly file: string;
  readonly code: string | null;
  readonly message: string;
}

const FORMATS: readonly RegExp[] = [
  // mypy: app/api.py:12: error: Incompatible types in assignment  [assignment]
  /^(?<file>[^\s:][^:]*):\d+(?::\d+)?: error: (?<message>.*?)(?:\s+\[(?<code>[\w-]+)\])?$/,
  // tsc: src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.
  /^(?<file>[^\s(][^(]*)\(\d+,\d+\): error (?<code>TS\d+): (?<message>.*)$/,
  // ruff (concise): app/api.py:12:5: F401 `os` imported but unused
  /^(?<file>[^\s:][^:]*):\d+:\d+: (?<code>[A-Z]{1,4}\d{2,4}) (?<message>.*)$/,
  // eslint unix / compact: /abs/src/a.js:3:7: 'x' is assigned a value but never used. [Error/no-unused-vars]
  /^(?<file>[^\s:][^:]*):\d+:\d+: (?<message>.*?) \[Error\/(?<code>[^\]]+)\]$/,
  /^(?<file>[^\s:][^:]*): line \d+, col \d+, Error - (?<message>.*?) \((?<code>[^)]+)\)$/,
];

/** The errors in `output`, in order, each once. */
export function parseDiagnostics(output: string): Diagnostic[] {
  const found: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    for (const format of FORMATS) {
      const m = format.exec(line)?.groups;
      if (!m) continue;
      const d = { file: m["file"]!.trim(), code: m["code"] ?? null, message: m["message"]!.trim() };
      const key = diagnosticKey(d);
      if (!seen.has(key)) {
        seen.add(key);
        found.push(d);
      }
      break;
    }
    if (found.length >= MAX_DIAGNOSTICS) break;
  }
  return found;
}

/** A diagnostic's identity across two runs: file, code and message. */
export function diagnosticKey(d: Diagnostic): string {
  return `${d.file}|${d.code ?? ""}|${d.message}`;
}
