// A project that requires no check of its own is certified on the inspector's tests and the
// integrity check alone; status, doctor and Settings say so, with the command that changes it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NO_PROJECT_CHECKS, noProjectChecks } from "../../cli/src/config/checks.ts";
import { runDoctor } from "../../cli/src/cli/doctor.ts";
import { checksNotice, formatStatus, readStatus } from "../../cli/src/cli/status.ts";

const CONFIG = (gates: string) => `project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    unit: "true"\ncertify:\n  required_gates: ${gates}\n`;

function project(gates: string): string {
  const root = mkdtempSync(join(tmpdir(), "tera-nochecks-"));
  writeFileSync(join(root, "agentic.config.yaml"), CONFIG(gates));
  return root;
}

describe("a project that requires no check of its own", () => {
  it("is named by the shared notice, and only while required_gates is empty", () => {
    assert.equal(noProjectChecks({ certify: { required_gates: [] } } as never), NO_PROJECT_CHECKS);
    assert.equal(noProjectChecks({ certify: { required_gates: ["command.unit"] } } as never), null);
    assert.match(NO_PROJECT_CHECKS.fix, /terafactory bootstrap run/);
    assert.match(NO_PROJECT_CHECKS.fix, /certify\.required_gates/);
  });

  it("is told by status with the exact fix, and not told when a check is required", async () => {
    const none = project("[]");
    const some = project("[command.unit]");
    try {
      const out = formatStatus(readStatus(none), await checksNotice(none));
      assert.match(out, /Checks: No project checks are required[\s\S]*To fix: Once the project has code, run `terafactory bootstrap run`/);
      assert.equal(await checksNotice(some), null);
      assert.doesNotMatch(formatStatus(readStatus(some), await checksNotice(some)), /No project checks/);
    } finally {
      rmSync(none, { recursive: true, force: true });
      rmSync(some, { recursive: true, force: true });
    }
  });

  it("is an advisory finding in doctor, never a failure", async () => {
    const none = project("[]");
    const some = project("[command.unit]");
    try {
      const warn = (await runDoctor(none)).checks.find((c) => c.name === "project checks: none required");
      assert.ok(warn && warn.ok && warn.advisory, "reported, not failed");
      assert.match(warn.detail ?? "", /warning: No project checks are required[\s\S]*bootstrap run/);
      assert.equal((await runDoctor(some)).checks.some((c) => c.name === "project checks: none required"), false);
    } finally {
      rmSync(none, { recursive: true, force: true });
      rmSync(some, { recursive: true, force: true });
    }
  });
});
