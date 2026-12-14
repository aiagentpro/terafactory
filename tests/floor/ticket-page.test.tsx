// QA 2026-10-29: on a built-in kanban a Backlog story could not be opened:
// its key was no link, its title gave no sign it opens, and an opened setup
// finding read as one paragraph. A story now has its own page, read whole,
// with its evidence as a list linked into Files and its Acceptance line as a
// criterion; an epic has a page of its waiting stories.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { fileRef, ticketSections } from "../../floor-client/src/ticket-detail.ts";
import { pathOf, routeOf } from "../../floor-client/src/router.ts";
import { APP_ROUTES } from "../../cli/src/floor/static.ts";
import type { AvailableTicket } from "../../floor-client/src/api.ts";

// A finding as setup raises it on kanban.md, read back whole.
const FINDING = [
  "Raised by terafactory bootstrap, finding bf-81b9b3455c8f (missing_input, low).",
  "Labels: terafactory-bootstrap",
  "The index reported 2 unresolved diagnostics.",
  "Evidence:",
  "- app/batch/RUN1.JOB:24: Step RUN1 runs RUNNER1 but no program was found in its input.",
  "- samples/batch/COMPILE.job: Step STEP2.BIND runs RUNNER2 but no program was found in its input.",
  "Proposed fix (repo_change): Correct it in the repository if it is a defect, or dismiss it with the reason it is intended.",
  "Acceptance: given the default branch, when terafactory bootstrap is run, then finding bf-81b9b3455c8f is no longer reported.",
].join("\n");

const ticket = (key: string, over: Partial<AvailableTicket> = {}): AvailableTicket => ({ key, title: `Title ${key}`, description: FINDING, state: "Backlog", labels: ["bootstrap"], priority: null, url: null, ...over });

