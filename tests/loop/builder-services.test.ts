// (ADR-092 point 6): the builder's session gets the project's
// services as the agent alone would have them, with the checks' plain
// environment pointed at the builder's own; a project that declares none
// starts nothing.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { startBuilderServices } from "../../cli/src/loop/builder-services.ts";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import type { CheckNeed } from "../../cli/src/config/config-loader.ts";
import type { ServiceProvider } from "../../cli/src/runtime/runner/services.ts";

const DB: CheckNeed = { name: "postgres", host: "localhost", port: 5432, image: "postgres:16" };
const policyWith = (commands: Record<string, unknown>) => ({ config: { project: { commands } } }) as unknown as TrustedPolicy;

/** A provider that starts every need and points `localhost:5432` at `svc-postgres-builder:5432`. */
function provider(): ServiceProvider & { asked: CheckNeed[][]; stopped: number } {
  const p = {
    asked: [] as CheckNeed[][],
    stopped: 0,
    async start(needs: readonly CheckNeed[]) {
      p.asked.push([...needs]);
      return {
        started: needs.map((n) => n.name), failed: [], needs: [...needs],
        env: (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v?.replace("localhost:5432", "svc-postgres-builder:5432")])),
        stop: () => { p.stopped++; },
      };
    },
  };
  return p;
}

describe("the builder's own services (KT-508)", () => {
  it("starts what the checks declare once and gives the session their plain environment pointed at it", async () => {
    const p = provider();
    const policy = policyWith({
      tests: { run: "pytest", needs: [DB], env: { DATABASE_URL: "postgresql://app@localhost:5432/test", APP_ENV: "test" } },
      lint: { run: "ruff check .", needs: [DB], env: { APP_ENV: "lint" } },
    });
    const s = await startBuilderServices(policy, p);
    assert.deepEqual(p.asked, [[DB]], "a need two checks share is started once");
    assert.deepEqual(s!.env, { DATABASE_URL: "postgresql://app@svc-postgres-builder:5432/test", APP_ENV: "test" }, "the first check's value of a name wins");
    s!.stop();
    assert.equal(p.stopped, 1);
  });

  it("starts nothing for a project whose checks declare no service with an image", async () => {
    const p = provider();
    assert.equal(await startBuilderServices(policyWith({ tests: { run: "npm test" }, db: { run: "x", needs: [{ name: "pg", host: "localhost", port: 5432 }] } }), p), undefined);
    assert.equal(p.asked.length, 0);
  });
});
