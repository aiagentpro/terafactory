// W2-CERT-005, FR-CERT-01 — policy comes
// from a trusted ref, never from the revision under test. Real git
// repositories: a bare "origin" whose default branch holds the trusted
// policy, and a clone whose PR branch rewrites that policy.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PolicyResolutionError, policyDigestOf, resolveTrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { commitFile, git, originClone, policyYaml as policy } from "./git-fixture.ts";

/** origin/main carries `mainPolicy`; the clone's PR branch commits a policy that drops every required gate. */
function fixture(mainPolicy: string) {
  const f = originClone(mainPolicy, "feat/weaken-policy");
  const prCommit = commitFile(f.clone, "agentic.config.yaml", policy([]), "PR drops every required gate");
  return { ...f, prCommit };
}

describe("resolveTrustedPolicy", () => {
  it("ignores a PR's modified policy in favour of the remote default branch", async () => {
    const f = fixture(policy(["test.unit", "security.sast"]));
    try {
      // The PR's own policy is also what sits in the working tree right now.
      writeFileSync(join(f.clone, "agentic.config.yaml"), policy([], "certify_extra: 1\n"));
      const resolved = await resolveTrustedPolicy({ repoRoot: f.clone });
      assert.deepEqual(resolved.config.certify.required_gates, ["test.unit", "security.sast"]);
      assert.equal(resolved.ref, "refs/remotes/origin/main:agentic.config.yaml");
      assert.equal(resolved.commit, f.mainCommit);
      assert.equal(resolved.digest, policyDigestOf(policy(["test.unit", "security.sast"])));
      assert.notEqual(resolved.commit, f.prCommit);
    } finally {
      f.cleanup();
    }
  });

  it("uses an explicit --policy-ref, with or without a path", async () => {
    const f = fixture(policy(["test.unit"]));
    try {
      const plain = await resolveTrustedPolicy({ repoRoot: f.clone, policyRef: "origin/main" });
      const withPath = await resolveTrustedPolicy({ repoRoot: f.clone, policyRef: "origin/main:agentic.config.yaml" });
      assert.equal(plain.commit, f.mainCommit);
      assert.equal(plain.ref, "origin/main:agentic.config.yaml");
      assert.equal(withPath.digest, plain.digest);
    } finally {
      f.cleanup();
    }
  });

  it("follows certify.trusted_policy_ref declared by the trusted config — exactly one hop", async () => {
    const f = fixture(policy(["test.unit"], "  trusted_policy_ref: refs/remotes/origin/policy:policy/agentic.config.yaml\n"));
    try {
      const seedPolicyBranch = f.clone;
      git(seedPolicyBranch, "checkout", "-q", "-b", "policy", "origin/main");
      // The hop target itself points further; that second pointer must be ignored.
      const policyCommit = commitFile(seedPolicyBranch, "policy/agentic.config.yaml",
        policy(["test.unit", "test.e2e"], "  trusted_policy_ref: refs/heads/feat/weaken-policy\n"), "central policy");
      git(seedPolicyBranch, "push", "-q", "origin", "policy");
      git(seedPolicyBranch, "fetch", "-q", "origin");
      const resolved = await resolveTrustedPolicy({ repoRoot: f.clone });
      assert.equal(resolved.ref, "refs/remotes/origin/policy:policy/agentic.config.yaml");
      assert.equal(resolved.commit, policyCommit);
      assert.deepEqual(resolved.config.certify.required_gates, ["test.unit", "test.e2e"]);
    } finally {
      f.cleanup();
    }
  });

  it("does not hop when the trusted config points at itself", async () => {
    const f = fixture(policy(["test.unit"], "  trusted_policy_ref: refs/remotes/origin/main:agentic.config.yaml\n"));
    try {
      const resolved = await resolveTrustedPolicy({ repoRoot: f.clone });
      assert.equal(resolved.commit, f.mainCommit);
    } finally {
      f.cleanup();
    }
  });

  it("fails closed with certify.policy_unresolvable when there is no remote default branch", async () => {
    const f = fixture(policy(["test.unit"]));
    try {
      git(f.clone, "remote", "set-head", "origin", "--delete");
      await assert.rejects(resolveTrustedPolicy({ repoRoot: f.clone }), (e: unknown) =>
        e instanceof PolicyResolutionError && e.failure_mode === "certify.policy_unresolvable" && /--policy-ref/.test(e.message));
    } finally {
      f.cleanup();
    }
  });

  for (const [name, ref] of [["an unknown ref", "origin/nope"], ["a missing file", "origin/main:nope.yaml"], ["an option-shaped ref", "--output=/tmp/x"]] as const) {
    it(`fails closed with certify.policy_unresolvable for ${name}`, async () => {
      const f = fixture(policy(["test.unit"]));
      try {
        await assert.rejects(resolveTrustedPolicy({ repoRoot: f.clone, policyRef: ref }), (e: unknown) =>
          e instanceof PolicyResolutionError && e.failure_mode === "certify.policy_unresolvable");
      } finally {
        f.cleanup();
      }
    });
  }

  it("fails closed with certify.policy_invalid when the trusted config does not validate", async () => {
    const f = fixture("certify:\n  on_not_run: maybe\n");
    try {
      await assert.rejects(resolveTrustedPolicy({ repoRoot: f.clone }), (e: unknown) =>
        e instanceof PolicyResolutionError && e.failure_mode === "certify.policy_invalid");
    } finally {
      f.cleanup();
    }
  });
});

