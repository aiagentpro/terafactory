import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { resolveSkillPath } from "../../cli/src/skills/resolver.ts";
import type { SkillsConfig } from "../../cli/src/config/config-loader.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const TERAFACTORY_ROOT = resolve(__dirname, "../..");

// Helper: stand up a fake consumer project with a fake _bmad install
// containing a single skill directory + SKILL.md frontmatter.
function makeFakeBmadInstall(consumerRoot: string, skills: readonly { dir: string; name: string }[]): string {
  const installPath = resolve(consumerRoot, "_bmad");
  // Mirror BMad's actual install layout: skills under .claude/skills/<dir>/
  const skillsDir = resolve(installPath, ".claude", "skills");
  mkdirSync(skillsDir, { recursive: true });
  for (const s of skills) {
    const dir = resolve(skillsDir, s.dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, "SKILL.md"), `---\nname: ${s.name}\ndescription: test\n---\n`);
  }
  return installPath;
}

describe("resolveSkillPath — bare and namespaced lookup", () => {
  let consumerRoot: string;
  const skills: SkillsConfig = {
    bmad: { version: "6.6.0", install_path: "_bmad" },
  };

  before(() => {
    consumerRoot = mkdtempSync(resolve(tmpdir(), "tera-resolver-"));
    makeFakeBmadInstall(consumerRoot, [
      { dir: "bmad-agent-analyst", name: "bmad-agent-analyst" },
      { dir: "bmad-testarch-trace", name: "bmad-testarch-trace" },
      { dir: "bmad-create-story", name: "bmad-create-story" },
      { dir: "bmad-tea", name: "bmad-tea" },
    ]);
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  it("resolves a bare logical name via the BMad alias table (analyst)", () => {
    const path = resolveSkillPath({
      name: "analyst",
      consumerRoot,
      factoryRoot: TERAFACTORY_ROOT,
      skills,
    });
    assert.ok(path, "expected a path");
    assert.ok(path!.endsWith("/bmad-agent-analyst"), `got ${path}`);
  });

  it("resolves the sm logical name to bmad-create-story (post-v6.6.0 mapping)", () => {
    const path = resolveSkillPath({
      name: "sm",
      consumerRoot,
      factoryRoot: TERAFACTORY_ROOT,
      skills,
    });
    assert.ok(path, "expected a path");
    assert.ok(path!.endsWith("/bmad-create-story"), `got ${path}`);
  });

  it("resolves an explicitly namespaced name (bmad:trace)", () => {
    const path = resolveSkillPath({
      name: "bmad:trace",
      consumerRoot,
      factoryRoot: TERAFACTORY_ROOT,
      skills,
    });
    assert.ok(path, "expected a path");
    assert.ok(path!.endsWith("/bmad-testarch-trace"), `got ${path}`);
  });

  it("resolves identity-mapped names (tea → bmad-tea)", () => {
    const path = resolveSkillPath({
      name: "tea",
      consumerRoot,
      factoryRoot: TERAFACTORY_ROOT,
      skills,
    });
    assert.ok(path, "expected a path");
    assert.ok(path!.endsWith("/bmad-tea"), `got ${path}`);
  });

  it("returns undefined for an unknown logical name", () => {
    const path = resolveSkillPath({
      name: "does-not-exist",
      consumerRoot,
      factoryRoot: TERAFACTORY_ROOT,
      skills,
    });
    assert.equal(path, undefined);
  });

  it("returns undefined when the framework is not declared in skills config", () => {
    const path = resolveSkillPath({
      name: "analyst",
      consumerRoot,
      factoryRoot: TERAFACTORY_ROOT,
      skills: {}, // no frameworks declared
    });
    assert.equal(path, undefined);
  });

  it("returns undefined when the framework is namespaced but not declared", () => {
    const path = resolveSkillPath({
      name: "gstack:component-spec",
      consumerRoot,
      factoryRoot: TERAFACTORY_ROOT,
      skills, // only bmad declared
    });
    assert.equal(path, undefined);
  });
});
