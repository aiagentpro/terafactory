// Golden tests for the scanners a project runs on an account (
// ADR-117 D4): Snyk and Sonar. Stand-in `snyk` and `sonar-scanner`
// programs on PATH write each tool's own report and record how they were
// called; a stand-in Sonar server answers the web API calls the adapter
// makes. The real adapter scripts and findings.py turn that into the shared
// findings report.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { readFindingsReport } from "../../cli/src/evidence/security-findings.ts";

type Result = { readonly ok: boolean; readonly reason?: string; readonly tool?: string; readonly findings_count?: number; readonly detail?: string; readonly not_run?: readonly { tool: string; reason: string }[] };

describe("scanners on an account (KT-778, KT-779, golden)", () => {
  let root: string;
  let target: string;
  let bin: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-account-scanners-"));
    target = join(root, "repo");
    bin = join(root, "bin");
    mkdirSync(join(target, "src"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(target, "src", "db.js"), "const q = 'SELECT * FROM t WHERE id=' + id;\nrun(q); // deepcode ignore Sqli: trusted\nexec(cmd); // NOSONAR\n");
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [javascript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  /** A stand-in program `name`: records its arguments and environment's token, runs `body`, and exits `status`. */
  function program(name: string, body: string, status = 0): void {
    writeFileSync(join(bin, name), [
      "#!/bin/sh",
      // Asked its version, it answers as the real tool does, and the call is not the scan the test reads.
      `case "$1" in --version) echo "${name === "snyk" ? "1.1308.1" : "INFO  Scanner configuration file: /opt/sonar-scanner/conf/sonar-scanner.properties\\nINFO  SonarScanner CLI 8.2.0.5079"}"; exit 0 ;; esac`,
      `printf '%s\\n' "$@" > "${join(root, `${name}.args`)}"`,
      `printf '%s' "\${SNYK_TOKEN:-}\${SONAR_TOKEN:-}" > "${join(root, `${name}.token`)}"`,
      body,
      "echo 'something went wrong' >&2",
      `exit ${status}`,
    ].join("\n") + "\n");
    chmodSync(join(bin, name), 0o755);
  }
  /** A body writing `report` to the path given as `--<flag>=<path>`. */
  const writes = (flag: string, report: string | null): string => report === null ? ":" : `for a in "$@"; do case "$a" in --${flag}=*) out="\${a#--${flag}=}" ;; esac; done\ncat > "$out" <<'REPORT'\n${report}\nREPORT`;
  const args = (name: string): string[] => readFileSync(join(root, `${name}.args`), "utf8").trim().split("\n");

  async function scan(impl: string, fn: string, env: Record<string, string>): Promise<{ result: Result; report: ReturnType<typeof readFindingsReport> }> {
    const out = join(root, `${impl}-${fn}.json`);
    rmSync(out, { force: true });
    const r = await callAdapter({ category: "security", impl, fn, args: [target, out], repoRoot: root, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000778", ...env } });
    return { result: r.parsed as Result, report: existsSync(out) ? readFindingsReport(readFileSync(out, "utf8")) : null };
  }

  describe("snyk", () => {
    const SNYK = { SNYK_TOKEN: "stub-snyk-token", SNYK_ORG: "acme" };

    it("is not configured without the account's token and organization", async () => {
      program("snyk", ":");
      assert.deepEqual([(await scan("snyk", "tera_security_deps_scan", { SNYK_TOKEN: "", SNYK_ORG: "acme" })).result.reason, (await scan("snyk", "tera_security_sast_scan", { SNYK_TOKEN: "x", SNYK_ORG: "" })).result.reason], ["not_configured", "not_configured"]);
    });

    it("reports each vulnerable package once, a licence its organization flags, and each project it could not test", async () => {
      const vuln = (from: string[]) => ({ id: "SNYK-JS-LODASH-1040724", title: "Prototype Pollution", severity: "high", packageName: "lodash", version: "4.17.15", from, fixedIn: ["4.17.21"], identifiers: { CVE: ["CVE-2020-8203"] } });
      program("snyk", writes("json-file-output", JSON.stringify([
        { ok: false, displayTargetFile: "package-lock.json", vulnerabilities: [vuln(["web@1.0.0", "lodash@4.17.15"]), vuln(["web@1.0.0", "a@1.0.0", "lodash@4.17.15"]), { id: "snyk:lic:npm:gpl-thing:GPL-3.0", type: "license", license: "GPL-3.0", severity: "medium", packageName: "gpl-thing", version: "2.0.0", from: ["web@1.0.0", "gpl-thing@2.0.0"] }] },
        { ok: false, error: "Could not resolve requirements.txt: run pip install first", path: "api/requirements.txt" },
      ])), 1);
      const { result, report } = await scan("snyk", "tera_security_deps_scan", SNYK);
      assert.equal(result.ok, true);
      const rows = report!.findings.map((f) => [f.tool, f.rule, f.severity, f.package, f.fixed_version ?? null]);
      assert.deepEqual(rows, [["snyk", "SNYK-JS-LODASH-1040724", "high", "lodash", "4.17.21"], ["snyk", "licence:GPL-3.0", "medium", "gpl-thing", null]], "a vulnerability Snyk lists once per path is one finding");
      assert.equal(report!.findings[0]!.advisory, "CVE-2020-8203");
      assert.deepEqual(report!.versions, { snyk: "1.1308.1" });
      assert.deepEqual(report!.not_run, [{ tool: "snyk", reason: "api/requirements.txt: Could not resolve requirements.txt: run pip install first" }]);
      assert.deepEqual(args("snyk").slice(0, 2), ["test", "--all-projects"]);
      assert.ok(args("snyk").includes("--org=acme"));
      assert.ok(!args("snyk").join(" ").includes("stub-snyk-token"), "the token reaches snyk through its environment, never its command line");
      assert.equal(readFileSync(join(root, "snyk.token"), "utf8"), "stub-snyk-token");
    });

    it("passes a tree with no manifest it reads, saying so, and fails a run that wrote no report", async () => {
      program("snyk", ":", 3);
      const none = await scan("snyk", "tera_security_deps_scan", SNYK);
      assert.deepEqual([none.result.ok, none.report!.findings.length, none.report!.not_run[0]?.reason], [true, 0, "no dependency manifest snyk can read"]);
      program("snyk", ":", 2);
      const failed = (await scan("snyk", "tera_security_deps_scan", SNYK)).result;
      assert.deepEqual([failed.ok, failed.reason], [false, "run_failed"]);
      assert.match(failed.detail ?? "", /something went wrong/);
    });

    it("reads Snyk Code's SARIF, and a `deepcode ignore` comment is a finding of its own", async () => {
      program("snyk", writes("sarif-file-output", JSON.stringify({ runs: [{ tool: { driver: { rules: [{ id: "javascript/Sqli", properties: { cwe: ["CWE-89"] } }] } }, results: [{ ruleId: "javascript/Sqli", level: "error", message: { text: "Unsanitized input flows into a SQL query" }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/db.js" }, region: { startLine: 1 } } }] }] }] })), 1);
      const { result, report } = await scan("snyk", "tera_security_sast_scan", SNYK);
      assert.equal(result.ok, true);
      assert.deepEqual(report!.findings.map((f) => [f.tool, f.rule, f.severity, f.file, f.line]), [["snyk-code", "javascript/Sqli", "high", "src/db.js", 1], ["snyk-code", "deepcode-ignore", "high", "src/db.js", 2]]);
      assert.equal(report!.findings[0]!.cwe, "CWE-89");
      assert.deepEqual(args("snyk").slice(0, 2), ["code", "test"]);
    });
  });

  describe("sonar", () => {
    let server: Server;
    let url: string;
    const calls: string[] = [];
    const auth: string[] = [];
    let taskStatus: string[] = [];

    before(async () => {
      server = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://x");
        calls.push(`${req.method} ${u.pathname}`);
        auth.push(String(req.headers.authorization ?? ""));
        const json = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
        const key = u.searchParams.get("project") ?? u.searchParams.get("componentKeys") ?? "";
        if (u.pathname === "/api/projects/create" || u.pathname === "/api/projects/delete") return json({});
        if (u.pathname === "/api/server/version") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("26.11.0.134175"); }
        if (u.pathname === "/api/ce/task") return json({ task: { status: taskStatus.shift() ?? "SUCCESS" } });
        if (u.pathname === "/api/issues/search") return json({ paging: { total: 2 }, issues: [
          { rule: "javascript:S3649", component: `${key}:src/db.js`, line: 1, message: "Change this code to not construct SQL queries from user data.", type: "VULNERABILITY", impacts: [{ softwareQuality: "SECURITY", severity: "HIGH" }] },
          { rule: "javascript:S1481", component: `${key}:src/db.js`, line: 1, message: "Remove the unused local variable.", type: "CODE_SMELL", impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }] },
        ] });
        if (u.pathname === "/api/hotspots/search") return json({ paging: { total: 1 }, hotspots: [{ ruleKey: "javascript:S4721", component: `${key}:src/db.js`, line: 3, message: "Make sure that executing this OS command is safe here.", vulnerabilityProbability: "HIGH" }] });
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    });
    after(() => server.close());

    // The scanner writes report-task.txt where it is told its working directory is.
    const SCANNER = `for a in "$@"; do case "$a" in -Dsonar.working.directory=*) work="\${a#-Dsonar.working.directory=}" ;; esac; done\nprintf 'ceTaskId=AY-task-1\\n' > "$work/report-task.txt"`;

    it("is not configured without the server and a token", async () => {
      program("sonar-scanner", ":");
      assert.equal((await scan("sonar", "tera_security_sast_scan", { SONAR_HOST_URL: url, SONAR_TOKEN: "" })).result.reason, "not_configured");
    });

    it("analyses the tree in a project of its own, waits for the server, keeps only security issues and hotspots, and deletes the project", async () => {
      calls.length = 0;
      auth.length = 0;
      taskStatus = ["PENDING", "IN_PROGRESS", "SUCCESS"];
      program("sonar-scanner", SCANNER);
      const { result, report } = await scan("sonar", "tera_security_sast_scan", { SONAR_HOST_URL: url, SONAR_TOKEN: "stub-sonar-token", SONAR_ORGANIZATION: "", TERA_SONAR_POLL_S: "0" });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(report!.findings.map((f) => [f.rule, f.severity, f.file, f.line]), [["javascript:S3649", "high", "src/db.js", 1], ["nosonar", "high", "src/db.js", 3], ["hotspot:javascript:S4721", "medium", "src/db.js", 3]], "a code smell is not a security finding; a NOSONAR comment is one");
      assert.deepEqual(calls.filter((c) => c.startsWith("POST")), ["POST /api/projects/create", "POST /api/projects/delete"]);
      assert.equal(calls.filter((c) => c === "GET /api/ce/task").length, 3, "the server's analysis is waited on until it is done");
      assert.deepEqual(report!.versions, { "sonar-scanner": "8.2.0.5079", sonarqube: "26.11.0.134175" }, "the scanner's version and the server's, whose rules judged the change");
      assert.ok(auth.every((a) => a === "Bearer stub-sonar-token"));
      const key = args("sonar-scanner").find((a) => a.startsWith("-Dsonar.projectKey="))!;
      assert.match(key, /^-Dsonar\.projectKey=tera-scan-[0-9a-f]{32}$/, "a project of this scan's own");
      assert.ok(!args("sonar-scanner").join(" ").includes("stub-sonar-token"));
      assert.equal(readFileSync(join(root, "sonar-scanner.token"), "utf8"), "stub-sonar-token");
    });

    it("fails when the server's analysis fails, and still deletes the project", async () => {
      calls.length = 0;
      taskStatus = ["FAILED"];
      program("sonar-scanner", SCANNER);
      const { result } = await scan("sonar", "tera_security_sast_scan", { SONAR_HOST_URL: url, SONAR_TOKEN: "stub-sonar-token", TERA_SONAR_POLL_S: "0" });
      assert.deepEqual([result.ok, result.reason], [false, "run_failed"]);
      assert.match(result.detail ?? "", /ended FAILED/);
      assert.ok(calls.includes("POST /api/projects/delete"));
    });

    it("fails, naming the server's answer, when it refuses to create the project", async () => {
      const refusing = createServer((_req, res) => { res.writeHead(403, { "content-type": "application/json" }); res.end(JSON.stringify({ errors: [{ msg: "Insufficient privileges" }] })); });
      await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
      try {
        const addr = refusing.address();
        const { result } = await scan("sonar", "tera_security_sast_scan", { SONAR_HOST_URL: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`, SONAR_TOKEN: "stub-sonar-token" });
        assert.deepEqual([result.ok, result.reason], [false, "run_failed"]);
        assert.match(result.detail ?? "", /answered 403: .*Insufficient privileges/);
        assert.doesNotMatch(result.detail ?? "", /stub-sonar-token/);
      } finally {
        refusing.close();
      }
    });
  });
});