describe("policyDigestOf", () => {
  it("ignores formatting and comments but not content", () => {
    const a = policy(["test.unit"]);
    const b = `# trusted\n${a.replace("[test.unit]", "\n    - test.unit")}`;
    assert.equal(policyDigestOf(a), policyDigestOf(b));
    assert.notEqual(policyDigestOf(a), policyDigestOf(policy(["test.e2e"])));
    assert.match(policyDigestOf(a), /^sha256:[0-9a-f]{64}$/);
  });
});

describe("resolveTrustedPolicy — a repository with no remote", () => {
  /** A local-only repository whose `main` holds the policy, checked out on a unit branch that weakens it. */
  function localOnly() {
    const root = mkdtempSync(join(tmpdir(), "tera-policy-local-"));
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "ci@test");
    git(root, "config", "user.name", "CI");
    const mainCommit = commitFile(root, "agentic.config.yaml", policy(["command.test_unit"]), "policy");
    git(root, "checkout", "-q", "-b", "tera/DEMO-1");
    commitFile(root, "agentic.config.yaml", policy([]), "unit drops every required gate");
    return { root, mainCommit, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  it("trusts the local base branch the loop names, never the unit branch", async () => {
    const f = localOnly();
    try {
      const resolved = await resolveTrustedPolicy({ repoRoot: f.root, localBaseBranch: "main" });
      assert.equal(resolved.ref, "refs/heads/main:agentic.config.yaml");
      assert.equal(resolved.commit, f.mainCommit);
      assert.deepEqual(resolved.config.certify.required_gates, ["command.test_unit"]);
    } finally {
      f.cleanup();
    }
  });

  it("treats the symbolic origin/HEAD a removed remote left behind as unset, and trusts the local base", async () => {
    const f = localOnly();
    try {
      git(f.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      const resolved = await resolveTrustedPolicy({ repoRoot: f.root, localBaseBranch: "main" });
      assert.equal(resolved.ref, "refs/heads/main:agentic.config.yaml");
      assert.equal(resolved.commit, f.mainCommit);
    } finally {
      f.cleanup();
    }
  });

  it("still fails closed without a base to fall back to, and when a remote exists but records no HEAD", async () => {
    const f = localOnly();
    try {
      await assert.rejects(resolveTrustedPolicy({ repoRoot: f.root }), (e: unknown) => e instanceof PolicyResolutionError && e.failure_mode === "certify.policy_unresolvable");
      git(f.root, "remote", "add", "origin", "https://example.invalid/demo.git");
      await assert.rejects(resolveTrustedPolicy({ repoRoot: f.root, localBaseBranch: "main" }), (e: unknown) => e instanceof PolicyResolutionError && e.failure_mode === "certify.policy_unresolvable");
    } finally {
      f.cleanup();
    }
  });
});
