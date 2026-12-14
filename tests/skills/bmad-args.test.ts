import assert from "node:assert/strict";
import { test } from "node:test";

import { bmadInstallArgs } from "../../cli/src/skills/bmad.ts";

test("a project that names no tools still gets one, since BMad refuses a non-interactive install without", () => {
  const args = bmadInstallArgs("6.6.0", "/work", undefined);
  assert.equal(args[args.indexOf("--tools") + 1], "claude-code");
  assert.ok(args.includes("--yes"));
});

test("the tools a project names are passed on as given", () => {
  const args = bmadInstallArgs("6.6.0", "/work", ["codex", "cursor"]);
  assert.equal(args[args.indexOf("--tools") + 1], "codex,cursor");
});
