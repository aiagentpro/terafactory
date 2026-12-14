// `terafactory export` and `terafactory export verify` (design.md §13.5,
// FR-FLOOR-05): the same export service the floor calls, written to files,
// and the offline check an auditor runs on a file they were sent.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { AuthzDeniedError, PERSONAS } from "../floor/authz.ts";
import { subjectFor } from "../floor/relationships.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import { buildExport, ExportError, verifyExport } from "../services/export.ts";
import { newTraceId } from "../runtime/runtime-state.ts";
import { cliIdentity } from "./control.ts";
import type { Persona } from "../types/generated/vocabulary.ts";

export const EXPORT_HELP = `terafactory export — a self-contained, verifiable report for an audience

Usage:
  terafactory export --run <run_id> [--unit <unit_id>] --audience <role> [--out <dir>]
  terafactory export verify <file.html> [--repo <dir>]

<role> is one of: ${PERSONAS.join(", ")}. The report carries only what that
audience could read on the floor. It is written as <export_id>.html and
<export_id>.json under --out (default .terafactory/artifacts/exports).
verify checks the embedded content hash and, in a clone of the repository,
every evidence digest and the certificate digest.
`;

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

export function runExportCommand(args: readonly string[], root = process.cwd()): number {
  if (args.includes("--help") || args.includes("-h")) return process.stdout.write(EXPORT_HELP), 0;
  if (args[0] === "verify") {
    const file = args[1];
    if (!file) return process.stderr.write(EXPORT_HELP), 2;
    let findings;
    try {
      findings = verifyExport(readFileSync(file, "utf8"), resolve(flag(args, "--repo") ?? root));
    } catch (e) {
      process.stderr.write(`terafactory export verify: ${(e as Error).message}\n`);
      return 2;
    }
    for (const f of findings) process.stdout.write(`${f.ok ? "ok  " : "FAIL"} ${f.check}: ${f.detail}\n`);
    const ok = findings.every((f) => f.ok);
    process.stdout.write(ok ? "terafactory export verify: VERIFIED\n" : "terafactory export verify: NOT VERIFIED\n");
    return ok ? 0 : 1;
  }
  const runId = flag(args, "--run");
  const audience = flag(args, "--audience");
  if (!runId || !audience || !PERSONAS.includes(audience as Persona)) return process.stderr.write(EXPORT_HELP), 2;
  const unitId = flag(args, "--unit");
  const who = cliIdentity();
  const events = loadFactoryEvents(root);
  const state = projectFactoryState(events, { now: new Date() });
  try {
    const out = buildExport({ consumerRoot: root, runId, ...(unitId ? { unitId } : {}), audience: audience as Persona, exporter: who, exporterSubject: subjectFor(who, state, runId), state, events, now: new Date(), exportId: `export-${newTraceId()}` });
    const dir = resolve(flag(args, "--out") ?? join(root, ".terafactory", "artifacts", "exports"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, out.fileName), out.html);
    writeFileSync(join(dir, `${out.sidecar.export_id}.json`), `${JSON.stringify(out.sidecar, null, 2)}\n`);
    recordOperatorAction(root, who, { runId, unitId: unitId ?? null, action: "export", target: `${audience}:${out.sidecar.export_id}`, outcome: out.sidecar.redaction_applied ? "exported with redaction" : "exported" });
    process.stdout.write(`Exported ${join(dir, out.fileName)} for the ${audience} audience${out.report.withheld.length > 0 ? `, without ${out.report.withheld.join(", ")}` : ""}.\n`);
    return 0;
  } catch (e) {
    if (e instanceof AuthzDeniedError || e instanceof ExportError) {
      process.stderr.write(`${e.failure_mode}: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
}
