// The one findings report every security adapter writes (ADR-117 D3,
// factory/adapters/security/findings.py): judging, the builder's feedback,
// suppressions, the floor and the certificate read findings only through it.

/** One finding, as the adapter wrote it: where, which rule, how much it matters, and a fingerprint that survives lines moving. */
export interface SecurityFinding {
  readonly tool: string;
  readonly rule: string;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly file: string;
  readonly line: number | null;
  readonly message: string;
  readonly fingerprint: string;
  /** The same finding wherever its file is: tool, rule and the text it matched. */
  readonly match?: string;
  /** Set by judging against the base: true when the base did not have it. */
  readonly introduced?: boolean;
  /** Introduced, but let stand by an Engineering Lead's exception. */
  readonly excepted?: boolean;
  readonly cwe?: string;
  /** A dependency's finding: the package, its version, the advisory and the version that fixes it. */
  readonly package?: string;
  readonly version?: string;
  readonly advisory?: string;
  readonly fixed_version?: string;
  readonly url?: string;
  readonly licence?: string;
}

export interface FindingsReport {
  readonly tools: readonly string[];
  /** The vulnerability database a dependency scan read, when it was made. */
  readonly db?: { readonly updated_at?: string | null; readonly update_failed?: boolean };
  /** Each scanner that ran, with the version it reported of itself. */
  readonly versions?: Readonly<Record<string, string>>;
  /** Scanners a language the change has needed, that could not run, and why. */
  readonly not_run: readonly { readonly tool: string; readonly reason: string }[];
  readonly findings: readonly SecurityFinding[];
}

const SEVERITIES: ReadonlySet<string> = new Set(["critical", "high", "medium", "low"]);

/** The report, or null when the text is not one (another tool's raw output, or unreadable). */
export function readFindingsReport(text: string): FindingsReport | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    // Not JSON: no report to read.
    return null;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return null;
  const d = doc as { schema_version?: unknown; tools?: unknown; not_run?: unknown; findings?: unknown; db?: unknown; versions?: unknown };
  if (d.schema_version !== 1 || !Array.isArray(d.findings)) return null;
  const findings = (d.findings as Partial<SecurityFinding>[]).filter((f): f is SecurityFinding => typeof f.rule === "string" && typeof f.file === "string" && typeof f.fingerprint === "string" && SEVERITIES.has(String(f.severity)));
  return {
    tools: Array.isArray(d.tools) ? d.tools.filter((t): t is string => typeof t === "string") : [],
    ...(d.db !== null && typeof d.db === "object" ? { db: d.db as FindingsReport["db"] & object } : {}),
    ...(d.versions !== null && typeof d.versions === "object" && !Array.isArray(d.versions) ? { versions: Object.fromEntries(Object.entries(d.versions as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string")) } : {}),
    not_run: Array.isArray(d.not_run) ? (d.not_run as { tool?: unknown; reason?: unknown }[]).filter((n) => typeof n.tool === "string").map((n) => ({ tool: String(n.tool), reason: String(n.reason ?? "") })) : [],
    findings,
  };
}

/** One line a person or the builder reads: where, how much it matters, which tool's rule, and what it says. */
export function findingLine(f: SecurityFinding): string {
  const where = f.package ? `${f.file}: ${f.package}${f.version ? `@${f.version}` : ""}` : `${f.file}:${f.line ?? "?"}`;
  const fix = f.fixed_version ? ` (fixed in ${f.fixed_version})` : "";
  return `${where} ${f.severity} ${f.tool}/${f.rule}: ${f.message}${fix}`.trim();
}
