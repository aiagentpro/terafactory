// the scanners terafactory ships run as policy gates. Each required
// security.* or test.e2e gate runs its adapter on the unit's worktree and
// leaves one evidence record; a missing tool, an adapter error or an
// unreadable report never passes; a finding at or above security.fail_at
// fails with the findings named for the agent, a secret's value never among
// them. Fake opengrep and gitleaks on PATH, writing those tools' own reports,
// drive the real adapter scripts and their shared findings report (ADR-117).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { adapterOutcome, findingsAtOrAbove, runAdapterGates, topFindings } from "../../cli/src/evidence/adapter-gate.ts";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { spawnSync } from "node:child_process";
import { COMMIT, newStore, POLICY_DIGEST, tempRepo } from "./helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const SECRET = "AKIA" + "IOSFODNN7EXAMPLE";
const OPENGREP_FINDING = { results: [{ path: "src/db.ts", start: { line: 12 }, check_id: "rules.javascript.sql-injection", extra: { severity: "ERROR", message: "user input reaches a query" } }], errors: [] };

async function policy(security: string, gates: readonly string[]): Promise<TrustedPolicy> {
  const text = `project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nsecurity:\n${security}\ncertify:\n  required_gates: [${gates.join(", ")}]\n`;
  return { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(text, REPO_ROOT) };
}

/**
 * A bin directory holding fake tools: `opengrep` writes `opengrepOut` to its --output path, `gitleaks` writes
 * `leaksOut` to its --report-path, each only for the change's tree (the one holding src/changed.ts); the base's
 * tree gets `clean`, so what they report is what the change introduced.
 */
function fakeTools(opengrepOut: string | null, leaksOut: string | null): string {
  const bin = mkdtempSync(join(tmpdir(), "tera-fake-tools-"));
  const clean = (flag: string) => (flag === "--output" ? '{"results":[],"errors":[]}' : "[]");
  const writer = (flag: string, body: string) => `#!/bin/sh\nout=""; prev=""; changed=""; for a in "$@"; do [ "$prev" = "${flag}" ] && out="$a"; [ -f "$a/src/changed.ts" ] && changed=1; prev="$a"; done\nif [ -n "$changed" ]; then cat > "$out" <<'JSON'\n${body}\nJSON\nelse printf '%s' '${clean(flag)}' > "$out"; fi\n`;
  if (opengrepOut !== null) {
    writeFileSync(join(bin, "opengrep"), writer("--output", opengrepOut));
    chmodSync(join(bin, "opengrep"), 0o755);
  }
  if (leaksOut !== null) {
    writeFileSync(join(bin, "gitleaks"), writer("--report-path", leaksOut));
    chmodSync(join(bin, "gitleaks"), 0o755);
  }
  return bin;
}

async function run(p: TrustedPolicy, bin: string | null) {
  const repo = tempRepo("tera-adapter-gate-");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, encoding: "utf8" }).stdout.trim();
  // The base: a file of a language the static analysis reads, so it runs; the change adds another.
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "src", "db.ts"), "export const q = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "src", "changed.ts"), "export const c = 2;\n");
  git("add", "-A");
  git("commit", "-qm", "change");
  const store = newStore(repo);
  try {
    const env = { ...process.env, PATH: bin ? `${bin}:/usr/bin:/bin` : "/usr/bin:/bin", TERA_ESLINT_HOME: join(repo, "no-eslint-here") };
    const records = await runAdapterGates({ store, policy: p, worktree: repo, subject: { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), base }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 30_000, env });
    const reports = records.map((r) => { const a = r.artifacts?.find((x) => x.kind === "report"); return a ? readFileSync(store.blobPath(a.digest)!, "utf8") : null; });
    return { records, reports };
  } finally {
    rmSync(repo, { recursive: true, force: true });
    if (bin) rmSync(bin, { recursive: true, force: true });
  }
}

