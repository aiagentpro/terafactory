// `terafactory certify` (W2-CERT-008, design.md §9.4): recompute a subject's
// verdict from persisted evidence under the trusted policy and write the
// canonical certificate and in-toto statement. Exit 0 only for CERTIFIED;
// 1 for NOT_CERTIFIED / FAILED; 2 when certification could not run (the
// error's failure_mode is printed). Never exits 0 on an error.

import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { hostname, userInfo } from "node:os";

import { certifySubject, type Criteria, type CertifyResult } from "../certify/certify.ts";
import { captureExternalProvenance, KNOWN_AGENTS, loopProvenanceFor, writeExternalProvenance, type ExternalPr } from "../provenance/capture.ts";
import type { AgentId } from "../types/generated/vocabulary.ts";
import { callAdapter } from "../adapters/loader.ts";
import { loadConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import type { DecisionReason } from "../certify/decision-table.ts";
import { certificateHeadline, type Independence } from "../certify/label.ts";
import { publishCheckRun } from "../certify/publish.ts";
import { verifyInRepository } from "../certify/verify.ts";
import { recordsFromBranch } from "../certify/records.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import type { Certificate } from "../types/generated/certificate.ts";

const HELP = `terafactory certify — recompute and record a revision's certificate

Usage:
  terafactory certify [--subject <commit-ish>] [--policy-ref <ref>[:<path>]]
                      [--criteria <file.json>] [--identity <id>]
                      [--independent] [--pr <number>] [--hook-events <file.jsonl>]
                      [--claim-inspection different_vendor|different_session]
                      [--publish] [--json]

  --subject     revision to certify (default: HEAD)
  --policy-ref  trusted policy ref (default: the remote's default branch)
  --criteria    JSON array of acceptance criteria {ac_id, priority, check}
  --identity    verifier identity recorded in the certificate (default: user@host)
  --independent this run is a clean checkout on another runner; recorded as
                independently verified only if no evidence came from this host
  --pr          the pull request of a change made outside the loop; its body is
                read through the git adapter for a stated agent (provenance)
  --hook-events the agent's own hook output for that change: harness.hook /
                harness.activity events as JSON lines (e.g. audit export)
  --claim-inspection
                the inspection independence this change claims; the certifier
                recomputes it from the builder's and inspector's records and a
                claim they do not support is NOT_CERTIFIED
  --publish     publish the terafactory/certify Check Run through the git adapter
  --json        print the certificate and decision as JSON

Exit status: 0 CERTIFIED, 1 NOT_CERTIFIED or FAILED, 2 certification error.

  terafactory certify verify <certificate.json> [--policy-ref <ref>[:<path>]] [--records <ref>]

Verifies a certificate's signatures and evidence root against the keyring
at the trusted policy ref, then re-reads every evidence record it names
when they are in this repository: a missing, edited or substituted record
fails. With --records <ref> (e.g. origin/terafactory/records), the
certificate path and its evidence are read from the records branch, so a
fresh clone verifies with no server. Exit status: 0 verified, 1 not verified (unsigned, tampered,
unknown / revoked / out-of-window key, evidence missing or altered), 2 error.
`;

const EXIT_CERTIFIED = 0;
const EXIT_NOT_CERTIFIED = 1;
const EXIT_ERROR = 2;
const EXIT_USAGE = 64;

function flag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

export function describeReason(r: DecisionReason): string {
  switch (r.kind) {
    case "control_not_proven":
      return `control ${r.control_id} is not proven: a check it names did not pass, or an attestation it needs is not bound to this revision`;
    case "no_required_gates":
      return "policy declares no required gates";
    case "unsigned_refused":
      return "policy refuses unsigned certificates and no signer is configured";
    case "gate_fail":
      return `required gate ${r.gate_id} failed`;
    case "gate_inconclusive":
      return `required gate ${r.gate_id} was inconclusive`;
    case "gate_not_run":
      return `required gate ${r.gate_id} has no usable evidence (NOT_RUN)`;
    case "criteria_missing":
      return "the unit maps no acceptance criteria and policy (certify.criteria_missing: fail) holds it";
    case "inspection_not_independent":
      return "policy (certify.require_independent_inspection) needs a passing holdout inspection by a different session, and there is none";
    case "inspection_claim_contradicted":
      return "the claimed inspection independence is more than the builder's and inspector's records show";
    case "model_not_as_asked":
      return `policy (factory.models) asked for ${r.asked}, and the agent ran on ${r.ran}`;
    case "criterion_test_not_found":
      return `must-priority criterion ${r.ac_id}: test "${r.test}" is not in ${r.gate_id}'s results`;
    case "criterion_no_test_report":
      return `must-priority criterion ${r.ac_id}: ${r.gate_id} writes no test report (project.commands.<check>.report), so test "${r.test}" could not be checked`;
    case "criterion_not_independent":
      return `must-priority criterion ${r.ac_id}: only the builder's test "${r.test}" in ${r.gate_id} proves it, and policy (certify.criteria_proof: independent) asks for the inspector's proof`;
    case "criterion_passes_on_base":
      return `must-priority criterion ${r.ac_id}: the inspector's ${r.gate_id} proof already passed on the base, so it shows nothing about the change`;
    case "criterion_not_assessed":
      return `must-priority criterion ${r.ac_id} is not mapped to a check`;
    case "criterion_check_fail":
      return `must-priority criterion ${r.ac_id}: check ${r.gate_id} failed`;
    case "criterion_check_inconclusive":
      return `must-priority criterion ${r.ac_id}: check ${r.gate_id} was inconclusive`;
    case "criterion_check_not_run":
      return `must-priority criterion ${r.ac_id}: check ${r.gate_id} has no usable evidence`;
  }
}

export function formatCertifyResult(result: CertifyResult): string {
  const c = result.certificate;
  const lines = [
    `terafactory/certify: ${certificateHeadline(c)} — ${c.subject.commit}`,
    `policy: ${c.policy.ref} (${c.policy.digest})`,
    `certificate: ${result.paths.certificate}`,
  ];
  for (const r of result.evaluation.decision.reasons) lines.push(`  - ${describeReason(r)}`);
  for (const d of result.evaluation.dropped) lines.push(`  dropped ${d.evidence_id ?? d.path}: ${d.reason}`);
  return `${lines.join("\n")}\n`;
}

export async function runCertifyCommand(args: readonly string[], cwd: string = process.cwd()): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args[0] === "verify") return runVerify(args.slice(1), cwd);
  const criteriaPath = flag(args, "--criteria");
  let criteria: Criteria | undefined;
  if (criteriaPath) {
    try {
      criteria = JSON.parse(readFileSync(criteriaPath, "utf8")) as Criteria;
      if (!Array.isArray(criteria)) throw new Error("not a JSON array");
    } catch (cause) {
      process.stderr.write(`terafactory certify: --criteria ${criteriaPath}: ${(cause as Error).message}\n`);
      return EXIT_USAGE;
    }
  }
  const policyRef = flag(args, "--policy-ref");
  const prFlag = flag(args, "--pr");
  const claimFlag = flag(args, "--claim-inspection");
  if (claimFlag !== undefined && claimFlag !== "different_vendor" && claimFlag !== "different_session") {
    process.stderr.write(`terafactory certify: --claim-inspection takes different_vendor or different_session\n`);
    return EXIT_USAGE;
  }
  const claimed: Independence | undefined = claimFlag;
  if (prFlag !== undefined && !/^[1-9]\d*$/.test(prFlag)) {
    process.stderr.write(`terafactory certify: --pr takes a pull request number\n`);
    return EXIT_USAGE;
  }
  try {
    const pr = prFlag !== undefined ? await readPr(cwd, Number(prFlag)) : undefined;
    const hookFile = flag(args, "--hook-events");
    const hookAgents = hookFile !== undefined ? agentsInHookEvents(readFileSync(hookFile, "utf8")) : [];
    let captured: { completeness: string; agent: string | null; sources: readonly string[]; path: string } | undefined;
    // A change the loop made carries its own complete record; any other is reconstructed honestly (FR-PROV-02).
    const provenanceOf = (subject: { readonly commit: string; readonly base: string }) => {
      const own = loopProvenanceFor(cwd, subject.commit);
      if (own) return own;
      const { record, sources } = captureExternalProvenance({ repoRoot: cwd, subject, hookAgents, ...(pr ? { pr } : {}) });
      const written = writeExternalProvenance(cwd, subject.commit, record);
      captured = { completeness: record.completeness, agent: record.agent?.id ?? null, sources, path: relative(cwd, written.path) };
      return { completeness: record.completeness, record_digest: written.digest };
    };
    // A loop-made change is inspected as its run recorded; a claim is checked against that, never taken as it.
    const inspectionOf = (subject: { readonly commit: string }) => {
      const recorded = loopProvenanceFor(cwd, subject.commit)?.inspection;
      return recorded || claimed ? { ...(recorded ?? {}), ...(claimed ? { claimed } : {}) } : undefined;
    };
    const result = await certifySubject(flag(args, "--subject") ?? "HEAD", {
      provenanceOf,
      inspectionOf,
      repoRoot: cwd,
      verifierIdentity: flag(args, "--identity") ?? `${userInfo().username}@${hostname()}`,
      declaredIndependent: args.includes("--independent"),
      ...(policyRef ? { policyRef } : {}),
      ...(criteria ? { criteria } : {}),
    });
    const published = args.includes("--publish")
      ? await publishCheckRun({
          repoRoot: cwd,
          gitHost: result.policy.config.project.git_host,
          certificate: result.certificate,
          reasons: result.evaluation.decision.reasons.map(describeReason),
        })
      : undefined;
    process.stdout.write(args.includes("--json")
      ? `${JSON.stringify({ certificate: result.certificate, reasons: result.evaluation.decision.reasons, dropped: result.evaluation.dropped, paths: result.paths, ...(captured ? { provenance_capture: captured } : {}), ...(published ? { published } : {}) }, null, 2)}\n`
      : formatCertifyResult(result) + (captured ? `${capturedLine(captured)}\n` : "") + (published ? `check run: ${published.kind === "published" ? published.htmlUrl ?? "published" : "git host not configured"}\n` : ""));
    return result.certificate.verdict === "CERTIFIED" ? EXIT_CERTIFIED : EXIT_NOT_CERTIFIED;
  } catch (cause) {
    const failureMode = (cause as { failure_mode?: string }).failure_mode ?? "certify.error";
    process.stderr.write(`terafactory certify: ${failureMode}: ${(cause as Error).message}\n`);
    return EXIT_ERROR;
  }
}

