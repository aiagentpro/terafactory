import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { extensions } from "../../cli/src/extension/registry.ts";
import { workOf } from "../../cli/src/services/backlog.ts";
import { mapRepository, surveyMarkdown } from "../../cli/src/services/repo-survey.ts";

// No extension is registered in this process: this is the open edition.
test("the open edition registers no setup capability", () => {
  assert.equal(extensions.setup(), undefined);
});

test("a repository of unknown source is surveyed with no extension finding, and a staged story is no staged work", () => {
  const root = mkdtempSync(join(tmpdir(), "tera-open-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "main.xyz"), "program\n");
    const map = mapRepository(root);
    assert.equal(map.extension, null);
    assert.match(surveyMarkdown(map, []), /no manifest found/);
    assert.equal(workOf("Seam: batch.job:PAYJOB\nStep: 1 design", []), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