describe("adapter gate outcomes (KT-157)", () => {
  it("never passes what did not run or cannot be read", () => {
    assert.deepEqual(adapterOutcome("scan", { ok: false, reason: "not_configured" }, null, "high"), { outcome: "NOT_RUN", reason: "not_configured" });
    assert.deepEqual(adapterOutcome("scan", { ok: false, reason: "tool_not_installed", tool: "semgrep" }, null, "high"), { outcome: "NOT_RUN", reason: "tool_missing" });
    assert.deepEqual(adapterOutcome("scan", { ok: false, reason: "boom" }, null, "high"), { outcome: "INCONCLUSIVE", reason: "boom" });
    assert.deepEqual(adapterOutcome("scan", undefined, null, "high"), { outcome: "INCONCLUSIVE", reason: "adapter_output_unparseable" });
    assert.deepEqual(adapterOutcome("scan", { ok: true, tool: "semgrep", findings_count: 0 }, null, "high"), { outcome: "INCONCLUSIVE", reason: "report_missing" });
    assert.deepEqual(adapterOutcome("scan", { ok: true, tool: "semgrep", findings_count: 0 }, "not json", "high"), { outcome: "INCONCLUSIVE", reason: "report_unparseable" });
    assert.deepEqual(adapterOutcome("e2e", { ok: true, passed: 0, failed: 0 }, null, "high"), { outcome: "INCONCLUSIVE", reason: "no_tests_ran" });
    assert.deepEqual(adapterOutcome("e2e", { ok: true, passed: 4, failed: 1 }, null, "high"), { outcome: "FAIL" });
  });

  // a contract or load run returns test counts and no severity counts, so as a scan it read as a PASS with failed: 12.
  it("judges a contract or load run by its tests: failures FAIL, no test run or no report is never a pass", () => {
    assert.deepEqual(adapterOutcome("service", { ok: true, tool: "schemathesis", passed: 40, failed: 12 }, "<testsuites/>", "high"), { outcome: "FAIL" });
    assert.deepEqual(adapterOutcome("service", { ok: true, tool: "schemathesis", passed: 40, failed: 12 }, null, "high"), { outcome: "FAIL" }, "failures stand without a report");
    assert.deepEqual(adapterOutcome("service", { ok: true, tool: "k6", passed: 0, failed: 0 }, "{}", "high"), { outcome: "INCONCLUSIVE", reason: "no_tests_ran" });
    assert.deepEqual(adapterOutcome("service", { ok: true, tool: "schemathesis", passed: 40, failed: 0 }, null, "high"), { outcome: "INCONCLUSIVE", reason: "report_missing" });
    assert.deepEqual(adapterOutcome("service", { ok: true, tool: "schemathesis", passed: 40, failed: 0 }, "<testsuites/>", "high"), { outcome: "PASS" });
    assert.deepEqual(adapterOutcome("service", { ok: false, reason: "service_unreachable" }, null, "high"), { outcome: "INCONCLUSIVE", reason: "service_unreachable" });
  });

  it("fails a scan on any finding at or above security.fail_at", () => {
    const counts = { critical: 0, high: 0, medium: 2, low: 5 };
    assert.equal(findingsAtOrAbove(counts, "high"), 0);
    assert.equal(findingsAtOrAbove(counts, "medium"), 2);
    const report = JSON.stringify({ schema_version: 1, tools: ["opengrep"], not_run: [], findings: [] });
    assert.deepEqual(adapterOutcome("scan", { ok: true, tool: "terafactory", severity_counts: counts }, report, "high"), { outcome: "PASS" });
    assert.deepEqual(adapterOutcome("scan", { ok: true, tool: "terafactory", severity_counts: counts }, report, "medium"), { outcome: "FAIL" });
    assert.deepEqual(adapterOutcome("scan", { ok: true, tool: "terafactory", severity_counts: counts }, "{}", "high"), { outcome: "INCONCLUSIVE", reason: "report_unparseable" }, "a scan report is the shared findings report, or it proves nothing");
    assert.deepEqual(adapterOutcome("scan", { ok: false, reason: "no_supported_files" }, null, "high"), { outcome: "NOT_RUN", reason: "no_supported_files" });
  });

  it("names findings for the agent from the shared report, by place, tool and rule, and a dependency by its package", () => {
    const report = JSON.stringify({ schema_version: 1, tools: ["opengrep", "trivy"], not_run: [], findings: [
      { tool: "opengrep", rule: "sql-injection", severity: "high", file: "src/db.ts", line: 12, message: "user input reaches a query", fingerprint: "a" },
      { tool: "trivy", rule: "CVE-2023-30861", severity: "high", file: "requirements.txt", line: null, message: "flask leaks a session cookie", fingerprint: "b", package: "flask", version: "0.12", fixed_version: "2.3.2" },
    ] });
    assert.deepEqual(topFindings("terafactory", report), ["src/db.ts:12 high opengrep/sql-injection: user input reaches a query", "requirements.txt: flask@0.12 high trivy/CVE-2023-30861: flask leaks a session cookie (fixed in 2.3.2)"]);
    assert.deepEqual(topFindings("terafactory", "not json"), []);
  });
});

