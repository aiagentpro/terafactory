// `project.languages` is written from the repository's manifests at
// setup; doctor says when a hand-kept config has drifted from them.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { languagesChecks } from "../../cli/src/cli/doctor.ts";

describe("doctor compares project.languages with the repository (KT-399)", () => {
  it("passes when they agree, advises when they drift, and says nothing for a repository with no manifest", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-doctor-lang-"));
    try {
      writeFileSync(join(root, "pyproject.toml"), "[tool.poetry]\nname = \"api\"\n");
      assert.deepEqual(languagesChecks(root, ["python"]), [{ name: "project.languages match the repository", ok: true, detail: "python" }]);
      const drift = languagesChecks(root, ["typescript"]);
      assert.equal(drift.length, 1);
      assert.equal(drift[0]!.ok, true, "advisory, never a broken environment");
      assert.equal(drift[0]!.advisory, true);
      assert.match(drift[0]!.detail ?? "", /says typescript; the manifests show python \(missing: python\) \(not found: typescript\)/);
      rmSync(join(root, "pyproject.toml"));
      assert.deepEqual(languagesChecks(root, ["typescript"]), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
