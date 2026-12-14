// W3-CORE-001. docs/design.md §7.3, §7.1.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  canTransitionUnit,
  transitionUnit,
  isUnitTerminal,
  InvalidTransitionError,
  canEndRun,
  endRun,
} from "../../cli/src/loop/state-machine.ts";
import type { UnitState } from "../../cli/src/types/generated/vocabulary.ts";

const ALL_STATES: UnitState[] = [
  "queued",
  "planned",
  "building",
  "verifying",
  "certified",
  "releasing",
  "released",
  "halted",
  "superseded",
];

describe("unit state machine", () => {
  it("follows the frozen happy path queued -> ... -> released", () => {
    const path: UnitState[] = ["queued", "planned", "building", "verifying", "certified", "releasing", "released"];
    for (let i = 0; i < path.length - 1; i++) {
      const writer = path[i + 1] === "certified" ? { kind: "system" as const, component: "certifier" }
        : path[i + 1] === "released" ? { kind: "system" as const, component: "release_service" }
        : { kind: "system" as const, component: "scheduler" };
      assert.equal(transitionUnit(path[i]!, path[i + 1]!, writer), path[i + 1]);
    }
  });

  it("rejects every transition not in the frozen state machine (AC1)", () => {
    let rejections = 0;
    for (const from of ALL_STATES) {
      for (const to of ALL_STATES) {
        if (canTransitionUnit(from, to)) continue;
        assert.throws(
          () => transitionUnit(from, to, { kind: "system", component: "anything" }),
          InvalidTransitionError,
          `expected ${from} -> ${to} to be rejected`,
        );
        rejections++;
      }
    }
    assert.ok(rejections > 0);
  });

  it("skipping a station (queued -> building) is rejected", () => {
    assert.throws(() => transitionUnit("queued", "building", { kind: "system", component: "scheduler" }), InvalidTransitionError);
  });

  it("refuses to set certified from anything other than the certifier (AC2)", () => {
    assert.throws(
      () => transitionUnit("verifying", "certified", { kind: "system", component: "scheduler" }),
      InvalidTransitionError,
    );
    assert.throws(
      () => transitionUnit("verifying", "certified", { kind: "operator", component: "cli" }),
      InvalidTransitionError,
    );
    assert.equal(
      transitionUnit("verifying", "certified", { kind: "system", component: "certifier" }),
      "certified",
    );
  });

  it("refuses to set released from anything other than the release service (§7.3 invariant)", () => {
    assert.throws(
      () => transitionUnit("releasing", "released", { kind: "operator", component: "cli" }),
      InvalidTransitionError,
    );
    assert.equal(
      transitionUnit("releasing", "released", { kind: "system", component: "release_service" }),
      "released",
    );
  });

  it("every edge out of halted exists only for typed recovery, gated to the recovery component", () => {
    for (const to of ["planned", "building", "verifying", "superseded"] as const) {
      assert.equal(canTransitionUnit("halted", to), true, `halted -> ${to} should be reachable via recovery`);
      assert.throws(
        () => transitionUnit("halted", to, { kind: "system", component: "scheduler" }),
        InvalidTransitionError,
        `halted -> ${to} must be refused for a non-recovery writer`,
      );
      assert.equal(transitionUnit("halted", to, { kind: "system", component: "recovery" }), to);
    }
    assert.equal(canTransitionUnit("halted", "queued"), false);
    assert.equal(canTransitionUnit("halted", "certified"), false);
    assert.equal(canTransitionUnit("halted", "releasing"), false);
    assert.equal(canTransitionUnit("halted", "released"), false);
    assert.equal(canTransitionUnit("halted", "halted"), false);
  });

  it("supersede is reachable once a revision exists (verifying onward), or from building only by decomposition, never from queued/planned", () => {
    assert.equal(canTransitionUnit("queued", "superseded"), false);
    assert.equal(canTransitionUnit("planned", "superseded"), false);
    assert.throws(() => transitionUnit("building", "superseded", { kind: "system", component: "scheduler" }), /only the decomposition/);
    assert.equal(transitionUnit("building", "superseded", { kind: "system", component: "decomposition" }), "superseded");
    for (const from of ["verifying", "certified", "releasing", "released"] as const) {
      assert.equal(canTransitionUnit(from, "superseded"), true, `${from} -> superseded should be reachable`);
    }
  });

  it("treats released and superseded as terminal, everything else as not", () => {
    assert.equal(isUnitTerminal("released"), true);
    assert.equal(isUnitTerminal("superseded"), true);
    assert.equal(isUnitTerminal("halted"), false, "halted is paused, not terminal — it can still be recovered");
    for (const s of ["queued", "planned", "building", "verifying", "certified", "releasing"] as const) {
      assert.equal(isUnitTerminal(s), false);
    }
  });

  it("can HALT from every non-terminal state, including certified and releasing", () => {
    for (const from of ["queued", "planned", "building", "verifying", "certified", "releasing"] as const) {
      assert.equal(canTransitionUnit(from, "halted"), true, `${from} -> halted should be reachable`);
    }
    assert.equal(canTransitionUnit("released", "halted"), false, "a released unit's revision is done; only superseded follows it");
  });

  it("queued -> verifying is reachable only through the recovery component (§7.4 supersede_revision seed)", () => {
    assert.equal(canTransitionUnit("queued", "verifying"), true);
    assert.throws(
      () => transitionUnit("queued", "verifying", { kind: "system", component: "scheduler" }),
      InvalidTransitionError,
    );
    assert.equal(transitionUnit("queued", "verifying", { kind: "system", component: "recovery" }), "verifying");
  });
});

describe("run state machine", () => {
  it("ends an in-progress run exactly once", () => {
    assert.equal(canEndRun("in_progress"), true);
    assert.equal(endRun("in_progress", "released"), "released");
  });

  it("refuses to end an already-terminal run a second time", () => {
    assert.equal(canEndRun("terminal"), false);
    assert.throws(() => endRun("terminal", "halted"), InvalidTransitionError);
  });
});
