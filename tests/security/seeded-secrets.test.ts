// W12-AUDIT-002, FR-AUDIT-02, principle B — seeded secrets across
// every artifact and surface produce zero leaks. Three secrets are seeded:
// one in an env var whose name marks it secret, one in the consumer's .env
// under an innocuous name (the configured secret store), and one
// secret-shaped literal in untrusted input. Each is pushed through the real
// writer of every persisted artifact and every outbound or displayed
// surface; then every file and every captured output is scanned.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { writeHaltLogEntry } from "../../cli/src/audit/halt-log-writer.ts";
import { certifySubject } from "../../cli/src/certify/certify.ts";
import { policyDigestOf } from "../../cli/src/certify/policy-ref.ts";
import { publishCheckRun } from "../../cli/src/certify/publish.ts";
import { applyDotEnvToProcess } from "../../cli/src/config/dotenv.ts";
import { ingestCheckRuns } from "../../cli/src/evidence/ci-ingest.ts";
import { runGate } from "../../cli/src/evidence/gate.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { writeRetryPrompt } from "../../cli/src/loop/run-until-merged.ts";
import { writeTraceabilityReport } from "../../cli/src/loop/traceability.ts";
import { recordLearning } from "../../cli/src/memory/record-learning.ts";
import { exportSpans } from "../../cli/src/runtime/otel-exporter.ts";
import { tracer } from "../../cli/src/runtime/telemetry.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { buildStatusRecord, writeBack } from "../../cli/src/services/writeback.ts";
import { draft } from "../evidence/helpers.ts";
import { commitFile, git, originClone, policyYaml } from "../certify/git-fixture.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const CHECKS_FIXTURE = resolve(REPO, "tests", "evidence", "fixtures");
const OTEL_FIXTURE = resolve(import.meta.dirname, "fixtures", "otel-record.sh");

const NAMED = "seeded-named-token-7f3a9c1e5b";
const STORE = "https://svc.example/hook?k=seeded-dotenv-value-4d2b8e";
const SHAPED = "ghp_" + "Q".repeat(36);
const SECRETS = [NAMED, STORE, SHAPED];
const ALL = `token=${NAMED} url=${STORE} gh=${SHAPED}`;
const WRITER = { kind: "system" as const, component: "security-test" };

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const p = join(dir, entry);
    if (entry === ".git") return [];
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

function leaks(text: string): string[] {
  return SECRETS.filter((s) => text.includes(s));
}

