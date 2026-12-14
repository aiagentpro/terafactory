// (ADR-092, W15, design.md §11.7): the isolation level a session runs
// under is derived from the runner and its container runtime, one level per
// runner kind and runtime, and said in plain words for the floor.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { isolationOf, isolationWords } from "../../cli/src/runtime/runner/isolation.ts";
import type { RunnerKind } from "../../cli/src/runtime/runner/runner.ts";
import type { IsolationLevel } from "../../cli/src/types/generated/vocabulary.ts";

const RUNTIMES = ["runsc", "runc", undefined, "sysbox-runc", "io.containerd.kata.v2"] as const;

// Each row: a runner kind, then its level under each of RUNTIMES in order.
const TABLE: readonly (readonly [RunnerKind, readonly IsolationLevel[]])[] = [
  ["local", ["none", "none", "none", "none", "none"]],
  ["docker", ["gvisor", "container", "container", "container", "vm"]],
  ["kubernetes", ["gvisor", "container", "container", "container", "vm"]],
  ["github-actions", ["vm", "vm", "vm", "vm", "vm"]],
  ["fargate", ["vm", "vm", "vm", "vm", "vm"]],
];

describe("isolation level (KT-462)", () => {
  for (const [kind, levels] of TABLE) {
    it(`${kind} runs each session at its level, whatever the runtime asks`, () => {
      RUNTIMES.forEach((runtime, i) => assert.equal(isolationOf(kind, runtime), levels[i], `${kind} under ${runtime ?? "no runtime"}`));
    });
  }

  it("a Kata or Firecracker runtime is a VM; crun shares the host's kernel", () => {
    assert.equal(isolationOf("docker", "kata-fc"), "vm");
    assert.equal(isolationOf("docker", "firecracker-containerd"), "vm");
    assert.equal(isolationOf("docker", "crun"), "container");
  });

  it("says each level in words that follow 'Sessions run'", () => {
    assert.equal(isolationWords("gvisor"), "each in its own gVisor sandbox: a user-space kernel between the agent and the host");
    assert.equal(isolationWords("none"), "on this machine, under the permission tiers, with no sandbox");
    for (const level of ["container", "vm"] as const) assert.ok(isolationWords(level).length > 0);
  });
});
