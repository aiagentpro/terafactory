// W4-PLAN-006, NFR-INSTALL-01. Every fixture in
// examples/seeded-failures/ HALTs (or audits) for exactly the reason it
// seeds, run through the real loop from a fresh checkout.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { fixtureRepo, haltLogCodes, REPO_ROOT } from "./fixture-repo.ts";

const CORPUS = join(REPO_ROOT, "examples/seeded-failures");
interface Expected {
  readonly halt?: string;
  readonly halt_log: readonly string[];
  readonly agent?: string;
}

const fixtures = readdirSync(CORPUS).filter((d) => statSync(join(CORPUS, d)).isDirectory()).sort();

describe("seeded-failure corpus (examples/seeded-failures)", () => {
  it("has the fixtures its README documents", () => {
    assert.deepEqual(fixtures, ["attempts-exhausted", "budget-exhausted", "forbidden-command", "harness-unavailable", "template-error"]);
  });

  for (const name of fixtures) {
    it(`${name}: fails for its seeded reason`, async () => {
      const expected = parseYaml(readFileSync(join(CORPUS, name, "expected.yaml"), "utf8")) as Expected;
      const repo = fixtureRepo(join(CORPUS, name), expected.agent);
      try {
        const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
        assert.equal(dispatched.length, 1);
        const unit = dispatched[0]!;
        if (expected.halt !== undefined) {
          assert.equal(unit.kind, "halted", JSON.stringify(unit));
          if (unit.kind === "halted") assert.equal(unit.reason, expected.halt);
        } else {
          assert.notEqual(unit.kind, "halted", JSON.stringify(unit));
        }
        assert.deepEqual(haltLogCodes(repo.root), [...expected.halt_log].sort());
      } finally {
        repo.cleanup();
      }
    });
  }
});
