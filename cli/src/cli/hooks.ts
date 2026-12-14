// `terafactory hooks ingest --run <run> --unit <unit> --agent <agent> [--hook <name>]`
//: reads one hook event as JSON on stdin and appends it to the
// run's chained event log. With --hook it is a harness.hook named <name>
// (its `text`, if any, redacted); without, a harness.activity
// `{kind, text}`. Anything that does not fit the event's schema is refused
// with audit.invalid_event and nothing is written. Exit 0 appended, 2
// refused, 64 usage.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RunRegistry } from "../loop/run-registry.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { redactText } from "../harness/redaction.ts";
import { ACTIVITY_MAX_CHARS } from "../harness/activity.ts";

const USAGE = "usage: terafactory hooks ingest --run <run_id> --unit <unit_id> --agent <agent> [--hook <name>] < event.json\n";

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const oneLine = (s: string): string => {
  const t = redactText(s).replace(/\s+/g, " ").trim();
  return t.length > ACTIVITY_MAX_CHARS ? `${t.slice(0, ACTIVITY_MAX_CHARS - 1)}…` : t;
};

export async function runHooksCommand(args: readonly string[], stdin: () => string = () => readFileSync(0, "utf8")): Promise<number> {
  if (args[0] !== "ingest") {
    process.stderr.write(USAGE);
    return 64;
  }
  const runId = flag(args, "--run");
  const unitId = flag(args, "--unit");
  const agent = flag(args, "--agent");
  const hook = flag(args, "--hook");
  if (!runId || !unitId || !agent || !/^[A-Za-z0-9._-]+$/.test(runId)) {
    process.stderr.write(USAGE);
    return 64;
  }
  let body: unknown;
  try {
    const raw = stdin().trim();
    body = raw === "" ? {} : JSON.parse(raw);
  } catch (err) {
    return refuse(`the hook event is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const fields = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const text = typeof fields["text"] === "string" ? oneLine(fields["text"]) : undefined;
  const writer = { kind: "harness" as const, component: agent };
  try {
    const registry = RunRegistry.resume(join(runtimeDir(process.cwd()), "runs", runId));
    if (hook !== undefined) registry.recordUnitEvent(unitId, "harness.hook", { hook_name: hook, ...(text ? { text } : {}) }, writer);
    else registry.recordUnitEvent(unitId, "harness.activity", { kind: fields["kind"] as never, text: text as never }, writer);
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
  return 0;
}

function refuse(detail: string): number {
  process.stdout.write(`${JSON.stringify({ ok: false, failure_mode: "audit.invalid_event", detail: redactText(detail) })}\n`);
  return 2;
}
