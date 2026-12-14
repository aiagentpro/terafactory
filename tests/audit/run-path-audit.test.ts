// W4-PLAN-005, FR-PLAN-04. Given the orchestrator's run path,
// when audited, no code path invokes an interactive planning framework.
// The audit runs against the real repository (it must be clean) and
// against synthetic fixtures (it must catch each kind of violation).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { auditRunPath, RUN_PATH_ROOTS, stripComments } from "../../cli/src/audit/run-path-audit.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

function fixture(files: Record<string, string>): { root: string; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), "tera-runpath-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("auditRunPath — the shipped run path (FR-PLAN-04)", () => {
  it("no module reachable from cli/src/loop, cli/src/harness or cli/src/runtime reaches a planning framework", () => {
    assert.deepEqual(auditRunPath(REPO_ROOT), []);
  });

  it("audits the documented run-path roots", () => {
    assert.deepEqual([...RUN_PATH_ROOTS], ["cli/src/loop", "cli/src/harness", "cli/src/runtime"]);
  });
});

describe("auditRunPath — catches each violation", () => {
  it("a transitive import of the skill layer, reporting the import chain", () => {
    const fx = fixture({
      "cli/src/loop/dispatch.ts": 'import { plan } from "../lib/planner.ts";\nexport const x = plan;\n',
      "cli/src/lib/planner.ts": 'import { resolve } from "../skills/resolver.ts";\nexport const plan = resolve;\n',
      "cli/src/skills/resolver.ts": "export const resolve = 1;\n",
    });
    try {
      assert.deepEqual(auditRunPath(fx.root), [
        { module: "cli/src/skills/resolver.ts", kind: "imports_skill_layer", detail: "the run path reaches the skill-framework escape hatch", via: ["cli/src/loop/dispatch.ts", "cli/src/lib/planner.ts", "cli/src/skills/resolver.ts"] },
      ]);
    } finally {
      fx.cleanup();
    }
  });

  it("a planning-framework package import and a spawned framework command", () => {
    const fx = fixture({
      "cli/src/harness/a.ts": 'import x from "bmad-method";\nexport { x };\n',
      "cli/src/runtime/b.ts": 'import { spawnSync } from "node:child_process";\nspawnSync("npx", ["bmad-method", "install"]);\nspawnSync("specify", ["init", "."]);\n',
      "cli/src/loop/c.ts": 'export const skill = "bmad:analyst";\n',
    });
    try {
      const kinds = auditRunPath(fx.root).map((v) => [v.module, v.kind]);
      assert.deepEqual(kinds, [
        ["cli/src/harness/a.ts", "imports_planning_package"],
        ["cli/src/harness/a.ts", "names_planning_framework"],
        ["cli/src/loop/c.ts", "names_planning_framework"],
        ["cli/src/runtime/b.ts", "names_planning_framework"],
      ]);
    } finally {
      fx.cleanup();
    }
  });

  it("a type-only import is erased at runtime and is not a code path", () => {
    const fx = fixture({
      "cli/src/loop/a.ts": 'import type { Cfg } from "../skills/types.ts";\nexport type X = Cfg;\n',
      "cli/src/skills/types.ts": "export interface Cfg { bmad?: string }\n",
    });
    try {
      assert.deepEqual(auditRunPath(fx.root), []);
    } finally {
      fx.cleanup();
    }
  });

  it("ignores comments that merely mention a framework, and does not mistake // in a string for a comment", () => {
    const fx = fixture({
      "cli/src/loop/ok.ts": '// No BMad or Spec Kit here (ADR-053).\n/* terafactory skill is the escape hatch */\nexport const url = "https://example.com//path";\n',
      "cli/src/loop/bad.ts": 'export const url = "https://x.test//a"; export const cmd = "terafactory skill analyst";\n',
    });
    try {
      assert.deepEqual(
        auditRunPath(fx.root).map((v) => v.module),
        ["cli/src/loop/bad.ts"],
      );
    } finally {
      fx.cleanup();
    }
  });
});

describe("stripComments", () => {
  it("keeps string and template literals, including escaped quotes", () => {
    assert.equal(stripComments('a // x\nb /* y */ c "d // e" `f /* g */` \'h\\\'i\''), 'a \nb  c "d // e" `f /* g */` \'h\\\'i\'');
  });

  it("treats a regex literal containing quotes as a regex, so a later comment is still stripped", () => {
    const src = 'const name = /^\\s*name:\\s*"?([^"\\n]+)"?/m.exec(raw);\n/** consumed by bmad skills */\nconst x = a / b / c; // bmad\n';
    const out = stripComments(src);
    assert.doesNotMatch(out, /bmad/);
    assert.match(out, /\/\^\\s\*name:/);
    assert.match(out, /a \/ b \/ c;/);
  });
});
