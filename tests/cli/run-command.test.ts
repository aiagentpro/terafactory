// Tests for `terafactory run-command <name>`.
// Spawns the real CLI binary — no mocks. Exercises command resolution,
// execution (success + failure), and the not-configured + unknown-name paths.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CLI = resolve(__dirname, "../../cli/bin/terafactory.mjs");

function writeConfig(cwd: string, commands: Record<string, string>): void {
  const cmdLines = Object.entries(commands)
    .map(([k, v]) => `    ${k}: "${v}"`)
    .join("\n");

  writeFileSync(
    join(cwd, "agentic.config.yaml"),
    `project:
  name: "run-cmd-test"
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: github
  commands:${cmdLines === "" ? " {}" : `\n${cmdLines}`}
`,
  );
}

function run(cwd: string, name: string): { json: Record<string, unknown>; exitCode: number } {
  const result = spawnSync(
    "node",
    [CLI, "run-command", name, "--cwd", cwd],
    { encoding: "utf8", timeout: 10_000 },
  );
  const exitCode = result.status ?? 1;
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(result.stdout.trim());
  } catch {
    json = { _raw: result.stdout, _stderr: result.stderr };
  }
  return { json, exitCode };
}

describe("terafactory run-command", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "tera-run-cmd-"));
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("returns not_configured when command string is empty", () => {
    writeConfig(cwd, { type_check: "" });
    const { json, exitCode } = run(cwd, "type_check");
    assert.equal(exitCode, 0, "CLI always exits 0; caller inspects JSON");
    assert.equal(json["ok"], false);
    assert.equal(json["reason"], "not_configured");
    assert.equal(json["name"], "type_check");
  });

  it("returns ok=true with captured output when command exits 0", () => {
    writeConfig(cwd, { type_check: "echo terafactory-run-ok" });
    const { json, exitCode } = run(cwd, "type_check");
    assert.equal(exitCode, 0);
    assert.equal(json["ok"], true);
    assert.equal(json["exit_code"], 0);
    assert.match(String(json["output"]), /terafactory-run-ok/);
  });

  it("returns ok=false when command exits non-zero", () => {
    writeConfig(cwd, { type_check: "exit 2" });
    const { json, exitCode } = run(cwd, "type_check");
    assert.equal(exitCode, 0);
    assert.equal(json["ok"], false);
    assert.equal(json["exit_code"], 2);
    assert.equal(json["reason"], "command_failed");
  });

  it("returns unknown_name for an unrecognised command name", () => {
    writeConfig(cwd, {});
    const { json } = run(cwd, "bogus_command");
    assert.equal(json["ok"], false);
    assert.equal(json["reason"], "unknown_name");
  });

  it("returns missing_name when no name is provided", () => {
    const result = spawnSync("node", [CLI, "run-command", "--cwd", cwd], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const json = JSON.parse(result.stdout.trim());
    assert.equal(json["ok"], false);
    assert.equal(json["reason"], "missing_name");
  });
});
