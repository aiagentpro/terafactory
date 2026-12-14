// W2-CERT-009, FR-CERT-04, design.md §9.6, §9.8 — one verifier
// label, decided fail-closed, shown identically by the CLI and the Check
// Run; publication maps only CERTIFIED to success.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { certificateHeadline, determineVerifierMode, verifierLabel } from "../../cli/src/certify/label.ts";
import { CheckRunPublishError, checkRunConclusion, publishCheckRun, renderCheckRunSummary } from "../../cli/src/certify/publish.ts";
import { certifySubject } from "../../cli/src/certify/certify.ts";
import { formatCertifyResult } from "../../cli/src/cli/certify.ts";
import { policyDigestOf } from "../../cli/src/certify/policy-ref.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import { draft } from "../evidence/helpers.ts";
import { commitFile, git, originClone, policyYaml } from "./git-fixture.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const FIXTURE_ROOT = resolve(import.meta.dirname, "..", "evidence", "fixtures");
const MAIN_POLICY = policyYaml(["test.unit"]);

function evidence(environment_id: string) {
  return [{ producer: { ...draft().producer, environment_id } }];
}

describe("determineVerifierMode — fail closed toward self_certified", () => {
  it("is self_certified unless independence is declared", () => {
    assert.equal(determineVerifierMode({ declaredIndependent: false, certifierEnvironmentId: "env-b", evidence: evidence("env-a") }), "self_certified");
  });

  it("is independent when declared and no evidence came from the certifier's environment", () => {
    assert.equal(determineVerifierMode({ declaredIndependent: true, certifierEnvironmentId: "env-b", evidence: evidence("env-a") }), "independent");
  });

  it("refuses a declared independence the evidence contradicts", () => {
    assert.equal(determineVerifierMode({ declaredIndependent: true, certifierEnvironmentId: "env-a", evidence: [...evidence("env-c"), ...evidence("env-a")] }), "self_certified");
  });
});

describe("the label is identical on every surface", () => {
  it("each mode has one distinct label", () => {
    assert.equal(verifierLabel("self_certified"), "self-certified");
    assert.equal(verifierLabel("independent"), "independently verified");
  });

  it("CLI output and Check Run summary carry the same headline for the same certificate", async () => {
    for (const independent of [false, true]) {
      const f = originClone(MAIN_POLICY);
      try {
        const head = commitFile(f.clone, "src/a.ts", "a\n", "a");
        const subject = { commit: head, tree: git(f.clone, "rev-parse", "HEAD^{tree}"), base: f.mainCommit };
        new EvidenceStore({ repoRoot: f.clone }).write(draft({
          gate_id: "test.unit",
          subject,
          producer: { ...draft().producer, environment_id: "env-ci-runner", policy_digest: policyDigestOf(MAIN_POLICY) },
          finished_at: new Date().toISOString(),
        }));
        const result = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "action@gha", declaredIndependent: independent, environmentId: "env-clean-checkout" });
        const headline = certificateHeadline(result.certificate);
        assert.equal(headline, `CERTIFIED · ${independent ? "independently verified" : "self-certified"} by action@gha · unsigned`);
        assert.ok(formatCertifyResult(result).includes(headline));
        assert.equal(renderCheckRunSummary(result.certificate).split("\n")[0], `# ${headline}`);
      } finally {
        f.cleanup();
      }
    }
  });

  it("no surface renders a verifier or inspection label except through label.ts", () => {
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((e) => {
      const p = join(dir, e);
      return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(p) ? [p] : [];
    });
    // The floor client too: History once spelled its own wording.
    const files = [...walk(join(REPO, "cli", "src")), ...walk(join(REPO, "floor-client", "src"))];
    const offenders = files
      .filter((f) => !f.endsWith(join("certify", "label.ts")))
      .filter((f) => /["'`>](?:\s*)(?:self-certified|independently verified|independently inspected)/i.test(readFileSync(f, "utf8")));
    assert.deepEqual(offenders, []);
  });
});

describe("publishCheckRun", () => {
  const certificate = (verdict: Certificate["verdict"]): Certificate => ({
    ...(JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "fixtures", "certify", "canonical-certificate.json"), "utf8")) as Certificate),
    verdict,
  });

  function withPublishDir(body: (dir: string) => Promise<void>, env: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "tera-publish-"));
    for (const [k, v] of Object.entries({ FAKE_PUBLISH_DIR: dir, ...env })) process.env[k] = v;
    return body(dir).finally(() => {
      for (const k of ["FAKE_PUBLISH_DIR", ...Object.keys(env)]) delete process.env[k];
      rmSync(dir, { recursive: true, force: true });
    });
  }

  it("maps only CERTIFIED to success; NOT_CERTIFIED and FAILED are failure, never neutral or skipped", () => {
    assert.equal(checkRunConclusion({ verdict: "CERTIFIED" }), "success");
    assert.equal(checkRunConclusion({ verdict: "NOT_CERTIFIED" }), "failure");
    assert.equal(checkRunConclusion({ verdict: "FAILED" }), "failure");
  });

  it("publishes terafactory/certify on the subject commit with the labelled summary", async () => {
    await withPublishDir(async (dir) => {
      const cert = certificate("NOT_CERTIFIED");
      const result = await publishCheckRun({ repoRoot: dir, gitHost: "checks", adapterRoot: FIXTURE_ROOT, certificate: cert, reasons: ["required gate x has no usable evidence (NOT_RUN)"], detailsUrl: "https://ci.example/1" });
      assert.deepEqual(result, { kind: "published", via: "check_run", checkRunId: 7, htmlUrl: "https://git.example/runs/7" });
      assert.deepEqual(readFileSync(join(dir, "args"), "utf8").trim().split("\n"), [cert.subject.commit, "terafactory/certify", "failure", "https://ci.example/1"]);
      const summary = readFileSync(join(dir, "summary.md"), "utf8");
      assert.equal(summary.split("\n")[0], `# ${certificateHeadline(cert)}`);
      assert.match(summary, /required gate x has no usable evidence/);
      assert.match(summary, /never production approval/);
    });
  });

  it("reports a commit-status fallback when the host cannot create check runs", async () => {
    await withPublishDir(async (dir) => {
      const result = await publishCheckRun({ repoRoot: dir, gitHost: "checks", adapterRoot: FIXTURE_ROOT, certificate: certificate("CERTIFIED") });
      assert.equal(result.kind === "published" && result.via, "commit_status");
    }, { FAKE_PUBLISH_KIND: "commit_status" });
  });

  it("is not_configured on the shipped none adapter and a typed git_error on host failure", async () => {
    await withPublishDir(async (dir) => {
      assert.deepEqual(await publishCheckRun({ repoRoot: dir, gitHost: "none", certificate: certificate("CERTIFIED") }), { kind: "not_configured" });
      await assert.rejects(publishCheckRun({ repoRoot: dir, gitHost: "checks", adapterRoot: FIXTURE_ROOT, certificate: certificate("CERTIFIED") }), (e: unknown) =>
        e instanceof CheckRunPublishError && e.failure_mode === "git_error" && e.adapter === "git/checks");
    }, { FAKE_PUBLISH_FAIL: "1" });
  });
});
