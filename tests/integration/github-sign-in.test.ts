// AC5 against GitHub: a real person's token (scopes read:user,
// user:email, read:org) reads their organization and teams, and a team the
// floor maps gives its role. Gated by TERA_INTEGRATION=1 and:
//   TERA_IT_GITHUB_PERSON_TOKEN, TERA_IT_GITHUB_ORG, TERA_IT_GITHUB_TEAM (org/slug the person is on)

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { githubMember, readGithubPerson } from "../../cli/src/floor/github-auth.ts";

const NEEDED = ["TERA_IT_GITHUB_PERSON_TOKEN", "TERA_IT_GITHUB_ORG", "TERA_IT_GITHUB_TEAM"] as const;
const missing = NEEDED.filter((v) => !process.env[v]);
const skip = process.env["TERA_INTEGRATION"] !== "1" ? "set TERA_INTEGRATION=1" : missing.length > 0 ? `set ${missing.join(", ")}` : false;

describe("sign in with GitHub against GitHub (KT-318)", { skip }, () => {
  it("reads the person's organization and teams, and maps their team to its role", async () => {
    const org = process.env["TERA_IT_GITHUB_ORG"]!;
    const team = process.env["TERA_IT_GITHUB_TEAM"]!;
    const github = { client_id: "unused", client_secret_env: "UNUSED", organizations: [org] };
    const person = await readGithubPerson(github, process.env["TERA_IT_GITHUB_PERSON_TOKEN"]!, fetch as never);
    assert.ok(person.orgs.some((o) => o.org === org.toLowerCase()), `${person.login} is an active member of ${org}`);
    assert.ok(person.teams.includes(team.toLowerCase()), `${person.login} is on ${team}`);
    const member = githubMember(person, { provider: "github", github, membership: { source: "git_host_teams", teams: [{ team, roles: ["reviewer"] }] } });
    assert.deepEqual("roles" in member ? member.roles : member, ["reviewer"]);
  });
});
