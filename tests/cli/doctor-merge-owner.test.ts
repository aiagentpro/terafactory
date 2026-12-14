// doctor says who merges the factory's pull requests. A workflow job
// that merges pull requests without skipping the factory's ticket branches
// can merge a change the factory did not certify (the testbed's CI did, for
// AW-99 and AW-102). A warning, never a failure.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mergeOwnerChecks } from "../../cli/src/cli/doctor.ts";

const MERGES = `on: pull_request
jobs:
  checks:
    runs-on: ubuntu-latest
    steps: [{ run: "make test" }]
  auto-merge:
    needs: [checks]
    if: github.event.pull_request.base.ref == 'dev'
    runs-on: ubuntu-latest
    steps:
      - run: gh pr merge \${{ github.event.pull_request.number }} --squash --delete-branch
`;

function repoWith(workflows: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "tera-merge-owner-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  for (const [name, body] of Object.entries(workflows)) writeFileSync(join(root, ".github", "workflows", name), body);
  return root;
}

describe("who merges the factory's pull requests (KT-261)", () => {
  it("warns about a job that merges pull requests without skipping the factory's branches, and names the fix", () => {
    const root = repoWith({ "ci.yml": MERGES });
    try {
      const [check] = mergeOwnerChecks(root, "github", false);
      assert.equal(check!.ok, true, "a warning, never a failure");
      assert.match(check!.detail!, /^warning: \.github\/workflows\/ci\.yml job auto-merge merges pull requests, the factory's included, without waiting for terafactory\/certify/);
      assert.match(check!.detail!, /!startsWith\(github\.head_ref, 'tera\/'\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is quiet about a job that skips the factory's branches, an auto-merge action is seen too, and nothing is checked without a git host", () => {
    const skips = MERGES.replace("if: github.event.pull_request.base.ref == 'dev'", "if: github.event.pull_request.base.ref == 'dev' && !startsWith(github.head_ref, 'tera/')");
    const root = repoWith({ "ci.yml": skips, "bot.yaml": "jobs:\n  merge:\n    steps:\n      - uses: pascalgn/automerge-action@v0.16.3\n", "broken.yml": "jobs: [" });
    try {
      const [check] = mergeOwnerChecks(root, "github", true);
      assert.match(check!.detail!, /^warning: \.github\/workflows\/bot\.yaml job merge merges/);
      writeFileSync(join(root, ".github", "workflows", "bot.yaml"), "jobs: {}\n");
      assert.deepEqual(mergeOwnerChecks(root, "github", true), [{ name: "who merges the factory's pull requests", ok: true, detail: "no workflow merges them: the factory merges certified ones (factory.auto_merge)" }]);
      assert.deepEqual(mergeOwnerChecks(root, "none", true), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
