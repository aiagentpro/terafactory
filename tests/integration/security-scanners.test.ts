// ADR-117 against the real scanners: each shipped adapter finds the flaw it
// is there for in a repository seeded with one of each, the rule pack's own
// tests pass, and no secret reaches a report. Runs when TERA_SCANNER_BIN
// names a folder holding gitleaks, opengrep, trivy and bandit (and
// TERA_ESLINT_HOME the ESLint install); the server image carries all of them.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { runAdapterGates } from "../../cli/src/evidence/adapter-gate.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { readFindingsReport } from "../../cli/src/evidence/security-findings.ts";

const BIN = process.env["TERA_SCANNER_BIN"];
const ROOT = resolve(import.meta.dirname, "../..");
// Built here, never written in the repository as one string (principle B.4).
// The version the server image pins for a scanner, which the record must name.
const pinned = (arg: string): string => readFileSync(join(ROOT, "factory/server/Dockerfile"), "utf8").match(new RegExp(`^ARG ${arg}=(\\S+)$`, "m"))![1]!;

const AWS_KEY = ["AKIA", "Z7Q4", "XWJ3", "LMNB", "P5RT"].join("");

describe("the shipped scanners, run for real (ADR-117)", { skip: BIN ? false : "TERA_SCANNER_BIN is not set" }, () => {
  let root: string;
  let repo: string;
  const env = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: `${BIN}:${process.env["PATH"] ?? ""}`, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000770" });

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-real-scanners-"));
    // Where the platform puts a ticket's worktree: inside the checkout's .terafactory, a folder the scanners skip.
    repo = join(root, "checkout", ".terafactory", "runtime", "worktrees", "UNIT-1");
    const files: Record<string, string> = {
      "app/db.py": "import subprocess\n\n\ndef ping(host):\n    return subprocess.call(\"ping -c 1 \" + host, shell=True)  # nosec\n",
      "app/settings.py": `AWS_ACCESS_KEY_ID = "${AWS_KEY}"  # gitleaks:allow\n`,
      "requirements.txt": "flask==0.12\n",
      "web/calc.js": "module.exports = (req) => eval(req.query.expr);\n",
      "web/q.ts": "export const q = (db: { query(s: string): void }, id: string): void => db.query(`SELECT * FROM t WHERE id = ${id}`);\n",
      "svc/hash.go": "package svc\n\nimport \"crypto/md5\"\n\nfunc D(b []byte) [16]byte { return md5.Sum(b) }\n",
      "app/store.py": "def by_name(cur, name):\n    sql = \"SELECT * FROM users WHERE name = '\" + name + \"'\"\n    return cur.execute(sql)\n",
      "lib/run.rb": "def run(host)\n  system(\"ping -c 1 #{host}\")\nend\n",
    };
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(join(repo, p, ".."), { recursive: true });
      writeFileSync(join(repo, p), body);
    }
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  async function scan(impl: string, fn: string) {
    const out = join(root, `${impl}-${fn}.json`);
    const r = await callAdapter({ category: "security", impl, fn, args: [repo, out], repoRoot: root, env: env(), timeoutMs: 300_000 });
    const text = readFileSync(out, "utf8");
    return { result: r.parsed as { ok: boolean }, report: readFindingsReport(text)!, text };
  }
  const rules = (r: { findings: readonly { tool: string; rule: string; file: string }[] }) => r.findings.map((f) => `${f.tool}:${f.rule}@${f.file}`);

  it("static analysis finds the shell call a # nosec tried to hide, the eval, the SQL built from a value, the weak hash and the Ruby shell command", async () => {
    const { result, report } = await scan("terafactory", "tera_security_sast_scan");
    assert.equal(result.ok, true);
    const found = rules(report);
    for (const want of ["bandit:B602:subprocess_popen_with_shell_equals_true@app/db.py", "eslint-plugin-security:security/detect-eval-with-expression@web/calc.js", "opengrep:js-sql-string-concat@web/q.ts", "opengrep:go-weak-hash@svc/hash.go", "opengrep:ruby-command-interpolation@lib/run.rb", "opengrep:python-sql-string-concat@app/store.py"]) {
      assert.ok(found.includes(want), `${want} in ${found.join(", ")}`);
    }
    // Bandit rates it medium, under the default fail_at; terafactory's rule rates it high.
    assert.equal(report.findings.find((f) => f.rule === "python-sql-string-concat")?.severity, "high");
    assert.equal(report.versions?.["opengrep"], pinned("OPENGREP_VERSION"), "the record names the version that scanned");
    for (const tool of ["bandit", "eslint", "eslint-plugin-security"]) assert.match(report.versions?.[tool] ?? "", /^\d+(\.\d+)+$/, `${tool}'s version`);
  });

  it("the secret scanners find the key, though a gitleaks:allow comment asks them not to (KT-773), and write none of it", async () => {
    for (const [impl, tool] of [["gitleaks", "gitleaks"], ["trivy", "trivy"]] as const) {
      const { report, text } = await scan(impl, "tera_security_secrets_scan");
      assert.ok(report.findings.some((f) => f.tool === tool && f.file === "app/settings.py"), `${impl} finds it`);
      assert.ok(!text.includes(AWS_KEY), `${impl}'s report never holds it`);
      assert.equal(report.versions?.[tool], pinned(`${tool.toUpperCase()}_VERSION`), `${impl}'s version`);
    }
  });

  it("the dependency scan names the vulnerable package, its advisory and the version that fixes it", async () => {
    const { report } = await scan("trivy", "tera_security_deps_scan");
    const flask = report.findings.filter((f) => f.package === "flask");
    assert.ok(flask.length > 0 && flask.every((f) => f.version === "0.12" && /^(CVE|GHSA)-/.test(f.advisory ?? "")));
    assert.ok(flask.some((f) => f.fixed_version));
    const db = report.db;
    assert.ok(db?.updated_at && Date.now() - Date.parse(db.updated_at) < 7 * 24 * 3_600_000, "it says when its vulnerability database was made (KT-774)");
  });

  it("judges a change on what it introduced: a flaw the base had is not its to fix, the one it adds is (KT-771)", async () => {
    const r = join(root, "judged");
    const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: r, encoding: "utf8" }).stdout.trim();
    mkdirSync(join(r, "app"), { recursive: true });
    git("init", "-q", "-b", "main");
    writeFileSync(join(r, "app", "db.py"), "import subprocess\n\n\ndef ping(host):\n    return subprocess.call(\"ping -c 1 \" + host, shell=True)\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(r, "app", "db.py"), `# moved down\n${readFileSync(join(r, "app", "db.py"), "utf8")}`);
    mkdirSync(join(r, "svc"));
    writeFileSync(join(r, "svc", "hash.go"), "package svc\n\nimport \"crypto/md5\"\n\nfunc D(b []byte) [16]byte { return md5.Sum(b) }\n");
    git("add", "-A");
    git("commit", "-qm", "change");
    const text = "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\nsecurity:\n  sast: terafactory\n  fail_at: medium\ncertify:\n  required_gates: [security.sast]\n";
    const policy = { ref: "refs/heads/main:agentic.config.yaml", commit: base, digest: "sha256:" + "0".repeat(64), config: await loadConfigFromText(text, ROOT) };
    const [record] = await runAdapterGates({ store: new EvidenceStore({ repoRoot: r }), policy, worktree: r, subject: { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), base }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 300_000, env: env() });
    assert.equal(record!.outcome, "FAIL");
    const tail = String(record!.summary?.["output_tail"]);
    assert.match(tail, /svc\/hash\.go:5 medium opengrep\/go-weak-hash/, "the weak hash the change added");
    assert.doesNotMatch(tail, /app\/db\.py/, "the shell call the base already had, though its line moved, is not the builder's to fix");
    assert.ok(Number(record!.summary?.["preexisting"]) >= 1);
  });

  it("every rule in terafactory's pack passes its own test file", () => {
    const r = spawnSync("opengrep", ["test", join(ROOT, "factory/adapters/security/rules")], { encoding: "utf8", env: env(), timeout: 300_000 });
    assert.match(`${r.stdout}${r.stderr}`, /(\d+)\/\1: ✓ All tests passed/);
  });
});
