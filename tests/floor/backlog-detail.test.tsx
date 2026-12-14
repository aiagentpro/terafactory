// QA 2026-10-28: a story planned into the platform's own backlog could not be
// opened: with no tracker it has no link, the list cut its description, and
// its summary line read "Parent: PLAN-…". A Backlog title now opens the
// ticket in the list, read whole from the floor: the story, what it assumes,
// each acceptance criterion with its check, and the factory's own lines.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ticketSections } from "../../floor-client/src/ticket-detail.ts";
import { summaryOf } from "../../floor-client/src/components/Board.tsx";
import type { AvailableTicket } from "../../floor-client/src/api.ts";
import { startFloor } from "./helpers.ts";

// A story as a plan writes it on kanban.md: wrapped story lines, an assumption, criteria with checks, the factory's lines.
const STORY = [
  "Parent: PLAN-BF9DDB5CEB",
  "Epic: Prospect details",
  "As a salesperson, I record a contact at the prospect organisation (name, role, email and phone), so I",
  "know who to reach. The contact shows on the prospect's page.",
  "Assumed: one contact per prospect; the contact is optional when the prospect is added, and when one is",
  "given its name is required.",
  "PLAN-BF9DDB5CEB-AC13: given a prospect, when a salesperson adds a contact with name, role, email and phone, then the prospect's page shows all four (check: holdout.acceptance).",
  "PLAN-BF9DDB5CEB-AC14: given a prospect with no contact, when a salesperson opens its page, then the page says no contact has been recorded (check: holdout.acceptance).",
  "Files: src/**, tests/**",
  "Blocked by: internal-test02-1",
].join("\n");

describe("a waiting ticket opened in the Backlog", () => {
  it("reads as its story, what it assumes, its criteria with their checks, and the factory's lines", () => {
    const s = ticketSections(STORY);
    assert.deepEqual(s.story, [{ kind: "para", label: null, text: "As a salesperson, I record a contact at the prospect organisation (name, role, email and phone), so I know who to reach. The contact shows on the prospect's page." }], "wrapped lines of one paragraph join");
    assert.equal(s.assumed, "one contact per prospect; the contact is optional when the prospect is added, and when one is given its name is required.");
    assert.deepEqual(s.criteria.map((c) => [c.id, c.check]), [["PLAN-BF9DDB5CEB-AC13", "holdout.acceptance"], ["PLAN-BF9DDB5CEB-AC14", "holdout.acceptance"]]);
    assert.equal(s.criteria[1]!.text, "given a prospect with no contact, when a salesperson opens its page, then the page says no contact has been recorded", "the check is shown apart");
    assert.deepEqual(s.meta, [{ name: "Parent", value: "PLAN-BF9DDB5CEB" }, { name: "Epic", value: "Prospect details" }, { name: "Files", value: "src/**, tests/**" }, { name: "Blocked by", value: "internal-test02-1" }]);
    assert.deepEqual(ticketSections("Fix the login page.\n\nIt times out after 5 seconds."), { story: [{ kind: "para", label: null, text: "Fix the login page." }, { kind: "para", label: null, text: "It times out after 5 seconds." }], assumed: null, criteria: [], meta: [] }, "a tracker's plain description is its story");
    assert.equal(summaryOf(STORY), "As a salesperson, I record a contact at the prospect organisation (name, role, email and phone), so I", "the list's summary is the story, not the factory's lines");
  });

  it("is read whole from the floor by whoever may send it, the list's copy being cut short", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-ticket-"));
    const long = `${STORY}\n${Array.from({ length: 12 }, (_, i) => `PLAN-BF9DDB5CEB-AC${20 + i}: given a form, when field ${i} is left empty, then the form says it is required (check: holdout.acceptance).`).join("\n")}`;
    writeFileSync(join(root, "kanban.md"), `## Backlog\n- [WEB-3] A salesperson records a contact for a prospect\n${long.split("\n").map((l) => `  ${l}`).join("\n")}\n`);
    const kanban = { kind: "kanban" as const, kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "WEB", backlogStates: ["Backlog"] };
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "pat", roles: ["product_owner"] }, { id: "aud", roles: ["auditor"] }] } }, { controls: { tracker: kanban } as never });
    try {
      await floor.signIn("aud");
      assert.equal((await floor.call("/api/tracker/ticket?key=WEB-3")).status, 403);
      await floor.signIn("pat");
      const listed = (JSON.parse((await floor.call("/api/tracker/backlog")).body) as { tickets: AvailableTicket[] }).tickets[0]!;
      assert.ok(listed.description!.endsWith("…"), "the list's copy is cut");
      const whole = JSON.parse((await floor.call("/api/tracker/ticket?key=WEB-3")).body) as AvailableTicket;
      assert.equal(ticketSections(whole.description).criteria.length, 14, "every criterion, read whole");
      assert.equal((await floor.call("/api/tracker/ticket?key=WEB-99")).status, 404);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Opened by a click at once from the list's copy; the whole text follows from a server that answers late.
  it("opens and closes by its title, against a server that answers late", async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/floor/backlog" });
    const g = globalThis as Record<string, unknown>;
    const saved = Object.fromEntries(["window", "document", "fetch", "HTMLElement", "Event"].map((k) => [k, g[k]]));
    const asked: string[] = [];
    const cut = `${STORY.slice(0, 300)}…`;
    Object.assign(g, {
      window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
      fetch: async (url: string) => {
        asked.push(url);
        await new Promise((r) => setTimeout(r, 200));
        return { ok: true, status: 200, json: async () => ({ key: "WEB-3", title: "A salesperson records a contact for a prospect", description: STORY, state: "Backlog", labels: [], priority: null, url: null }) };
      },
    });
    const app = dom.window.document.getElementById("app")!;
    const until = async (what: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (!what() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.ok(what(), label);
    };
    try {
      const { render, h } = await import("preact");
      const { BacklogList } = await import("../../floor-client/src/components/BacklogList.tsx");
      const ticket: AvailableTicket = { key: "WEB-3", title: "A salesperson records a contact for a prospect", description: cut, state: "Backlog", labels: [], priority: null, url: null, epic: { key: "PLAN-1:prospect details", title: "Prospect details", url: null } };
      render(h(BacklogList, { tickets: [ticket] }), app);
      const title = (): HTMLButtonElement => app.querySelector("button.brow__title")!;
      await until(() => title() !== null, "the list draws");
      assert.equal(title().getAttribute("aria-expanded"), "false");
      title().click();
      await until(() => app.querySelector(".brow-detail") !== null, "it opens at once, from the list's copy");
      assert.match(app.querySelector(".brow-detail")!.textContent ?? "", /As a salesperson, I record a contact/);
      await until(() => /Acceptance criteria \(2\)/.test(app.querySelector(".brow-detail")?.textContent ?? ""), "then reads whole, its criteria counted");
      assert.match(app.querySelector(".brow-detail")!.textContent ?? "", /holdout\.acceptance[\s\S]*Blocked byinternal-test02-1/);
      assert.deepEqual(asked, ["/api/tracker/ticket?key=WEB-3"]);
      title().click();
      await until(() => app.querySelector(".brow-detail") === null, "and closes by its title");
      render(null, app);
    } finally {
      dom.window.close();
      Object.assign(g, saved);
    }
  });
});
