// why a hidden test failed, read from pytest, vitest and
// node:test output: an assertion or an error, its type and message (an
// exception group's sub-exception), and the project's own frames.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { failureText, sameFailure, testFailure } from "../../cli/src/loop/test-failure.ts";

const ROOT = "/data/runtime/holdout-worktrees/ACQA-101-change/agents/webagent";

const PYTEST_ASSERT = `=================================== FAILURES ===================================
________________________________ test_total ________________________________

    def test_total():
>       assert total([1, 2]) == 4
E       assert 3 == 4
E        +  where 3 = total([1, 2])

holdout/AC-1_test.py:5: AssertionError
=========================== short test summary info ============================
FAILED holdout/AC-1_test.py::test_total - assert 3 == 4
============================== 1 failed in 0.03s ===============================`;

const PYTEST_ERROR = `________________________________ test_list ________________________________
holdout/AC-2_test.py:12: in test_list
    response = list_tools(db)
${ROOT}/api/mcp/server.py:88: in list_tools
    return [t.name for t in rows if t.health > THRESHOLD]
E   TypeError: '>' not supported between instances of 'NoneType' and 'float'
=========================== short test summary info ============================
FAILED holdout/AC-2_test.py::test_list - TypeError: '>' not supported between instances of 'NoneType' and 'float'`;

const PYTEST_SETUP = `==================================== ERRORS ====================================
_____________________ ERROR at setup of test_with_db _____________________
file ${ROOT}/holdout/AC-3_test.py, line 9
  def test_with_db(db_session):
E       fixture 'db_session' not found
=========================== short test summary info ============================
ERROR holdout/AC-3_test.py::test_with_db`;

// ACQA-101 (2026-10-10): the test patched asyncio.create_task, so Starlette's task group raised before the endpoint ran.
const EXCEPTION_GROUP = `  + Exception Group Traceback (most recent call last):
  |   File "/usr/local/lib/python3.12/site-packages/starlette/middleware/base.py", line 189, in __call__
  |     with collapse_excgroups():
  |   File "/usr/local/lib/python3.12/site-packages/anyio/_backends/_asyncio.py", line 763, in __aexit__
  |     raise BaseExceptionGroup(
  | ExceptionGroup: unhandled errors in a TaskGroup (1 sub-exception)
  +-+---------------- 1 ----------------
    | Traceback (most recent call last):
    |   File "/usr/local/lib/python3.12/site-packages/anyio/_backends/_asyncio.py", line 701, in start_soon
    |     task = create_task(coro, name=name)
    |   File "${ROOT}/api/main.py", line 52, in lifespan
    |     yield
    | TypeError: 'NoneType' object is not callable
    +------------------------------------
=========================== short test summary info ============================
FAILED holdout/AW-13-AC4_test.py::test_tool_discovery_ignores_selector_health_and_validation_age - ExceptionGroup: unhandled errors in a TaskGroup (1 sub-exception)`;

const VITEST = ` FAIL  holdout/AC-1.test.ts > totals the cart
AssertionError: expected 40 to be 42 // Object.is equality

- Expected
+ Received

- 42
+ 40

 ❯ src/cart.ts:14:10
 ❯ holdout/AC-1.test.ts:6:24`;

const VITEST_TYPE = ` FAIL  holdout/AC-2.test.ts > applies the coupon
TypeError: applyCoupon is not a function
 ❯ holdout/AC-2.test.ts:4:5`;

describe("why a test failed (KT-393, KT-394)", () => {
  it("reads a pytest assertion as an assertion", () => {
    assert.deepEqual(testFailure(PYTEST_ASSERT), { kind: "assertion", type: "AssertionError", message: "assert 3 == 4", frames: [] }, "the hidden test's own frame is not the project's");
  });

  it("reads an exception in the project's code as an error, with its frame", () => {
    assert.deepEqual(testFailure(PYTEST_ERROR, ROOT), { kind: "error", type: "TypeError", message: "'>' not supported between instances of 'NoneType' and 'float'", frames: ["api/mcp/server.py:88 in list_tools"] });
  });

  it("reads a setup error as an error the test never got past", () => {
    const f = testFailure(PYTEST_SETUP, ROOT)!;
    assert.equal(f.kind, "error");
    assert.match(f.message, /fixture 'db_session' not found|^$/);
  });

  it("describes an exception group by the sub-exception that raised, in the project's code", () => {
    assert.deepEqual(testFailure(EXCEPTION_GROUP, ROOT), { kind: "error", type: "TypeError", message: "'NoneType' object is not callable", frames: ["api/main.py:52 in lifespan"] });
  });

  it("reads vitest's expectation and its error", () => {
    assert.deepEqual(testFailure(VITEST), { kind: "assertion", type: "AssertionError", message: "expected 40 to be 42 // Object.is equality", frames: ["src/cart.ts:14"] });
    assert.deepEqual(testFailure(VITEST_TYPE), { kind: "error", type: "TypeError", message: "applyCoupon is not a function", frames: [] });
  });

  it("names nothing when the output names no failure", () => {
    assert.equal(testFailure("npm ERR! network unreachable\nexit 3"), null);
  });

  it("tells the same failure before and after a change apart from a different one", () => {
    const a = testFailure(EXCEPTION_GROUP, ROOT)!;
    assert.ok(sameFailure(a, { ...a, message: "'NoneType' object is not callable", frames: [] }));
    assert.ok(!sameFailure(a, testFailure(PYTEST_ERROR, ROOT)!));
    assert.ok(sameFailure(testFailure("E   KeyError: 'site-123'\nFAILED x::y - KeyError: 'site-123'")!, testFailure("E   KeyError: 'site-456'\nFAILED x::y - KeyError: 'site-456'")!), "ids and numbers aside");
  });

  it("words a failure for the builder: what raised, and where in its code", () => {
    assert.equal(failureText(testFailure(EXCEPTION_GROUP, ROOT)!), "It raised TypeError: 'NoneType' object is not callable\nIn the project's code: api/main.py:52 in lifespan");
    assert.equal(failureText(testFailure(PYTEST_ASSERT)!), "An assertion failed: assert 3 == 4");
  });
});

// ADR-097 (acme-site #2): dotnet test puts the failure under "Error Message:", and the builder was shown that header alone.
describe("a dotnet test failure", () => {
  it("is the message under Error Message, up to the stack trace", () => {
    const out = [
      "  Failed cartservice.tests.holdout.CartHoldout2AC6.ProjectTests_Cover [12 ms]",
      "  Error Message:",
      "   the cartservice tests project must contain a test that calls AddItem with a quantity below 1",
      "Expected: True",
      "Actual:   False",
      "  Stack Trace:",
      "     at cartservice.tests.holdout.CartHoldout2AC6.ProjectTests_Cover() in /w/tests/holdout/2-AC6.cs:line 40",
    ].join("\n");
    const f = testFailure(out)!;
    assert.equal(f.kind, "assertion");
    assert.equal(f.message, "the cartservice tests project must contain a test that calls AddItem with a quantity below 1\nExpected: True\nActual:   False");
    const raised = testFailure("  Error Message:\n   System.InvalidOperationException : the store is closed\n  Stack Trace:\n")!;
    assert.deepEqual([raised.type, raised.message], ["System.InvalidOperationException", "the store is closed"]);
  });
});