describe("seeded secrets across every artifact and surface (FR-AUDIT-02)", () => {
  it("leak nowhere", async () => {
    const f = originClone(policyYaml(["test.unit"]));
    const root = f.clone;
    const outside = mkdtempSync(join(tmpdir(), "tera-seeded-out-"));
    const previous = process.env.TERA_TEST_API_TOKEN;
    process.env.TERA_TEST_API_TOKEN = NAMED;
    try {
      // The consumer's configured secret store.
      writeFileSync(join(root, ".env"), `SERVICE_HOOK=${STORE}\n`);
      applyDotEnvToProcess(root);
      const surfaces: Record<string, string[]> = {};
      const mark = (name: string, ...paths: string[]) => (surfaces[name] = paths);

      // Halt log.
      mark("halt log", writeHaltLogEntry(root, { failureMode: "git_error", traceId: "trace-s", context: { run_id: "RUN-S", unit_id: "U", detail: `push failed: ${ALL}` } }));

      // Event log and its projections.
      const runDir = join(runtimeDir(root), "runs", "RUN-S");
      const registry = RunRegistry.create(runDir, "unit/U", WRITER, undefined, { runId: "RUN-S" });
      registry.recordUnitEvent("U", "learn.failed", { workflow: "unit", terminal_outcome: "HALT", failure_mode: "learn.write_failed", detail: ALL }, WRITER);
      mark("event log", join(runDir, "events.jsonl"));

      // Evidence: a producer-supplied summary and command, and a gate that throws.
      const store = new EvidenceStore({ repoRoot: root, commitCopy: true });
      const head = commitFile(root, "src/a.ts", "a\n", "change");
      const subject = { commit: head, tree: git(root, "rev-parse", "HEAD^{tree}"), base: f.mainCommit };
      const policyDigest = policyDigestOf(policyYaml(["test.unit"]));
      const record = store.write(draft({ gate_id: "test.unit", subject, producer: { ...draft().producer, command: `curl -H "Authorization: token ${NAMED}"`, policy_digest: policyDigest }, summary: { note: ALL }, finished_at: new Date().toISOString() }));
      const thrown = await runGate(store, (({ outcome: _o, started_at: _s, finished_at: _f, ...rest }) => rest)(draft({ gate_id: "lint", subject })), async () => {
        throw new Error(`tool crashed: ${ALL}`);
      });
      mark("evidence", join(store.root, subject.tree, "test.unit", `${record.evidence_id}.yaml`), join(store.root, subject.tree, "lint", `${thrown.evidence_id}.yaml`));

      // CI check-run logs.
      const logDir = join(outside, "logs");
      mkdirSync(logDir);
      writeFileSync(join(logDir, "91.log"), `step 3: ${ALL}\n`);
      writeFileSync(join(outside, "runs.json"), JSON.stringify([{ id: 91, name: "ci", head_sha: subject.commit, status: "completed", conclusion: "success", started_at: "2026-09-25T10:00:00Z", completed_at: "2026-09-25T10:01:00Z", details_url: null, html_url: null, app: "ci" }]));
      process.env.FAKE_CHECK_RUNS_JSON = join(outside, "runs.json");
      process.env.FAKE_LOG_DIR = logDir;
      const ingested = await ingestCheckRuns({ repoRoot: root, store, gitHost: "checks", adapterRoot: CHECKS_FIXTURE, subject, runId: "RUN-S", unitId: "U", policyDigest, requiredGates: [], freshnessTtlS: 3600 });
      mark("ci log blob", store.blobPath(ingested.kind === "ingested" ? ingested.records[0]!.artifacts![0]!.digest : "")!);

      // Institutional memory.
      assert.equal(recordLearning({ consumerRoot: root, delta: { workflow: "unit", traceId: "trace-s", date: "2026-09-25", outcome: "HALT", failureMode: "git_error", notes: ALL } }).kind, "recorded");
      mark("memory", join(root, "AGENTS.memory.md"), join(root, "project-context.md"));

      // Retry prompt carrying CI feedback, and the traceability report.
      const attemptDir = join(runDir, "attempts", "U", "1");
      mkdirSync(attemptDir, { recursive: true });
      writeFileSync(join(attemptDir, "prompt.md"), "original");
      mark("retry prompt", writeRetryPrompt(join(attemptDir, "prompt.md"), "original", `CI said: ${ALL}`, 2));
      mark("traceability", writeTraceabilityReport(runDir, { schema_version: 1, unit_id: "U", outcome: "PASS", reason: "all_must_covered", must_total: 1, must_covered: 1, coverage: 1, entries: [{ ac_id: "AC1", priority: "must", check: "test.unit", check_ref: ALL, status: "covered" }], uncovered_must: [] }));

      // Certificate: verifier identity, and an origin URL carrying a token.
      git(root, "remote", "set-url", "origin", `https://ci:${SHAPED}@git.example/org/demo.git`);
      const cert = await certifySubject("HEAD", { repoRoot: root, verifierIdentity: `ci-${NAMED}`, policyRef: "refs/remotes/origin/main" });
      mark("certificate", cert.paths.certificate, cert.paths.statement);

      // Outbound: the Check Run summary and the tracker status comment.
      process.env.FAKE_PUBLISH_DIR = outside;
      await publishCheckRun({ repoRoot: root, gitHost: "checks", adapterRoot: CHECKS_FIXTURE, certificate: cert.certificate, reasons: [ALL] });
      mark("check run", join(outside, "summary.md"));
      await writeBack({ trackerImpl: "none", issueKey: "DEMO-1", identifier: "DEMO-1", record: buildStatusRecord({ registry, unitId: "U", branch: `tera/${NAMED}`, prUrl: STORE }), registry, writer: WRITER, repoRoot: root, terafactoryRoot: REPO, env: { ...process.env, TERA_ROOT: root } });
      const statusFiles = filesUnder(root).filter((p) => p.includes(`${join("status", "DEMO-1")}`));
      assert.equal(statusFiles.length, 1, "tracker status comment written");
      mark("tracker status", ...statusFiles);

      // Telemetry spans.
      process.env.TERA_TEST_OTEL_OUT = join(outside, "spans.jsonl");
      tracer.endSpan(tracer.startSpan("gate", { note: ALL }), "error", ALL);
      await exportSpans(OTEL_FIXTURE);
      mark("otel", join(outside, "spans.jsonl"));

      // Display: a CLI error that echoes untrusted input, through the real binary.
      const cli = spawnSync(process.execPath, [join(REPO, "cli", "bin", "terafactory.mjs"), "certify", "--subject", `x${SHAPED}`, "--identity", NAMED], { cwd: root, encoding: "utf8", env: { ...process.env } });
      assert.equal(cli.status, 2, cli.stderr);
      const cliOutput = cli.stdout + cli.stderr;

      // Every surface was written and shows the redaction marker — the scan below is not vacuous.
      for (const [name, paths] of Object.entries(surfaces)) {
        const text = paths.map((p) => readFileSync(p, "utf8")).join("\n");
        assert.match(text, /\[REDACTED\]/, `${name} was not exercised with a secret`);
      }
      assert.match(cliOutput, /\[REDACTED\]/, "CLI output was not exercised with a secret");

      const found: string[] = [];
      for (const file of [...filesUnder(root), ...filesUnder(outside)]) {
        if (file === join(root, ".env") || file.startsWith(logDir) || file === join(outside, "runs.json")) continue;
        for (const s of leaks(readFileSync(file, "utf8"))) found.push(`${file.slice(root.length)}: ${s.slice(0, 12)}…`);
      }
      for (const s of leaks(cliOutput)) found.push(`CLI output: ${s.slice(0, 12)}…`);
      assert.deepEqual(found, []);
    } finally {
      for (const k of ["FAKE_CHECK_RUNS_JSON", "FAKE_LOG_DIR", "FAKE_PUBLISH_DIR", "TERA_TEST_OTEL_OUT"]) delete process.env[k];
      if (previous === undefined) delete process.env.TERA_TEST_API_TOKEN;
      else process.env.TERA_TEST_API_TOKEN = previous;
      delete process.env.SERVICE_HOOK;
      f.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
