// `terafactory install` with BMad optional: a registry that cannot be reached
// warns with the cause and how to retry or skip, still writes the project
// files and exits 0; --skip leaves BMad out without running it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { flagValues, runInstall, runInstallCommand, summarizeInstall } from "../../cli/src/cli/install.ts";

const CAUSE = "ENOENT: no such file or directory, scandir '/x/tea/src'";

/** A project folder and an `npx` on PATH that records its call and fails as BMad does when its registry is unreachable. */
function fixture(): { readonly root: string; readonly calls: string; readonly cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-install-"));
  const bin = join(root, ".fake-bin");
  const project = join(root, "project");
  mkdirSync(bin);
  mkdirSync(project);
  const calls = join(root, "npx-calls.txt");
  writeFileSync(join(bin, "npx"), `#!/bin/sh\necho "$@" >> "${calls}"\necho "■  Installation failed: ${CAUSE}"\nexit 1\n`);
  chmodSync(join(bin, "npx"), 0o755);
  const savedPath = process.env["PATH"];
  const savedCwd = process.cwd();
  process.env["PATH"] = `${bin}${delimiter}${savedPath ?? ""}`;
  process.chdir(project);
  return {
    root: process.cwd(), calls,
    cleanup: () => {
      process.chdir(savedCwd);
      process.env["PATH"] = savedPath;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("terafactory install with BMad unreachable", () => {
  it("names the cause and how to retry or skip, still writes the project files, and exits 0", async () => {
    const f = fixture();
    const out: string[] = [];
    const err: string[] = [];
    const write = (sink: string[]) => (chunk: string | Uint8Array): boolean => (sink.push(String(chunk)), true);
    const stdout = process.stdout.write.bind(process.stdout);
    const stderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = write(out) as typeof process.stdout.write;
    process.stderr.write = write(err) as typeof process.stderr.write;
    let code: number;
    try {
      code = await runInstallCommand([]);
    } finally {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    }
    try {
      assert.equal(code, 0, "an optional framework's failure does not fail the install");
      for (const file of ["agentic.config.yaml", "AGENTS.md", "WORKFLOW.md"]) assert.ok(existsSync(join(f.root, file)), `${file} is written`);
      const said = out.join("");
      assert.match(said, /! bmad@\S+ NOT installed \(optional/);
      assert.ok(said.includes(CAUSE), "the cause is named, not swallowed");
      assert.match(said, /Retry: terafactory install --only bmad/);
      assert.match(said, /Skip it: terafactory install --skip bmad/);
      assert.match(err.join(""), /warning: bmad was not installed: .*ENOENT/);
    } finally {
      f.cleanup();
    }
  });

  it("with --skip bmad never runs BMad, says it was skipped and succeeds", async () => {
    const f = fixture();
    try {
      const { runInit } = await import("../../cli/src/cli/init.ts");
      runInit({ cwd: f.root, projectName: "demo" });
      const result = await runInstall({ consumerRoot: f.root, skip: ["bmad"] });
      assert.equal(result.allOk, true);
      assert.deepEqual(result.results.map((r) => [r.framework, r.status]), [["bmad", "skipped"]]);
      assert.ok(!existsSync(f.calls), "npx was never called");
      assert.match(summarizeInstall(result), /- bmad@\S+ skipped\n    skipped as asked \(--skip bmad\)/);
    } finally {
      f.cleanup();
    }
  });

  it("attempts BMad when it is not skipped, and reads repeated flags", async () => {
    const f = fixture();
    try {
      const { runInit } = await import("../../cli/src/cli/init.ts");
      runInit({ cwd: f.root, projectName: "demo" });
      const unavailable = await runInstall({ consumerRoot: f.root });
      assert.equal(unavailable.results[0]!.status, "unavailable");
      assert.equal(unavailable.allOk, true);
      assert.match(readFileSync(f.calls, "utf8"), /bmad-method@\S+ install/, "the install was attempted");
      assert.deepEqual(flagValues(["--skip", "bmad", "--only", "x", "--skip", "gstack", "--skip"], "--skip"), ["bmad", "gstack"]);
      assert.deepEqual(flagValues([], "--only"), []);
    } finally {
      f.cleanup();
    }
  });
});
