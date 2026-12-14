// (ADR-117 D6): a security gate fails a change only on findings it
// introduced. The same scanner runs on the change's base, and a finding the
// base already had (in the same file, or the file it was renamed from, wherever
// its line moved) is pre-existing, never the change's to fix; a base that could
// not be scanned leaves the gate undecided. A stand-in opengrep flags every
// line holding BAD, so findings follow the files as git holds them.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { runAdapterGates } from "../../cli/src/evidence/adapter-gate.ts";
import { judgeAgainstBase, scanBase } from "../../cli/src/evidence/security-baseline.ts";
import { readFindingsReport, type FindingsReport, type SecurityFinding } from "../../cli/src/evidence/security-findings.ts";
import { COMMIT, newStore, POLICY_DIGEST } from "./helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

// Every line with BAD on it, in every .ts file under the tree it is given, in opengrep's own report; each call logged.
const FAKE_OPENGREP = `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if args == ["--version"]:
    print("1.33.1")
    sys.exit(0)
out = args[args.index("--output") + 1]
target = args[-1]
with open(os.environ["TERA_FAKE_LOG"], "a") as log:
    log.write(target + "\\n")
results = []
for d, _, files in os.walk(target):
    for name in sorted(files):
        if name.endswith(".ts"):
            path = os.path.join(d, name)
            for n, text in enumerate(open(path), start=1):
                if "BAD" in text:
                    results.append({"check_id": "rules.javascript.bad-call", "path": path, "start": {"line": n}, "extra": {"severity": "ERROR", "message": "a bad call", "metadata": {"tera_severity": "high"}}})
json.dump({"results": results, "errors": []}, open(out, "w"))
`;

const finding = (file: string, match: string, over: Partial<SecurityFinding> = {}): SecurityFinding => ({ tool: "opengrep", rule: "bad-call", severity: "high", file, line: 1, message: "m", fingerprint: `${file}:${match}`, match, ...over });
const report = (findings: SecurityFinding[]): FindingsReport => ({ tools: ["opengrep"], not_run: [], findings });

