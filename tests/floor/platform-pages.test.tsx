// on the page: the root lists a person's organizations and
// those their email's domain may join; an organization's Access & roles
// offers changes only to whoever may manage people; the switcher appears
// only for someone in more than one organization.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";
import { AdminConsole, DeliveryRoleNotice, GithubAppPanel, GithubConnections, NewProject, ProjectsArea, tryPaths, OrgAccess, OrgHome, OrgPicker, OrgSettingsPanel, OrgSwitcher, PlatformBar, sectionOf, slugFor, SsoPanel } from "../../floor-client/src/components/PlatformPages.tsx";
import type { Me, OrgView, PlatformMe } from "../../floor-client/src/api.ts";

const ME: PlatformMe = { account: { id: "a1", email: "cy@consult.test", name: null }, organizations: [{ slug: "acme", name: "Acme", status: "active" }, { slug: "globex", name: "Globex", status: "suspended" }], joinable: [{ id: "00000000-0000-0000-0000-000000000003", slug: "initech", name: "Initech" }] };
const VIEW: OrgView = {
  organization: { slug: "acme", name: "Acme", join_domains: ["acme.test"], join_role: "stakeholder" },
  members: [{ account_id: "a1", email: "ana@acme.test", name: null, roles: ["admin"], signs_for: [] }, { account_id: "a2", email: "bo@acme.test", name: null, roles: ["engineer"], signs_for: ["risk_owner"] }],
  invitations: [{ id: "i1", email: "dee@acme.test", roles: ["qa"], expires_at: "2026-10-14T00:00:00.000Z" }],
  teams: [{ id: "t1", name: "Reviewers", source: null, members: ["a2"], signs_for: [] }],
  projects: [{ id: "p1", slug: "web", name: "web", repo_url: "https://git.test/acme/web.git" }],
  bindings: [{ id: "b1", role: "reviewer", project_id: "p1", team_id: "t1", account_id: null }],
  custom_roles: [], roles: ["admin", "engineer", "reviewer", "qa", "stakeholder"], sign_off_roles: ["compliance_officer", "risk_owner"],
};
const me = (manage: boolean): Me => ({ id: "ana@acme.test", roles: ["admin"], provider: "oidc", platform_org: { slug: "acme", name: "Acme" }, actions: { stop_unit: false, stop_line: false, recover: false, add_work: false, connect: manage, manage_people: manage } });

