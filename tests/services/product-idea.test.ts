// (ADR-108, FR-GREEN-02): a new product's idea, given when the
// project is started, is checked before any project is made, kept with the
// project's settings on the platform and never in its repository, and planned
// once as soon as setup has written the project's policy.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

import { checkIdea, ideaOf, keepIdea, planKeptIdea, ProductIdeaError } from "../../cli/src/services/product-idea.ts";
import { queuedIds } from "../../cli/src/loop/factory-queue.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const IDEA = "A web app where staff submit expenses with a receipt photo, managers approve them, and finance exports approved ones each month.";

describe("a new product's idea (KT-657)", () => {
  it("is refused before any project is made when too short to plan from, and optional", () => {
    assert.equal(checkIdea(undefined), null);
    assert.equal(checkIdea("   "), null, "no idea: the board asks for it later");
    assert.throws(() => checkIdea("An app"), (e: unknown) => e instanceof ProductIdeaError && /40 characters at least/.test(e.message));
    assert.equal(checkIdea(`  ${IDEA}  `), IDEA);
  });

  it("is kept with the project's settings, never in its repository, and planned once after setup", async () => {
    const data = mkdtempSync(join(tmpdir(), "tera-idea-"));
    const before = process.env["TERA_PLATFORM_DATA"];
    process.env["TERA_PLATFORM_DATA"] = data;
    try {
      const checkout = join(data, "orgs", "o1", "repos", "expenses");
      mkdirSync(join(data, "orgs", "o1", "repos"), { recursive: true });
      cpSync(PROJECT, checkout, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
      keepIdea(join(data, "orgs", "o1", "settings", "expenses"), IDEA, "pat@acme.test", new Date("2026-10-28T09:00:00Z"));
      assert.deepEqual([ideaOf(checkout)?.description, ideaOf(checkout)?.by], [IDEA, "pat@acme.test"]);
      assert.ok(!existsSync(join(checkout, "product-idea.json")), "nothing written into the repository (ADR-090)");
      const unit = await planKeptIdea(checkout);
      assert.match(String(unit), /^PLAN-[0-9A-F]{10}$/);
      assert.deepEqual([...queuedIds(checkout)], [unit], "one planning unit queued for the line");
      assert.equal(ideaOf(checkout)?.planned_unit, unit, "and recorded, so the board says it is queued");
      assert.equal(await planKeptIdea(checkout), null, "planned once");
    } finally {
      if (before === undefined) delete process.env["TERA_PLATFORM_DATA"];
      else process.env["TERA_PLATFORM_DATA"] = before;
      rmSync(data, { recursive: true, force: true });
    }
  });

  it("plans nothing off the platform or with no idea kept", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-noidea-"));
    try {
      assert.equal(ideaOf(root), null);
      assert.equal(await planKeptIdea(root), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