/** Renders `node` in jsdom with `fetch` answered by `answer` after a delay, as a slow server does. */
async function inDom(answer: (url: string, init?: RequestInit) => { status: number; body: unknown }, run: (app: HTMLElement, asked: string[], until: (what: () => boolean, label: string) => Promise<void>) => Promise<void>): Promise<void> {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/tickets/X" });
  const g = globalThis as Record<string, unknown>;
  const saved = Object.fromEntries(["window", "document", "fetch", "HTMLElement", "Event", "PopStateEvent"].map((k) => [k, g[k]]));
  const asked: string[] = [];
  Object.assign(g, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, PopStateEvent: dom.window.PopStateEvent,
    fetch: async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method ?? "GET"} ${url}`);
      await new Promise((r) => setTimeout(r, 150));
      const a = answer(url, init);
      return { ok: a.status < 400, status: a.status, json: async () => a.body };
    },
  });
  const until = async (what: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + 5000;
    while (!what() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(what(), label);
  };
  try {
    await run(dom.window.document.getElementById("app")!, asked, until);
  } finally {
    const { render } = await import("preact");
    render(null, dom.window.document.getElementById("app")!);
    dom.window.close();
    Object.assign(g, saved);
  }
}

describe("a story and an epic, each on its own page", () => {
  it("reads a setup finding as its parts: a labelled paragraph, its evidence as a list, its Acceptance line as a criterion", () => {
    const s = ticketSections(FINDING);
    assert.deepEqual(s.story.map((b) => [b.kind, b.label]), [["para", null], ["para", null], ["list", "Evidence"], ["para", "Proposed fix (repo_change)"]]);
    assert.equal(s.story[0]!.kind === "para" && s.story[0]!.text, "Raised by terafactory bootstrap, finding bf-81b9b3455c8f (missing_input, low).", "a line ending a sentence joins nothing labelled after it");
    assert.equal(s.story[2]!.kind === "list" && s.story[2]!.items.length, 2);
    assert.deepEqual(s.criteria, [{ id: null, text: "given the default branch, when terafactory bootstrap is run, then finding bf-81b9b3455c8f is no longer reported.", check: null }]);
    assert.deepEqual(s.meta, [{ name: "Labels", value: "terafactory-bootstrap" }]);
    assert.deepEqual(fileRef("app/batch/RUN1.JOB:24: Step RUN1 runs RUNNER1"), { path: "app/batch/RUN1.JOB", line: 24, rest: "Step RUN1 runs RUNNER1" });
    assert.deepEqual(fileRef("samples/batch/COMPILE.job: Step STEP2.BIND"), { path: "samples/batch/COMPILE.job", line: null, rest: "Step STEP2.BIND" });
    assert.equal(fileRef("Note: nothing cited here"), null);
    assert.equal(fileRef("README.md: a file at the root is not told from a label"), null);
  });

  it("is addressed by its key, served by the floor, and named in the title", () => {
    assert.deepEqual(routeOf("/tickets/DEMO-1"), { kind: "ticket", key: "DEMO-1" });
    const epic = routeOf(`/epics/${encodeURIComponent("PLAN-1:prospect details")}`);
    assert.deepEqual(epic, { kind: "epic", key: "PLAN-1:prospect details" }, "a plan's epic key, spaces and all");
    assert.equal(pathOf(epic), "/epics/PLAN-1%3Aprospect%20details");
    for (const path of ["/tickets/DEMO-1", "/epics/PLAN-1%3Aprospect%20details"]) assert.ok(APP_ROUTES.some((r) => r.test(path)), `${path} serves the floor`);
  });

  it("opens a story whole against a server that answers late, its evidence linked into Files, and sends it", async () => {
    await inDom((url) => url.startsWith("/api/tracker/ticket") ? { status: 200, body: ticket("DEMO-2", { epic: { key: "E-1", title: "Batch gaps" } }) } : { status: 202, body: { ok: true, outcome: "taken", units: ["DEMO-2"] } }, async (app, asked, until) => {
      const { render, h } = await import("preact");
      const { TicketPage } = await import("../../floor-client/src/components/TicketPage.tsx");
      render(h(TicketPage, { ticketKey: "DEMO-2", units: {}, maySend: true, codeView: true }), app);
      assert.ok(app.querySelector("[aria-busy='true']"), "it says it is loading while the server is slow");
      await until(() => app.querySelector("h1")?.textContent === "Title DEMO-2", "then shows the story");
      const text = app.textContent ?? "";
      assert.match(text, /Proposed fix \(repo_change\): Correct it/);
      assert.match(text, /Acceptance criteria \(1\)/);
      assert.equal(app.querySelectorAll(".story-list li").length, 2, "the evidence is a list");
      assert.equal(app.querySelector(".story-list li a")?.getAttribute("href"), "/git?view=files&ref=&dir=app%2Fbatch&file=app%2Fbatch%2FRUN1.JOB", "a cited file opens in Files");
      assert.equal(app.querySelector(".story__crumbs a[href='/epics/E-1']")?.textContent, "Batch gaps", "its epic opens");
      assert.equal(app.querySelector("a[target='_blank']"), null, "no tracker link where the tracker has no page");
      const send = [...app.querySelectorAll("button")].find((b) => /Send to factory/.test(b.textContent ?? ""))!;
      send.click();
      await until(() => /Sending…/.test(app.textContent ?? ""), "it says it is sending while the server is slow");
      await until(() => /Sent\. DEMO-2 is on the line\./.test(app.textContent ?? ""), "then says it is on the line");
      assert.deepEqual(asked, ["GET /api/tracker/ticket?key=DEMO-2", "POST /api/actions/intake"]);
    });
  });

  it("says a story has left the backlog for the line, and links its unit", async () => {
    await inDom(() => ({ status: 404, body: { failure_mode: "floor.not_found", detail: "CARD-9 is not waiting in the backlog" } }), async (app, _asked, until) => {
      const { render, h } = await import("preact");
      const { TicketPage } = await import("../../floor-client/src/components/TicketPage.tsx");
      render(h(TicketPage, { ticketKey: "CARD-9", units: { "CARD-9": { state: "building" } } as never, maySend: true, codeView: false }), app);
      await until(() => /has left the backlog/.test(app.textContent ?? ""), "it says where the story went");
      assert.equal(app.querySelector("a[href='/units/CARD-9']")?.textContent, "On the line: building");
    });
  });

  it("opens an epic with its waiting stories and their readiness, and says when none waits", async () => {
    const tickets = [
      ticket("E-1", { title: "Batch gaps", type: { kind: "epic", name: "Epic" }, description: "Close the gaps the graph found in batch." }),
      ticket("C-1", { epic: { key: "E-1", title: "Batch gaps" }, stated_criteria: 1 }),
      ticket("C-2", { epic: { key: "E-1", title: "Batch gaps" } }),
      ticket("C-3", { epic: { key: "E-2", title: "Other" } }),
    ];
    await inDom(() => ({ status: 200, body: { kind: "ok", tickets } }), async (app, _asked, until) => {
      const { render, h } = await import("preact");
      const { EpicPage } = await import("../../floor-client/src/components/TicketPage.tsx");
      render(h(EpicPage, { epicKey: "E-1", maySend: true, codeView: false }), app);
      await until(() => app.querySelector("h1")?.textContent === "Batch gaps", "it shows the epic");
      assert.match(app.textContent ?? "", /Close the gaps the graph found in batch\./, "with its own description");
      assert.match(app.textContent ?? "", /2 waiting\. Ready: 1; Criteria drafted on send: 1\./);
      assert.deepEqual([...app.querySelectorAll(".brow__key")].map((a) => a.textContent).sort(), ["C-1", "C-2"], "only its own stories");
      assert.equal(app.querySelector(".bgroup__open, .brow__epic"), null, "no link to the page it is on");
      render(h(EpicPage, { epicKey: "E-9", maySend: true, codeView: false }), app);
      await until(() => /No story of this epic is waiting in the backlog\./.test(app.textContent ?? ""), "an epic with none waiting says so");
    });
  });
});
