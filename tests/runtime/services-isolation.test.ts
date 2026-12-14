// a check's environment is pointed at the
// services started for it alone; every address of a need it names (its
// host, localhost, 127.0.0.1 at the need's port) moves to the service's own
// port, and nothing else is touched.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { pointedAt } from "../../cli/src/runtime/runner/services.ts";

describe("a check's services are its own", () => {
  it("points every address of a started need at its own port", () => {
    const pg = { name: "postgres", host: "db", port: 5433, image: "postgres:16", container_port: 5432 };
    const redis = { name: "redis", host: "127.0.0.1", port: 6379, image: "redis:7" };
    const env = pointedAt({
      DATABASE_URL: "postgresql://app:app@localhost:5433/app",
      DB_ALT: "postgres://db:5433/x?sslmode=disable",
      REDIS_URL: "redis://127.0.0.1:6379/0",
      OTHER: "http://localhost:54330/not-the-db",
      PATH: "/bin",
    }, [{ from: pg, port: 49201 }, { from: redis, port: 49202 }]);
    assert.equal(env["DATABASE_URL"], "postgresql://app:app@127.0.0.1:49201/app");
    assert.equal(env["DB_ALT"], "postgres://127.0.0.1:49201/x?sslmode=disable");
    assert.equal(env["REDIS_URL"], "redis://127.0.0.1:49202/0");
    assert.equal(env["OTHER"], "http://localhost:54330/not-the-db", "a longer port is another service");
    assert.equal(env["PATH"], "/bin");
  });
});
