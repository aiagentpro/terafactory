// agentic.config.yaml: the fixed command kinds' shared test report becomes
// the report of the check that wrote it (ADR-066 D1). Before, one
// test_output_format / test_output_path applied to test_unit, test_e2e and
// smoke_tests; now each check carries its own. Empty commands, which ran
// nothing, are dropped: a required gate with no command stays NOT_RUN.

// The kinds that wrote the shared report, in the order it was read from.
const REPORTING_KINDS = ["test_unit", "test_e2e", "smoke_tests"] as const;
const REPORT_KEYS = new Set(["test_output_format", "test_output_path"]);
// The shared report's path when a config named a format but no path (the old default).
const OLD_DEFAULT_REPORT_PATH = "test-results.xml";

/** Whether this parsed config still has the fixed kinds' shared report keys. */
export function needsMigration(doc: unknown): boolean {
  const commands = commandsOf(doc);
  return commands !== undefined && Object.keys(commands).some((k) => REPORT_KEYS.has(k));
}

/** The config with its commands as named checks; any other config is returned unchanged. Pure: the input is not modified. */
export function migrate(doc: unknown): unknown {
  const commands = commandsOf(doc);
  if (!commands || !needsMigration(doc)) return doc;
  const format = commands["test_output_format"];
  const path = typeof commands["test_output_path"] === "string" && commands["test_output_path"] !== "" ? commands["test_output_path"] : OLD_DEFAULT_REPORT_PATH;
  const reporter = typeof format === "string" && format !== "none" ? REPORTING_KINDS.find((k) => typeof commands[k] === "string" && commands[k] !== "") : undefined;
  const checks: Record<string, unknown> = {};
  for (const [name, run] of Object.entries(commands)) {
    if (REPORT_KEYS.has(name) || run === "") continue;
    checks[name] = name === reporter ? { run, report: { format, path } } : run;
  }
  const root = doc as { project: Record<string, unknown> };
  return { ...root, project: { ...root.project, commands: checks } };
}

function commandsOf(doc: unknown): Record<string, unknown> | undefined {
  const project = (doc as { project?: unknown } | null)?.project;
  const commands = (project as { commands?: unknown } | null | undefined)?.commands;
  return commands !== null && typeof commands === "object" && !Array.isArray(commands) ? (commands as Record<string, unknown>) : undefined;
}
