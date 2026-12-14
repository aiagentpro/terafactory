// each company role lands on its own home, navigation offers only
// the views a person's roles open (the server still authorizes every
// route), the Product Owner's Backlog shows what waits and what is being
// planned, and the trial sign-in names each sample by its role.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { PERSONAS } from "../../cli/src/floor/authz.ts";
import { samplePeople } from "../../cli/src/services/people.ts";
import { homeFor, viewsFor } from "../../floor-client/src/components/Personas.tsx";
import { roleViews } from "../../floor-client/src/components/Shell.tsx";
import { Board } from "../../floor-client/src/components/Board.tsx";
import { boardView } from "../../floor-client/src/board.ts";
import { routeOf } from "../../floor-client/src/router.ts";
import { startFloor, raw } from "./helpers.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";

const HOMES: Readonly<Record<Persona, string>> = {
  product_owner: "/floor/backlog", delivery_lead: "/floor/andon", engineering_lead: "/", engineer: "/views/engineer", qa: "/views/qa",
  reviewer: "/views/reviewer", auditor: "/history", executive: "/views/executive", admin: "/people", stakeholder: "/views/requests",
};

describe("a home per company role (KT-326)", () => {
  it("lands each role on its own home, every one a route the floor serves", () => {
    for (const role of PERSONAS) {
      assert.equal(homeFor([role]), HOMES[role], role);
      assert.notEqual(routeOf(HOMES[role]).kind, "missing", `${role}'s home is a route`);
    }
    assert.equal(new Set(PERSONAS.map((r) => homeFor([r]))).size, PERSONAS.length);
  });

  it("lets a person with several roles switch between their homes, the first being where they land", () => {
    const views = viewsFor(["reviewer", "product_owner", "qa"]).map(([, label, href]) => [label, href]);
    assert.deepEqual(views, [["Backlog", "/floor/backlog"], ["Verification", "/views/qa"], ["Review", "/views/reviewer"]]);
    assert.equal(homeFor(["reviewer", "product_owner", "qa"]), "/floor/backlog");
  });

  it("lists under Your views only the screens the rail does not already link, so the Floor and Access & roles are never there twice", () => {
    const me = (roles: string[], manage = false) => ({ id: "x", roles, actions: { stop_unit: false, stop_line: false, recover: false, add_work: true, ...(manage ? { manage_people: true } : {}) } }) as never;
    assert.deepEqual(roleViews(me(["admin", "engineering_lead"], true)), [], "The line is the Floor, People is Access & roles");
    assert.deepEqual(roleViews(me(["engineer", "auditor"])).map(([, label]) => label), ["My units"], "the auditor's Signed history is the History link");
    assert.deepEqual(roleViews(me(["reviewer", "product_owner"])).map(([, label]) => label), ["Backlog", "Review"]);
  });

  it("shows the Backlog view's Backlog and Planned only, with Send to factory for whoever may send", () => {
    const state = { runs: {}, units: {}, frontier: [], wip: {}, throughput: { certified_per_day: 0, released_per_day: 0, cost_per_certified_change_usd: 0 }, projection: { last_event_id: null, age_ms: 0 } } as unknown as FactoryState;
    const ticket = { key: "KT-9", title: "Export invoices", description: "As finance I want an export." };
    const html = renderToString(<Board view={boardView(state)} only={["Backlog", "Planned"]} waiting={[ticket] as never} onTake={() => undefined} allowed={{ stop_unit: false, stop_line: false, recover: false, add_work: false, send_backlog: true }} />);
    assert.match(html, /aria-label="Backlog,/);
    assert.match(html, /aria-label="Planned,/);
    assert.doesNotMatch(html, /aria-label="Building,|Policy gate/);
    assert.match(html, /Send to factory/);
    assert.match(html, /grid-template-columns:repeat\(2, minmax\(0, 1fr\)\)/);
  });

  it("tells each role which views its navigation offers, decided on the server", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-homes-"));
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: PERSONAS.map((r) => ({ id: r, roles: [r] })) } });
    try {
      const views: Record<string, Record<string, boolean>> = {};
      for (const role of PERSONAS) {
        await floor.signIn(role);
        views[role] = JSON.parse((await floor.call("/api/me")).body).views;
      }
      assert.deepEqual(PERSONAS.filter((r) => views[r]!["git"]), ["engineering_lead", "engineer", "qa", "reviewer", "auditor"]);
      assert.deepEqual(PERSONAS.filter((r) => views[r]!["agents"]), ["engineering_lead", "engineer", "executive"]);
      assert.equal(views["stakeholder"]!["floor"], true, "a stakeholder sees the floor's own tickets");
      assert.equal(views["admin"]!["git"], false);
      assert.equal(views["admin"]!["agents"], false);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("offers one sample person per role on the trial sign-in, each named by its role", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-samples-"));
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: samplePeople() } });
    try {
      const page = (await raw(floor.port, "/auth/login")).body;
      for (const name of ["Admin", "Engineering Lead", "Delivery Lead", "Product Owner", "Engineer", "QA", "Reviewer", "Auditor", "Executive", "Stakeholder"]) {
        assert.match(page, new RegExp(`<span class="signin__roles">${name}</span>`), name);
      }
      assert.equal(samplePeople().length, PERSONAS.length);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