async function runVerify(args: readonly string[], cwd: string): Promise<number> {
  const path = args[0];
  if (!path || path.startsWith("-")) {
    process.stderr.write(HELP);
    return EXIT_USAGE;
  }
  try {
    // From the records branch: the certificate and its evidence as committed there, nothing else needed.
    const recordsRef = flag(args, "--records");
    let records: ReturnType<typeof recordsFromBranch> | undefined;
    let certificate: unknown;
    try {
      records = recordsRef ? recordsFromBranch(cwd, recordsRef, path) : undefined;
      certificate = records ? records.certificate : JSON.parse(readFileSync(path, "utf8"));
    } catch (cause) {
      process.stderr.write(`terafactory certify verify: ${path}: ${(cause as Error).message}\n`);
      return EXIT_USAGE;
    }
    try {
      return await verifyCertificateFile(certificate, path, cwd, args, records?.root);
    } finally {
      records?.cleanup();
    }
  } catch (cause) {
    const failureMode = (cause as { failure_mode?: string }).failure_mode ?? "certify.error";
    process.stderr.write(`terafactory certify verify: ${failureMode}: ${(cause as Error).message}\n`);
    return EXIT_ERROR;
  }
}

async function verifyCertificateFile(certificate: unknown, path: string, cwd: string, args: readonly string[], recordsRoot?: string): Promise<number> {
  const shape = contractValidator().check("certificate.schema.yaml", certificate);
  if (!shape.ok) {
    process.stdout.write(`terafactory/certify verify: NOT VERIFIED — malformed certificate: ${describeContractErrors(shape.errors)}\n`);
    return EXIT_NOT_CERTIFIED;
  }
  const cert = certificate as Certificate;
  // A certificate kept in this repository, or on its records branch, was written with its evidence there, so that evidence must still be there.
  const ownCertificate = recordsRoot !== undefined || !relative(join(cwd, ".terafactory", "certificates"), resolve(cwd, path)).startsWith("..");
  const result = await verifyInRepository(cwd, cert, ownCertificate, flag(args, "--policy-ref"), recordsRoot);
  if (!result.verified) {
    process.stdout.write(`terafactory/certify verify: NOT VERIFIED — ${result.reason}\n`);
    return EXIT_NOT_CERTIFIED;
  }
  process.stdout.write(`terafactory/certify verify: VERIFIED — ${certificateHeadline(cert)} — signed by ${result.key_id}\n` +
    (result.evidence.kind === "intact" ? `evidence: ${result.evidence.checked} record(s) re-checked, intact\n` : "evidence: not in this repository — the certificate and its signature were verified, the evidence files were not\n"));
  return EXIT_CERTIFIED;
}

