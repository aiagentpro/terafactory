// Principle C.3 / M.3 — generated TypeScript types must be reproducible
// from their .schema.yaml source and committed output must never drift
// from what `npm run generate:types` would produce right now.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const GENERATED_DIR = join(REPO_ROOT, "cli", "src", "types", "generated");
const GENERATE_SCRIPT = join(REPO_ROOT, "scripts", "generate-types.mjs");

function walk(dir: string, suffix: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full, suffix));
    } else if (entry.endsWith(suffix)) {
      out.push(full);
    }
  }
  return out;
}

describe("generated TypeScript types are up to date with their schemas", () => {
  it("regenerating from the real schemas into a scratch directory produces byte-identical output", () => {
    const scratch = mkdtempSync(join(tmpdir(), "tera-types-"));
    try {
      execFileSync(process.execPath, [GENERATE_SCRIPT], {
        cwd: REPO_ROOT,
        stdio: "pipe",
        env: { ...process.env, TERA_TYPES_OUT_DIR: scratch },
      });

      const scratchFiles = walk(scratch, ".ts").map((f) => relative(scratch, f)).sort();
      const committedFiles = walk(GENERATED_DIR, ".ts").map((f) => relative(GENERATED_DIR, f)).sort();
      assert.deepEqual(scratchFiles, committedFiles, "the set of generated files has drifted from the schema sources");

      for (const rel of scratchFiles) {
        const fresh = readFileSync(join(scratch, rel), "utf8");
        const committed = readFileSync(join(GENERATED_DIR, rel), "utf8");
        assert.equal(fresh, committed, `${rel} is stale — run \`npm run generate:types\` and commit the result`);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("covers every frozen contract schema", () => {
    const contractsDir = join(REPO_ROOT, "factory", "schema", "contracts");
    const schemas = walk(contractsDir, ".schema.yaml");
    assert.ok(schemas.length >= 30, `expected at least 30 contract schemas, found ${schemas.length}`);
    for (const schemaPath of schemas) {
      const rel = relative(contractsDir, schemaPath).replace(/\.schema\.yaml$/, ".ts");
      const generatedPath = join(GENERATED_DIR, rel);
      assert.ok(statSync(generatedPath, { throwIfNoEntry: false }), `no generated type file for ${relative(REPO_ROOT, schemaPath)} (expected ${relative(REPO_ROOT, generatedPath)})`);
    }
  });
});
