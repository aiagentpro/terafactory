// Tests for the gstack skill-framework installer driver.
// Mocks global gstack via GSTACK_DIR env var; never touches ~/.claude/skills/gstack/.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gstackInstaller } from "../../cli/src/skills/gstack.ts";

// ── helpers ───────────────────────────────────────────────────────────────────

function makeFakeGlobal(dir: string, version: string, skills: string[]): void {
  writeFileSync(join(dir, "VERSION"), version + "\n");
  for (const skill of skills) {
    const skillDir = join(dir, skill);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${skill}\nversion: 1.0.0\n---\n`);
  }
}

// ── fixtures ──────────────────────────────────────────────────────────────────

let baseDir: string;
let fakeGlobal: string; // acts as ~/.claude/skills/gstack

before(() => {
  baseDir = mkdtempSync(join(tmpdir(), "tera-gstack-"));
  fakeGlobal = join(baseDir, "fake-global-gstack");
  mkdirSync(fakeGlobal, { recursive: true });
});

after(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

// ── tests ─────────────────────────────────────────────────────────────────────

describe("gstack installer — global discovery", () => {
  it("returns already-current when marker version matches pin", async () => {
    const consumerRoot = mkdtempSync(join(baseDir, "proj-"));
    const installPath = join(consumerRoot, "_gstack");
    mkdirSync(installPath, { recursive: true });
    writeFileSync(join(installPath, ".terafactory-gstack-version"), "0.11.1.0\n");

    const saved = process.env["GSTACK_DIR"];
    process.env["GSTACK_DIR"] = fakeGlobal;
    try {
      const result = await gstackInstaller.install({
        version: "0.11.1.0",
        installPath,
        consumerRoot,
      });
      assert.equal(result.status, "already-current");
      assert.equal(result.version, "0.11.1.0");
    } finally {
      if (saved !== undefined) process.env["GSTACK_DIR"] = saved;
      else delete process.env["GSTACK_DIR"];
    }
  });

  it("returns already-current for 'latest' pin when marker exists", async () => {
    const consumerRoot = mkdtempSync(join(baseDir, "proj-"));
    const installPath = join(consumerRoot, "_gstack");
    mkdirSync(installPath, { recursive: true });
    writeFileSync(join(installPath, ".terafactory-gstack-version"), "0.10.0.0\n");

    const saved = process.env["GSTACK_DIR"];
    process.env["GSTACK_DIR"] = fakeGlobal;
    try {
      const result = await gstackInstaller.install({
        version: "latest",
        installPath,
        consumerRoot,
      });
      assert.equal(result.status, "already-current");
    } finally {
      if (saved !== undefined) process.env["GSTACK_DIR"] = saved;
      else delete process.env["GSTACK_DIR"];
    }
  });

  it("creates per-skill symlinks when global gstack exists and version matches", async () => {
    const version = "0.11.1.0";
    const globalPath = join(baseDir, "global-v1");
    mkdirSync(globalPath, { recursive: true });
    makeFakeGlobal(globalPath, version, ["investigate", "review", "office-hours"]);
    // Also add a non-skill dir to confirm it is skipped.
    mkdirSync(join(globalPath, "bin"), { recursive: true });

    const consumerRoot = mkdtempSync(join(baseDir, "proj-"));
    const installPath = join(consumerRoot, "_gstack");

    const saved = process.env["GSTACK_DIR"];
    process.env["GSTACK_DIR"] = globalPath;
    try {
      const result = await gstackInstaller.install({
        version,
        installPath,
        consumerRoot,
      });
      assert.equal(result.status, "installed");
      assert.equal(result.version, version);

      // _gstack/ must exist.
      assert.ok(existsSync(installPath));

      // Each skill dir should be a symlink pointing into globalPath.
      for (const skill of ["investigate", "review", "office-hours"]) {
        const dest = join(installPath, skill);
        assert.ok(existsSync(dest), `${skill} missing in installPath`);
        assert.ok(lstatSync(dest).isSymbolicLink(), `${skill} is not a symlink`);
        // The symlink should be resolvable to a dir containing SKILL.md.
        assert.ok(existsSync(join(dest, "SKILL.md")), `${skill}/SKILL.md not reachable`);
      }

      // bin/ has no SKILL.md → must not be linked.
      assert.equal(existsSync(join(installPath, "bin")), false);

      // Version marker written.
      const marker = readFileSync(join(installPath, ".terafactory-gstack-version"), "utf8").trim();
      assert.equal(marker, version);

      // Global path pointer written.
      const pointer = readFileSync(join(installPath, ".gstack-global-path"), "utf8").trim();
      assert.equal(pointer, globalPath);
    } finally {
      if (saved !== undefined) process.env["GSTACK_DIR"] = saved;
      else delete process.env["GSTACK_DIR"];
    }
  });

  it("accepts 'latest' pin and links any global version", async () => {
    const globalPath = join(baseDir, "global-v2");
    mkdirSync(globalPath, { recursive: true });
    makeFakeGlobal(globalPath, "0.9.0.0", ["investigate"]);

    const consumerRoot = mkdtempSync(join(baseDir, "proj-"));
    const installPath = join(consumerRoot, "_gstack");

    const saved = process.env["GSTACK_DIR"];
    process.env["GSTACK_DIR"] = globalPath;
    try {
      const result = await gstackInstaller.install({
        version: "latest",
        installPath,
        consumerRoot,
      });
      assert.equal(result.status, "installed");
      assert.equal(result.version, "0.9.0.0"); // uses global version, not "latest"
    } finally {
      if (saved !== undefined) process.env["GSTACK_DIR"] = saved;
      else delete process.env["GSTACK_DIR"];
    }
  });

  it("fails gracefully when global not found and git is not available", async () => {
    // Point GSTACK_DIR to a non-existent path so global discovery fails.
    const consumerRoot = mkdtempSync(join(baseDir, "proj-"));
    const installPath = join(consumerRoot, "_gstack");

    const saved = process.env["GSTACK_DIR"];
    process.env["GSTACK_DIR"] = join(baseDir, "does-not-exist");
    // Override PATH to something that has no git, simulating unavailable git.
    const savedPath = process.env["PATH"];
    process.env["PATH"] = "";
    try {
      const result = await gstackInstaller.install({
        version: "0.11.1.0",
        installPath,
        consumerRoot,
      });
      assert.equal(result.status, "failed");
      assert.ok(result.detail?.includes("git clone failed") || result.detail?.includes("not found"));
    } finally {
      if (saved !== undefined) process.env["GSTACK_DIR"] = saved;
      else delete process.env["GSTACK_DIR"];
      if (savedPath !== undefined) process.env["PATH"] = savedPath;
    }
  });

  it("reinstalls cleanly when version changes (removes old symlinks)", async () => {
    const v1Path = join(baseDir, "global-old");
    mkdirSync(v1Path, { recursive: true });
    makeFakeGlobal(v1Path, "0.10.0.0", ["investigate"]);

    const v2Path = join(baseDir, "global-new");
    mkdirSync(v2Path, { recursive: true });
    makeFakeGlobal(v2Path, "0.11.0.0", ["investigate", "review"]);

    const consumerRoot = mkdtempSync(join(baseDir, "proj-"));
    const installPath = join(consumerRoot, "_gstack");

    const saved = process.env["GSTACK_DIR"];

    // Install v1.
    process.env["GSTACK_DIR"] = v1Path;
    await gstackInstaller.install({ version: "0.10.0.0", installPath, consumerRoot });

    // Now switch global to v2 and re-install with new pin.
    process.env["GSTACK_DIR"] = v2Path;
    try {
      const result = await gstackInstaller.install({ version: "0.11.0.0", installPath, consumerRoot });
      assert.equal(result.status, "installed");
      assert.equal(result.version, "0.11.0.0");

      // Both skills from v2 must be present.
      assert.ok(existsSync(join(installPath, "investigate")));
      assert.ok(existsSync(join(installPath, "review")));

      // Marker must reflect new version.
      const marker = readFileSync(join(installPath, ".terafactory-gstack-version"), "utf8").trim();
      assert.equal(marker, "0.11.0.0");
    } finally {
      if (saved !== undefined) process.env["GSTACK_DIR"] = saved;
      else delete process.env["GSTACK_DIR"];
    }
  });
});

describe("gstack installer — registry wiring", () => {
  it("is registered under the 'gstack' key in skills/index", async () => {
    const { registeredFrameworks } = await import("../../cli/src/skills/index.ts");
    assert.ok(registeredFrameworks().includes("gstack"), "gstack must appear in registeredFrameworks()");
  });

  it("getInstaller('gstack') returns the gstack installer", async () => {
    const { getInstaller } = await import("../../cli/src/skills/index.ts");
    const installer = getInstaller("gstack");
    assert.ok(installer !== undefined);
    assert.equal(installer!.framework, "gstack");
  });
});