describe("the platform's pages", () => {
  it("lists a person's organizations and those they may join", () => {
    const html = renderToString(<OrgPicker initial={ME} />);
    assert.match(html, /<a class="org-card" href="\/o\/acme\/"><span class="org-card__name">Acme<\/span><\/a>/);
    assert.match(html, /Globex<\/span><span class="muted"> · suspended/);
    assert.match(html, /Initech<\/span> <button[^>]*>Join<\/button>/);
  });

  it("shows staff the way to the admin console, on the picker and beside the switcher, and no one else", () => {
    assert.doesNotMatch(renderToString(<OrgPicker initial={ME} />), /terafactory admin/);
    assert.match(renderToString(<OrgPicker initial={{ ...ME, staff: true }} />), /<a class="action__button" href="\/admin">terafactory admin<\/a>/);
    assert.match(renderToString(<OrgSwitcher current="acme" initial={{ ...ME, staff: true }} />), /href="\/admin"/);
    assert.match(renderToString(<OrgSwitcher current="acme" initial={{ ...ME, organizations: ME.organizations.slice(0, 1), staff: true }} />), /href="\/admin"/, "also with one organization, where there is no switcher");
    assert.doesNotMatch(renderToString(<OrgSwitcher current="acme" initial={ME} />), /\/admin/);
  });

  it("tells an Admin who holds no delivery role what they cannot do yet and offers the one role that does it (KT-419)", () => {
    const html = renderToString(<DeliveryRoleNotice me={me(true)} view={VIEW} onGranted={() => undefined} />);
    assert.match(html, /You can invite people and connect tools, but not set a project up yet/);
    assert.match(html, /Give me Engineering Lead/);
    assert.match(html, /under People/);
    const lead: OrgView = { ...VIEW, members: VIEW.members.map((m) => (m.account_id === "a1" ? { ...m, roles: ["admin", "engineering_lead"] } : m)) };
    assert.equal(renderToString(<DeliveryRoleNotice me={me(true)} view={lead} onGranted={() => undefined} />), "", "an Admin who is also an Engineering Lead is told nothing");
    assert.equal(renderToString(<DeliveryRoleNotice me={{ ...me(true), roles: ["engineer"] }} view={VIEW} onGranted={() => undefined} />), "", "only an Admin is told");
    assert.match(renderToString(<OrgHome me={me(true)} initial={VIEW} github={null} section="projects" />), /Give me Engineering Lead/, "on the organization's home");
  });

  it("offers changes to whoever may manage people, and only a read to others", () => {
    const admin = renderToString(<OrgAccess me={me(true)} initial={VIEW} />);
    for (const s of [/Invite by email/, /Create team/, /Give role/, /Joining by email domain/, /Add a project/, /Remove bo@acme\.test/]) assert.match(admin, s);
    assert.match(admin, /Reviewer for Reviewers on web/);
    assert.match(admin, /dee@acme\.test<\/span><span class="muted">Invited as QA,/);
    const member = renderToString(<OrgAccess me={me(false)} initial={VIEW} />);
    for (const s of [/Invite by email/, /Create team/, /Give role/, /Joining by email domain/, /Add a project/, /Remove bo/]) assert.doesNotMatch(member, s);
    assert.match(member, /Engineer/);
    // Sign-off roles: an Admin ticks the roles the packs ask for; anyone else reads them.
    assert.match(admin, /aria-label="What bo@acme\.test signs for"[\s\S]*?<input type="checkbox"\/>Compliance officer[\s\S]*?<input type="checkbox" checked\/>Risk owner/);
    assert.match(member, /Signs for: Risk owner/);
    assert.doesNotMatch(member, /What bo@acme\.test signs for/);
  });

  it("shows the switcher only to someone in more than one organization", () => {
    assert.match(renderToString(<OrgSwitcher current="acme" initial={ME} />), /<option selected value="acme">Acme<\/option>/);
    assert.equal(renderToString(<OrgSwitcher current="acme" initial={{ ...ME, organizations: [ME.organizations[0]!] }} />), "");
  });

  it("shows the TXT record to prove a domain, and lets SSO be required only once one is verified (KT-340)", () => {
    const pending = renderToString(<SsoPanel initial={{ config: { kind: "oidc", preset: "okta", issuer: "https://acme.okta.com", client_id: "c", github_org: null, required: false }, domains: [{ domain: "acme.com", verified: false, record: "_terafactory-verify.acme.com", value: "terafactory-verify=abc" }] }} />);
    assert.match(pending, /_terafactory-verify\.acme\.com/);
    assert.match(pending, /terafactory-verify=abc/);
    assert.match(pending, /<input type="checkbox" disabled/);
    const ready = renderToString(<SsoPanel initial={{ config: { kind: "oidc", preset: "okta", issuer: "https://acme.okta.com", client_id: "c", github_org: null, required: true }, domains: [{ domain: "acme.com", verified: true, record: "_terafactory-verify.acme.com", value: "x" }] }} />);
    assert.match(ready, /okta · required/);
    assert.doesNotMatch(ready, /<input type="checkbox" disabled/);
  });

  it("asks staff for a code before the console, then lists organizations with their actions (KT-341)", () => {
    const locked = renderToString(<AdminConsole initial={{ verified: false, organizations: [] }} />);
    assert.match(locked, /Code from your authenticator/);
    assert.doesNotMatch(locked, /Invite a company/);
    const open = renderToString(<AdminConsole initial={{ verified: true, organizations: [{ id: "o1", slug: "acme", name: "Acme Ltd", status: "active", plan: "design_partner", members: 3, created_at: "2026-10-07T00:00:00.000Z" }] }} />);
    for (const s of [/Acme Ltd/, />Suspend</, /Support access/, /Invite a company/, /First Admin's email/]) assert.match(open, s);
  });

  it("offers an Admin to delete a project, behind its short name typed back, and no one else (KT-437)", () => {
    const gh = { available: true, app: true, connections: [], waiting: [], appeared: [] };
    assert.match(renderToString(<OrgHome me={me(true)} initial={VIEW} github={gh} section="projects" />), /<button type="button" class="link-button org-card__delete">Delete…<\/button>/);
    const lead: Me = { ...me(true), roles: ["engineering_lead"] };
    assert.doesNotMatch(renderToString(<OrgHome me={lead} initial={VIEW} github={gh} section="projects" />), /Delete…/, "an Engineering Lead sets projects up but does not delete them");
  });

  it("puts the organization's sections at their own addresses, each shown only to the roles it is for (KT-351)", () => {
    assert.equal(sectionOf("/o/acme/"), "projects");
    assert.equal(sectionOf("/o/acme/people"), "people");
    assert.equal(sectionOf("/o/acme/sign-on"), "sign-on");
    assert.equal(sectionOf("/o/acme/usage"), "usage");
    assert.equal(sectionOf("/o/acme/nonsense"), "projects");
    const gh = { available: true, app: true, connections: [], waiting: [], appeared: [] };
    const admin = renderToString(<OrgHome me={me(true)} initial={VIEW} github={gh} section="projects" />);
    for (const s of [/aria-current="page"[^>]*>Projects</, /href="\/o\/acme\/people"/, /href="\/o\/acme\/sign-on"/, /href="\/o\/acme\/usage"/, /href="\/o\/acme\/p\/web\/"/, /Open floor/, /Connect GitHub/]) assert.match(admin, s);
    assert.doesNotMatch(admin, /Invite by email/, "people are on their own section");
    const engineer: Me = { ...me(false), roles: ["engineer"] };
    const member = renderToString(<OrgHome me={engineer} initial={VIEW} github={gh} section="usage" />);
    for (const s of [/sign-on/, /Usage and data/, /Download the export/]) assert.doesNotMatch(member, s);
    assert.match(member, /aria-current="page"[^>]*>Projects</, "a section not theirs falls back to Projects");
    const people = renderToString(<OrgHome me={me(true)} initial={VIEW} github={gh} section="people" />);
    assert.match(people, /class="role-pill"><input type="checkbox" checked/);
    assert.doesNotMatch(people, /Joining by email domain/);
    assert.match(renderToString(<OrgHome me={me(true)} initial={VIEW} github={gh} section="sign-on" />), /Joining by email domain/);
    assert.equal(sectionOf("/o/acme/settings"), "settings");
    assert.match(admin, /href="\/o\/acme\/settings"/, "an Admin sets the organization's settings (KT-377)");
    assert.doesNotMatch(member, /href="\/o\/acme\/settings"/);
  });

  it("shows an organization's minimums and defaults for its Admins to change (KT-377)", () => {
    const html = renderToString(<OrgSettingsPanel org="acme" initial={{ schema_version: 1, version: 2, defaults: { harness: "claude-code", models: { "claude-code": { model: "sonnet" } } }, minimums: { merge_by_person: true }, changed_at: "2026-10-09T18:00:00.000Z", changed_by: "ana@acme.test" }} />);
    assert.match(html, /Minimums every project holds/);
    assert.match(html, /<input type="checkbox" checked[^>]*\/><span class="choice__text"><span class="choice__name">A person merges every change/);
    assert.match(html, /<input type="checkbox" disabled[^>]*\/><span class="choice__text"><span class="choice__name">The factory merges certified changes/, "the factory cannot merge while a person must");
    assert.match(html, /<option value="claude-code" selected>claude-code<\/option>|<option selected value="claude-code">/);
    assert.match(html, /value="sonnet"/);
    assert.match(html, /Version 2, saved by ana@acme\.test/);
    const packs = renderToString(<OrgSettingsPanel org="acme" packOptions={[{ id: "eu-ai-act", name: "EU AI Act" }, { id: "eu-cra", name: "EU Cyber Resilience Act" }]} initial={{ schema_version: 1, version: 3, defaults: {}, minimums: { packs: ["eu-ai-act"] }, changed_at: "2026-10-10T09:00:00.000Z", changed_by: "ana@acme.test" }} />);
    assert.match(packs, /Compliance packs every project uses[\s\S]*<input type="checkbox" checked\/><span class="choice__text"><span class="choice__name">EU AI Act[\s\S]*<input type="checkbox"\/><span class="choice__text"><span class="choice__name">EU Cyber Resilience Act/, "a pack every project must use (KT-386)");
  });

  it("shows the top bar's admin link only to staff, and Sign out to everyone (KT-351)", () => {
    const staff = renderToString(<PlatformBar current={{ slug: "acme", name: "Acme" }} initial={{ ...ME, staff: true }} />);
    assert.match(staff, /href="\/admin"/);
    assert.match(staff, /Sign out/);
    assert.doesNotMatch(renderToString(<PlatformBar current={{ slug: "acme", name: "Acme" }} initial={ME} />), /\/admin/);
  });

  it("lists requests for access for staff to invite or dismiss (KT-351)", () => {
    const html = renderToString(<AdminConsole initial={{ verified: true, organizations: [], requests: [{ id: "r1", at: "2026-10-08T10:00:00.000Z", name: "Dana", email: "dana@initech.test", company: "Initech Ltd", team_size: "11-50", note: "billing" }] }} />);
    for (const s of [/Requests for access/, /Initech Ltd/, /dana@initech\.test/, />Invite</, />Dismiss</]) assert.match(html, s);
    assert.equal(slugFor("Initech Ltd."), "initech-ltd");
    assert.equal(slugFor("  Ünïcode & Co  "), "unicode-co");
  });

  it("offers to register the GitHub App, and says which one is in use (KT-352)", () => {
    const none = renderToString(<GithubAppPanel initial={{ app: null, can_register: true }} />);
    for (const s of [/Not set up/, /action="\/admin\/github\/register"/, /name="owner"/, /Register the GitHub App/]) assert.match(none, s);
    const env = renderToString(<GithubAppPanel initial={{ app: { source: "env", app_id: "1", slug: "tf", html_url: "https://github.com/apps/tf", owner: null, registered_at: null }, can_register: false }} />);
    assert.match(env, /set in this host's environment/);
    assert.doesNotMatch(env, /github\/register/, "the host's own App is changed on the host");
  });
});

const noop = () => undefined;
const conn = (over: Record<string, unknown> = {}) => ({ id: "c1", kind: "app" as const, host: "github.com", installation_id: 1, account_login: "acme", account_type: "Organization", repository_selection: "selected", token_kind: null, token_expires_at: null, projects: 2, label: "acme (the App)", manage_url: "https://github.com/organizations/acme/settings/installations/1", ...over });

describe("connecting GitHub several ways (ADR-108)", () => {
  const none = { available: true, app: true, connections: [], waiting: [], appeared: [] };
  it("offers each way with who can do it, and a token on an Enterprise Server, to an Admin only", () => {
    const html = renderToString(<GithubConnections org="acme" admin gh={none} onChanged={noop} />);
    for (const text of ["Your company's GitHub organization", "Anyone else sends the owners a request", "Your own GitHub account", "Anyone can, for the repositories they own", "A personal access token", "classic token", "Enterprise Server host"]) assert.ok(html.includes(text), `missing: ${text}`);
    assert.match(html, /href="\/o\/acme\/github\/connect\?for=personal"/);
    assert.match(renderToString(<GithubConnections org="acme" admin={false} gh={none} onChanged={noop} />), /Not connected yet; an Admin connects it/);
    assert.doesNotMatch(renderToString(<GithubConnections org="acme" admin={false} gh={none} onChanged={noop} />), /Ways to connect/);
    const tokensOnly = renderToString(<GithubConnections org="acme" admin gh={{ ...none, app: false }} onChanged={noop} />);
    assert.doesNotMatch(tokensOnly, /Connect your account/, "the App's ways only where this platform has an App");
    assert.match(tokensOnly, /A personal access token/);
  });

  it("says a request waits for an owner, who gets the email, at the top of Projects, never inside a fold", () => {
    const html = renderToString(<ProjectsArea org="acme" view={{ ...VIEW, projects: [{ id: "p1", slug: "web", name: "web", repo_url: "https://github.com/acme/web.git" }] }} gh={{ ...none, waiting: [{ state: "s".repeat(32), target: "organization", requested_at: "2026-10-27T10:00:00Z", by: "dev@acme.test" }], appeared: [{ installation_id: 909, account_login: "acme-gh", account_type: "Organization" }] }} connect admin onChanged={noop} />);
    assert.match(html, /Waiting for an owner of the GitHub organization to approve terafactory\. GitHub emailed the owners dev@acme\.test's request; nobody else gets an email/);
    assert.match(html, /Installed since you asked: acme-gh\. If that is your request, <a href="\/o\/acme\/github\/connect\?for=organization">finish connecting/);
    assert.match(html, /Withdraw the request/);
  });

  it("lists each connection with what uses it, and a token's end when it is near", () => {
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const html = renderToString(<GithubConnections org="acme" admin onChanged={noop} gh={{ ...none, connections: [conn(), conn({ id: "c2", kind: "token", installation_id: null, account_login: "pat", account_type: "User", repository_selection: "", token_kind: "fine_grained", token_expires_at: soon, projects: 0, label: "pat (a fine-grained token)" })] }} />);
    assert.match(html, /acme \(the App\)[\s\S]*2 projects; the repositories chosen on GitHub/);
    assert.match(html, /pat \(a fine-grained token\)[\s\S]*No projects; ends in [45] days/);
    assert.match(html, /The token ends soon/);
    assert.match(html, /Connect another way/);
    // each connection's settings on GitHub, in a new tab.
    assert.match(html, /<a href="https:\/\/github\.com\/organizations\/acme\/settings\/installations\/1" rel="noopener noreferrer" target="_blank">Choose repositories on GitHub<\/a>/);
  });

  it("offers connecting an organization's installation that already exists through GitHub's sign-in, since GitHub's install page never comes back from one (KT-674)", () => {
    const html = renderToString(<GithubConnections org="acme" admin onChanged={noop} gh={none} />);
    assert.equal(html.match(/Already installed on GitHub\?/g)?.length, 1, "under the organization's way: a person's own account always signs in first");
    assert.match(html, /GitHub signs you in, then terafactory connects the App on your account, or installs it there first/);
    assert.match(html, /GitHub's page opens its settings and does not come back here/);
    assert.match(html, /href="\/o\/acme\/github\/connect\?for=organization&amp;installed=1"[^>]*>Connect the one installed/);
    assert.match(html, /GitHub organization <span class="muted">\(only if you belong to several\)/);
  });
});

describe("starting a project from an idea, a repository or legacy code (ADR-108, KT-653, KT-657)", () => {
  const none = { available: true, app: true, connections: [], waiting: [], appeared: [] };
  const projects = [{ id: "p1", slug: "web", name: "web", repo_url: "https://github.com/acme/web.git" }, { id: "p2", slug: "cards", name: "cards", repo_url: "platform:cards" }];
  it("fills a new organization's page with the open ways, each naming what it needs, with its steps", () => {
    const html = renderToString(<NewProject org="acme" view={{ projects: [] }} gh={none} repos={null} chosen="" onChosen={noop} onConnect={noop} onReread={noop} first />);
    for (const text of ["What do you want to start from?", "An idea", "A GitHub repository", "You bring an agent's model key (Anthropic or OpenAI).", "You bring a GitHub connection", "What should it do?", "Kept on terafactory: no GitHub needed", "Start the product", "Connect GitHub first"]) assert.ok(html.includes(text), `missing: ${text}`);
    assert.doesNotMatch(html, /Legacy code|legacy-file/, "the open client offers no way to start from legacy code");
  });

  it("opens the same from New project on an organization with projects, and keeps its projects, GitHub and every option", () => {
    const area = (gh: { connections: unknown[] }) => renderToString(<ProjectsArea org="acme" view={{ ...VIEW, projects }} gh={{ ...none, ...gh } as never} connect admin onChanged={noop} />);
    const html = area({ ...none, connections: [conn()] });
    assert.match(html, /<button[^>]*aria-expanded="false"[^>]*>\+ New project<\/button>/);
    assert.doesNotMatch(html, /What do you want to start from\?/, "closed until asked for");
    assert.match(html, /GitHub · acme\/web/);
    assert.match(html, /Kept on terafactory/);
    assert.match(html, /Download repository/, "a kept project still downloads");
    assert.match(html, /Move to GitHub/, "and still moves to GitHub");
    assert.match(html, /Delete…/, "and is still deleted by an Admin");
    assert.match(html, /GitHub: acme \(the App\) · <button[^>]*>Manage connections<\/button>/);
    assert.match(area(none), /GitHub: not connected · <button[^>]*>Connect GitHub<\/button>/);
  });

  it("lets an idea live in a new GitHub repository through a connection that may create one, and not through the App on a personal account", () => {
    const html = renderToString(<NewProject org="acme" view={{ projects }} gh={{ ...none, connections: [conn({ id: "org", label: "acme (the App)" }), conn({ id: "me", account_type: "User", label: "pat (the App on a personal account)" }), conn({ id: "tok", kind: "token", account_type: "User", token_kind: "classic", label: "pat (a classic token)" })] }} repos={[]} chosen="" onChosen={noop} onConnect={noop} onReread={noop} first={false} />);
    assert.match(html, /A new private GitHub repository, through acme \(the App\)/);
    assert.match(html, /A new private GitHub repository, through pat \(a classic token\)/);
    assert.doesNotMatch(html, /through pat \(the App on a personal account\)/, "the App cannot create repositories in a personal account");
    assert.doesNotMatch(html, /You bring/, "compact once projects exist");
    // more repositories are granted on GitHub in a new tab, and read again here.
    assert.match(html, /Choose more repositories on GitHub, in a new tab: <a href="https:\/\/github\.com\/organizations\/acme\/settings\/installations\/1" rel="noopener noreferrer" target="_blank">acme \(the App\)<\/a>/);
    assert.match(html, /<button[^>]*>Read again<\/button>/);
  });
});
describe("trying terafactory (ADR-108, KT-653)", () => {
  const view = { projects: [] as { id: string; slug: string; name: string; repo_url: string }[] };
  const gh = { connections: [] as never[] };
  it("marks each path's steps from what is recorded", () => {
    const fresh = tryPaths(view, gh);
    assert.deepEqual(fresh.map((p) => p.steps.map((s) => s.done)), [[false, false, false], [false, false, false]]);
    const later = tryPaths({ projects: [{ id: "p", slug: "x", name: "x", repo_url: "platform:x" }] }, { connections: [{ id: "c" }] as never });
    assert.deepEqual(later.map((p) => p.steps[0]!.done), [true, true], "a kept project starts greenfield; a connection starts brownfield");
    assert.deepEqual(later.map((p) => p.steps.find((s) => /model key/.test(s.label))!.done), [false, false], "no key saved: the key step is not done");
    const keyed = tryPaths({ projects: [{ id: "p", slug: "x", name: "x", repo_url: "platform:x" }, { id: "q", slug: "y", name: "y", repo_url: "https://github.com/acme/y" }], agent_key_saved: true }, { connections: [{ id: "c" }] as never });
    assert.deepEqual(keyed.map((p) => p.steps.find((s) => /model key/.test(s.label))!.done), [true, true], "the key step reads what the organization saved (KT-658)");
  });
});

