// Golden tests for the scanners ADR-117 ships: gitleaks, terafactory
// (Bandit, eslint-plugin-security and Opengrep on terafactory's rules) and
// semgrep on the client's own account. Stand-ins on PATH write each tool's
// own report format and record how they were called; the real adapter
// scripts and findings.py turn that into the shared findings report.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { readFindingsReport } from "../../cli/src/evidence/security-findings.ts";

type Result = { readonly ok: boolean; readonly reason?: string; readonly tool?: string; readonly findings_count?: number; readonly exit_code?: number; readonly detail?: string; readonly not_run?: readonly { tool: string; reason: string }[] };

// What each stand-in says when asked its version, in the shapes the real tools print.
const VERSIONS: Readonly<Record<string, string>> = { gitleaks: "8.30.1", bandit: "1.9.4", opengrep: "1.33.1", semgrep: "1.120.0" };

const SECRET = ["ghp", "Zx81kQwPl0vRt5mNa3Yb7Cd9Ef2Gh4Ij6Kl"].join("_");

describe("security scanners shipped by ADR-117 (golden)", () => {
  let root: string;
  let target: string;
  let bin: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-scanners-"));
    target = join(root, "repo");
    bin = join(root, "bin");
    mkdirSync(join(target, "app"), { recursive: true });
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  /** A stand-in `name` that says its version, records its arguments, writes `report` to the path after `flag`, and exits `status`. */
  function tool(name: string, flag: string | null, report: string | null, status = 0): void {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, name), [
      "#!/bin/sh",
      `case "$1" in --version|version) echo "${name} version ${VERSIONS[name] ?? "0.0.1"}"; exit 0 ;; esac`,
      `printf '%s\\n' "$@" > "${join(root, `${name}.args`)}"`,
      flag ? `out=""; prev=""; for a in "$@"; do [ "$prev" = "${flag}" ] && out="$a"; prev="$a"; done` : ":",
      flag && report !== null ? `cat > "$out" <<'REPORT'\n${report}\nREPORT` : ":",
      "echo 'something went wrong' >&2",
      `exit ${status}`,
    ].join("\n") + "\n");
    chmodSync(join(bin, name), 0o755);
  }
  const args = (name: string): string[] => readFileSync(join(root, `${name}.args`), "utf8").trim().split("\n");
  const reset = (): void => rmSync(bin, { recursive: true, force: true });
  const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"];

  /** A PATH holding every system tool but `name`, so "not installed" holds on a machine that has it. */
  function pathWithout(name: string): string {
    const dir = join(root, `path-without-${name}`);
    mkdirSync(dir, { recursive: true });
    for (const d of SYSTEM_PATH) {
      if (!existsSync(d)) continue;
      for (const f of readdirSync(d)) if (f !== name && !lstatSync(join(dir, f), { throwIfNoEntry: false })) symlinkSync(join(d, f), join(dir, f));
    }
    return dir;
  }

  async function scan(impl: string, fn: string, env: Record<string, string> = {}): Promise<{ result: Result; report: ReturnType<typeof readFindingsReport>; text: string }> {
    const out = join(root, `${impl}-${fn}.json`);
    rmSync(out, { force: true });
    const r = await callAdapter({ category: "security", impl, fn, args: [target, out], repoRoot: root, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, TERA_ESLINT_HOME: join(root, "no-eslint"), TERA_TRACE_ID: "00000000-0000-4000-8000-000000000769", ...env } });
    const text = existsSync(out) ? readFileSync(out, "utf8") : "";
    return { result: r.parsed as Result, report: text ? readFindingsReport(text) : null, text };
  }

  describe("gitleaks", () => {
    it("reports a secret by rule and place, and never writes its value", async () => {
      reset();
      writeFileSync(join(target, "app", "settings.py"), `TOKEN = "${SECRET}"\n`);
      tool("gitleaks", "--report-path", JSON.stringify([{ RuleID: "github-pat", Description: "GitHub Personal Access Token", File: join(target, "app", "settings.py"), StartLine: 1, Secret: SECRET, Match: `TOKEN = "${SECRET}"` }]));
      const { result, report, text } = await scan("gitleaks", "tera_security_secrets_scan");
      assert.deepEqual([result.ok, result.findings_count], [true, 1]);
      assert.deepEqual(report!.findings.map((f) => [f.tool, f.rule, f.severity, f.file, f.line]), [["gitleaks", "github-pat", "high", "app/settings.py", 1]]);
      assert.ok(!text.includes(SECRET) && !JSON.stringify(result).includes(SECRET), "the secret is never written");
      assert.ok(args("gitleaks").includes("--exit-code") && args("gitleaks")[args("gitleaks").indexOf("--exit-code") + 1] === "0", "its own finding is no failure; any other exit status is");
      assert.ok(args("gitleaks").includes("--ignore-gitleaks-allow"), "a gitleaks:allow comment in the change does not hide a secret (KT-773)");
      assert.deepEqual(report!.versions, { gitleaks: "8.30.1" }, "the record names the version that scanned");
    });

    it("passes a tree with no secret, and says the tool failed when it did, never zero findings", async () => {
      reset();
      tool("gitleaks", "--report-path", "[]");
      assert.deepEqual([(await scan("gitleaks", "tera_security_secrets_scan")).result.findings_count], [0]);
      tool("gitleaks", "--report-path", null, 2);
      const failed = (await scan("gitleaks", "tera_security_secrets_scan")).result;
      assert.deepEqual([failed.ok, failed.reason, failed.exit_code], [false, "run_failed", 2]);
      assert.match(failed.detail!, /something went wrong/);
      reset();
      assert.deepEqual((await scan("gitleaks", "tera_security_secrets_scan", { PATH: pathWithout("gitleaks") })).result.reason, "tool_not_installed");
    });
  });

  describe("terafactory static analysis", () => {
    it("runs Bandit on Python and Opengrep on terafactory's rules, each with the change's own suppressions ignored, and names a scanner it could not run", async () => {
      reset();
      writeFileSync(join(target, "app", "db.py"), "import subprocess\nsubprocess.call(cmd, shell=True)  # nosec\n");
      writeFileSync(join(target, "app", "ui.js"), "eval(x);\n");
      tool("bandit", "-o", JSON.stringify({ results: [{ test_id: "B602", test_name: "subprocess_popen_with_shell_equals_true", issue_severity: "HIGH", filename: join(target, "app", "db.py"), line_number: 2, issue_text: "subprocess call with shell=True identified", issue_cwe: { id: 78 } }] }));
      tool("opengrep", "--output", JSON.stringify({ results: [{ check_id: "factory.adapters.security.rules.javascript.js-sql-string-concat", path: join(target, "app", "ui.js"), start: { line: 1 }, extra: { severity: "ERROR", message: "SQL built from strings", metadata: { tera_severity: "high", cwe: "CWE-89" } } }], errors: [] }));
      const { result, report } = await scan("terafactory", "tera_security_sast_scan");
      assert.deepEqual([result.ok, result.findings_count], [true, 2]);
      assert.deepEqual(report!.findings.map((f) => [f.tool, f.rule, f.severity, f.file, f.cwe]), [["bandit", "B602:subprocess_popen_with_shell_equals_true", "high", "app/db.py", "CWE-78"], ["opengrep", "js-sql-string-concat", "high", "app/ui.js", "CWE-89"]]);
      assert.deepEqual(report!.not_run, [{ tool: "eslint-plugin-security", reason: "tool_not_installed" }]);
      assert.deepEqual(report!.versions, { bandit: "1.9.4", opengrep: "1.33.1" }, "each scanner that ran, by the version it reported; one that did not run has none");
      assert.ok(args("bandit").includes("--ignore-nosec"), "# nosec in the change does not hide a finding");
      assert.ok(args("opengrep").includes("--disable-nosem"), "nosemgrep in the change does not hide a finding");
      assert.equal(args("opengrep").at(-1), ".", "run inside the target, so a worktree under .terafactory is not excluded whole (KT-805)");
      assert.ok(args("opengrep")[args("opengrep").indexOf("--config") + 1]!.endsWith("factory/adapters/security/rules"), "terafactory's own rules, never the community's");
    });

    it("masks a key a finding's message quotes, never its words, identifiers, paths or advisory ids (KT-816)", async () => {
      reset();
      writeFileSync(join(target, "app", "ui.js"), "eval(x);\n");
      tool("opengrep", "--output", JSON.stringify({ results: [{ check_id: "factory.adapters.security.rules.javascript.js-sql-string-concat", path: join(target, "app", "ui.js"), start: { line: 1 }, extra: { severity: "ERROR", message: `use a PreparedStatement with parameters, see GHSA-6q48-6c7w-9gw2 and src/main/java/hipstershop/AdCategories; net/http/internal/http2: internationalized names; key ${SECRET}, secret wJalrXUtnFEMI/K7MDENG/bPxRfiCY1EXAMPLE`, metadata: { tera_severity: "high" } } }], errors: [] }));
      const { report, text } = await scan("terafactory", "tera_security_sast_scan");
      assert.equal(report!.findings[0]!.message, "use a PreparedStatement with parameters, see GHSA-6q48-6c7w-9gw2 and src/main/java/hipstershop/AdCategories; net/http/internal/http2: internationalized names; key ***, secret ***");
      assert.ok(!text.includes(SECRET), "the key is never written");
    });

    it("never passes a scanner that crashed, and says when there is nothing it reads", async () => {
      reset();
      tool("bandit", "-o", JSON.stringify({ results: [] }));
      tool("opengrep", "--output", null, 2);
      const crashed = (await scan("terafactory", "tera_security_sast_scan")).result;
      assert.deepEqual([crashed.ok, crashed.reason, crashed.tool], [false, "run_failed", "opengrep"]);
      const empty = mkdtempSync(join(root, "rust-"));
      writeFileSync(join(empty, "main.rs"), "fn main() {}\n");
      const out = join(root, "rust.json");
      const r = await callAdapter({ category: "security", impl: "terafactory", fn: "tera_security_sast_scan", args: [empty, out], repoRoot: root, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
      assert.deepEqual([(r.parsed as Result).ok, (r.parsed as Result).reason], [false, "no_supported_files"]);
    });
  });

  describe("semgrep on the client's own account", () => {
    it("is not configured without the account's token, and runs semgrep ci with it", async () => {
      reset();
      const none = (await scan("semgrep", "tera_security_sast_scan", { SEMGREP_APP_TOKEN: "" })).result;
      assert.deepEqual([none.ok, none.reason], [false, "not_configured"]);
      tool("semgrep", "--output", JSON.stringify({ results: [{ check_id: "python.lang.security.dangerous-subprocess", path: join(target, "app", "db.py"), start: { line: 2 }, extra: { severity: "ERROR", message: "dangerous subprocess" } }], errors: [] }), 1);
      const { result, report } = await scan("semgrep", "tera_security_sast_scan", { SEMGREP_APP_TOKEN: "stub" });
      assert.deepEqual([result.ok, report!.findings[0]!.tool, report!.findings[0]!.rule], [true, "semgrep", "dangerous-subprocess"]);
      assert.deepEqual(args("semgrep").slice(0, 1), ["ci"]);
      assert.ok(args("semgrep").includes("--disable-nosem"));
    });
  });
});
