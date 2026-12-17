import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { hostVenvDir, inHostVenv } from "../../cli/src/evidence/host-python.ts";
import { runCheck } from "../../cli/src/evidence/command-gate.ts";

const venvWorks = spawnSync("python3", ["-m", "venv", "--help"], { stdio: "ignore" }).status === 0;

test("a script that does not use Python is left as it is", () => {
  assert.equal(inHostVenv("npm test", "/v"), "npm test");
  assert.equal(inHostVenv("go test ./...", "/v"), "go test ./...");
});

test("pip's --user, which a virtual environment refuses, is dropped from an install", () => {
  const out = inHostVenv("python3 -m pip install --quiet --user pyyaml\npytest", "/v");
  assert.match(out, /python3 -m pip install --quiet pyyaml\npytest$/);
  assert.doesNotMatch(out, /--user/);
});

test("the environment of one checkout is not another's", () => {
  assert.notEqual(hostVenvDir("/a"), hostVenvDir("/b"));
  assert.equal(hostVenvDir("/a"), hostVenvDir("/a"));
});

test("a check on this machine runs Python from a virtual environment kept outside the checkout, not the machine's Python", { skip: !venvWorks }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tera-hostpy-")));
  try {
    const run = await runCheck({ run: 'python3 -c "import sys; print(sys.prefix)"' }, root, 120_000, { PATH: process.env["PATH"] ?? "", HOME: root });
    assert.equal(run.exitCode, 0, run.output);
    assert.equal(realpathSync(run.output.trim()), realpathSync(hostVenvDir(root)));
    assert.ok(!run.output.includes(root), "nothing is created inside the checkout");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(hostVenvDir(root), { recursive: true, force: true });
  }
});
