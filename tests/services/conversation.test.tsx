// ADR-111: Ask, a person's conversation with the project's agent. A message
// waits for the agent's answer, one at a time; the answer's requirements
// block is what Plan this plans, as its author's own plan, named for the
// conversation; a requirements document is uploaded (text only) or one of
// the repository's; the conversation is its author's alone; asking needs
// enter_work. The prompt is the conversation skill with the floor, the
// document and the turns. Real git and the floor's own server.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { renderToString } from "preact-render-to-string";

import { answerInConversation, askInConversation, attachDocument, conversationOf, conversationPrompt, floorSummary, repositoryDocuments, requirementsOf } from "../../cli/src/services/conversation.ts";
import { ControlError } from "../../cli/src/services/control.ts";
import { planDescription } from "../../cli/src/services/product-plan.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import { AskPanel } from "../../floor-client/src/components/Ask.tsx";
import { renderDocx } from "../helpers/docx.ts";
import { startFloor } from "../floor/helpers.ts";

const ANSWER = "Thanks: who receives the email, and is it every Monday?\n\n```requirements\nA weekly email to each salesperson listing their new leads, sent on Mondays.\n```";
const STATE = { runs: { r1: { title: "Walking skeleton" } }, units: { "WEB-1": { run_id: "r1", state: "halted", station: "Testing", halt: { halt_code: "not_certified", gate: null, loop_count: 0, recovery_actions: ["correct_input"], first_change: true } } } } as unknown as FactoryState;

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "tera-ask-"));
  writeFileSync(join(root, "README.md"), "# Leads\n");
  writeFileSync(join(root, "app.py"), "print('x')\n");
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: root });
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "c0"], { cwd: root });
  return root;
}

