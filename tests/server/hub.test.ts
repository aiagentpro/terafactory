// one floor over several projects. One sign-in is shared; the
// tera_project cookie chooses the project, but only among those the person
// may open (its team, ADR-048, decided on the server); a project not set up
// is listed with why; an Admin adds a repository as a project.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { FloorAuth } from "../../cli/src/floor/auth.ts";
import { createHub, mayOpen, type HubProject } from "../../cli/src/server/hub.ts";
import { raw } from "../floor/helpers.ts";

const answering = (name: string) => (_req: unknown, res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void }) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ project: name }));
};

async function startHub(projects: HubProject[], added: HubProject[] = []): Promise<{ port: number; server: Server; signIn: (user: string) => Promise<string>; close: () => Promise<void> }> {
  const auth = new FloorAuth({
    identity: { provider: "local", membership: { source: "static", static: [
      { id: "ana", roles: ["admin", "engineering_lead"], teams: ["payments"] },
      { id: "eng", roles: ["engineer"] },
    ] } },
    publicUrl: "http://127.0.0.1", secure: false,
  });
  const hub = createHub({
    auth, projects: () => [...projects, ...added],
    addProject: async (input) => {
      const p: HubProject = { name: input.name ?? "new", ...(input.team ? { team: input.team } : {}), handler: answering(input.name ?? "new") as never };
      added.push(p);
      return p;
    },
  });
  const server = createServer(hub);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    port, server,
    signIn: async (user) => String((await raw(port, "/auth/local", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `user=${user}` })).headers["set-cookie"]).split(";")[0]!,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const PROJECTS: HubProject[] = [
  { name: "app", handler: answering("app") as never },
  { name: "billing", team: "payments", handler: answering("billing") as never },
  { name: "draft", detail: "not set up yet: commit agentic.config.yaml" },
];

describe("one floor over several projects", () => {
  it("opens a project with no team to everyone, and one with a team to its members only", () => {
    assert.equal(mayOpen({}, { teams: [] }), true);
    assert.equal(mayOpen({ team: "payments" }, { teams: ["payments"] }), true);
    assert.equal(mayOpen({ team: "payments" }, {}), false);
  });

  it("lists the projects a person may open, with the one they are on", async () => {
    const hub = await startHub(PROJECTS);
    try {
      const ana = await hub.signIn("ana");
      const list = JSON.parse((await raw(hub.port, "/api/projects", { headers: { cookie: ana } })).body);
      assert.deepEqual(list, { current: "app", projects: [{ name: "app", ready: true }, { name: "billing", team: "payments", ready: true }, { name: "draft", ready: false, detail: "not set up yet: commit agentic.config.yaml" }], can_add: true });
      const eng = await hub.signIn("eng");
      const theirs = JSON.parse((await raw(hub.port, "/api/projects", { headers: { cookie: eng } })).body);
      assert.deepEqual(theirs.projects.map((p: { name: string }) => p.name), ["app", "draft"], "billing is its team's");
      assert.equal(theirs.can_add, false);
      assert.equal((await raw(hub.port, "/api/projects")).status, 401);
    } finally {
      await hub.close();
    }
  });

  it("sends a request to the project its cookie names, never to one the person may not open", async () => {
    const hub = await startHub(PROJECTS);
    try {
      const ana = await hub.signIn("ana");
      const at = async (cookie: string, project?: string) => JSON.parse((await raw(hub.port, "/api/floor", { headers: { cookie: project ? `${cookie}; tera_project=${project}` : cookie } })).body).project;
      assert.equal(await at(ana), "app");
      assert.equal(await at(ana, "billing"), "billing");
      const eng = await hub.signIn("eng");
      assert.equal(await at(eng, "billing"), "app", "a project the person may not open is never served to them");
      assert.equal(await at(eng, "draft"), "app", "one not set up is skipped");
    } finally {
      await hub.close();
    }
  });

  it("lets only an Admin add a repository as a project", async () => {
    const hub = await startHub(PROJECTS);
    try {
      const add = (cookie: string, body: unknown) => raw(hub.port, "/api/projects", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
      const eng = await hub.signIn("eng");
      assert.equal((await add(eng, { repo: "https://github.com/acme/web.git", name: "web" })).status, 403);
      const ana = await hub.signIn("ana");
      assert.equal((await add(ana, {})).status, 400);
      const r = await add(ana, { repo: "https://github.com/acme/web.git", name: "web" });
      assert.equal(r.status, 202);
      assert.deepEqual(JSON.parse(r.body).project, { name: "web", ready: true });
      assert.equal(JSON.parse((await raw(hub.port, "/api/floor", { headers: { cookie: `${ana}; tera_project=web` } })).body).project, "web");
    } finally {
      await hub.close();
    }
  });
});
