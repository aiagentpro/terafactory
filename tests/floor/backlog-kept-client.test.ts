// the backlog a tab keeps to show at once is dropped by any
// answer but a failure, and by deleting its project, so a project made again
// under a deleted one's name never flashes the old tickets.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { fetchBacklog, forgetProjectBacklog, keptBacklog } from "../../floor-client/src/api.ts";

const store = new Map<string, string>();
const session = {
  get length() { return store.size; },
  key: (i: number) => [...store.keys()][i] ?? null,
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
Object.assign(globalThis, { sessionStorage: session });

const answer = (status: number, body: unknown) => Object.assign(globalThis, { fetch: async () => ({ ok: status < 400, status, json: async () => body }) });
const ok = { kind: "ok", tickets: [{ key: "OLD-1", title: "A story of the deleted project" }] };

describe("the backlog a tab keeps (KT-717)", () => {
  it("is replaced by none yet and by a refusal, and kept over a failure", async () => {
    answer(200, ok);
    await fetchBacklog();
    assert.equal(keptBacklog()?.kind, "ok");
    answer(500, { detail: "the tracker did not answer" });
    await fetchBacklog();
    assert.equal(keptBacklog()?.kind, "ok", "a failure keeps the last good backlog");
    answer(200, { kind: "not_set_up", detail: "No tickets yet." });
    await fetchBacklog();
    assert.equal(keptBacklog(), null, "an empty board drops the old tickets, in memory and in the tab's session");
    assert.equal(store.size, 0);
    answer(200, ok);
    await fetchBacklog();
    answer(403, { detail: "not allowed" });
    await fetchBacklog();
    assert.equal(keptBacklog(), null, "a viewer refused the backlog is shown none of it");
  });

  it("is dropped for a deleted project only", () => {
    store.set("tera.backlog:/o/pilot/p/sales/api/tracker/backlog", JSON.stringify(ok));
    store.set("tera.backlog:/o/pilot/p/sales-desk/api/tracker/backlog", JSON.stringify(ok));
    forgetProjectBacklog("pilot", "sales");
    assert.deepEqual([...store.keys()], ["tera.backlog:/o/pilot/p/sales-desk/api/tracker/backlog"], "another project's, even with a longer name, stays");
  });
});
