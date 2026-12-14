// W3-RUNNER-003. docs/design.md §11.1, FR-EXEC-02.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  translateForCodex,
  translateForAcp,
  assertNeverBypassAll,
  HarnessPolicyUnsupportedError,
} from "../../cli/src/harness/permission-tier.ts";
import type { FactoryExecPolicy, AutonomyTier } from "../../cli/src/harness/permission-tier.ts";

const TIERS: AutonomyTier[] = ["low", "medium", "high"];

describe("translateForCodex — never a bypass-all sandbox (AC1)", () => {
  it("produces a distinct sandbox for each tier, never dangerFullAccess/externalSandbox", () => {
    for (const autonomy of TIERS) {
      const policy: FactoryExecPolicy = { autonomy, allowedCommands: [] };
      const { sandboxPolicy } = translateForCodex(policy, "/work/KT-104");
      assert.doesNotThrow(() => assertNeverBypassAll(sandboxPolicy));
      assert.notEqual(sandboxPolicy.type, "dangerFullAccess");
      assert.notEqual(sandboxPolicy.type, "externalSandbox");
    }
  });

  it("low autonomy is read-only", () => {
    const { sandboxPolicy } = translateForCodex({ autonomy: "low", allowedCommands: [] }, "/work/u1");
    assert.equal(sandboxPolicy.type, "readOnly");
  });

  it("medium autonomy is workspace-write with network disabled", () => {
    const { sandboxPolicy } = translateForCodex({ autonomy: "medium", allowedCommands: [] }, "/work/u1");
    assert.equal(sandboxPolicy.type, "workspaceWrite");
    if (sandboxPolicy.type === "workspaceWrite") {
      assert.deepEqual(sandboxPolicy.writableRoots, ["/work/u1"]);
      assert.equal(sandboxPolicy.networkAccess, false);
    }
  });

  it("high autonomy is workspace-write with network enabled, still never full-access", () => {
    const { sandboxPolicy } = translateForCodex({ autonomy: "high", allowedCommands: [] }, "/work/u1");
    assert.equal(sandboxPolicy.type, "workspaceWrite");
    if (sandboxPolicy.type === "workspaceWrite") {
      assert.equal(sandboxPolicy.networkAccess, true);
    }
  });

  it("HALTs with harness_policy_unsupported when factory.allowed_commands is set (AC2)", () => {
    const policy: FactoryExecPolicy = { autonomy: "high", allowedCommands: ["npm", "git"] };
    assert.throws(() => translateForCodex(policy, "/work/u1"), HarnessPolicyUnsupportedError);
  });

  // ADR-097: in a sandbox the container is the boundary; a command list stops nothing there.
  it("runs a sandboxed session with factory.allowed_commands set, the sandbox being the boundary", () => {
    const policy: FactoryExecPolicy = { autonomy: "high", allowedCommands: ["npm", "git"] };
    assert.equal(translateForCodex(policy, "/work/u1", undefined, "sandbox").approvalPolicy, "never");
    assert.equal(translateForAcp(policy, "sandbox").failOnAnyRequest, false);
  });
});

describe("assertNeverBypassAll — defense in depth", () => {
  it("throws for dangerFullAccess and externalSandbox even if constructed directly", () => {
    assert.throws(() => assertNeverBypassAll({ type: "dangerFullAccess" } as never));
    assert.throws(() => assertNeverBypassAll({ type: "externalSandbox" } as never));
  });

  it("does not throw for readOnly or workspaceWrite", () => {
    assert.doesNotThrow(() => assertNeverBypassAll({ type: "readOnly" }));
    assert.doesNotThrow(() => assertNeverBypassAll({ type: "workspaceWrite", writableRoots: ["/x"], networkAccess: false }));
  });
});

describe("translateForAcp — tier narrows which permission replies this client sends on its own", () => {
  it("low autonomy fails on any permission request rather than guessing", () => {
    const { failOnAnyRequest, autoApproveOptionKinds } = translateForAcp({ autonomy: "low", allowedCommands: [] });
    assert.equal(failOnAnyRequest, true);
    assert.deepEqual(autoApproveOptionKinds, []);
  });

  it("medium autonomy auto-approves only allow_once", () => {
    const { failOnAnyRequest, autoApproveOptionKinds } = translateForAcp({ autonomy: "medium", allowedCommands: [] });
    assert.equal(failOnAnyRequest, false);
    assert.deepEqual(autoApproveOptionKinds, ["allow_once"]);
  });

  it("high autonomy auto-approves allow_once and allow_always", () => {
    const { autoApproveOptionKinds } = translateForAcp({ autonomy: "high", allowedCommands: [] });
    assert.deepEqual(autoApproveOptionKinds, ["allow_once", "allow_always"]);
  });

  it("HALTs with harness_policy_unsupported when factory.allowed_commands is set (AC2)", () => {
    const policy: FactoryExecPolicy = { autonomy: "high", allowedCommands: ["npm"] };
    assert.throws(() => translateForAcp(policy), HarnessPolicyUnsupportedError);
  });
});
