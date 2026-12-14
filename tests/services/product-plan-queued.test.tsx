// QA 2026-10-28 (example-co-customer): a product's plan queued with no agent
// was shown as "Planning your product", though nothing had read it, and the
// words it would plan were nowhere on the page. A queued plan now says what
// it waits for and quotes its words; the idea kept from the project's start
// can be changed while nothing has read it; Planning is said only while the
// line holds the plan; the empty Backlog says the plan is queued.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { ideaOf, keepIdea, planKeptIdea, ProductIdeaError, redescribeIdea } from "../../cli/src/services/product-idea.ts";
import { FACTORY_QUEUE_PATH, queuedIds } from "../../cli/src/loop/factory-queue.ts";
import { DescribeProduct } from "../../floor-client/src/components/DescribeProduct.tsx";
import { startFloor } from "../floor/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const RESEARCH = "Please check our website, find the products, and search the customers we can sell to, when, and how to reach them.";
const PRODUCT = "A web app where our sales team keeps each prospect, the product they fit, the next step and its date, and sees what is due today.";

/** A project on the platform, started from an idea whose plan is queued; returns its checkout and the queued unit. */
async function platformProject(data: string): Promise<{ checkout: string; settings: string; unit: string }> {
  const checkout = join(data, "orgs", "o1", "repos", "sales");
  const settings = join(data, "orgs", "o1", "settings", "sales");
  mkdirSync(join(data, "orgs", "o1", "repos"), { recursive: true });
  cpSync(PROJECT, checkout, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
  keepIdea(settings, RESEARCH, "pat@acme.test", new Date("2026-10-28T09:00:00Z"));
  return { checkout, settings, unit: (await planKeptIdea(checkout))! };
}

async function onPlatform<T>(run: (data: string) => Promise<T>): Promise<T> {
  const data = mkdtempSync(join(tmpdir(), "tera-queued-plan-"));
  const before = process.env["TERA_PLATFORM_DATA"];
  process.env["TERA_PLATFORM_DATA"] = data;
  try {
    return await run(data);
  } finally {
    if (before === undefined) delete process.env["TERA_PLATFORM_DATA"];
    else process.env["TERA_PLATFORM_DATA"] = before;
    rmSync(data, { recursive: true, force: true });
  }
}

describe("a product's plan queued and not yet taken", () => {
  it("takes new words in its place while nothing has read it, and is refused once the line has it", async () => {
    await onPlatform(async (data) => {
      const { checkout, unit } = await platformProject(data);
      const next = await redescribeIdea(checkout, `  ${PRODUCT}  `, "lee@acme.test", () => false, new Date("2026-10-28T10:00:00Z"));
      assert.notEqual(next, unit);
      assert.deepEqual([...queuedIds(checkout)], [next], "the earlier plan is withdrawn, the new one queued");
      const queue = readFileSync(join(checkout, FACTORY_QUEUE_PATH), "utf8");
      assert.ok(queue.includes(PRODUCT) && !queue.includes(RESEARCH), "with its words, and none of the earlier ones");
      assert.deepEqual([ideaOf(checkout)?.description, ideaOf(checkout)?.planned_unit, ideaOf(checkout)?.by], [PRODUCT, next, "lee@acme.test"]);
      await assert.rejects(redescribeIdea(checkout, RESEARCH, "lee", (k) => k === next), (e: unknown) => e instanceof ProductIdeaError && /being planned already/.test(e.message));
      await assert.rejects(redescribeIdea(checkout, "An app", "lee", () => false), (e: unknown) => e instanceof ProductIdeaError && /40 characters at least/.test(e.message));
      assert.deepEqual([...queuedIds(checkout)], [next], "a refused change leaves the queue as it was");
    });
    const off = mkdtempSync(join(tmpdir(), "tera-no-idea-"));
    try {
      await assert.rejects(redescribeIdea(off, PRODUCT, "lee", () => false), (e: unknown) => e instanceof ProductIdeaError && /no idea kept/.test(e.message));
    } finally {
      rmSync(off, { recursive: true, force: true });
    }
  });

  it("is changed on the floor by whoever enters work, says it waits for an agent, and the empty Backlog says it is queued", async () => {
    await onPlatform(async (data) => {
      const { checkout, settings, unit } = await platformProject(data);
      const kanban = { kind: "kanban" as const, kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "SALES", backlogStates: ["Backlog"] };
      const floor = await startFloor(checkout, { provider: "local", membership: { source: "static", static: [{ id: "pat", roles: ["product_owner"] }, { id: "exe", roles: ["executive"] }] } }, { controls: { tracker: kanban } as never });
      try {
        await floor.signIn("pat");
        const idea = JSON.parse((await floor.call("/api/product/idea")).body) as { planned_unit?: string; agent_step?: string };
        assert.equal(idea.planned_unit, unit);
        assert.ok(idea.agent_step, "no agent is chosen, and it says what gives the project one");
        const post = () => floor.call("/api/actions/product-idea", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ description: PRODUCT }) });
        await floor.signIn("exe");
        assert.equal((await post()).status, 403);
        assert.deepEqual([...queuedIds(checkout)], [unit], "refused before anything changed");
        await floor.signIn("pat");
        const ok = await post();
        assert.equal(ok.status, 202, ok.body);
        const next = (JSON.parse(ok.body) as { unit: string }).unit;
        assert.deepEqual([...queuedIds(checkout)], [next]);
      } finally {
        await floor.close();
      }
      // Kept on the platform, with no ticket planned yet: a floor started on it reads its Backlog afresh.
      writeFileSync(join(settings, "current.json"), "{}");
      writeFileSync(join(checkout, "kanban.md"), "## Backlog\n\n## Ready\n");
      rmSync(join(checkout, ".terafactory", "runtime", "backlog.json"), { force: true });
      const next = [...queuedIds(checkout)][0]!;
      const hosted = await startFloor(checkout, { provider: "local", membership: { source: "static", static: [{ id: "pat", roles: ["product_owner"] }] } }, { controls: { tracker: kanban } as never });
      try {
        await hosted.signIn("pat");
        const backlog = JSON.parse((await hosted.call("/api/tracker/backlog")).body) as { kind: string; detail: string };
        assert.deepEqual(backlog, { kind: "not_set_up", detail: `Your product's plan is queued as ${next}: its stories show here once it is planned, for you to review and approve.` });
      } finally {
        await hosted.close();
      }
    });
  });

  it("says Planning only while the line holds the plan, and quotes the words either way", () => {
    const idea = { description: RESEARCH, offer: true, planned_unit: "PLAN-1", agent_step: "save an agent's model key under Connections, then choose the agent in Settings" };
    const waiting = renderToString(<DescribeProduct initial={idea} plan={{ kind: "none" }} planActive={false} />);
    assert.match(waiting, /Your product&#39;s plan waits for an agent|Your product's plan waits for an agent/);
    assert.match(waiting, /Nothing has read it yet: planning starts once the project has an agent to plan it\. To give it one, save an agent/);
    assert.match(waiting, /What it will plan[\s\S]*Please check our website/);
    assert.match(waiting, />Change the description</);
    assert.doesNotMatch(waiting, /Planning your product|The agent is reading/, "nothing is reading it");
    const queued = renderToString(<DescribeProduct initial={{ ...idea, agent_step: undefined } as never} plan={{ kind: "none" }} planActive={false} />);
    assert.match(queued, /Your product is queued to plan[\s\S]*Planning starts when a worker takes PLAN-1/);
    const running = renderToString(<DescribeProduct initial={idea} plan={{ kind: "none" }} planActive />);
    assert.match(running, /Planning your product[\s\S]*What it is planning[\s\S]*Please check our website/);
    assert.doesNotMatch(running, />Change the description</, "too late to change once it is being read");
  });

  // The page's own answer moves it on: the platform's records lag the click.
  it("is changed by a click, against a server that answers late", async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/" });
    const g = globalThis as Record<string, unknown>;
    const saved = Object.fromEntries(["window", "document", "fetch", "HTMLElement", "Event"].map((k) => [k, g[k]]));
    const posts: string[] = [];
    Object.assign(g, {
      window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        await new Promise((r) => setTimeout(r, 150));
        if (init?.method === "POST") posts.push(`${url} ${init.body}`);
        const body = url.endsWith("/api/product/plan") ? { kind: "none" }
          : url.endsWith("/api/product/idea") ? { description: RESEARCH, offer: true, planned_unit: "PLAN-1", agent_step: "save an agent's model key under Connections" }
          : { ok: true, outcome: "queued", unit: "PLAN-2", detail: "queued as PLAN-2 in place of the earlier words" };
        return { ok: true, status: init?.method === "POST" ? 202 : 200, json: async () => body };
      },
    });
    const app = dom.window.document.getElementById("app")!;
    const text = (): string => app.textContent ?? "";
    const until = async (what: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (!what() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.ok(what(), label);
    };
    try {
      const { render, h } = await import("preact");
      render(h(DescribeProduct, { planActive: false }), app);
      await until(() => /waits for an agent/.test(text()) && /Please check our website/.test(text()), "the queued plan, quoted");
      [...app.querySelectorAll("button")].find((b) => b.textContent === "Change the description")!.click();
      await until(() => app.querySelector("textarea") !== null, "the words open to change at once");
      const box = app.querySelector("textarea")!;
      box.value = PRODUCT;
      box.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await until(() => !([...app.querySelectorAll("button")].find((b) => b.textContent === "Plan these words instead") as HTMLButtonElement | undefined)?.disabled, "long enough to plan");
      [...app.querySelectorAll("button")].find((b) => b.textContent === "Plan these words instead")!.click();
      await until(() => /Saved: queued as PLAN-2 in place of the earlier words\./.test(text()), "saved, from the click's own answer");
      assert.match(app.querySelector("blockquote")?.textContent ?? "", /sales team keeps each prospect/, "the new words are quoted");
      assert.equal(posts.length, 1);
      assert.match(posts[0]!, /\/api\/actions\/product-idea .*sales team keeps each prospect/);
      assert.doesNotMatch(text(), /Planning your product/);
      render(null, app);
    } finally {
      dom.window.close();
      Object.assign(g, saved);
    }
  });
});
