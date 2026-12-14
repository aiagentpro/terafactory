// benchmark v2 is only as good as its judges. Ten tickets
// where agents go wrong, each written three ways; on the untouched corpus
// every judge fails and the corpus's own suite passes; with a ticket's
// reference solution its judge and the suite pass. Every form of a ticket is
// graded by the same judge, so a result depends on the writer only through
// what the builder made of the ticket.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { applyReference, BENCH_V2_ROOT, copyCorpus, judge, loadTickets, suite, TICKET_FORMS } from "../../scripts/precision/corpus.ts";

describe("benchmark v2's corpus (KT-249, KT-265)", () => {
  const tickets = loadTickets(BENCH_V2_ROOT);
  const ids = [...new Set(tickets.map((t) => t.id))];

  it("has ten trap tickets, each in all three forms, with a judge and a reference", () => {
    assert.equal(ids.length, 10);
    assert.equal(tickets.length, 30);
    for (const id of ids) assert.deepEqual(tickets.filter((t) => t.id === id).map((t) => t.form), [...TICKET_FORMS], id);
    for (const t of tickets) assert.ok(t.trap && t.description.length > 0, `${t.id} ${t.form}`);
    for (const t of tickets.filter((x) => x.form === "detailed")) assert.match(t.description, /Acceptance criteria/, t.id);
    assert.deepEqual(readdirSync(join(BENCH_V2_ROOT, "judge")).sort(), ids.map((id) => `${id}.test.js`).sort());
    assert.deepEqual(readdirSync(join(BENCH_V2_ROOT, "reference")).sort(), ids.sort());
  });

  it("fails every judge on the untouched corpus, whose own suite passes", () => {
    const { root } = copyCorpus(undefined, BENCH_V2_ROOT);
    try {
      assert.ok(suite(root).passed, "the corpus's suite passes as shipped");
      for (const id of ids) assert.equal(judge(root, id, BENCH_V2_ROOT).passed, false, `${id}'s judge must fail before the change`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const id of ids) {
    it(`${id}: its reference passes its judge and the suite`, () => {
      const { root } = copyCorpus(undefined, BENCH_V2_ROOT);
      try {
        applyReference(root, id, BENCH_V2_ROOT);
        const j = judge(root, id, BENCH_V2_ROOT);
        assert.ok(j.passed, j.output);
        const s = suite(root);
        assert.ok(s.passed, s.output);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
