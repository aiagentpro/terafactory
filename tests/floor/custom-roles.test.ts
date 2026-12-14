// custom roles and roles per project. A custom role copies a
// built-in role's capabilities with some changed; built-in roles are never
// edited; every check sees it on the server, and the deny rules cover it.
// A person may hold roles on one Team Server project only, from membership
// or a GitHub team row scoped to that project. Every change is recorded.

import { describe, it, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anyRoleGrants, authzMatrix, decisionFor, defineCustomRoles, grants, PERSONAS, type Capability, type Subject } from "../../cli/src/floor/authz.ts";
import { FloorAuthError, parseIdentityConfig, type IdentityConfig } from "../../cli/src/floor/auth.ts";
import { githubMember } from "../../cli/src/floor/github-auth.ts";
import { nextMembership, PeopleError } from "../../cli/src/services/people.ts";
import { serverPeople, peopleAuditPath } from "../../cli/src/server/server-people.ts";
import { writeServerConfig } from "../../cli/src/server/server-config.ts";
import { roleName, type CustomRole } from "../../cli/src/floor/roles.ts";
import { startFloor } from "./helpers.ts";

const TECH_LEAD: CustomRole = { id: "tech_lead", name: "Tech Lead", from: "engineer", capabilities: { merge_pull_request: "yes", configure_policy: "yes", redacted_transcript: "none" } };

afterEach(() => defineCustomRoles([]));

