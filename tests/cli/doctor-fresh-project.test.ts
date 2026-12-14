// a freshly copied project — the reference project before its first
// run — is all green in `terafactory doctor`. AGENTS.memory.md and
// .terafactory/ are created by the first run, so their absence is reported,
// never failed.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runDoctor } from "../../cli/src/cli/doctor.ts";

describe("doctor on a project before its first run", () => {
  it("passes for the reference project, naming what the first run will create", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-doctor-fresh-"));
    try {
      cpSync(resolve(import.meta.dirname, "../../examples/demo-spec"), root, { recursive: true });
      const report = await runDoctor(root);
      assert.deepEqual(report.checks.filter((c) => !c.ok).map((c) => c.name), []);
      assert.equal(report.allOk, true);
      const memory = report.checks.find((c) => c.name === "AGENTS.memory.md exists")!;
      assert.match(memory.detail ?? "", /first run/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("doctor lists the tools required adapter gates run (KT-157)", () => {
  it("flags a required scanner with no implementation, and one whose tool is missing", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-doctor-gates-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nsecurity:\n  sast: none\n  secrets: gitleaks\n  deps: none\ncertify:\n  required_gates: [security.sast, security.secrets, perf.load]\n");
      const path = process.env.PATH;
      process.env.PATH = "/usr/bin:/bin";
      let report;
      try {
        report = await runDoctor(root);
      } finally {
        process.env.PATH = path;
      }
      const gates = Object.fromEntries(report.checks.filter((c) => c.name.startsWith("gate ")).map((c) => [c.name, c.ok]));
      assert.deepEqual(gates, { "gate security.sast": false, "gate security.secrets (gitleaks)": false, "gate perf.load": true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("doctor checks the agent the policy runs (rehearsal 4)", () => {
  it("fails with the vendor's install step when the agent's CLI is missing, and says nothing about agents for none", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-doctor-agent-"));
    const emptyBin = mkdtempSync(join(tmpdir(), "tera-doctor-path-"));
    const path = process.env.PATH;
    try {
      cpSync(resolve(import.meta.dirname, "../../examples/demo-spec"), root, { recursive: true });
      assert.equal((await runDoctor(root)).checks.some((c) => c.name.startsWith("agent ")), false, "harness none runs no agent");
      writeFileSync(join(root, "agentic.config.yaml"), readFileSync(join(root, "agentic.config.yaml"), "utf8").replace(/harness: none\b/, "harness: codex"));
      // git and sh stay reachable; codex does not.
      process.env.PATH = `${emptyBin}:/usr/bin:/bin`;
      const check = (await runDoctor(root)).checks.find((c) => c.name.startsWith("agent codex"));
      assert.equal(check?.ok, false);
      assert.match(check?.detail ?? "", /Install Codex/);
    } finally {
      process.env.PATH = path;
      rmSync(root, { recursive: true, force: true });
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });
});
