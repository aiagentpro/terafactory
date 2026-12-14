// a dependency scan says which vulnerability database it read and
// when that database was made. One past the policy's limit, or none at all,
// decides nothing (INCONCLUSIVE scanner_db_stale), and the ticket is held as
// the machine's to fix, never the change's. When updating the database fails,
// the scan runs on the one it has, and says the update failed.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { runAdapterGates, staleDb } from "../../cli/src/evidence/adapter-gate.ts";
import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { spawnSync } from "node:child_process";
import { COMMIT, newStore, POLICY_DIGEST } from "./helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { machineKept } from "../../cli/src/loop/checks-unrun.ts";
import type { EvidenceRecord } from "../../cli/src/types/generated/evidence-record.ts";

// A trivy that fails to update its database when FAKE_UPDATE_FAILS is set (unless told to skip the update),
// says its database was made at FAKE_DB_UPDATED, and finds one vulnerable package.
const FAKE_TRIVY = `#!/bin/sh
if [ "$1" = "version" ] && [ "$2" != "--format" ]; then printf 'Version: 0.74.0\n'; exit 0; fi
if [ "$1" = "version" ]; then printf '{"Version":"0.74.0","VulnerabilityDB":{"Version":2,"UpdatedAt":"%s","DownloadedAt":"%s"}}' "$FAKE_DB_UPDATED" "$FAKE_DB_UPDATED"; exit 0; fi
case " $* " in *" --skip-db-update "*) skip=1 ;; *) skip="" ;; esac
echo "$*" >> "$FAKE_LOG"
if [ -n "$FAKE_UPDATE_FAILS" ] && [ -z "$skip" ]; then echo "FATAL failed to download vulnerability DB" >&2; exit 1; fi
out=""; prev=""; for a in "$@"; do [ "$prev" = "--output" ] && out="$a"; prev="$a"; done
printf '{"Results":[{"Target":"requirements.txt","Vulnerabilities":[{"PkgName":"flask","InstalledVersion":"0.12","VulnerabilityID":"CVE-2023-30861","Severity":"HIGH","FixedVersion":"2.3.2"}]}]}' > "$out"
`;

describe("a dependency scan's vulnerability database (KT-774)", () => {
  it("is stale past the policy's limit or when there is none, and fresh within it", () => {
    const now = new Date("2026-11-05T12:00:00Z");
    assert.equal(staleDb({ updated_at: "2026-11-05T00:00:00Z" }, 72, now), null);
    assert.equal(staleDb({ updated_at: "2026-11-01T00:00:00Z", update_failed: true }, 72, now), "the vulnerability database is 108 hours old, past the 72 the policy allows, and updating it failed");
    assert.equal(staleDb({ updated_at: null }, 72, now), "the scanner has no vulnerability database");
    assert.equal(staleDb(undefined, 72, now), null, "a scanner with no database has none to be stale");
  });

  it("holds the ticket as the machine's when a scan decided nothing for its database or its base, never the change's", () => {
    const record = (reason: string, outcome: EvidenceRecord["outcome"] = "INCONCLUSIVE") => ({ outcome, summary: { reason } }) as unknown as EvidenceRecord;
    assert.equal(machineKept(record("scanner_db_stale"), undefined), true);
    assert.equal(machineKept(record("base_not_scanned"), undefined), true);
    assert.equal(machineKept(record("report_unparseable"), undefined), false, "a report that cannot be read is no machine's excuse");
    assert.equal(machineKept(record("scanner_db_stale", "FAIL"), undefined), false);
  });

  describe("through the trivy adapter", () => {
    let root: string;
    before(() => {
      root = mkdtempSync(join(tmpdir(), "tera-trivy-db-"));
      writeFileSync(join(root, "trivy"), FAKE_TRIVY);
      chmodSync(join(root, "trivy"), 0o755);
      writeFileSync(join(root, "requirements.txt"), "flask==0.12\n");
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n");
    });
    after(() => rmSync(root, { recursive: true, force: true }));

    const scan = async (env: Record<string, string>) => (await callAdapter({ category: "security", impl: "trivy", fn: "tera_security_deps_scan", args: [root, join(root, "report.json")], repoRoot: root, env: { ...process.env, PATH: `${root}:/usr/bin:/bin`, FAKE_LOG: join(root, "calls.log"), XDG_CACHE_HOME: join(root, "cache"), ...env } })).parsed as { ok: boolean; db?: { updated_at: string; update_failed: boolean }; findings_count?: number };

    it("says when its database was made", async () => {
      const r = await scan({ FAKE_DB_UPDATED: "2026-11-05T10:00:00Z" });
      assert.deepEqual([r.ok, r.findings_count, r.db?.updated_at, r.db?.update_failed], [true, 1, "2026-11-05T10:00:00Z", false]);
    });

    it("leaves the gate undecided on a database past the limit, recording it, never a pass or a fail", async () => {
      const repo = mkdtempSync(join(tmpdir(), "tera-trivy-gate-"));
      const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, encoding: "utf8" }).stdout.trim();
      try {
        git("init", "-q", "-b", "main");
        writeFileSync(join(repo, "requirements.txt"), "flask==0.12\n");
        git("add", "-A");
        git("commit", "-qm", "base");
        const base = git("rev-parse", "HEAD");
        writeFileSync(join(repo, "app.py"), "x = 1\n");
        git("add", "-A");
        git("commit", "-qm", "change");
        const text = "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\nsecurity:\n  deps: trivy\n  db_max_age_hours: 24\ncertify:\n  required_gates: [security.deps]\n";
        const policy = { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(text, REPO_ROOT) };
        const env = { ...process.env, PATH: `${root}:/usr/bin:/bin`, FAKE_LOG: join(root, "calls.log"), XDG_CACHE_HOME: join(root, "cache"), FAKE_DB_UPDATED: "2026-01-01T00:00:00Z" };
        const [record] = await runAdapterGates({ store: newStore(repo), policy, worktree: repo, subject: { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), base }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 60_000, env });
        assert.deepEqual([record!.outcome, record!.summary?.["reason"]], ["INCONCLUSIVE", "scanner_db_stale"]);
        assert.match(String(record!.summary?.["detail"]), /past the 24 the policy allows/);
        assert.equal((record!.summary?.["db"] as { updated_at: string }).updated_at, "2026-01-01T00:00:00Z", "the database it read is on the evidence");
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });

    it("scans on the database it has when updating it fails, and says the update failed", async () => {
      const r = await scan({ FAKE_DB_UPDATED: "2026-11-04T10:00:00Z", FAKE_UPDATE_FAILS: "1" });
      assert.deepEqual([r.ok, r.findings_count, r.db?.update_failed], [true, 1, true]);
    });
  });
});
