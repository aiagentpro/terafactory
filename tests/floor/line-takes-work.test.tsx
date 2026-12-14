// a card says the line is stopped only when it is. On the hosted
// platform the workers are the line (the fleet), so no loop running in the
// floor's own process is no reason to say "stopped"; a person's Stop is.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { lineTakesWork } from "../../floor-client/src/components/App.tsx";
import type { Shell } from "../../floor-client/src/api.ts";

const shell = (line: Shell["line"]): Shell => ({ project: null, workflow_digest: null, git: null, portfolio: false, line } as unknown as Shell);

describe("whether the line takes work (KT-383)", () => {
  it("is so for a running loop or the fleet, and not once a person stopped it", () => {
    assert.equal(lineTakesWork(shell({ running: true, state: "running", stops: 0 } as Shell["line"])), true);
    assert.equal(lineTakesWork(shell({ running: true, state: "waiting", stops: 0 } as Shell["line"])), true, "the fleet between polls");
    assert.equal(lineTakesWork(shell({ running: true, state: "paused", stops: 0 } as Shell["line"])), false, "a person pressed Stop the line");
    assert.equal(lineTakesWork(shell({ running: false, stops: 0 } as Shell["line"])), false, "no loop on a Team Server");
    assert.equal(lineTakesWork(null), undefined, "not read yet: no card says stopped on a guess");
  });
});
