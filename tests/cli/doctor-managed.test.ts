// found on a real ticket: a platform project keeps its configuration in
// the platform's settings, so its repository has no agentic.config.yaml, and
// the doctor called it "not set up". Repair environment, which asks the doctor,
// could then never be taken for any hosted unit.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runDoctor } from "../../cli/src/cli/doctor.ts";

const CONFIG = `project:
  name: web
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: none
  commands:
    test_unit: "npm test"
factory:
  harness: none
certify:
  required_gates: [command.test_unit]
`;

describe("the doctor on a project the platform keeps the settings of (KT-472)", () => {
  const data = mkdtempSync(join(tmpdir(), "tera-doctor-"));
  const checkout = join(data, "orgs", "org-1", "repos", "web");
  const settings = join(data, "orgs", "org-1", "settings", "web");
  const saved = process.env["TERA_PLATFORM_DATA"];

  before(() => {
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "AGENTS.md"), "# Agents\n");
    process.env["TERA_PLATFORM_DATA"] = data;
  });
  after(() => {
    if (saved === undefined) delete process.env["TERA_PLATFORM_DATA"];
    else process.env["TERA_PLATFORM_DATA"] = saved;
    rmSync(data, { recursive: true, force: true });
  });

  it("does not call a repository without the file 'not set up' when the platform holds its settings", async () => {
    mkdirSync(join(settings, "versions"), { recursive: true });
    writeFileSync(join(settings, "agentic.config.yaml"), CONFIG);
    writeFileSync(join(settings, "current.json"), JSON.stringify({ version: 1 }));
    const report = await runDoctor(checkout, { hosted: true });
    const exists = report.checks.find((c) => c.name === "agentic.config.yaml exists")!;
    assert.equal(exists.ok, true);
  });

  it("still says so for a repository nobody has set up", async () => {
    const bare = join(data, "orgs", "org-1", "repos", "bare");
    mkdirSync(bare, { recursive: true });
    const report = await runDoctor(bare, { hosted: true });
    assert.equal(report.checks.find((c) => c.name === "agentic.config.yaml exists")!.ok, false);
  });
});
