// a project that allows only some licences has each dependency's
// licence looked up (deps.dev, kept per package version) and a package under
// any other, or an expression none of whose sides it allows, is a finding;
// one whose licence cannot be read is recorded below the default bar. A
// stand-in trivy lists the packages; the licences are already in the cache,
// so nothing reaches the network.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { readFindingsReport } from "../../cli/src/evidence/security-findings.ts";

const PACKAGES = { Results: [
  { Target: "package-lock.json", Type: "npm", Packages: [{ Name: "web", Version: "1.0.0", Relationship: "root" }, { Name: "left-pad", Version: "1.3.0", Relationship: "direct" }, { Name: "gpl-thing", Version: "2.0.0", Relationship: "indirect" }, { Name: "dual", Version: "1.0.0", Relationship: "direct" }, { Name: "odd", Version: "0.1.0", Relationship: "direct" }] },
  { Target: "Gemfile.lock", Type: "bundler", Packages: [{ Name: "rack", Version: "3.0.0" }] },
] };
const CACHED: Record<string, string[]> = { "left-pad@1.3.0": ["MIT"], "gpl-thing@2.0.0": ["GPL-3.0-only"], "dual@1.0.0": ["GPL-2.0-only OR MIT"], "odd@0.1.0": ["non-standard"] };

describe("a dependency's licence against the project's policy (KT-776)", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-licences-"));
    writeFileSync(join(root, "trivy"), `#!/bin/sh\nif [ "$1" = "version" ]; then printf '{"VulnerabilityDB":{"UpdatedAt":"%s"}}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"; exit 0; fi\nprintf '%s\\n' "$@" > "${join(root, "trivy.args")}"\nout=""; prev=""; for a in "$@"; do [ "$prev" = "--output" ] && out="$a"; prev="$a"; done\ncat > "$out" <<'JSON'\n${JSON.stringify(PACKAGES)}\nJSON\n`);
    chmodSync(join(root, "trivy"), 0o755);
    for (const [key, licences] of Object.entries(CACHED)) {
      mkdirSync(join(root, "xdg", "tera-licences", "npm"), { recursive: true });
      writeFileSync(join(root, "xdg", "tera-licences", "npm", `${encodeURIComponent(key)}.json`), JSON.stringify(licences));
    }
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [javascript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const scan = async (allowed: string | null) => {
    const out = join(root, "report.json");
    rmSync(out, { force: true });
    await callAdapter({ category: "security", impl: "trivy", fn: "tera_security_deps_scan", args: [root, out], repoRoot: root, env: { ...process.env, PATH: `${root}:/usr/bin:/bin`, XDG_CACHE_HOME: join(root, "xdg"), ...(allowed ? { TERA_ALLOWED_LICENCES: allowed } : {}) } });
    return readFindingsReport(readFileSync(out, "utf8"))!;
  };

  it("names a package under a licence the project does not allow, and one it cannot read or check, and passes the rest", async () => {
    const report = await scan("MIT,Apache-2.0");
    const licences = report.findings.filter((f) => f.tool === "licences").map((f) => [f.package, f.rule, f.severity]);
    assert.deepEqual(licences.sort(), [["gpl-thing", "licence-not-allowed", "high"], ["odd", "licence-unknown", "medium"], ["rack", "licence-unchecked", "medium"]].sort());
    const gpl = report.findings.find((f) => f.package === "gpl-thing")!;
    assert.match(gpl.message, /gpl-thing 2\.0\.0 is under GPL-3\.0-only, which this project does not allow \(an indirect dependency\)/);
    assert.equal(gpl.licence, "GPL-3.0-only");
    assert.ok(readFileSync(join(root, "trivy.args"), "utf8").includes("--list-all-pkgs"), "every package listed, to look each one up");
  });

  it("looks nothing up when the project allows any licence", async () => {
    const report = await scan(null);
    assert.equal(report.findings.filter((f) => f.tool === "licences").length, 0);
    assert.ok(!readFileSync(join(root, "trivy.args"), "utf8").includes("--list-all-pkgs"));
  });

  it("reads an SPDX expression as SPDX does: AND before OR, parentheses grouping, an exception its licence's", () => {
    const allowed = new Set(["MIT", "Apache-2.0", "BSD-3-Clause"]);
    const cases: [string, boolean][] = [["MIT", true], ["GPL-3.0-only", false], ["MIT OR Apache-2.0", true], ["(MIT OR GPL-2.0) AND BSD-3-Clause", true], ["MIT AND GPL-3.0", false], ["GPL-3.0 OR MIT AND Apache-2.0", true], ["Apache-2.0 WITH LLVM-exception", true], ["", false]];
    const script = `import sys; sys.path.insert(0, ${JSON.stringify(join(import.meta.dirname, "../../factory/adapters/security"))}); from licences import permitted; import json; print(json.dumps([permitted(e, set(${JSON.stringify([...allowed])})) for e in ${JSON.stringify(cases.map((c) => c[0]))}]))`;
    const r = spawnSync("python3", ["-I", "-c", script], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(r.stdout), cases.map((c) => c[1]));
  });
});