describe("custom roles (KT-327)", () => {
  it("copies the built-in role it starts from, with its own changes, and grants nothing once undefined", () => {
    defineCustomRoles([TECH_LEAD]);
    assert.equal(decisionFor("diff_and_files", "tech_lead"), decisionFor("diff_and_files", "engineer"), "copied");
    assert.equal(decisionFor("merge_pull_request", "tech_lead"), "yes", "changed");
    assert.equal(decisionFor("redacted_transcript", "tech_lead"), "none", "taken away");
    assert.equal(decisionFor("configure_policy", "engineer"), "none", "the built-in role is untouched");
    assert.equal(roleName("tech_lead", [TECH_LEAD]), "Tech Lead");
    defineCustomRoles([]);
    assert.equal(decisionFor("diff_and_files", "tech_lead"), "none", "a role no longer defined grants nothing");
  });

  it("denies a custom role every capability its own words withhold, alone and with any built-in role (NFR-SECURITY-02)", () => {
    defineCustomRoles([TECH_LEAD]);
    const flags = ["runSettled", "aggregate", "summary", "own", "assigned", "relevant", "revision", "policyChange"] as const;
    const subjects = Array.from({ length: 1 << flags.length }, (_, b) => Object.fromEntries(flags.map((f, i) => [f, (b & (1 << i)) !== 0])) as Subject);
    const caps = authzMatrix().capabilities.map((c) => c.id).filter((c) => c !== "live_mutable_actions") as Capability[];
    let denied = 0;
    for (const cap of caps) {
      for (const s of subjects) {
        const want = grants(decisionFor(cap, "tech_lead"), s);
        assert.equal(anyRoleGrants(cap, ["tech_lead"], s), want, `${cap}`);
        if (!want) denied++;
        for (const other of PERSONAS) {
          assert.equal(anyRoleGrants(cap, ["tech_lead", other], s), want || grants(decisionFor(cap, other), s), `${cap} tech_lead+${other}`);
        }
      }
    }
    assert.ok(denied > 1000, `exercised ${denied} prohibited combinations`);
  });

  it("refuses a role nobody defined, a custom role named like a built-in one, and an unknown capability", () => {
    const base = { provider: "local" as const };
    const fails = (identity: unknown, why: RegExp): void => assert.throws(() => parseIdentityConfig(identity), (e: unknown) => e instanceof FloorAuthError && why.test(e.message));
    fails({ ...base, membership: { source: "static", static: [{ id: "a", roles: ["tech_lead"] }] } }, /tech_lead is not a role/);
    fails({ ...base, membership: { source: "static", custom_roles: [{ id: "reviewer", name: "R", from: "engineer" }], static: [] } }, /built-in role's name/);
    fails({ ...base, membership: { source: "static", custom_roles: [{ id: "x_role", name: "X", from: "engineer", capabilities: { fly: "yes" } }], static: [] } }, /fly, which is not a capability/);
    assert.doesNotThrow(() => parseIdentityConfig({ ...base, membership: { source: "static", custom_roles: [TECH_LEAD], static: [{ id: "a", roles: ["tech_lead", "admin"] }] } }));
  });

  it("defines, changes and removes custom roles on save, never one still held", () => {
    const identity: IdentityConfig = { provider: "local", membership: { source: "static", static: [{ id: "a", roles: ["admin"] }] } };
    const defined = nextMembership(identity, [{ id: "a", roles: ["admin", "tech_lead"] }], { custom_roles: [TECH_LEAD] });
    assert.deepEqual(defined.changed, ["defined role tech_lead (Tech Lead, from engineer)", "changed a (admin, tech_lead)"]);
    assert.deepEqual(defined.membership.custom_roles, [TECH_LEAD]);
    const later: IdentityConfig = { provider: "local", membership: defined.membership };
    assert.throws(() => nextMembership(later, [{ id: "a", roles: ["admin", "tech_lead"] }], { custom_roles: [] }), (e: unknown) => e instanceof PeopleError && /tech_lead is not a role/.test(e.message));
    assert.throws(() => nextMembership(identity, [{ id: "a", roles: ["admin"] }], { custom_roles: [{ id: "engineer", name: "E", from: "engineer" }] }), /built-in role/);
    assert.throws(() => nextMembership(identity, [{ id: "a", roles: ["admin"] }], { custom_roles: [{ id: "x_role", name: "X", from: "nobody" }] }), /must copy a built-in role/);
  });

  it("signs in a person in a custom role and offers exactly its capabilities", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-custom-"));
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", custom_roles: [TECH_LEAD], static: [{ id: "tl", roles: ["tech_lead"] }, { id: "ana", roles: ["admin"] }] } } as IdentityConfig, { settings: { describe: async () => ({}) } as never });
    try {
      await floor.signIn("tl");
      const me = JSON.parse((await floor.call("/api/me")).body) as { roles: string[]; actions: Record<string, unknown> };
      assert.deepEqual(me.roles, ["tech_lead"]);
      assert.equal(me.actions["configure"], true, "the role's own change applies on the server");
      assert.equal(me.actions["manage_people"], false);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("roles per project (KT-327)", () => {
  it("adds a person's roles on one project to their roles there, and nowhere else", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-project-roles-"));
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "sam", roles: ["reviewer"], project_roles: { billing: ["engineering_lead"] } }] } }, { project: "billing" });
    try {
      await floor.signIn("sam");
      assert.deepEqual(JSON.parse((await floor.call("/api/me")).body).roles, ["reviewer", "engineering_lead"], "on billing");
      const fake = { headers: { cookie: floor.cookie } } as never;
      assert.deepEqual(floor.auth.identify(fake, "app")?.roles, ["reviewer"], "elsewhere, only the roles on every project");
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scopes a GitHub team row to its project", () => {
    const identity: IdentityConfig = { provider: "github", github: { client_id: "c", client_secret_env: "S", organizations: ["acme"] }, membership: { source: "git_host_teams", teams: [{ team: "acme/platform", roles: ["engineer"] }, { team: "acme/platform", roles: ["engineering_lead"], project: "billing" }] } };
    const person = { login: "octo", emails: [], orgs: [{ org: "acme", owner: false }], teams: ["acme/platform"] };
    const roles = (project?: string) => { const m = githubMember(person, identity, project); return "roles" in m ? m.roles : []; };
    assert.deepEqual(roles("billing"), ["engineer", "engineering_lead"]);
    assert.deepEqual(roles("app"), ["engineer"]);
  });

  it("records every role change on a Team Server, naming who, never a value", async () => {
    const data = mkdtempSync(join(tmpdir(), "tera-roles-audit-"));
    try {
      writeServerConfig(data, { schema_version: 1, identity: { provider: "local", membership: { source: "static", static: [{ id: "ana", roles: ["admin"] }] } }, projects: [] });
      const people = serverPeople(data, () => ["*"], () => new Date("2026-10-06T09:00:00Z"));
      await people.save([{ id: "ana", roles: ["admin"] }, { id: "tl", roles: ["tech_lead"] }], { id: "ana", roles: ["admin"] }, { custom_roles: [TECH_LEAD] });
      const line = JSON.parse(readFileSync(peopleAuditPath(data), "utf8").trim()) as { by: string; at: string; changed: string[] };
      assert.deepEqual([line.by, line.at], ["ana", "2026-10-06T09:00:00.000Z"]);
      assert.deepEqual(line.changed, ["defined role tech_lead (Tech Lead, from engineer)", "added tl (tech_lead)"]);
      const view = await people.describe();
      assert.ok(view.roles.includes("tech_lead"));
      assert.equal(view.capabilities.find((c) => c.id === "configure_policy")?.decisions["engineering_lead"], "yes");
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});
