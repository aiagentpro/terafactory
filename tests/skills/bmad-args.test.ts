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

import { bmadInstallProblem } from "../../cli/src/skills/bmad.ts";

const BOTH = (p: string): boolean => p.endsWith("/bmm") || p.endsWith("/tea");

test("an install that exited 0 with its modules on disk is not a problem", () => {
  assert.equal(bmadInstallProblem(0, "done", "/work/_bmad", BOTH), null);
});

test("an installer that reports its own failure is a problem even when it exits 0, and the cause is named", () => {
  const out = "■  Installation failed\n│\n■  Installation failed: ENOENT: no such file or directory, scandir '/x/tea/src'\n";
  const problem = bmadInstallProblem(0, out, "/work/_bmad", (p) => p.endsWith("/bmm"));
  assert.match(problem ?? "", /ENOENT.*tea\/src/);
  assert.match(problem ?? "", /missing under \/work\/_bmad: tea/);
  assert.match(problem ?? "", /network access to the BMad registry/);
  assert.match(problem ?? "", /does not need BMad/);
});

test("a module that is missing after a silent exit 0 is a problem", () => {
  assert.match(bmadInstallProblem(0, "", "/work/_bmad", () => false) ?? "", /module bmm, tea was not installed/);
});

test("a non-zero exit is a problem", () => {
  assert.match(bmadInstallProblem(2, "", "/work/_bmad", BOTH) ?? "", /exited with code 2/);
});

test("the problem text tells the person BMad is optional, so an install that cannot fetch it is a warning", () => {
  assert.match(bmadInstallProblem(1, "Installation failed: getaddrinfo ENOTFOUND registry.npmjs.org", "/work/_bmad", () => false) ?? "", /ENOTFOUND[\s\S]*Skill frameworks are optional/);
});