describe("Ask, a conversation with the project's agent (ADR-111)", () => {
  it("keeps one message waiting for its answer at a time, reads the requirements the agent wrote, and is its author's alone", () => {
    const root = repo();
    try {
      const c = askInConversation(root, "priya", null, "Add a weekly email of new leads");
      assert.deepEqual(c.turns.map((t) => [t.role, t.pending === true]), [["person", false], ["agent", true]]);
      assert.throws(() => askInConversation(root, "priya", c.id, "and also"), (e: unknown) => e instanceof ControlError && /still answering/.test(e.message));
      answerInConversation(root, "priya", c.id, { text: ANSWER, cost_usd: 0.04 });
      const answered = conversationOf(root, c.id, "priya");
      assert.equal(requirementsOf(answered), "A weekly email to each salesperson listing their new leads, sent on Mondays.");
      assert.equal(answered.turns.at(-1)!.cost_usd, 0.04);
      assert.throws(() => conversationOf(root, c.id, "sam"), /no conversation/, "another person's conversation is not found");
      assert.throws(() => askInConversation(root, "priya", null, "   "), /a message is required/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("takes a requirements document uploaded as text, or one of the repository's, into the prompt with the floor", () => {
    const root = repo();
    try {
      const c = askInConversation(root, "priya", null, "Plan from my document");
      assert.throws(() => attachDocument(root, "priya", c.id, { kind: "upload", name: "prd.pages", text: "x" }), /attach a Word document \(\.docx\), a PDF, Markdown or plain text/);
      assert.deepEqual(repositoryDocuments(root), ["README.md"]);
      assert.throws(() => attachDocument(root, "priya", c.id, { kind: "repository", path: "../secrets.md" }), /not a document of this repository/);
      attachDocument(root, "priya", c.id, { kind: "upload", name: "prd.md", text: "# Leads PRD\nSalespeople get a weekly email." });
      const prompt = conversationPrompt(root, conversationOf(root, c.id, "priya"), { product: "Leads", floor: floorSummary(STATE) });
      assert.match(prompt, /<!-- standard work: skill conversation sha256:[0-9a-f]{64} -->/);
      assert.match(prompt, /You are talking with priya about Leads/);
      assert.match(prompt, /you change nothing/);
      assert.match(prompt, /WEB-1 "Walking skeleton": not_certified \(the project's first change, to be merged by a person\)/);
      assert.match(prompt, /The requirements document the person attached, prd\.md:\n\n# Leads PRD/);
      assert.match(prompt, /priya: Plan from my document/);
      attachDocument(root, "priya", c.id, { kind: "repository", path: "README.md" });
      assert.match(conversationPrompt(root, conversationOf(root, c.id, "priya"), { product: "Leads", floor: "" }), /attached the repository's README\.md as their requirements: read it first/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("plans on a project that has code with no walking skeleton, naming where it was asked for", () => {
    const asked = planDescription("Leads", "A weekly email to each salesperson listing their new leads.", undefined, true, { existing: true, requested: "in a conversation on the floor by priya (1a2b3c4d)" });
    assert.match(asked, /This project already has code: read it first[\s\S]*There is no walking skeleton/);
    const read = planDescription("Leads", "Something for the sales team.", undefined, false, { existing: true });
    assert.match(read, /`kind: unclear`[^\n]*`suggested_description`: the product as you would plan it, building on what the project's code does now, each question answered[^\n]*`assumptions`/, "a project with code is drafted on its code (KT-733)");
    assert.match(read, /This project already has code: read it first[\s\S]*There is no walking skeleton/);
    assert.doesNotMatch(planDescription("Leads", "Something for the sales team.", undefined, false), /building on what the project's code does now/, "a new product is drafted from nothing");
    assert.doesNotMatch(asked, /The first child is the walking skeleton/);
    assert.doesNotMatch(asked, /"Foundation"/);
    assert.match(asked, /Asked for in a conversation on the floor by priya \(1a2b3c4d\)\./);
  });

  it("answers through the floor beside the request, plans from the summary, and is entering work", async () => {
    const root = repo();
    const planned: [string, string, boolean | undefined, string | undefined][] = [];
    const prompts: string[] = [];
    const controls = {
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "WEB", backlogStates: [] },
      askAgent: async (_key: string, prompt: string) => (prompts.push(prompt), { ok: true as const, answer: ANSWER, cost_usd: 0.03 }),
      describeProduct: async (who: { id: string }, text: string, confirmed?: boolean, requested?: string) => (planned.push([who.id, text, confirmed, requested]), { unit: "PLAN-1", queued: true }),
    };
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "po", roles: ["product_owner"] }, { id: "aud", roles: ["auditor"] }] } }, { controls: controls as never });
    const post = (path: string, body: unknown) => floor.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      await floor.signIn("aud");
      assert.equal((await post("/api/actions/ask", { text: "hello" })).status, 403);
      await floor.signIn("po");
      const asked = await post("/api/actions/ask", { text: "Add a weekly email of new leads" });
      assert.equal(asked.status, 202, asked.body);
      const id = JSON.parse(asked.body).conversation.id as string;
      for (let i = 0; i < 50 && JSON.parse((await floor.call(`/api/conversations/${id}`)).body).turns.at(-1).pending; i++) await new Promise((r) => setTimeout(r, 20));
      const read = JSON.parse((await floor.call(`/api/conversations/${id}`)).body);
      assert.equal(read.requirements, "A weekly email to each salesperson listing their new leads, sent on Mondays.");
      assert.match(prompts[0]!, /po: Add a weekly email of new leads/);
      const plan = await post("/api/actions/ask-plan", { conversation: id });
      assert.equal(plan.status, 202, plan.body);
      assert.deepEqual(planned, [["po", "A weekly email to each salesperson listing their new leads, sent on Mondays.", true, `in a conversation on the floor by po (${id.slice(0, 8)})`]]);
      assert.equal(JSON.parse((await floor.call(`/api/conversations/${id}`)).body).planned_unit, "PLAN-1");
      assert.deepEqual(JSON.parse((await floor.call("/api/conversations")).body).conversations.map((x: { id: string }) => x.id), [id]);
      // A document given with a first message is in the prompt that answers it; a refused one starts nothing.
      const before = prompts.length;
      const withDoc = await post("/api/actions/ask", { text: "Plan what this PRD describes", document: { name: "prd.md", text: "# Leads PRD\nA weekly digest." } });
      assert.equal(withDoc.status, 202, withDoc.body);
      for (let i = 0; i < 50 && prompts.length === before; i++) await new Promise((r) => setTimeout(r, 20));
      assert.match(prompts[before]!, /The requirements document the person attached, prd\.md:\n\n# Leads PRD/);
      assert.equal((await post("/api/actions/ask", { text: "Plan this", document: { name: "prd.docx", text: "x" } })).status, 400, "a Word file is sent as its file");
      assert.equal((await post("/api/actions/ask", { text: "Plan this", document: { name: "prd.docx", data: Buffer.from("not a zip").toString("base64") } })).status, 400, "and one that is not Word is refused");
      assert.equal(JSON.parse((await floor.call("/api/conversations")).body).conversations.length, 2, "the refused document started no conversation");
      // A Word PRD, the size customers write them, read on the floor and given to the agent as text with the first message.
      const docx = renderDocx({ title: "Clinic PRD", blocks: [{ kind: "heading", level: 1, text: "Booking" }, { kind: "para", runs: [{ text: `Patients book and cancel online. ${Array.from({ length: 4_000 }, (_, i) => createHash("sha256").update(String(i)).digest("hex").slice(0, 12)).join(" ")}` }] }] });
      assert.ok(docx.length > 16_384, "larger than an ordinary action");
      const fromWord = prompts.length;
      const word = await post("/api/actions/ask", { text: "Plan what this PRD describes", document: { name: "Clinic PRD.docx", data: docx.toString("base64") } });
      assert.equal(word.status, 202, word.body);
      assert.deepEqual(JSON.parse(word.body).conversation.document, { kind: "upload", name: "Clinic PRD.docx" });
      for (let i = 0; i < 50 && prompts.length === fromWord; i++) await new Promise((r) => setTimeout(r, 20));
      assert.match(prompts[fromWord]!, /The requirements document the person attached, Clinic PRD\.docx:\n\n(?:Clinic PRD\n)?Booking\nPatients book and cancel online\./);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // QA 2026-10-28: a requirements document could only be attached after the first message, though gathering requirements starts with it.
  it("reads a document given with the first message, and keeps nothing when the document is refused", () => {
    const root = repo();
    try {
      const c = askInConversation(root, "priya", null, "Plan what this PRD describes", new Date(), { kind: "upload", name: "prd.md", text: "# Leads PRD\nSalespeople get a weekly email." });
      assert.deepEqual(c.document, { kind: "upload", name: "prd.md" });
      assert.match(conversationPrompt(root, conversationOf(root, c.id, "priya"), { product: "Leads", floor: "" }), /The requirements document the person attached, prd\.md:\n\n# Leads PRD[\s\S]*priya: Plan what this PRD describes/);
      const kept = readdirSync(join(root, ".terafactory", "runtime", "conversations")).length;
      assert.throws(() => askInConversation(root, "priya", null, "Plan this", new Date(), { kind: "upload", name: "prd.pages", text: "x" }), /attach a Word document/);
      assert.throws(() => askInConversation(root, "priya", null, "Plan this", new Date(), { kind: "repository", path: "../secrets.md" }), /not a document of this repository/);
      assert.equal(readdirSync(join(root, ".terafactory", "runtime", "conversations")).length, kept, "a refused document starts no conversation");
      assert.deepEqual(askInConversation(root, "priya", null, "From the README", new Date(), { kind: "repository", path: "README.md" }).document, { kind: "repository", name: "README.md" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("offers ways to start that fill the box, and a document before the first message, against a server that answers late", async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/" });
    const g = globalThis as Record<string, unknown>;
    const saved = Object.fromEntries(["window", "document", "fetch", "HTMLElement", "Event"].map((k) => [k, g[k]]));
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const conversation = { id: "c1", by: "priya", started_at: "2026-10-28T10:00:00Z", document: { kind: "repository", name: "docs/prd.md" }, turns: [{ role: "person", text: "x", at: "2026-10-28T10:00:00Z" }, { role: "agent", text: "", at: "2026-10-28T10:00:00Z", pending: true }] };
    Object.assign(g, {
      window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        await new Promise((r) => setTimeout(r, 150));
        if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body ?? "{}") as Record<string, unknown> });
        const body = url.endsWith("/api/conversations") ? { conversations: [] } : url.endsWith("/api/documents") ? { documents: ["README.md", "docs/prd.md"] } : { ok: true, outcome: "asked", units: [], conversation };
        return { ok: true, status: init?.method === "POST" ? 202 : 200, json: async () => body };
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
      render(h(AskPanel, { onClose: () => undefined }), app);
      const box = (): HTMLTextAreaElement => app.querySelector("textarea")!;
      assert.doesNotMatch(app.textContent ?? "", /salesperson|once you have started/, "no example from another product, and no waiting to attach");
      [...app.querySelectorAll("button")].find((b) => b.textContent === "Suggest enhancements we could make next, and what each would take")!.click();
      await until(() => box().value === "Suggest enhancements we could make next, and what each would take", "a way to start fills the box at once");
      assert.equal(posts.length, 0, "and sends nothing");
      box().value = "";
      box().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await until(() => app.querySelector("select") !== null, "the repository's documents, offered before the first message");
      const pick = app.querySelector("select")!;
      pick.value = "docs/prd.md";
      pick.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await until(() => /Attached: docs\/prd\.md/.test(app.textContent ?? ""), "the document waits for the first message, said at once");
      assert.equal(box().value, "Read the attached requirements and help me plan what they describe.", "an empty box asks for it");
      [...app.querySelectorAll("button")].find((b) => b.textContent === "Send")!.click();
      await until(() => /Reading your code and the floor/.test(app.textContent ?? ""), "the conversation starts from the click's answer");
      assert.deepEqual(posts.map((p) => [p.url, p.body["document"]]), [["/api/actions/ask", { path: "docs/prd.md" }]], "sent with the first message, in one request");
      render(null, app);
    } finally {
      dom.window.close();
      Object.assign(g, saved);
    }
  });

  it("shows the agent thinking, then what to build with Plan this, and never the block twice", () => {
    const base = { id: "c1", by: "priya", started_at: "2026-10-28T10:00:00Z", turns: [{ role: "person" as const, text: "Add a weekly email", at: "2026-10-28T10:00:00Z" }] };
    const thinking = renderToString(<AskPanel onClose={() => undefined} initial={{ ...base, turns: [...base.turns, { role: "agent", text: "", at: "2026-10-28T10:00:00Z", pending: true }] }} />);
    assert.match(thinking, /Reading your code and the floor…/);
    assert.match(thinking, /<button type="submit"[^>]*disabled[^>]*>Answering…</);
    const answered = renderToString(<AskPanel onClose={() => undefined} initial={{ ...base, turns: [...base.turns, { role: "agent", text: ANSWER, at: "2026-10-28T10:00:00Z", cost_usd: 0.04 }], requirements: "A weekly email to each salesperson listing their new leads, sent on Mondays." }} />);
    assert.match(answered, /who receives the email, and is it every Monday\?/);
    assert.equal((answered.match(/A weekly email to each salesperson/g) ?? []).length, 1, "the block is shown once, under What to build");
    assert.match(answered, /<h3 id="ask-plan-title">What to build<\/h3>[\s\S]*>Plan this</);
    assert.match(answered, /it changes nothing, and nothing is built until you approve a plan/);
  });
});
