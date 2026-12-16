// the idea given when a project was started is on its board to
// send, and says when it is already queued, so nobody types it again.
// ADR-109: the box says what fits; a description read as no product is
// shown back with the product that would serve it, and a plan's stories wait
// for the Product Owner to approve it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { DescribeProduct } from "../../floor-client/src/components/DescribeProduct.tsx";
import { readTriage } from "../../cli/src/loop/plan-triage.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { startFloor } from "./helpers.ts";

const ROOT = resolve(import.meta.dirname, "../..");

describe("describing the product on its board", () => {
  it("shows the idea given at the start, and that it is queued", () => {
    const idea = "A web app where staff submit expenses with a receipt photo and managers approve them.";
    const html = renderToString(<DescribeProduct initial={{ description: idea, planned_unit: "PLAN-0123456789" }} />);
    assert.ok(html.includes(idea), "the idea is there to send");
    assert.match(html, /Your idea from when the project was started is queued as PLAN-0123456789\. The line plans it on its next pass\./);
  });

  it("says what gives the project an agent while it has none, the key first (KT-658)", () => {
    const html = renderToString(<DescribeProduct initial={{ description: "An expense tracker for staff and their managers, with receipts.", planned_unit: "PLAN-0123456789", agent_step: "save an agent's model key under Connections, Agent credentials, then choose the agent in Settings" }} />);
    assert.match(html, /queued as PLAN-0123456789\. No agent is chosen yet, so it waits: save an agent's model key under Connections, Agent credentials, then choose the agent in Settings\./);
  });

  it("asks for a description when none was given", () => {
    const html = renderToString(<DescribeProduct initial={{ description: null }} />);
    assert.match(html, /Describe what to build/);
    assert.doesNotMatch(html, /queued as/);
  });

  it("never asks a project that has code to describe a product, but still shows a plan from Ask for review (KT-678)", () => {
    assert.equal(renderToString(<DescribeProduct initial={{ description: null, offer: false }} plan={{ kind: "none" }} />), "", "an existing GitHub project takes work through Ask, Add work and its Backlog");
    const plan = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [{ title: "Card services", stories: 2 }] } as const;
    assert.match(renderToString(<DescribeProduct initial={{ description: null, offer: false }} plan={plan} noWork={false} canApprove />), /Approve/);
  });

  it("says it builds software, not answers to research questions (ADR-109)", () => {
    const html = renderToString(<DescribeProduct initial={{ description: null }} />);
    assert.match(html, /<p class="muted describe__about">Terafactory builds software: it plans your description into stories for you to approve[\s\S]*It does not research or answer questions, such as who to sell to; it reads them back as software that would help, for you to edit\.<\/p>/);
    assert.match(html, /for you to review and approve/);
  });

  it("says what terafactory does and does not on every step before a plan is reviewed, and not on the plan to review", () => {
    const about = /Terafactory builds software: it plans your description/;
    assert.match(renderToString(<DescribeProduct initial={{ description: "An app.", planned_unit: "PLAN-1" }} plan={{ kind: "none" }} noWork />), about, "queued");
    assert.match(renderToString(<DescribeProduct initial={{ description: "An app." }} plan={{ kind: "none" }} noWork planActive />), about, "planning");
    assert.match(renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "triaged", unit: "PLAN-1", reading: "research", reason: "A question.", description: "Who to sell to." }} noWork={false} />), about, "read as a question");
    assert.match(renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "discarded", unit: "PLAN-1", stories: 2 }} noWork={false} />), about, "discarded");
    assert.doesNotMatch(renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [] }} noWork={false} canApprove />), about, "the plan to review is about the plan");
  });

  it("reads a question back with the software that would serve it, to edit or plan as written (ADR-109)", () => {
    const plan = { kind: "triaged", unit: "PLAN-1", reading: "research", reason: "This asks who to sell to: a question, not software to build.", description: "Find who we can sell to.", suggested_description: "A sales desk that keeps our products, prices and each lead's next step." } as const;
    const html = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} />);
    assert.match(html, /This reads as a question, not software to build/);
    assert.match(html, /This reads as a question, not software to build[\s\S]*What you asked<\/figcaption><blockquote>Find who we can sell to\.<\/blockquote>[\s\S]*How the agent read it:<\/strong> This asks who to sell to: a question, not software to build\.[\s\S]*What Terafactory recommends building, for you to edit/, "the ask, its reading, then the recommendation (KT-716)");
    assert.ok(html.includes("A sales desk that keeps our products, prices and each lead&#39;s next step.") || html.includes("A sales desk that keeps our products, prices and each lead's next step."));
    assert.match(html, />Plan my words as they are</);
    const unclear = renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "triaged", unit: "PLAN-2", reading: "unclear", reason: "Too little to plan from.", description: "An app.", questions: ["Who uses it?", "What must it do first?"] }} noWork={false} />);
    assert.match(unclear, /The plan needs a few answers first[\s\S]*<li>Who uses it\?<\/li><li>What must it do first\?<\/li>/);
    assert.match(unclear, /<button type="submit" class="action__button action__button--primary" disabled[^>]*>Plan it<\/button>[\s\S]*Add your answers to the description above, then Plan it\./, "the same words would be read the same way (KT-732)");
    assert.doesNotMatch(html, /Add your answers|Write the software to build/, "a recommendation is planned as it is");
  });

  it("holds a plan's stories for the Product Owner to approve, by epic (ADR-109)", () => {
    const plan = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 7, epics: [{ title: "Foundation", stories: 1 }, { title: "Leads", stories: 6 }] } as const;
    const po = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} canApprove />);
    assert.match(po, /7 stories in 2 epics wait in the backlog[\s\S]*Nothing is built until you approve: WEB-1 starts first/);
    assert.match(po, /<li><span>Leads<\/span><span class="muted">6 stories<\/span><\/li>/);
    assert.match(po, />Approve the plan</);
    const other = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} />);
    assert.doesNotMatch(other, /Approve the plan/);
    assert.match(other, /The Product Owner approves the plan\./);
    assert.match(renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "approved", unit: "PLAN-1", skeleton: "WEB-1" }} noWork={false} />), /Plan approved/, "approved, its first story still to finish");
  });

  it("lists each epic's stories by title before the plan is approved, the first marked as the one that starts", () => {
    const plan = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 3, epics: [{ title: "Foundation", stories: 1 }, { title: "Leads", stories: 2 }],
      items: [{ key: "WEB-1", title: "Walking skeleton: the app runs and lists leads", epic: "Foundation" }, { key: "WEB-2", title: "Add a lead", epic: "Leads" }, { key: "WEB-3", title: "Mark a follow-up date", epic: "Leads" }] } as const;
    const html = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} canApprove />);
    assert.match(html, /<h3>Foundation<span class="muted"> · 1 story<\/span><\/h3>[\s\S]*WEB-1<\/span><span>Walking skeleton: the app runs and lists leads<\/span><span class="chip">starts first<\/span>/);
    assert.match(html, /<h3>Leads<span class="muted"> · 2 stories<\/span><\/h3>[\s\S]*Add a lead[\s\S]*Mark a follow-up date/);
  });

  it("quotes what was asked and how the agent read it above the plan's stories, and only the stories on a plan with neither (KT-713)", () => {
    const plan = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [], description: "A desk where staff freeze a lost card.", reading: "Staff asked for a card desk: the plan builds it, sign-in first." } as const;
    const html = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} canApprove />);
    assert.match(html, /Your plan is ready to review[\s\S]*What you asked<\/figcaption><blockquote>A desk where staff freeze a lost card\.<\/blockquote>[\s\S]*How the agent read it:<\/strong> Staff asked for a card desk: the plan builds it, sign-in first\.[\s\S]*2 stories wait in the backlog/);
    const before = renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [] }} noWork={false} canApprove />);
    assert.doesNotMatch(before, /What you asked|How the agent read it/);
  });

  it("offers to discard a plan waiting for review to who may approve it, and reads a discarded plan's words back to plan again (KT-714)", () => {
    const plan = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 10, epics: [] } as const;
    assert.match(renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} canApprove />), />Discard this plan</);
    assert.doesNotMatch(renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} />), /Discard this plan/);
    const html = renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "discarded", unit: "PLAN-1", stories: 10, description: "Find the customers we can sell to and how to reach them." }} noWork={false} />);
    assert.match(html, /Plan discarded[\s\S]*Its 10 stories left the backlog\. Change the words if you want and plan them again: the agent reads them afresh, first whether they ask for software at all\./);
    assert.match(html, /<textarea id="discarded-text"[^>]*>Find the customers we can sell to and how to reach them\.<\/textarea>/);
    assert.match(html, />Plan it</);
  });

  it("shows a plan being written in place of the last answer, after a reload too, and never offers to plan again meanwhile (KT-719)", () => {
    const writing = renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "planning", unit: "PLAN-2", description: "A prospect tracker for the sales team.", since: "2026-10-29T16:02:00Z" }} noWork={false} />);
    assert.match(writing, /Planning your product[\s\S]*Started at [\s\S]*What it is planning<\/figcaption><blockquote>A prospect tracker for the sales team\.<\/blockquote>/);
    assert.doesNotMatch(writing, /Plan it|This reads as a question/);
    const waiting = renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "planning", unit: "PLAN-2", description: "A prospect tracker for the sales team." }} noWork={false} />);
    assert.match(waiting, /Your product is queued to plan[\s\S]*A prospect tracker for the sales team\./, "not yet taken: queued");
  });

  it("shows a discarded plan to edit and plan again, though a stopped planning unit is still on the board (KT-720)", () => {
    const html = renderToString(<DescribeProduct initial={{ description: "Find who to sell to." }} plan={{ kind: "discarded", unit: "PLAN-2", stories: 8, description: "A prospect tracker." }} noWork={false} planActive />);
    assert.match(html, /Plan discarded/);
    assert.doesNotMatch(html, /Planning your product/);
  });

  it("reads the approved plan's Follow link light on dark, as every primary button (KT-721)", () => {
    const css = readFileSync(join(import.meta.dirname, "../../floor-client/src/styles.css"), "utf8");
    assert.match(css, /\.describe a\.action__button--primary \{ color: var\(--page\); \}/);
    assert.doesNotMatch(css, /\.describe a\.action__button \{[^}]*color: var\(--text\)/, "the page's text colour is never forced on a primary link");
  });

  it("says the plan is being written while its planning unit is on the line, never the description box", () => {
    const html = renderToString(<DescribeProduct initial={{ description: "An app." }} plan={{ kind: "none" }} noWork planActive />);
    assert.match(html, /Planning your product/);
    assert.match(html, /The agent first reads whether your description asks for software\. A question to research, such as who to sell to, comes back with the software that would serve it, for you to edit\./, "the reading comes first (KT-713)");
    assert.match(html, /describe__step--now" aria-current="step"><span class="describe__step-mark" aria-hidden="true"><span class="describe__pulse"><\/span><\/span><span>Reading your description/, "the line holds it, so a worker has taken it (KT-743)");
    assert.doesNotMatch(html, /Describe what to build/);
  });

  it("fills the box with the agent's draft of an unclear description, each question shown with what it assumed, planned as confirmed (KT-733)", () => {
    const plan = { kind: "triaged", unit: "PLAN-3", reading: "unclear", reason: "No product named.", description: "Build a product for a bank's credit card launch.", questions: ["Who uses it?"], suggested_description: "A web app where people apply for the bank's new credit card and staff review and approve each application.", assumptions: [{ question: "Who uses it?", answer: "People applying for the card, and bank staff reviewing applications." }] } as const;
    for (const noWork of [true, false]) {
      const html = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={noWork} />);
      assert.match(html, /<li>Who uses it\?<br\/><span class="muted">Assumed: <\/span>People applying for the card, and bank staff reviewing applications\.<\/li>/, noWork ? "a new product" : "a project with code, whose Ask plan was read as unclear");
      assert.match(html, /Terafactory&#39;s draft, with those answers assumed: correct anything wrong, then plan it|Terafactory's draft, with those answers assumed: correct anything wrong, then plan it/);
      assert.match(html, />A web app where people apply for the bank&#39;s new credit card and staff review and approve each application\.<\/textarea>|>A web app where people apply for the bank's new credit card and staff review and approve each application\.<\/textarea>/);
      assert.match(html, /<button type="submit" class="action__button action__button--primary">Plan it<\/button>/, "the draft is ready to plan");
      assert.doesNotMatch(html, /Add your answers/);
      assert.match(html, />Plan my words as they are</);
    }
  });

  it("reads an unclear reading's draft and assumptions, redacted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-triage-"));
    try {
      writeFileSync(join(dir, "t.yaml"), "schema_version: 1\nkind: unclear\nreason: Too little to plan from.\nquestions: [Who uses it?]\nsuggested_description: A web app where applicants apply for the card and staff approve them.\nassumptions:\n  - { question: Who uses it?, answer: Applicants and bank staff. }\n");
      const read = await readTriage(join(dir, "t.yaml"), ROOT);
      assert.equal(read.kind, "triage");
      assert.deepEqual(read.kind === "triage" ? [read.triage.suggested_description, read.triage.assumptions] : null, ["A web app where applicants apply for the card and staff approve them.", [{ question: "Who uses it?", answer: "Applicants and bank staff." }]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows the stack the plan builds on and where it came from, offers another where the person or agent chose it, and marks a story that changes an earlier one (KT-734, KT-735)", () => {
    const base = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [], description: "A card application desk for applicants and reviewers.", items: [{ key: "WEB-1", title: "Apply", epic: null }, { key: "WEB-4", title: "Card terms", epic: null }] } as const;
    const assumed = renderToString(<DescribeProduct initial={{ description: null }} plan={{ ...base, stack: { name: "Python, FastAPI and SQLite", source: "assumed" }, revisions: [{ key: "WEB-4", revises: "WEB-1", why: "applications open only once terms are entered" }] }} noWork={false} canApprove />);
    assert.match(assumed, /<strong>Builds on:<\/strong> Python, FastAPI and SQLite <span class="muted">· assumed by the agent: your description names none<\/span>[\s\S]*Plan it on another stack/);
    assert.match(assumed, /1 story changes what an earlier story does, marked below: read it before approving/);
    assert.match(assumed, /Card terms<span class="describe__revises">Changes WEB-1: applications open only once terms are entered<\/span>/);
    const declared = renderToString(<DescribeProduct initial={{ description: null }} plan={{ ...base, stack: { name: "Go and PostgreSQL", source: "declared" } }} noWork={false} canApprove />);
    assert.match(declared, /Go and PostgreSQL <span class="muted">· declared by your Engineering Lead in Settings/);
    assert.doesNotMatch(declared, /Plan it on another stack|changes what an earlier story does/, "a declared stack is changed in Settings; no story revises another");
    const code = renderToString(<DescribeProduct initial={{ description: null }} plan={{ ...base, stack: { name: "Java and Spring", source: "code" } }} noWork={false} canApprove />);
    assert.match(code, /Java and Spring <span class="muted">· what the project&#39;s code already uses|Java and Spring <span class="muted">· what the project's code already uses/);
    assert.doesNotMatch(code, /Plan it on another stack/, "a project with code keeps its own stack");
    assert.doesNotMatch(renderToString(<DescribeProduct initial={{ description: null }} plan={{ ...base, stack: { name: "Python", source: "assumed" } }} noWork={false} />), /Plan it on another stack/, "only who may approve the plan replans it");
  });

  it("shows a plan's steps as they are done, what the agent is doing now in plain words, a correction, and the time against the usual (KT-743)", () => {
    const since = new Date(Date.now() - 3 * 60_000).toISOString();
    const html = renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "planning", unit: "PLAN-1", description: "A card desk.", since, progress: { step: "writing", corrections: 1, doing: "writing the stories and their acceptance criteria", usual_ms: 240_000 } }} noWork={false} />);
    assert.match(html, /describe__step--done"><span class="describe__step-mark" aria-hidden="true">✓<\/span><span>A worker takes the plan[\s\S]*describe__step--done[\s\S]*Reading your description[\s\S]*aria-current="step"[\s\S]*Writing the stories and their acceptance criteria<span class="muted"> · now writing the stories and their acceptance criteria/);
    assert.match(html, /sent the plan back once to be put right/);
    assert.match(html, /Started at [^·]+· 3 min so far · plans here usually take about 4 min\./);
    assert.doesNotMatch(html, /longer than usual/);
    const long = renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "planning", unit: "PLAN-1", since: new Date(Date.now() - 12 * 60_000).toISOString(), progress: { step: "reading", corrections: 0 } }} noWork={false} />);
    assert.match(long, /12 min so far · plans usually take 2 to 6 minutes\. This one is taking longer than usual/);
    assert.doesNotMatch(long, /reads the code/, "a new product has no code to read");
  });

  it("offers who may approve a plan to ask for a change in their words (KT-741)", () => {
    const plan = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [], description: "A card desk for branch staff." } as const;
    assert.match(renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} canApprove />), /<summary>Ask for a change<\/summary>[\s\S]*The change, in your words[\s\S]*Plan it again with this change/);
    assert.doesNotMatch(renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} />), /Ask for a change/);
  });

  it("says Discarding while a plan is discarded, and moves on at the click though the floor still reads the plan as proposed (QA 2026-11-02)", async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/" });
    const g = globalThis as Record<string, unknown>;
    const saved = Object.fromEntries(["window", "document", "fetch", "HTMLElement", "Event"].map((k) => [k, g[k]]));
    const proposed = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [], description: "A card desk for branch staff.", items: [{ key: "WEB-1", title: "Look up a card", epic: null }, { key: "WEB-2", title: "Freeze a card", epic: null }] };
    let answer: (() => void) | null = null;
    Object.assign(g, {
      window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
      fetch: async (url: string) => {
        if (url.endsWith("/api/actions/discard-plan")) await new Promise<void>((r) => { answer = r; });
        const body = url.endsWith("/api/product/plan") ? proposed : url.endsWith("/api/product/idea") ? { description: null } : { ok: true, outcome: "discarded", unit: "PLAN-1", detail: "discarded" };
        return { ok: true, status: 200, json: async () => body };
      },
    });
    try {
      const { render, h } = await import("preact");
      const app = dom.window.document.getElementById("app")!;
      render(h(DescribeProduct, { initial: { description: null }, plan: proposed as never, noWork: false, canApprove: true }), app);
      const button = (text: string) => [...app.querySelectorAll("button")].find((b) => b.textContent === text);
      button("Discard this plan")!.click();
      await new Promise((r) => setTimeout(r, 20));
      button("Discard the plan and its stories")!.click();
      await new Promise((r) => setTimeout(r, 20));
      const labels = [...app.querySelectorAll("button")].map((b) => b.textContent);
      assert.ok(labels.includes("Discarding…"), labels.join(" | "));
      assert.ok(!labels.includes("Approving…"), "only the action under way says so");
      answer!();
      const deadline = Date.now() + 5000;
      while (!/Plan discarded/.test(app.textContent ?? "") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.match(app.textContent ?? "", /Plan discarded/, "the click's own answer moves the page on");
      await new Promise((r) => setTimeout(r, 50));
      assert.doesNotMatch(app.textContent ?? "", /Your plan is ready to review/, "a read that still says proposed does not bring it back");
      render(null, app);
    } finally {
      dom.window.close();
      Object.assign(g, saved);
    }
  });

  it("refuses an unclear reading without its questions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-triage-"));
    try {
      writeFileSync(join(dir, "t.yaml"), "schema_version: 1\nkind: unclear\nreason: Too little to plan from.\n");
      assert.equal((await readTriage(join(dir, "t.yaml"), ROOT)).kind, "invalid");
      writeFileSync(join(dir, "t.yaml"), "schema_version: 1\nkind: research\nreason: A question.\nquestions: []\n");
      assert.equal((await readTriage(join(dir, "t.yaml"), ROOT)).kind, "invalid", "questions, when given, are at least one");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // QA 2026-10-28: the plan's record lagged the click on the platform, so the panel kept Approve live and a second click failed.
  // Approving with the first story only, or with every story, moves on at the click to the plan's progress.
  const approving = async (button: string, check: (text: string, buttons: string[], posts: string[]) => void): Promise<void> => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/" });
    const g = globalThis as Record<string, unknown>;
    const saved = Object.fromEntries(["window", "document", "fetch", "HTMLElement", "Event"].map((k) => [k, g[k]]));
    const proposed = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 3, epics: [], items: [{ key: "WEB-1", title: "Add a lead", epic: null }, { key: "WEB-2", title: "Edit a lead", epic: null, after: ["WEB-1"] }, { key: "WEB-3", title: "List leads", epic: null, after: ["WEB-1"] }] };
    const posts: string[] = [];
    Object.assign(g, {
      window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "POST") posts.push(String(JSON.parse(init.body ?? "{}").key));
        const body = url.endsWith("/api/product/plan") ? proposed : url.endsWith("/api/product/idea") ? { description: null } : { outcome: "taken", units: [] };
        return { ok: true, status: 200, json: async () => body };
      },
    });
    try {
      const { render, h } = await import("preact");
      const app = dom.window.document.getElementById("app")!;
      render(h(DescribeProduct, { initial: { description: null }, plan: proposed as never, noWork: false, canApprove: true }), app);
      [...app.querySelectorAll("button")].find((b) => b.textContent === button)!.click();
      const deadline = Date.now() + 5000;
      while (!/Your plan is being built/.test(app.textContent ?? "") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      check(app.textContent ?? "", [...app.querySelectorAll("button")].map((b) => b.textContent ?? ""), posts);
      render(null, app);
    } finally {
      dom.window.close();
      Object.assign(g, saved);
    }
  };

  it("moves on to the plan's progress at the first click, though the plan's record still says proposed, with the rest to send", async () => {
    await approving("Approve the first story only", (text, buttons, posts) => {
      assert.match(text, /Your plan is being built0 of 3 stories certified[\s\S]*WEB-1Add a leadStarts on the next pass[\s\S]*WEB-2Edit a leadNot sent/);
      assert.deepEqual(buttons, ["Build the other 2 stories"], "nothing left to approve twice; the rest can be sent");
      assert.deepEqual(posts, ["WEB-1"]);
    });
  });

  it("sends every story at Approve and build all, each waiting for the stories it depends on (KT-739)", async () => {
    await approving("Approve and build all", (text, buttons, posts) => {
      assert.deepEqual(posts, ["WEB-1", "WEB-2", "WEB-3"], "the first first, then the rest in the plan's order");
      assert.match(text, /WEB-1Add a leadStarts on the next pass[\s\S]*WEB-2Edit a leadWaits for WEB-1[\s\S]*WEB-3List leadsWaits for WEB-1/);
      assert.deepEqual(buttons, [], "nothing is left to send");
    });
  });

  it("follows the plan story by story until every story is done, each linked once on the line (KT-740)", () => {
    const plan = { kind: "approved", unit: "PLAN-1", skeleton: "WEB-1", items: [{ key: "WEB-1", title: "Add a lead", epic: null, sent: true }, { key: "WEB-2", title: "Edit a lead", epic: null, after: ["WEB-1"], sent: true }, { key: "WEB-3", title: "List leads", epic: null, after: ["WEB-2"], sent: true }, { key: "WEB-4", title: "Export", epic: null }] } as const;
    const html = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} canApprove units={{ "WEB-1": { station: "Certified", state: "certified" }, "WEB-2": { station: "Building", state: "building" } }} />);
    assert.match(html, /1 of 4 stories certified · now: WEB-2 in Building/);
    assert.match(html, /<a href="\/units\/WEB-1"[^>]*>WEB-1<\/a><span>Add a lead<\/span><span class="chip chip--done">Certified<\/span>/);
    assert.match(html, /WEB-3<\/span><span>List leads<\/span><span class="chip chip--wait">Waits for WEB-2<\/span>/);
    assert.match(html, /WEB-4<\/span><span>Export<\/span><span class="chip chip--idle">Not sent<\/span>[\s\S]*>Build the other 1 story</);
    const held = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} units={{ "WEB-1": { station: "Testing", state: "halted" } }} />);
    assert.match(held, /0 of 4 stories certified · 1 story needs a person[\s\S]*chip--held">Needs a person/);
    assert.doesNotMatch(held, /Build the other/, "only who may approve sends the rest");
    const all = Object.fromEntries(plan.items.map((i) => [i.key, { station: "Certified", state: "certified" }]));
    assert.equal(renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} units={all} />), "", "a plan whose every story is done leaves the board to the board");
  });

  it("lists every assumption by story, and opens each story to what it does, what it waits for and its criteria in words (KT-737, KT-738)", () => {
    const plan = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [], items: [
      { key: "WEB-1", title: "Apply", epic: null, about: "A customer applies.", criteria: [{ ac_id: "A1", given: "a fresh install", when: "the form is sent", then: "a reference shows", check: "holdout.acceptance" }], assumptions: ["the stack is Python with SQLite."] },
      { key: "WEB-2", title: "Review", epic: null, after: ["WEB-1"], about: "A reviewer decides.", criteria: [], assumptions: ["the reason is shown to reviewers only.", "a decision is final."] },
    ] } as const;
    const html = renderToString(<DescribeProduct initial={{ description: null }} plan={plan} noWork={false} canApprove />);
    assert.match(html, /Assumptions to check · 3<\/h3>[\s\S]*WEB-1<\/span><span>the stack is Python with SQLite\.[\s\S]*WEB-2<\/span><span>the reason is shown to reviewers only\./);
    assert.match(html, /<details class="describe__story"><summary class="describe__line"><span class="mono muted">WEB-1<\/span><span>Apply<\/span><span class="chip">starts first<\/span><\/summary><div class="describe__story-body"><p>A customer applies\.<\/p>[\s\S]*Acceptance criteria<\/h4><ol class="describe__criteria"><li>Given a fresh install, when the form is sent, then a reference shows\.<span class="muted"> Proved by a hidden acceptance test\.<\/span>/);
    assert.match(html, /WEB-2<\/span><span>Review<\/span><span class="muted describe__after">after WEB-1<\/span>[\s\S]*Starts after WEB-1\./);
    assert.match(html, />Approve and build all<\/button><button type="button" class="action__button">Approve the first story only</);
  });

  it("reads the board, not the plan's record, to know the plan is approved, and says where its first story is", () => {
    const proposed = { kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 3, epics: [] } as const;
    const building = renderToString(<DescribeProduct initial={{ description: null }} plan={proposed} noWork={false} canApprove units={{ "WEB-1": { station: "Building", state: "building" } }} />);
    assert.match(building, /Plan approved[\s\S]*WEB-1, the first story, is in Building now/);
    assert.doesNotMatch(building, /Approve the plan/);
    assert.match(renderToString(<DescribeProduct initial={{ description: null }} plan={proposed} noWork={false} units={{ "WEB-1": { station: "Testing", state: "halted" } }} />), /is waiting for you: open it to see what it needs/);
    assert.equal(renderToString(<DescribeProduct initial={{ description: null }} plan={{ kind: "approved", unit: "PLAN-1", skeleton: "WEB-1" }} noWork={false} units={{ "WEB-1": { station: "Certified", state: "superseded" } }} />), "", "gone once the first story is merged");
  });
});

describe("where describing a product is offered (KT-678)", () => {
  it("offers it on a repository with no code, and not on one with code, such as a large existing system", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-offer-"));
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    writeFileSync(join(root, "README.md"), "x\n");
    spawnSync("git", ["add", "."], { cwd: root });
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "pat", roles: ["product_owner"] }] } }, {});
    try {
      await floor.signIn("pat");
      assert.deepEqual(JSON.parse((await floor.call("/api/product/idea")).body), { description: null, offer: true }, "a readme only: no code yet");
      writeFileSync(join(root, "CBTRN02C.cbl"), "       IDENTIFICATION DIVISION.\n");
      spawnSync("git", ["add", "."], { cwd: root });
      assert.deepEqual(JSON.parse((await floor.call("/api/product/idea")).body), { description: null, offer: false });
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
