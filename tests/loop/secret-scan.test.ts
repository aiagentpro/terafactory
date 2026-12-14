// W12-AUDIT-002, guardrails.md §5 — the attempt's added lines are
// scanned for secrets before publish; findings name kinds, never values.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { scanBranchForSecrets } from "../../cli/src/loop/secret-scan.ts";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function repo(): { root: string; commit: (file: string, content: string) => void; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-secret-scan-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "ci@test");
  git(root, "config", "user.name", "CI");
  const commit = (file: string, content: string) => {
    writeFileSync(join(root, file), content);
    git(root, "add", file);
    git(root, "commit", "-q", "-m", file);
  };
  commit("README.md", "base\n");
  git(root, "checkout", "-q", "-b", "unit");
  return { root, commit, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("scanBranchForSecrets", () => {
  it("is clean for ordinary changes, including hashes and ids", () => {
    const r = repo();
    try {
      r.commit("a.ts", `export const sha = "${"a".repeat(40)}";\nexport const id = "01J9EVID00000000000000001";\n`);
      assert.deepEqual(scanBranchForSecrets(r.root, "main"), { kind: "clean" });
    } finally {
      r.cleanup();
    }
  });

  it("names each file and the kind of secret it adds, never the value", () => {
    const r = repo();
    const previous = process.env.TERA_SCAN_TEST_TOKEN;
    process.env.TERA_SCAN_TEST_TOKEN = "scan-known-secret-value-5e1f";
    try {
      r.commit("a.ts", `const k = "AKIA${"B".repeat(16)}";\n`);
      r.commit("b.env.example", "TOKEN=scan-known-secret-value-5e1f\n");
      const scan = scanBranchForSecrets(r.root, "main");
      assert.deepEqual(scan, { kind: "found", findings: [{ file: "a.ts", kinds: ["aws_access_key_id"] }, { file: "b.env.example", kinds: ["known_value"] }] });
      assert.equal(JSON.stringify(scan).includes("scan-known-secret-value"), false);
    } finally {
      if (previous === undefined) delete process.env.TERA_SCAN_TEST_TOKEN;
      else process.env.TERA_SCAN_TEST_TOKEN = previous;
      r.cleanup();
    }
  });

  it("ignores secrets the attempt removes, and secrets already on the base", () => {
    const r = repo();
    try {
      git(r.root, "checkout", "-q", "main");
      r.commit("legacy.ts", `const t = "ghp_${"L".repeat(36)}";\n`);
      git(r.root, "checkout", "-q", "unit");
      git(r.root, "merge", "-q", "main");
      r.commit("legacy.ts", "const t = process.env.TOKEN;\n");
      assert.deepEqual(scanBranchForSecrets(r.root, "main"), { kind: "clean" });
    } finally {
      r.cleanup();
    }
  });

  it("is unscannable — never clean — when the base cannot be diffed", () => {
    const r = repo();
    try {
      const scan = scanBranchForSecrets(r.root, "no-such-base");
      assert.equal(scan.kind, "unscannable");
    } finally {
      r.cleanup();
    }
  });
});
