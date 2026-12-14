// the inspector's proofs run on the change with the services and
// secrets its base run had. Without them a proof that needs the project's
// database failed on the change alone, and that failure was the builder's.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { holdoutRunsWith } from "../../cli/src/loop/verify.ts";
import type { ServiceProvider } from "../../cli/src/runtime/runner/services.ts";

describe("where the inspector's proofs run on the change (KT-416)", () => {
  it("carries the unit's holdout services, their isolation and its secrets", () => {
    const provider = {} as ServiceProvider;
    const services = (copy: string): ServiceProvider => (copy ? provider : provider);
    const secrets = (): Readonly<Record<string, string>> => ({ DB_PASSWORD: "stub" });
    const opts = holdoutRunsWith({ holdoutServices: services, servicesIsolated: true, secrets });
    assert.equal(opts.services, services);
    assert.equal(opts.servicesIsolated, true);
    assert.equal(opts.secrets, secrets);
  });

  it("adds nothing a unit has none of", () => {
    assert.deepEqual(holdoutRunsWith({}), {});
  });
});