describe("a change is judged on what it introduced (KT-771)", () => {
  it("marks what the base had as pre-existing, matched in a renamed file, counted per occurrence, and counts what the change fixed", () => {
    const base = report([finding("a.ts", "x"), finding("old.ts", "y"), finding("d.ts", "z"), finding("gone.ts", "w")]);
    const change = report([finding("a.ts", "x"), finding("new.ts", "y"), finding("d.ts", "z"), finding("d.ts", "z"), finding("b.ts", "v")]);
    const j = judgeAgainstBase(change, base, new Map([["old.ts", "new.ts"]]));
    assert.deepEqual(j.findings.map((f) => [f.file, f.introduced]), [["a.ts", false], ["new.ts", false], ["d.ts", false], ["d.ts", true], ["b.ts", true]]);
    assert.deepEqual([j.introduced, j.preexisting, j.fixed], [2, 3, 1]);
  });

  describe("through the gate, on a real repository", () => {
    let bin: string;
    let log: string;
    before(() => {
      bin = mkdtempSync(join(tmpdir(), "tera-fake-opengrep-"));
      writeFileSync(join(bin, "opengrep"), FAKE_OPENGREP);
      chmodSync(join(bin, "opengrep"), 0o755);
      log = join(bin, "calls.log");
    });
    after(() => rmSync(bin, { recursive: true, force: true }));

    async function gate(change: (repo: string) => void, opts: { readonly base?: (b: string) => string; readonly reuse?: string; readonly exceptions?: string } = {}) {
      const repo = opts.reuse ?? mkdtempSync(join(tmpdir(), "tera-judge-"));
      const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, encoding: "utf8" }).stdout.trim();
      if (!opts.reuse) {
        git("init", "-q", "-b", "main");
        mkdirSync(join(repo, "src"));
        writeFileSync(join(repo, "src", "a.ts"), "export const a = BAD();\n");
        git("add", "-A");
        git("commit", "-qm", "base");
      }
      const base = git("rev-list", "--max-parents=0", "HEAD");
      change(repo);
      git("add", "-A");
      git("commit", "-qm", "change", "--allow-empty");
      const text = `project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nsecurity:\n  sast: terafactory\n${opts.exceptions ?? ""}certify:\n  required_gates: [security.sast]\n`;
      const policy = { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(text, REPO_ROOT) };
      const store = newStore(repo);
      const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, TERA_ESLINT_HOME: join(repo, "no-eslint"), TERA_FAKE_LOG: log };
      const [record] = await runAdapterGates({ store, policy, worktree: repo, subject: { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), base: opts.base ? opts.base(base) : base }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 60_000, env });
      return { record: record!, repo };
    }

    it("fails only on the new finding, though the old one's line moved, and names only it to the builder", async () => {
      const { record, repo } = await gate((r) => {
        writeFileSync(join(r, "src", "a.ts"), "// a comment that moves everything down\n\nexport const a = BAD();\n");
        writeFileSync(join(r, "src", "b.ts"), "export const b = BAD();\n");
      });
      try {
        assert.equal(record.outcome, "FAIL");
        assert.deepEqual([record.summary?.["introduced"], record.summary?.["preexisting"], record.summary?.["fixed"]], [1, 1, 0]);
        assert.deepEqual(record.summary?.["versions"], { opengrep: "1.33.1" }, "the record names the version of the scanner that judged the change");
        const kept = readFindingsReport(readFileSync(newStore(repo).blobPath(record.artifacts![0]!.digest)!, "utf8"));
        assert.deepEqual(kept?.versions, { opengrep: "1.33.1" }, "and so does the report it keeps, judged against the base");
        const tail = String(record.summary?.["output_tail"]);
        assert.match(tail, /found 1 new finding\(s\) at or above high[\s\S]*1 more were already on the base and are not this change's/);
        assert.match(tail, /src\/b\.ts:1 high opengrep\/bad-call/);
        assert.doesNotMatch(tail, /src\/a\.ts/, "the base's finding is not the builder's to fix");
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });

    it("passes a change that only renames a file holding an old finding, and one that fixes it, counting the fix", async () => {
      const renamed = await gate((r) => renameSync(join(r, "src", "a.ts"), join(r, "src", "renamed.ts")));
      try {
        assert.deepEqual([renamed.record.outcome, renamed.record.summary?.["introduced"], renamed.record.summary?.["preexisting"]], ["PASS", 0, 1]);
      } finally {
        rmSync(renamed.repo, { recursive: true, force: true });
      }
      const fixed = await gate((r) => writeFileSync(join(r, "src", "a.ts"), "export const a = good();\n"));
      try {
        assert.deepEqual([fixed.record.outcome, fixed.record.summary?.["fixed"]], ["PASS", 1]);
      } finally {
        rmSync(fixed.repo, { recursive: true, force: true });
      }
    });

    it("scans a base once and reuses it for every attempt on it", async () => {
      writeFileSync(log, "");
      const first = await gate((r) => appendFileSync(join(r, "src", "a.ts"), "// one\n"));
      try {
        const scans = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
        assert.equal(scans().length, 2, "the change and its base");
        await gate((r) => appendFileSync(join(r, "src", "a.ts"), "// two\n"), { reuse: first.repo });
        assert.equal(scans().length, 3, "the second attempt scans only itself");
      } finally {
        rmSync(first.repo, { recursive: true, force: true });
      }
    });

    // (QA 2026-11-08): the base of shop-demo was kept from before 's rules, so a Go line the new
    // rules find on the base was reported as introduced by SHOPDEMO-9, which never touched it.
    it("scans the base again when the scanner's own files change, its rules among them", async () => {
      const install = mkdtempSync(join(tmpdir(), "tera-install-"));
      const repo = mkdtempSync(join(tmpdir(), "tera-rules-"));
      try {
        cpSync(join(REPO_ROOT, "factory", "adapters"), join(install, "factory", "adapters"), { recursive: true });
        const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, encoding: "utf8" }).stdout.trim();
        git("init", "-q", "-b", "main");
        writeFileSync(join(repo, "a.ts"), "export const a = BAD();\n");
        git("add", "-A");
        git("commit", "-qm", "base");
        const base = git("rev-parse", "HEAD");
        const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, TERA_ESLINT_HOME: join(repo, "no-eslint"), TERA_FAKE_LOG: log };
        const scan = () => scanBase({ worktree: repo, base, category: "security", impl: "terafactory", fn: "tera_security_sast_scan", env, timeoutMs: 60_000, terafactoryRoot: install });
        writeFileSync(log, "");
        const scans = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).length;
        await scan();
        await scan();
        assert.equal(scans(), 1, "kept for the same rules");
        appendFileSync(join(install, "factory", "adapters", "security", "rules", "java", "java-sql-string-concat.yaml"), "# changed\n");
        await scan();
        assert.equal(scans(), 2, "scanned again under the new rules");
      } finally {
        rmSync(install, { recursive: true, force: true });
        rmSync(repo, { recursive: true, force: true });
      }
    });

    // what a scanner skips is policy, and only a lead lets a finding stand.
    it("fails a change that edits what a scanner skips, before scanning it, and says to put it back", async () => {
      writeFileSync(log, "");
      const { record, repo } = await gate((r) => writeFileSync(join(r, ".gitleaksignore"), "src/b.ts:generic-api-key:1\n"));
      try {
        assert.deepEqual([record.outcome, record.summary?.["reason"], record.summary?.["files"]], ["FAIL", "scanner_policy_changed", [".gitleaksignore"]]);
        assert.match(String(record.summary?.["output_tail"]), /Put it back as it is on the base/);
        assert.equal(readFileSync(log, "utf8").trim(), "", "nothing is scanned under a policy the change wrote");
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });

    it("lets a finding stand that a lead excepted by its fingerprint, records it, and not once its code changes", async () => {
      const first = await gate((r) => writeFileSync(join(r, "src", "b.ts"), "export const b = BAD();\n"));
      const fingerprint = (JSON.parse(readFileSync(newStore(first.repo).blobPath(first.record.artifacts!.find((a) => a.kind === "report")!.digest)!, "utf8")) as { findings: { file: string; fingerprint: string }[] }).findings.find((f) => f.file === "src/b.ts")!.fingerprint;
      rmSync(first.repo, { recursive: true, force: true });
      const exceptions = `  exceptions:\n    - { fingerprint: "${fingerprint}", rule: opengrep/bad-call, file: src/b.ts, reason: "a test double, never shipped", by: lead@acme.test, at: "2026-11-05T12:00:00Z" }\n`;
      const stands = await gate((r) => writeFileSync(join(r, "src", "b.ts"), "export const b = BAD();\n"), { exceptions });
      try {
        assert.deepEqual([stands.record.outcome, stands.record.summary?.["introduced"]], ["PASS", 0]);
        assert.deepEqual(stands.record.summary?.["excepted"], [{ fingerprint, rule: "opengrep/bad-call", file: "src/b.ts", by: "lead@acme.test", reason: "a test double, never shipped" }]);
      } finally {
        rmSync(stands.repo, { recursive: true, force: true });
      }
      const changed = await gate((r) => writeFileSync(join(r, "src", "b.ts"), "export const b = BAD(other);\n"), { exceptions });
      try {
        assert.equal(changed.record.outcome, "FAIL", "the exception was for that code, not this");
      } finally {
        rmSync(changed.repo, { recursive: true, force: true });
      }
    });

    it("never passes a change whose base could not be scanned", async () => {
      const { record, repo } = await gate((r) => writeFileSync(join(r, "src", "b.ts"), "ok\n"), { base: () => "0".repeat(40) });
      try {
        assert.deepEqual([record.outcome, record.summary?.["reason"]], ["INCONCLUSIVE", "base_not_scanned"]);
        assert.ok(existsSync(repo));
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  });
});
