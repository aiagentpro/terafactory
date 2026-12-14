// Credentialed integration test for git=github check-run ingestion
// (W2-CERT-004). Runs only when TERA_IT_GH_REPO (owner/repo) and
// TERA_IT_GH_SHA (a commit with completed check runs) are set and `gh`
// is authenticated; skipped otherwise, including in the default unit run.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";

import { ingestCheckRuns } from "../../cli/src/evidence/ci-ingest.ts";
import { POLICY_DIGEST, newStore, tempRepo } from "../evidence/helpers.ts";

const repoSlug = process.env.TERA_IT_GH_REPO;
const sha = process.env.TERA_IT_GH_SHA;
const skip = !repoSlug || !sha ? "set TERA_IT_GH_REPO and TERA_IT_GH_SHA to run" : false;

describe("git=github check-run ingestion (integration)", { skip }, () => {
  it("ingests every completed check run on the commit as a valid, revision-bound record", async () => {
    const repo = tempRepo("tera-it-github-");
    const previous = process.env.GH_REPO;
    process.env.GH_REPO = repoSlug;
    try {
      const store = newStore(repo);
      const result = await ingestCheckRuns({
        repoRoot: repo,
        store,
        gitHost: "github",
        subject: { commit: sha!, tree: sha!, base: sha! },
        runId: "it-run",
        unitId: "it-unit",
        policyDigest: POLICY_DIGEST,
        requiredGates: [],
        freshnessTtlS: 3600,
        timeoutMs: 120_000,
      });
      assert.equal(result.kind, "ingested");
      if (result.kind !== "ingested") return;
      assert.ok(result.records.length > 0, "expected at least one completed check run on TERA_IT_GH_SHA");
      for (const record of result.records) {
        assert.equal(record.subject.commit, sha);
        assert.ok(store.blobPath(record.artifacts![0]!.digest), "log blob must be stored");
      }
      assert.equal(store.listForUnit("it-unit").length, result.records.length);
    } finally {
      if (previous === undefined) delete process.env.GH_REPO;
      else process.env.GH_REPO = previous;
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