describe("adapter gates through the real adapter scripts (KT-157, ADR-117)", () => {
  const SEC = "  sast: terafactory\n  secrets: gitleaks\n  deps: none\n";

  it("fails an opengrep ERROR finding, maps it to high, stores the shared report and tells the agent where", async () => {
    const { records, reports } = await run(await policy(SEC, ["security.sast"]), fakeTools(JSON.stringify(OPENGREP_FINDING), null));
    const [sast] = records;
    assert.equal(sast!.outcome, "FAIL");
    assert.deepEqual(sast!.summary?.["severity_counts"], { critical: 0, high: 1, medium: 0, low: 0 });
    assert.match(String(sast!.summary?.["output_tail"]), /found 1 new finding\(s\) at or above high[\s\S]*src\/db\.ts:12 high opengrep\/sql-injection: user input reaches a query/);
    assert.deepEqual([sast!.summary?.["introduced"], sast!.summary?.["preexisting"], sast!.summary?.["fixed"]], [1, 0, 0], "judged against the base (KT-771)");
    const report = JSON.parse(reports[0]!) as { schema_version: number; findings: { rule: string }[]; not_run: { tool: string; reason: string }[] };
    assert.equal(report.schema_version, 1);
    assert.deepEqual(report.findings.map((f) => f.rule), ["sql-injection"]);
    assert.deepEqual(report.not_run, [{ tool: "eslint-plugin-security", reason: "tool_not_installed" }], "a scanner the change needed and could not run is named, never silently skipped");
  });

  it("passes a clean scan and records NOT_RUN for a tool that is missing, a gate not configured, and a service gate", async () => {
    const clean = await run(await policy(SEC, ["security.sast", "security.secrets"]), fakeTools(JSON.stringify({ results: [], errors: [] }), "[]"));
    assert.deepEqual(clean.records.map((r) => r.outcome), ["PASS", "PASS"]);
    const missing = await run(await policy(SEC, ["security.sast", "security.deps", "test.contract"]), null);
    assert.deepEqual(missing.records.map((r) => [r.gate_id, r.outcome, r.summary?.["reason"]]), [
      ["security.sast", "NOT_RUN", "tool_missing"], ["security.deps", "NOT_RUN", "not_configured"], ["test.contract", "NOT_RUN", "needs_running_service"],
    ]);
  });

  it("treats a report a scanner could not write as never a pass", async () => {
    const { records } = await run(await policy(SEC, ["security.sast"]), fakeTools("{ this is not json", null));
    assert.notEqual(records[0]!.outcome, "PASS");
    assert.equal(records[0]!.outcome, "INCONCLUSIVE");
  });

  it("fails a found secret and stores the shared report with the secret never in it", async () => {
    const leaks = JSON.stringify([{ RuleID: "aws-access-token", Description: "AWS access key", File: "src/config.ts", StartLine: 3, Secret: SECRET, Match: `key = ${SECRET}` }]);
    const { records, reports } = await run(await policy(SEC, ["security.secrets"]), fakeTools(null, leaks));
    assert.equal(records[0]!.outcome, "FAIL");
    assert.ok(!reports[0]!.includes(SECRET), "the stored report never holds the secret");
    assert.ok(!JSON.stringify(records[0]).includes(SECRET), "nor does the evidence record");
    assert.match(String(records[0]!.summary?.["output_tail"]), /src\/config\.ts:3 high gitleaks\/aws-access-token: AWS access key/);
  });
});
