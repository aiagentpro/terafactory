// `terafactory bootstrap apply` says where the change landed, as it really did:
// on the default branch when the project has no remote to review it on, on a new
// policy branch when it has one.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { runBootstrapCommand } from "../../cli/src/cli/bootstrap.ts";
import { writeFindings, type Finding } from "../../cli/src/bootstrap/findings.ts";
import { policyLanding } from "../../cli/src/services/config-commit.ts";
import { repo } from "../bootstrap/helpers.ts";

const CONFIG = "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const FINDING: Finding = {
  id: "bf-landing000001", fingerprint: "f", kind: "no_checks", severity: "high", title: "no checks", detail: "d", evidence: [],
  fix: { type: "config_change", detail: "write the checks", auto_applicable: true, change: { kind: "set_checks", checks: { unit: { run: "true" } }, require: ["command.unit"] } as never },
  status: "open", first_seen: "2026-01-01T00:00:00Z", last_seen: "2026-01-01T00:00:00Z",
};

const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

async function apply(root: string): Promise<string> {
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    assert.equal(await runBootstrapCommand(["apply", FINDING.id], root), 0);
  } finally {
    process.stdout.write = write;
  }
  return out;
}

describe("bootstrap apply says where the change landed", () => {
  it("on the default branch, naming why, when the project has no remote", async () => {
    const fx = repo({ "agentic.config.yaml": CONFIG });
    try {
      writeFindings(fx.root, { schema_version: 1, findings: [FINDING] });
      assert.match(policyLanding(fx.root), /^on main \(the project has no remote/);
      const out = await apply(fx.root);
      assert.match(out, /^bf-landing000001 applied on main \(the project has no remote to review it on\)\.$/m);
      assert.doesNotMatch(out, /policy branch/);
      assert.match(git(fx.root, "show", "main:agentic.config.yaml"), /required_gates:.*command\.unit/, "the change is on main");
    } finally {
      fx.cleanup();
    }
  });

  it("on a new policy branch for review when the project has a remote, leaving the default branch as it was", async () => {
    const fx = repo({ "agentic.config.yaml": CONFIG });
    const remote = mkdtempSync(join(tmpdir(), "tera-landing-remote-"));
    try {
      git(remote, "init", "-q", "--bare");
      git(fx.root, "remote", "add", "origin", remote);
      writeFindings(fx.root, { schema_version: 1, findings: [FINDING] });
      const before = git(fx.root, "rev-parse", "main");
      const out = await apply(fx.root);
      assert.match(out, /^bf-landing000001 applied on a new policy branch for review\.$/m);
      assert.equal(git(fx.root, "rev-parse", "main"), before, "main did not move");
      assert.match(git(fx.root, "branch", "--list", "tera/policy-*"), /tera\/policy-/);
    } finally {
      fx.cleanup();
      rmSync(remote, { recursive: true, force: true });
    }
  });
});
