// ADR-117: the scanners the server image carries are pinned and verified,
// their lockfiles reach the build context, and each is listed with its
// licence; none is AGPL (CLAUDE.md M.1, ADR-076 as amended).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (p: string): string => readFileSync(resolve(ROOT, p), "utf8");

describe("the scanners in the server image (ADR-117)", () => {
  const dockerfile = read("factory/server/Dockerfile");

  it("verifies each one: Gitleaks built from the pinned commit with a Go pinned by digest, Opengrep by the checksums pinned for each architecture", () => {
    assert.match(dockerfile, /ARG GO_IMAGE=golang:[0-9.]+-bookworm@sha256:[0-9a-f]{64}/);
    assert.match(dockerfile, /ARG GITLEAKS_COMMIT=[0-9a-f]{40}/);
    assert.match(dockerfile, /test "\$\(git -C \/src rev-parse HEAD\)" = "\$\{GITLEAKS_COMMIT\}"/, "the tag is the commit pinned");
    assert.match(dockerfile, /COPY --from=gitleaks \/out\/gitleaks \/usr\/local\/bin\/gitleaks/);
    assert.match(dockerfile, /ARG OPENGREP_SHA256_AMD64=[0-9a-f]{64}/);
    assert.match(dockerfile, /ARG OPENGREP_SHA256_ARM64=[0-9a-f]{64}/);
    assert.match(dockerfile, /echo "\$\{ogsha\}  opengrep" \| sha256sum -c -/);
    for (const arg of ["SNYK_SHA256_AMD64", "SNYK_SHA256_ARM64", "SONAR_SCANNER_SHA256_AMD64", "SONAR_SCANNER_SHA256_ARM64"]) assert.match(dockerfile, new RegExp(`ARG ${arg}=[0-9a-f]{64}`), arg);
    assert.match(dockerfile, /echo "\$\{snyksha\}  snyk" \| sha256sum -c -/);
    assert.match(dockerfile, /echo "\$\{sssha\}  sonar-scanner\.zip" \| sha256sum -c -/);
  });

  it("installs Bandit with every package hashed and ESLint from its lockfile", () => {
    assert.match(dockerfile, /--require-hashes -r \/tmp\/scanners\/bandit-requirements\.txt/);
    assert.match(dockerfile, /npm ci --no-audit --no-fund --omit=dev/);
    const blocks = read("factory/server/scanners/bandit-requirements.txt").split(/\n(?=[a-z])/).filter((b) => /^[a-z]/.test(b));
    assert.ok(blocks.some((b) => b.startsWith("bandit==")));
    for (const block of blocks) {
      assert.match(block, /^[A-Za-z0-9._-]+==[^\s;]+/, `pinned: ${block.split("\n")[0]}`);
      assert.match(block, /--hash=sha256:[0-9a-f]{64}/, `hashed: ${block.split("\n")[0]}`);
    }
    const pkg = JSON.parse(read("factory/server/scanners/eslint/package.json")) as { dependencies: Record<string, string> };
    for (const [name, version] of Object.entries(pkg.dependencies)) assert.match(version, /^\d+\.\d+\.\d+$/, `${name} pinned to one version`);
    const lock = JSON.parse(read("factory/server/scanners/eslint/package-lock.json")) as { packages: Record<string, { integrity?: string; license?: string }> };
    for (const [path, p] of Object.entries(lock.packages).filter(([path]) => path !== "")) {
      assert.ok(p.integrity, `${path} has its integrity hash`);
      assert.doesNotMatch(p.license ?? "", /GPL/, `${path} is not under the GPL family`);
    }
  });

  it("lists each program it installs with its licence, and none is AGPL", () => {
    const notes = read("factory/server/third-party-tools.md");
    for (const tool of ["Trivy", "Gitleaks", "Opengrep", "Snyk CLI", "SonarScanner", "Bandit", "ESLint", "eslint-plugin-security"]) assert.match(notes, new RegExp(`\\| ${tool} \\| [0-9.]+ \\| [A-Za-z0-9.-]+ \\|`), tool);
    assert.doesNotMatch(notes.split("\n").filter((l) => l.startsWith("| ")).join("\n"), /AGPL/);
    for (const [arg, tool] of [["GITLEAKS_VERSION", "Gitleaks"], ["OPENGREP_VERSION", "Opengrep"], ["TRIVY_VERSION", "Trivy"], ["SNYK_VERSION", "Snyk CLI"], ["SONAR_SCANNER_VERSION", "SonarScanner"]] as const) {
      const version = new RegExp(`ARG ${arg}=([0-9.]+)`).exec(dockerfile)?.[1];
      assert.ok(version && notes.includes(`| ${tool} | ${version} |`), `${tool}'s listed version is the one installed`);
    }
  });
});