/** One line on how much of the change's provenance could be recovered, and from what. */
function capturedLine(c: { completeness: string; agent: string | null; sources: readonly string[]; path: string }): string {
  const why = c.agent ? `agent ${c.agent}, named by ${c.sources.map((s) => s.replace(/_/g, " ")).join(", ")}` : c.sources.length > 1 ? "several agents are named, so none is recorded" : "nothing names an agent";
  return `provenance: ${c.completeness} (made outside the loop; ${why}) — ${c.path}`;
}

// A PR read is one host API call; the loader's default budget.
const PR_READ_TIMEOUT_MS = 60_000;

/** The PR's number, body and author through the git adapter; nothing when no git host is configured. */
async function readPr(cwd: string, number: number): Promise<ExternalPr> {
  const config = await loadConfig(cwd, terafactoryRoot());
  if (config.project.git_host === "none") return { number };
  const r = await callAdapter({ category: "git", impl: config.project.git_host, fn: "tera_git_pr_view", args: [String(number), "number,body,author"], repoRoot: cwd, timeoutMs: PR_READ_TIMEOUT_MS });
  const body = r.parsed as { ok?: boolean; pr?: { body?: string; author?: { login?: string } }; body?: string; author?: { login?: string } } | undefined;
  if (body?.ok !== true) return { number };
  const pr = body.pr ?? body;
  return { number, body: typeof pr.body === "string" ? pr.body : null, author: pr.author?.login ?? null };
}

const HOOK_EVENT_TYPES: ReadonlySet<string> = new Set(["harness.hook", "harness.activity"]);

/** The agents a hook log's harness events were written by: the actor of each harness.hook / harness.activity line. */
export function agentsInHookEvents(jsonl: string): AgentId[] {
  const ids = new Set<AgentId>();
  for (const line of jsonl.split("\n")) {
    if (line.trim() === "") continue;
    const e = JSON.parse(line) as { type?: string; actor?: { kind?: string; id?: string } };
    if (e.type && HOOK_EVENT_TYPES.has(e.type) && e.actor?.kind === "harness" && typeof e.actor.id === "string" && KNOWN_AGENTS.has(e.actor.id)) ids.add(e.actor.id as AgentId);
  }
  return [...ids].sort();
}

