// Pack oracles as gates (design §12.3, FR-PACK-02): a required gate
// `pack.<pack>.<oracle>` runs its oracle's entry from the pack's own
// directory on the unit's worktree and leaves one evidence record, treated
// like any core gate's. The oracle must state a typed verdict — its last
// line of output, `{"outcome": "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN",
// "summary": {...}}` — and its summary must match the pack's evidence
// schema; anything else is INCONCLUSIVE, never a pass.

import { join } from "node:path";

import { currentEnvironment, environmentFingerprint } from "../evidence/binding.ts";
import { runShell, shellQuote, type CommandGateOptions } from "../evidence/command-gate.ts";
import { runGate, type GateRunResult } from "../evidence/gate.ts";
import { isGateOutcome } from "../evidence/outcome.ts";
import { redactText } from "../harness/redaction.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import { SchemaValidator } from "../schema/validator.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { Oracle } from "../types/generated/pack.ts";
import { documentsForOracle } from "./documents.ts";
import { packDirInContainer, type LoadedPack } from "./load.ts";

export const PACK_GATE_PREFIX = "pack.";
// Output kept in the record when an oracle states no verdict, to say why.
const OUTPUT_TAIL_CHARS = 2_000;

/** The required gates packs own, in policy order, with the oracle and pack behind each. */
export function packGates(opts: Pick<CommandGateOptions, "policy">): { readonly gateId: string; readonly pack: LoadedPack; readonly oracle: Oracle }[] {
  const packs = opts.policy.config.packs ?? [];
  return opts.policy.config.certify.required_gates.filter((g) => g.startsWith(PACK_GATE_PREFIX)).flatMap((gateId) => {
    const pack = packs.find((p) => p.oracles.some((o) => o.gate_id === gateId));
    const oracle = pack?.oracles.find((o) => o.gate_id === gateId);
    return pack && oracle ? [{ gateId, pack, oracle }] : [];
  });
}

/** The verdict an oracle stated on its last JSON line, or null when it stated none. */
export function statedVerdict(output: string): { readonly outcome: string; readonly summary?: Record<string, unknown> } | null {
  for (const line of output.trimEnd().split("\n").reverse()) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const v = JSON.parse(line) as { outcome?: unknown; summary?: unknown };
      if (typeof v.outcome !== "string") return null;
      return { outcome: v.outcome, ...(v.summary && typeof v.summary === "object" && !Array.isArray(v.summary) ? { summary: v.summary as Record<string, unknown> } : {}) };
    } catch {
      // A line that only starts like JSON is output, not the verdict.
      return null;
    }
  }
  return null;
}

/** Runs every required pack gate on the worktree and returns their evidence records as persisted. */
export async function runPackGates(opts: CommandGateOptions): Promise<readonly EvidenceRecord[]> {
  const environmentId = environmentFingerprint(currentEnvironment());
  const records: EvidenceRecord[] = [];
  for (const { gateId, pack, oracle } of packGates(opts).filter((g) => !opts.only || opts.only.includes(g.gateId))) {
    // In a container (a runner's or the checks container) the pack is at its mounted path, and its inputs ride on the command:
    // the container gets the variables it is told, not this process's environment.
    const dir = opts.exec ? packDirInContainer(pack.dir) : pack.dir;
    const inputs = Object.entries(oracleEnv(opts, pack, oracle, dir)).map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ");
    const command = `${inputs} sh ${shellQuote(join(dir, oracle.entry))}`;
    records.push(await runGate(
      opts.store,
      {
        ...(opts.traceId !== undefined ? { trace_id: opts.traceId } : {}),
        run_id: opts.runId, unit_id: opts.unitId, attempt_no: opts.attemptNo, station: opts.station ?? "builder", gate_id: gateId, required: true, subject: opts.subject,
        producer: { command: `pack ${pack.id}@${pack.version} ${oracle.entry}`, tool: { name: "terafactory", version: terafactoryVersion() }, environment_id: environmentId, policy_digest: opts.policy.digest },
        inputs: [],
        freshness_ttl_s: opts.policy.config.certify.freshness_ttl_s,
      },
      () => execute(opts, pack, oracle, command),
    ));
  }
  return records;
}

/** What an oracle is told: where its pack is, which gate it answers, the revisions to judge, the project's settings for the pack, and where its documents are (ADR-099). */
function oracleEnv(opts: CommandGateOptions, pack: LoadedPack, oracle: Oracle, dir: string): Record<string, string> {
  return {
    TERA_PACK_DIR: dir, TERA_GATE_ID: oracle.gate_id, TERA_SUBJECT_COMMIT: opts.subject.commit, TERA_BASE_COMMIT: opts.subject.base ?? "", TERA_PACK_SETTINGS: JSON.stringify(pack.settings),
    ...((pack.manifest.documents ?? []).length > 0 ? { TERA_PACK_DOCUMENTS: JSON.stringify(documentsForOracle(pack, opts.subject.commit)) } : {}),
  };
}

async function execute(opts: CommandGateOptions, pack: LoadedPack, oracle: Oracle, command: string): Promise<GateRunResult> {
  const env = { ...(opts.env ?? process.env), ...oracleEnv(opts, pack, oracle, pack.dir) };
  const run = await (opts.exec ?? runShell)(command, opts.worktree, opts.timeoutMs, env);
  const output = redactText(run.output);
  if (run.timedOut) return { outcome: "INCONCLUSIVE", summary: { reason: "timed_out" } };
  const verdict = statedVerdict(output);
  if (!verdict || !isGateOutcome(verdict.outcome)) return { outcome: "INCONCLUSIVE", summary: { reason: "untyped_verdict", detail: output.slice(-OUTPUT_TAIL_CHARS) } };
  const summary = verdict.summary ?? {};
  const valid = await new SchemaValidator(pack.dir).validateFile(join(pack.dir, oracle.evidence_schema), summary).catch((err: unknown) => ({ ok: false as const, failure: { schema: oracle.evidence_schema, errors: [{ message: (err as Error).message }] } }));
  if (!valid.ok) return { outcome: "INCONCLUSIVE", summary: { reason: "evidence_invalid", detail: valid.failure.errors.map((e) => e.message ?? "").join("; ").slice(0, OUTPUT_TAIL_CHARS) } };
  return { outcome: verdict.outcome, summary: JSON.parse(redactText(JSON.stringify(summary))) as Record<string, unknown> };
}
