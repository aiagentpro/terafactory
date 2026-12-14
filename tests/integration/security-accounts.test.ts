// and against real accounts: Snyk finds a known vulnerable
// package and an injection, and Sonar scans the seeded server and reports a
// finding in it, and keeps no project afterwards. Each
// runs when its credentials are set — TERA_SNYK_TEST_TOKEN and
// TERA_SNYK_TEST_ORG; TERA_SONAR_TEST_URL and TERA_SONAR_TEST_TOKEN (and
// TERA_SONAR_TEST_ORGANIZATION for SonarQube Cloud) — with snyk and
// sonar-scanner on PATH, as the server image carries them.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { readFindingsReport } from "../../cli/src/evidence/security-findings.ts";

const SNYK = process.env["TERA_SNYK_TEST_TOKEN"] && process.env["TERA_SNYK_TEST_ORG"] ? { SNYK_TOKEN: process.env["TERA_SNYK_TEST_TOKEN"], SNYK_ORG: process.env["TERA_SNYK_TEST_ORG"] } : null;
const SONAR = process.env["TERA_SONAR_TEST_URL"] && process.env["TERA_SONAR_TEST_TOKEN"] ? { SONAR_HOST_URL: process.env["TERA_SONAR_TEST_URL"], SONAR_TOKEN: process.env["TERA_SONAR_TEST_TOKEN"], SONAR_ORGANIZATION: process.env["TERA_SONAR_TEST_ORGANIZATION"] ?? "" } : null;
// The scan's own limit: a hosted analysis queue can take minutes.
const SCAN_TIMEOUT_MS = 15 * 60_000;

describe("scanners on a real account (KT-778, KT-779)", { skip: SNYK || SONAR ? false : "no Snyk or Sonar test credentials are set" }, () => {
  let root: string;
  let repo: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-real-accounts-"));
    repo = join(root, "repo");
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "seeded", version: "1.0.0", dependencies: { lodash: "4.17.15" } }),
      "package-lock.json": JSON.stringify({ name: "seeded", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "seeded", version: "1.0.0", dependencies: { lodash: "4.17.15" } }, "node_modules/lodash": { version: "4.17.15", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.15.tgz", integrity: "sha512-8xOcRHvCjnocdS5cpwXQXVzmmh5e5+saE2QGoeQmbKmRS6J3VQppPOIt0MnmE+4xlZoumy0GPG0D0MVIQbNA1A==" } } }),
      "server.js": "const express = require('express');\nconst app = express();\napp.get('/u', (req, res) => {\n  db.query('SELECT * FROM users WHERE id = ' + req.query.id, (e, r) => res.send(r));\n});\napp.get('/x', (req, res) => res.send(eval(req.query.expr)));\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [javascript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const scan = async (impl: string, fn: string, env: Record<string, string>) => {
    const out = join(root, `${impl}-${fn}.json`);
    const r = await callAdapter({ category: "security", impl, fn, args: [repo, out], repoRoot: root, timeoutMs: SCAN_TIMEOUT_MS, env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000779", ...env } });
    const result = r.parsed as { ok: boolean; detail?: string };
    assert.equal(result.ok, true, JSON.stringify(result));
    return readFindingsReport(readFileSync(out, "utf8"))!;
  };

  it("snyk test names lodash's prototype pollution and the version that fixes it", { skip: SNYK ? false : "TERA_SNYK_TEST_TOKEN and TERA_SNYK_TEST_ORG are not set", timeout: SCAN_TIMEOUT_MS }, async () => {
    const report = await scan("snyk", "tera_security_deps_scan", SNYK!);
    const lodash = report.findings.filter((f) => f.package === "lodash");
    assert.ok(lodash.length > 0, "lodash 4.17.15 is vulnerable");
    assert.ok(lodash.some((f) => f.fixed_version), "with the version that fixes it");
  });

  it("snyk code test finds the SQL injection or the eval", { skip: SNYK ? false : "TERA_SNYK_TEST_TOKEN and TERA_SNYK_TEST_ORG are not set", timeout: SCAN_TIMEOUT_MS }, async () => {
    const report = await scan("snyk", "tera_security_sast_scan", SNYK!);
    assert.ok(report.findings.some((f) => f.tool === "snyk-code" && f.file === "server.js" && ["high", "medium"].includes(f.severity)), JSON.stringify(report.findings));
  });

  // A finding in the seeded server, whatever the edition: Community Build reports it without taint analysis (its
  // injection rules, javascript:S3649, are in Developer Edition and SonarQube Cloud), so this proves the scan, not the rule.
  it("sonar scans the seeded server and reports a finding in it, and leaves no project behind", { skip: SONAR ? false : "TERA_SONAR_TEST_URL and TERA_SONAR_TEST_TOKEN are not set", timeout: SCAN_TIMEOUT_MS }, async () => {
    const report = await scan("sonar", "tera_security_sast_scan", SONAR!);
    assert.ok(report.findings.some((f) => f.tool === "sonar" && f.file === "server.js"), JSON.stringify(report.findings));
    const search = spawnSync("curl", ["-fsS", "-K", "-", `${SONAR!.SONAR_HOST_URL.replace(/\/$/, "")}/api/projects/search?q=tera-scan-${SONAR!.SONAR_ORGANIZATION ? `&organization=${SONAR!.SONAR_ORGANIZATION}` : ""}`], { input: `header = "Authorization: Bearer ${SONAR!.SONAR_TOKEN}"\n`, encoding: "utf8" });
    assert.equal((JSON.parse(search.stdout) as { components: unknown[] }).components.length, 0, "every scan's project is deleted");
  });
});
