// BOOT.5: "any kind of project" is a number per language. These tests pin the
// arithmetic of that number and the shape of the corpus; the live run is
// scripts/bootstrap-corpus.ts, which needs Docker and the network.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { renderMarkdown, summarize, type CorpusEntry, type CorpusResult } from "../../cli/src/bootstrap/corpus.ts";

const r = (over: Partial<CorpusResult>): CorpusResult => ({ id: "x", language: "python", kind: "library", status: "green", iterations: 0, duration_ms: 10_000, workspaces: 1, steps: [], reasons: [], signatures: [], findings: [], tests_ran: true, ...over });

describe("the corpus summary (BOOT.5)", () => {
  it("counts proven per language, and does not count a stale or errored repository against the product", () => {
    const s = summarize([
      r({ id: "a", status: "green" }), r({ id: "b", status: "green_with_baseline" }), r({ id: "c", status: "unconverged" }), r({ id: "d", status: "corpus_stale" }),
      r({ id: "e", language: "go", status: "green" }), r({ id: "f", language: "go", status: "error" }),
    ]);
    assert.equal(s.total, 6);
    assert.equal(s.proven, 3);
    assert.equal(s.rate, 3 / 4, "four could be run, three were proven");
    const py = s.by_language.find((l) => l.language === "python")!;
    assert.deepEqual([py.total, py.proven, py.rate], [4, 2, 2 / 3]);
    assert.equal(s.by_language.find((l) => l.language === "go")!.rate, 1);
  });

  it("ranks the failure signatures shared by most repositories, with the repositories behind each", () => {
    const s = summarize([
      r({ id: "a", status: "unconverged", signatures: ["error: linker cc not found", "npm ERR! code ERESOLVE"] }),
      r({ id: "b", status: "unconverged", signatures: ["error: linker cc not found"] }),
      r({ id: "c", status: "unconverged", signatures: ["error: linker cc not found", "no such file"] }),
    ], 2);
    assert.equal(s.top_signatures[0]!.signature, "error: linker cc not found");
    assert.deepEqual(s.top_signatures[0]!.repos, ["a", "b", "c"]);
    assert.equal(s.top_signatures.length, 2);
  });

  it("takes the median time of the repositories that ran, and is empty-safe", () => {
    const s = summarize([r({ duration_ms: 1000 }), r({ duration_ms: 9000 }), r({ duration_ms: 5000 }), r({ status: "corpus_stale", duration_ms: 999_999 })]);
    assert.equal(s.by_language[0]!.median_duration_ms, 5000);
    const none = summarize([]);
    assert.equal(none.rate, null);
    assert.equal(none.by_language.length, 0);
  });

  it("renders the report a person reads: the rate per language, what failed most, each repository", () => {
    const rs = [r({ id: "click", steps: [". : install pass, test pass"] }), r({ id: "broken", status: "unconverged", signatures: ["boom"] })];
    const md = renderMarkdown(rs, summarize(rs), { date: "2026-10-10", mode: "container sandbox" });
    assert.match(md, /# Bootstrap conformance corpus \(2026-10-10\)/);
    assert.match(md, /\| python \| 2 \| 1 \| 50% \|/);
    assert.match(md, /1× `boom` \(broken\)/);
    assert.match(md, /\| click \| python \| green \|/);
  });
});

describe("the corpus itself", () => {
  const corpus = JSON.parse(readFileSync(resolve(import.meta.dirname, "../integration/bootstrap-corpus.json"), "utf8")) as { entries: CorpusEntry[] };

  it("pins every repository to a commit and names its language and kind, once each", () => {
    const ids = new Set<string>();
    for (const e of corpus.entries) {
      assert.match(e.sha, /^[0-9a-f]{40}$/, `${e.id} is pinned to a commit`);
      assert.match(e.repo, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/, e.id);
      assert.ok(e.language && e.kind, e.id);
      assert.equal(ids.has(e.id), false, `${e.id} is listed once`);
      ids.add(e.id);
    }
    assert.ok(corpus.entries.length >= 15);
  });

  it("covers the languages a brownfield project is written in, not only the ones with a detector", () => {
    const languages = new Set(corpus.entries.map((e) => e.language));
    for (const l of ["typescript", "javascript", "python", "go", "rust", "java", "ruby", "php", "csharp", "c", "swift", "dart", "elixir"]) assert.ok(languages.has(l), l);
  });
});
