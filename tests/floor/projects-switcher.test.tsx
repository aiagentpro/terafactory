// on the page: the sidebar offers a project switcher only when the
// viewer may open more than one project, a project not set up cannot be
// chosen, and Connections lists the server's projects with Add project for
// an Admin only.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";
import { ProjectSwitcher } from "../../floor-client/src/components/Shell.tsx";
import { ProjectsPanel } from "../../floor-client/src/components/ConnectionsPage.tsx";
import type { ProjectsView } from "../../floor-client/src/api.ts";

const VIEW: ProjectsView = { current: "billing", projects: [{ name: "app", ready: true }, { name: "billing", team: "payments", ready: true }, { name: "draft", ready: false, detail: "not set up yet" }], can_add: true };

describe("projects on the floor", () => {
  it("switches among the projects a person may open, the current one chosen", () => {
    const html = renderToString(<ProjectSwitcher initial={VIEW} />);
    assert.match(html, /<option selected value="billing">billing<\/option>/);
    assert.match(html, /<option value="draft" disabled>draft \(not set up\)<\/option>/);
    assert.equal(renderToString(<ProjectSwitcher initial={{ ...VIEW, projects: [VIEW.projects[0]!] }} />), "", "one project: nothing to switch");
  });

  it("lists the server's projects, and offers Add project to an Admin only", () => {
    const admin = renderToString(<ProjectsPanel initial={VIEW} />);
    assert.match(admin, /3 on this server/);
    assert.match(admin, /billing<\/span><span class="muted"> · team payments/);
    assert.match(admin, /Add project/);
    assert.doesNotMatch(renderToString(<ProjectsPanel initial={{ ...VIEW, can_add: false }} />), /Add project/);
  });
});
