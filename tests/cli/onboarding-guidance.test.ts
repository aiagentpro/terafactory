// the CLI names the next step, never a command that does not exist,
// and never a stack trace; --help never performs the command.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { formatDoctorReport } from "../../cli/src/cli/doctor.ts";
import { nearestCommand } from "../../cli/src/cli/next-steps.ts";

const CLI = resolve(import.meta.dirname, "../../cli/bin/terafactory.mjs");
const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

function empty(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tera-onb-cli-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("the CLI says what to do next (KT-425)", () => {
  it("answers --help for a command and does not perform it", () => {
    const t = empty();
    try {
      for (const cmd of ["init", "doctor", "status", "floor"]) {
        const r = run(t.dir, cmd, "--help");
        assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
        assert.match(r.stdout, new RegExp(`^terafactory ${cmd} —`), cmd);
      }
      assert.deepEqual(readdirSync(t.dir), [], "init --help wrote nothing");
    } finally {
      t.cleanup();
    }
  });

  it("names a near command for a typo, and says a document is not a command", () => {
    const t = empty();
    try {
      const typo = run(t.dir, "docter");
      assert.equal(typo.status, 64);
      assert.match(typo.stderr, /Did you mean `terafactory doctor`\?/);
      const doc = run(t.dir, "PRD.md");
      assert.equal(doc.status, 64);
      assert.match(doc.stderr, /A document is not a command/);
      assert.equal(nearestCommand("florr", ["floor", "run"]), "floor");
      assert.equal(nearestCommand("zzzzzz", ["floor", "run"]), undefined);
    } finally {
      t.cleanup();
    }
  });

  it("run without a setup says so in a line, with no stack trace", () => {
    const t = empty();
    try {
      for (const args of [["run", "--once"], ["run"]]) {
        const r = run(t.dir, ...args);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /there is no agentic\.config\.yaml here/);
        assert.match(r.stderr, /terafactory install/);
        assert.doesNotMatch(r.stderr, /at \w+.*\.ts:\d+|ConfigLoadError/, "no stack");
      }
    } finally {
      t.cleanup();
    }
  });

  it("init names the directory, warns that no agent is chosen, and lists the real next steps", () => {
    const t = empty();
    try {
      spawnSync("git", ["init", "-q", "-b", "main"], { cwd: t.dir });
      const r = run(t.dir, "init");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /No agent is chosen \(factory\.harness is none\)/);
      assert.match(r.stdout, /terafactory doctor/);
      assert.match(r.stdout, /terafactory floor/);
      assert.doesNotMatch(r.stdout, /PRD\.md|ANTHROPIC_API_KEY/);
      const doctor = run(t.dir, "doctor");
      assert.match(doctor.stdout, /agent: none chosen/);
      assert.match(doctor.stdout, /warning: No agent is chosen/);
    } finally {
      t.cleanup();
    }
  });

  it("install --help and the post-install steps name commands that exist", () => {
    const t = empty();
    try {
      const r = run(t.dir, "install", "--help");
      assert.doesNotMatch(r.stdout, /PRD\.md|ANTHROPIC_API_KEY=/);
      assert.match(r.stdout, /terafactory doctor/);
    } finally {
      t.cleanup();
    }
  });

  it("doctor ends with a count and the first fix, or the next command", () => {
    const failing = formatDoctorReport({ checks: [{ name: "agentic.config.yaml exists", ok: false, detail: "This repository is not set up." }, { name: "AGENTS.md exists", ok: false }], allOk: false, environmentOk: false });
    assert.match(failing, /2 checks failed\. First to fix: agentic\.config\.yaml exists — This repository is not set up\./);
    assert.match(failing, /Then run `terafactory doctor` again\./);
    const passing = formatDoctorReport({ checks: [{ name: "x", ok: true }], allOk: true, environmentOk: true });
    assert.match(passing, /All checks passed\.\nNext: terafactory floor/);
  });
});
