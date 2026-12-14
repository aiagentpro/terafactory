// the precision benchmark is only as good as its judge. On the
// untouched corpus every ticket's hidden judge fails and the corpus's own
// suite passes; with the ticket's reference solution its judge and the suite
// both pass. So a judge pass means the ticket was done, and a judge fail
// means it was not.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { applyReference, BENCH_ROOT, copyCorpus, judge, loadTickets, suite } from "../../scripts/precision/corpus.ts";

describe("the precision benchmark's corpus (KT-240)", () => {
  const tickets = loadTickets();

  it("has twenty tickets across every class, each with a judge and a reference", () => {
    assert.equal(tickets.length, 20);
    assert.deepEqual([...new Set(tickets.map((t) => t.class))].sort(), ["behaviour", "bugfix", "feature", "removal"]);
    assert.deepEqual(readdirSync(join(BENCH_ROOT, "judge")).sort(), tickets.map((t) => `${t.id}.test.js`).sort());
    assert.deepEqual(readdirSync(join(BENCH_ROOT, "reference")).sort(), tickets.map((t) => t.id).sort());
    for (const t of tickets) assert.match(t.description, /Acceptance criteria/, t.id);
  });

  it("fails every judge on the untouched corpus, whose own suite passes", () => {
    const { root } = copyCorpus();
    try {
      assert.ok(suite(root).passed, "the corpus's suite passes as shipped");
      for (const t of tickets) assert.equal(judge(root, t.id).passed, false, `${t.id}'s judge must fail before the change`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const t of tickets) {
    it(`${t.id}: its reference passes its judge and the suite`, () => {
      const { root } = copyCorpus();
      try {
        applyReference(root, t.id);
        const j = judge(root, t.id);
        assert.ok(j.passed, j.output);
        const s = suite(root);
        assert.ok(s.passed, s.output);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
