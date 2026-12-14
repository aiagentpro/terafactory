// (ADR-089): the floor client turns the step-up refusal into the
// one way forward, signing in again and coming back, and leaves every other
// response alone.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { installStepUp, isStepUpRefusal, stepUpHref, STEP_UP_FAILURE } from "../../floor-client/src/step-up.ts";

interface Node { id?: string; className?: string; href?: string; textContent?: string; children: (Node | string)[]; attrs: Record<string, string>; listeners: Record<string, () => void>; removed: boolean }

/** The few DOM calls the notice makes, recorded. */
function fakeWindow(realFetch: typeof fetch, path = "/settings", search = "?tab=people"): { win: Window & typeof globalThis; body: Node[] } {
  const body: Node[] = [];
  const make = (): Node => ({ children: [], attrs: {}, listeners: {}, removed: false });
  const element = (): Node & { setAttribute(k: string, v: string): void; append(...c: (Node | string)[]): void; addEventListener(e: string, f: () => void): void; remove(): void; querySelector(): null } => {
    const n = make();
    return Object.assign(n, {
      setAttribute(k: string, v: string) { n.attrs[k] = v; },
      append(...c: (Node | string)[]) { n.children.push(...c); },
      addEventListener(e: string, f: () => void) { n.listeners[e] = f; },
      remove() { n.removed = true; const i = body.indexOf(n); if (i >= 0) body.splice(i, 1); },
      querySelector() { return null; },
    });
  };
  const document = {
    getElementById: (id: string) => body.find((b) => b.id === id) ?? null,
    createElement: () => element(),
    body: { prepend: (n: Node) => body.unshift(n) },
  };
  const win = { fetch: realFetch, document, location: { pathname: path, search } } as unknown as Window & typeof globalThis;
  return { win, body };
}

const refusal = (): Response => new Response(JSON.stringify({ ok: false, failure_mode: STEP_UP_FAILURE, detail: "sign in again" }), { status: 403, headers: { "content-type": "application/json" } });

describe("step-up in the floor client (KT-429)", () => {
  it("names the sign-in that comes back to the page", () => {
    assert.equal(stepUpHref("/settings?tab=people"), "/auth/login?step_up=1&next=%2Fsettings%3Ftab%3Dpeople");
  });

  it("recognises only the step-up refusal", async () => {
    assert.deepEqual(await isStepUpRefusal(refusal()), { detail: "sign in again" });
    assert.equal(await isStepUpRefusal(new Response(JSON.stringify({ failure_mode: "authz.denied" }), { status: 403 })), null);
    assert.equal(await isStepUpRefusal(new Response("{}", { status: 200 })), null);
    assert.equal(await isStepUpRefusal(new Response("not json", { status: 403 })), null);
  });

  it("raises one notice with the way back, passes the response on unread, and ignores other answers", async () => {
    const answers = [refusal(), refusal(), new Response("{}", { status: 200 })];
    const { win, body } = fakeWindow((async () => answers.shift()!) as typeof fetch);
    installStepUp(win);
    const first = await win.fetch("/api/actions/settings", { method: "POST" });
    assert.equal(first.status, 403);
    assert.equal((await first.json()).failure_mode, STEP_UP_FAILURE, "the caller still reads its own answer");
    assert.equal(body.length, 1);
    const link = body[0]!.children.find((c): c is Node => typeof c !== "string" && c.href !== undefined)!;
    assert.equal(link.href, "/auth/login?step_up=1&next=%2Fsettings%3Ftab%3Dpeople");
    await win.fetch("/api/actions/people", { method: "POST" });
    assert.equal(body.length, 1, "not another notice");
    const ok = await win.fetch("/api/me");
    assert.equal(ok.status, 200);
  });

  it("goes away at Not now", async () => {
    const { win, body } = fakeWindow((async () => refusal()) as typeof fetch);
    installStepUp(win);
    await win.fetch("/api/actions/secret", { method: "POST" });
    const later = body[0]!.children.find((c): c is Node => typeof c !== "string" && c.textContent === "Not now")!;
    later.listeners["click"]!();
    assert.equal(body.length, 0);
  });

  it("sends the person straight to signing in again, once, and shows the notice rather than loop", async () => {
    const { win, body } = fakeWindow((async () => refusal()) as typeof fetch);
    const went: string[] = [];
    const store = new Map<string, string>();
    Object.assign(win, { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } });
    Object.assign(win.location, { assign: (href: string) => void went.push(href) });
    installStepUp(win);
    await win.fetch("/api/org/projects", { method: "POST" });
    assert.deepEqual(went, ["/auth/login?step_up=1&next=%2Fsettings%3Ftab%3Dpeople"]);
    assert.equal(body.length, 0, "no notice when the redirect is taken");
    await win.fetch("/api/org/projects", { method: "POST" });
    assert.equal(went.length, 1, "not again straight after");
    assert.equal(body.length, 1, "the notice instead");
  });
});
