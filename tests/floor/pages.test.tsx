// ADR-121: the open client runs with no registered pages, and a registered
// page gets its route, title and navigation entry, shown only where the
// person's views open it.

import { describe, it, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { App } from "../../floor-client/src/components/App.tsx";
import { Sidebar } from "../../floor-client/src/components/Shell.tsx";
import { clearPages, registerPage } from "../../floor-client/src/pages.ts";
import { pathOf, routeOf, titleFor } from "../../floor-client/src/router.ts";
import type { Me } from "../../floor-client/src/api.ts";

const me = (views: Record<string, boolean>): Me => ({ id: "lead", roles: ["engineering_lead"], views: { team: true, ...views }, actions: {} }) as unknown as Me;

describe("the open client with no pages registered", () => {
  afterEach(() => clearPages());

  it("loads App and knows no address of a page nobody registered", () => {
    assert.equal(typeof App, "function");
    for (const path of ["/elsewhere", "/elsewhere/deeper"]) assert.equal(routeOf(path).kind, "missing", path);
    assert.match(titleFor(routeOf("/elsewhere")), /^Not found/);
  });

  it("offers no entry for a view nobody registered, even to a person whose views name one", () => {
    const html = renderToString(<Sidebar me={me({ elsewhere: true })} />);
    assert.doesNotMatch(html, />Elsewhere</);
    assert.match(html, />Floor</);
  });

  it("gives a registered page its route, title and entry for those whose views open it", () => {
    registerPage(
      { id: "thing", group: "things", view: "things", denied: "no", match: (p) => (p === "/things/one" ? { name: "one" } : null), path: (p) => `/things/${p["name"]}`, title: (p) => `Thing ${p["name"]}`, component: () => <p>thing</p> },
      { group: "things", label: "Things", icon: "floor", href: "/things/one", view: "things" },
    );
    const route = routeOf("/things/one");
    assert.deepEqual(route, { kind: "page", id: "thing", params: { name: "one" } });
    assert.equal(pathOf(route), "/things/one");
    assert.match(titleFor(route), /^Thing one/);
    assert.match(renderToString(<Sidebar me={me({ things: true })} route={route} />), /aria-current="page"[^>]*>(<[^>]+>)*Things/);
    assert.doesNotMatch(renderToString(<Sidebar me={me({ things: false })} />), />Things</);
    assert.throws(() => registerPage({ id: "thing", group: "x", view: "x", denied: "", match: () => null, path: () => "/", title: () => "", component: () => <p /> }), /registered twice/);
  });
});
