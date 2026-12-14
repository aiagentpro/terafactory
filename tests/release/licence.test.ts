// ADR-076: terafactory is proprietary. LICENSE reserves all rights and
// package.json points at it; no open-source licence text ships; and every
// package installed with terafactory is named, at its locked version, with
// its licence in THIRD_PARTY_NOTICES.md, which ships in the package.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { runtimePackages } from "../../scripts/third-party-notices.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), "utf8");
const pkg = JSON.parse(read("package.json")) as { license: string; files: string[]; publishConfig?: { access?: string } };
// Licences that would oblige terafactory to open its own source, or deny proprietary use.
const COPYLEFT = /\b(A?GPL|LGPL|SSPL|EUPL|OSL|CPAL)\b/;

describe("terafactory's licence (ADR-076)", () => {
  it("ships THIRD_PARTY_NOTICES.md naming every installed package at its locked version, none copyleft", () => {
    assert.ok(pkg.files.includes("THIRD_PARTY_NOTICES.md"), "the notices travel with the package");
    const notices = read("THIRD_PARTY_NOTICES.md");
    const packages = runtimePackages(REPO_ROOT);
    assert.ok(packages.length > 0);
    const missing = packages.filter((p) => !notices.includes(`${p.name}@${p.version}`)).map((p) => `${p.name}@${p.version}`);
    assert.deepEqual(missing, [], "run npm run notices after a dependency change");
    assert.deepEqual(packages.filter((p) => COPYLEFT.test(p.license)).map((p) => `${p.name} ${p.license}`), [], "a dependency under a copyleft licence cannot ship with proprietary terafactory");
  });
});
