// A test double the inspector's own proof defines, which the project's code cannot use, is the proof's fault (ACQA-101).

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { brokenDouble, undefinedInProof } from "../../cli/src/loop/inspection.ts";

const OUTPUT = "api/mcp/server.py:1297: in mcp_handler\n    async with AsyncSessionLocal() as db:\nE   TypeError: 'MCPDatabase' object does not support the asynchronous context manager protocol";

describe("brokenDouble", () => {
  it("names a double the proof defines that the code under test cannot enter", () => {
    assert.equal(brokenDouble(OUTPUT, "import pytest\n\nclass MCPDatabase:\n    async def execute(self): ...\n"), "MCPDatabase");
  });

  it("leaves a failure of the project's own object to the builder", () => {
    assert.equal(brokenDouble(OUTPUT, "from api.db import make\n\ndef test_it():\n    assert make()\n"), null, "the class is not the proof's: the change may be wrong");
    assert.equal(brokenDouble("AssertionError: 1 != 2", "class MCPDatabase: ..."), null);
  });
});

// node:test's and pytest's own words, as boutique #15's first proof printed them on the change (QA 2026-10-16).
const NODE = "not ok 1 - refuses a zero amount\n  ---\n  location: '/w/copy/src/paymentservice/holdout/AC-1.test.js:24:1'\n  failureType: 'testCodeFailure'\n  error: 't is not defined'\n  code: 'ERR_TEST_FAILURE'\n  name: 'ReferenceError'\n  stack: |-\n    TestContext.<anonymous> (/w/copy/src/paymentservice/holdout/AC-1.test.js:26:5)\n    Test.runInAsyncScope (node:async_hooks:206:9)\n";
const PYTEST = "    def test_x():\n>       assert undefined_thing == 1\nE       NameError: name 'undefined_thing' is not defined\n\nholdout/ac1_test.py:2: NameError\n";

describe("undefinedInProof (QA 2026-10-16)", () => {
  it("names a name the proof uses that is undefined in the proof's own file, in JavaScript and Python", () => {
    assert.equal(undefinedInProof(NODE, "test('x', () => { t.assert.equal(charge(r), 1); });\n", "src/paymentservice/holdout/AC-1.test.js"), "t");
    assert.equal(undefinedInProof(PYTEST, "def test_x():\n    assert undefined_thing == 1\n", "holdout/ac1_test.py"), "undefined_thing");
  });

  it("leaves a name undefined in the project's code to the builder, and a name the proof never uses", () => {
    const inProject = NODE.replace("TestContext.<anonymous> (/w/copy/src/paymentservice/holdout/AC-1.test.js:26:5)", "charge (/w/copy/src/paymentservice/charge.js:61:3)");
    assert.equal(undefinedInProof(inProject, "test('x', () => { t.assert.equal(charge(r), 1); });\n", "src/paymentservice/holdout/AC-1.test.js"), null, "raised in charge.js: the change's to define");
    assert.equal(undefinedInProof(NODE, "test('x', () => { assert.equal(charge(r), 1); });\n", "src/paymentservice/holdout/AC-1.test.js"), null);
    assert.equal(undefinedInProof("AssertionError: 1 != 2", "t", "holdout/AC-1.test.js"), null);
  });
});
