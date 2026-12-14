// (FR-FLOOR-01, design.md §13.3, ADR-048): people and roles from the
// floor. Setup with local sign-in can add a sample sign-in per role, each
// landing on its own view (AC1); Settings adds a QA lead who owns a check,
// committed naming who added them, and they sign in on their next request
// with only the QA view (AC2); removing the last operator is refused with
// why (AC3); a manager is refused People and Settings server-side (AC4);
// with OIDC a member is an email.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { checkedMembers, liveMembership, PeopleError, samplePeople, savePeople, withMembers, type PeopleView } from "../../cli/src/services/people.ts";
import { runSetup } from "../../cli/src/services/setup.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { parseIdentityConfig } from "../../cli/src/floor/auth.ts";
import { floorSettings } from "../../cli/src/services/control-context.ts";
import { homeFor } from "../../floor-client/src/components/Personas.tsx";
import { PeopleForm } from "../../floor-client/src/components/PeoplePage.tsx";
import { startFloor } from "../floor/helpers.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const] };
const refused = (mode: PeopleError["failure_mode"], text: RegExp) => (e: unknown) => e instanceof PeopleError && e.failure_mode === mode && text.test(e.message);

/** The certifiable fixture with op as its one operator and mgr as a manager, committed on main. */
function project(): ReturnType<typeof fixtureRepo> & { readonly git: (...args: string[]) => string } {
  const f = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
  const git = (...args: string[]): string => spawnSync("git", args, { cwd: f.root, encoding: "utf8" }).stdout.trim();
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, withMembers(readFileSync(config, "utf8"), [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }]));
  git("commit", "-qam", "people");
  return { ...f, git };
}

describe("sample sign-ins at setup (KT-215 AC1)", () => {
  it("adds the person setting up as Admin and Engineering Lead and one sample per role, each landing on a view of its own role", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-people-setup-"));
    const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.name", "CI");
      git("config", "user.email", "ci@test");
      writeFileSync(join(root, "README.md"), "# App\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      const done = await runSetup(root, { id: "local-admin", roles: ["admin", "engineering_lead"] }, undefined, undefined, true);
      assert.match(done.decisions.at(-1)!.value, /you \(local-admin\) as Admin and Engineering Lead, and a sample sign-in for each role/);
      const members = parseIdentityConfig((await loadConfig(root, REPO_ROOT)).floor.identity).membership?.static ?? [];
      assert.deepEqual(members.map((m) => [m.id, m.roles]), [["local-admin", ["admin", "engineering_lead"]], ...samplePeople().map((m) => [m.id, m.roles])]);
      const samples = samplePeople();
      assert.equal(samples.length, 10);
      const homes = samples.map((m) => homeFor(m.roles));
      assert.equal(new Set(homes).size, 10, `each role lands on a home of its own (KT-326): ${homes.join(", ")}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("people on Settings (KT-215)", () => {
  it("adds a QA lead who owns a check, committed naming who, who signs in with only the QA view (AC2)", async () => {
    const p = project();
    try {
      const members = [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }, { id: "qa-lead", roles: ["qa"], owns_checks: ["python-checks"] }];
      assert.deepEqual(await savePeople(p.root, REPO_ROOT, members, OP), { changed: ["added qa-lead (qa; owns python-checks)"], committed: true });
      assert.match(p.git("log", "-1", "--format=%B"), /^Change floor people: added qa-lead \(qa; owns python-checks\) \(terafactory floor\)\n\nTera-Operator: op\nTera-Roles: admin, engineering_lead/);
      assert.deepEqual(await savePeople(p.root, REPO_ROOT, members, OP), { changed: [], committed: false }, "nothing new, nothing committed");

      // The floor re-reads membership: qa-lead signs in without a restart.
      const floor = await startFloor(p.root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }] } }, { membership: liveMembership(p.root) });
      try {
        await floor.signIn("qa-lead");
        const me = JSON.parse((await floor.call("/api/me")).body) as { id: string; roles: string[] };
        assert.deepEqual([me.id, me.roles], ["qa-lead", ["qa"]]);
        assert.equal(homeFor(["qa"]), homeFor(me.roles as ["qa"]));
        assert.notEqual(homeFor(["qa"]), "/", "the QA view, not the operator's board");
      } finally {
        await floor.close();
      }
    } finally {
      p.cleanup();
    }
  });

  it("refuses removing the last Admin, with why (AC3), and refuses members it must not write", async () => {
    const p = project();
    try {
      await assert.rejects(savePeople(p.root, REPO_ROOT, [{ id: "mgr", roles: ["executive"] }], OP), refused("people.last_admin", /at least one Admin must remain: only an Admin can change who signs in/));
      assert.throws(() => checkedMembers([{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "op", roles: ["executive"] }], "local"), refused("people.invalid", /listed twice/));
      assert.throws(() => checkedMembers([{ id: "op", roles: ["admin", "root"] }], "local"), refused("people.invalid", /root is not a role/));
      assert.throws(() => checkedMembers([{ id: "op", roles: [] }], "local"), refused("people.invalid", /needs at least one role/));
      assert.throws(() => checkedMembers([{ id: "a b", roles: ["admin", "engineering_lead"] }], "local"), refused("people.invalid", /not a sign-in id/));
      // With OIDC a member is the email the provider verified (AC: OIDC).
      assert.throws(() => checkedMembers([{ id: "priya", roles: ["admin", "engineering_lead"] }], "oidc"), refused("people.invalid", /not an email/));
      assert.deepEqual(checkedMembers([{ id: " priya@example.com ", roles: ["admin", "engineering_lead"], aliases: ["priya", "priya"] }], "oidc"), [{ id: "priya@example.com", roles: ["admin", "engineering_lead"], aliases: ["priya"] }]);
      assert.equal(p.git("log", "-1", "--format=%s"), "people", "nothing refused was committed");
    } finally {
      p.cleanup();
    }
  });

  it("serves People to manage_people only: an executive is refused People and Settings server-side (AC4)", async () => {
    const p = project();
    const settings = floorSettings(p.root);
    const floor = await startFloor(p.root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }] } }, { settings, membership: liveMembership(p.root) });
    try {
      await floor.signIn("mgr");
      for (const path of ["/api/settings", "/api/settings/people"]) assert.equal((await floor.call(path)).status, 403, path);
      assert.equal((await floor.call("/api/actions/people", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ members: [] }) })).status, 403);
      await floor.signIn("op");
      const view = JSON.parse((await floor.call("/api/settings/people")).body) as PeopleView;
      assert.deepEqual([view.provider, view.members.map((m) => m.id), view.checks], ["local", ["op", "mgr"], ["command.test_unit", "*"]]);
      const last = await floor.call("/api/actions/people", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ members: [{ id: "mgr", roles: ["executive"] }] }) });
      assert.deepEqual([last.status, JSON.parse(last.body).failure_mode], [409, "people.last_admin"]);
      const html = renderToString(<PeopleForm view={view} onSaved={() => undefined} />);
      for (const text of [/value="mgr"/, /Engineering Lead<\/label>/, /At least one Admin must remain/, />Save people</]) assert.match(html, text);
    } finally {
      await floor.close();
      p.cleanup();
    }
  });
});
