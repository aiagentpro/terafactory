// Access & roles (; design.md §13.3), a page of its own below Settings: who may sign in
// and with which roles, the names trackers know them by, and the checks a QA
// or validation lead owns. A save is a policy change committed naming who
// made it; the server refuses removing the last operator, and with OIDC a
// member is the email the provider verifies. Roles can come from GitHub teams
// and from identity-provider groups instead.

import { ROLE_LABEL as ROLES } from "../roles.ts";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { MemberRow } from "../../../cli/src/floor/auth.ts";
import type { GroupMapping, PeopleView, TeamMapping } from "../../../cli/src/services/people.ts";
import type { CustomRole } from "../../../cli/src/floor/roles.ts";
import { fetchPeople, publicationText, savePeople } from "../api.ts";
import { ORG_BASE } from "../base.ts";

const ROLE_LABEL: Readonly<Record<string, string>> = { ...ROLES, delivery_lead: "Delivery Lead (Scrum Master)" };

/** A comma-separated list as typed, as the list it names. */
const listOf = (text: string): string[] => text.split(",").map((x) => x.trim()).filter(Boolean);

/** The member with `key` set to the typed list, or without it when the list is empty. */
function withList(member: MemberRow, key: "aliases" | "owns_checks", text: string): MemberRow {
  const list = listOf(text);
  const rest = Object.fromEntries(Object.entries(member).filter(([k]) => k !== key)) as unknown as MemberRow;
  return list.length > 0 ? { ...rest, [key]: list } : rest;
}

function MemberFields({ member, index, view, onChange, onRemove }: { member: MemberRow; index: number; view: PeopleView; onChange: (next: MemberRow) => void; onRemove: () => void }): JSX.Element {
  const id = `people-${index}`;
  const toggle = (role: MemberRow["roles"][number], on: boolean): void => onChange({ ...member, roles: on ? [...member.roles, role] : member.roles.filter((r) => r !== role) });
  return (
    <fieldset class="settings__command" aria-label={`Member ${member.id || index + 1}`}>
      <label for={`${id}-id`}>{view.providers.includes("oidc") ? "Email" : view.provider === "github" ? "GitHub login" : "Sign-in id"}</label>
      <input id={`${id}-id`} class="text-input mono" value={member.id} placeholder={view.providers.includes("oidc") ? "name@example.com" : view.provider === "github" ? "octocat" : "qa-lead"} onInput={(e) => onChange({ ...member, id: (e.target as HTMLInputElement).value })} />
      <div class="settings__roles" role="group" aria-label={`${member.id || "member"}'s roles`}>
        {view.roles.map((r) => <label key={r}><input type="checkbox" checked={member.roles.includes(r)} onChange={(e) => toggle(r, (e.target as HTMLInputElement).checked)} />{ROLE_LABEL[r] ?? view.custom_roles.find((c) => c.id === r)?.name ?? r}</label>)}
      </div>
      <label for={`${id}-aliases`}>Names trackers know them by <span class="muted">(comma-separated: email, login, account id)</span></label>
      <input id={`${id}-aliases`} class="text-input" value={(member.aliases ?? []).join(", ")} onInput={(e) => onChange(withList(member, "aliases", (e.target as HTMLInputElement).value))} />
      {member.roles.includes("qa") && (
        <>
          <label for={`${id}-checks`}>Checks they own <span class="muted">{`(comma-separated: ${view.checks.join(", ")})`}</span></label>
          <input id={`${id}-checks`} class="text-input mono" value={(member.owns_checks ?? []).join(", ")} onInput={(e) => onChange(withList(member, "owns_checks", (e.target as HTMLInputElement).value))} />
        </>
      )}
      <button type="button" class="link-button" onClick={onRemove}>{`Remove ${member.id || "this member"}`}</button>
    </fieldset>
  );
}

/** How each kind of mapping is named where people manage it. */
const MAPPING = {
  team: { label: "GitHub team", hint: "organization/team-slug", placeholder: "acme/product-owners" },
  google: { label: "Google group", hint: "the group's email", placeholder: "product-owners@acme.test" },
  entra: { label: "Microsoft Entra group", hint: "the group's object id", placeholder: "9f2e1c3a-…" },
  okta: { label: "Okta group", hint: "the group's name", placeholder: "Product Owners" },
  oidc: { label: "Group", hint: "as your identity provider names it in the groups claim", placeholder: "product-owners" },
} as const;

type Mapping = TeamMapping | GroupMapping;

/** One GitHub team's or identity-provider group's roles, and the floor teams whose projects its members see. */
function MappingFields<M extends Mapping>({ value, keyName, kind, index, view, onChange, onRemove }: { value: M; keyName: "team" | "group"; kind: keyof typeof MAPPING; index: number; view: PeopleView; onChange: (next: M) => void; onRemove: () => void }): JSX.Element {
  const id = `${keyName}-${index}`;
  const name = (value as Record<string, unknown>)[keyName] as string;
  const named = MAPPING[kind];
  const toggle = (role: M["roles"][number], on: boolean): void => onChange({ ...value, roles: on ? [...value.roles, role] : value.roles.filter((r) => r !== role) });
  const projects = (text: string): M => {
    const list = listOf(text);
    const rest = Object.fromEntries(Object.entries(value).filter(([k]) => k !== "projects")) as unknown as M;
    return list.length > 0 ? { ...rest, projects: list } : rest;
  };
  return (
    <fieldset class="settings__command" aria-label={`${named.label} ${name || index + 1}`}>
      <label for={`${id}-name`}>{named.label} <span class="muted">{`(${named.hint})`}</span></label>
      <input id={`${id}-name`} class="text-input mono" value={name} placeholder={named.placeholder} onInput={(e) => onChange({ ...value, [keyName]: (e.target as HTMLInputElement).value })} />
      <div class="settings__roles" role="group" aria-label={`${name || named.label}'s roles`}>
        {view.roles.map((r) => <label key={r}><input type="checkbox" checked={value.roles.includes(r)} onChange={(e) => toggle(r, (e.target as HTMLInputElement).checked)} />{ROLE_LABEL[r] ?? r}</label>)}
      </div>
      <label for={`${id}-projects`}>Floor teams whose projects they see <span class="muted">(comma-separated; empty for this floor only)</span></label>
      <input id={`${id}-projects`} class="text-input" value={(value.projects ?? []).join(", ")} onInput={(e) => onChange(projects((e.target as HTMLInputElement).value))} />
      <button type="button" class="link-button" onClick={onRemove}>{`Unmap ${name || `this ${named.label.toLowerCase()}`}`}</button>
    </fieldset>
  );
}

// A decision that grants something: what a checkbox shows as on.
const GRANTS_NOTHING = new Set(["none", "no", "neutral"]);

/** One custom role: a name, the built-in role it copies, and the capabilities it changes from that role. */
function CustomRoleFields({ role, index, view, onChange, onRemove }: { role: CustomRole; index: number; view: PeopleView; onChange: (next: CustomRole) => void; onRemove: () => void }): JSX.Element {
  const id = `custom-${index}`;
  const builtIn = view.roles.filter((r) => !view.custom_roles.some((c) => c.id === r));
  const wordFor = (cap: PeopleView["capabilities"][number]): string => role.capabilities?.[cap.id] ?? cap.decisions[role.from] ?? "none";
  const toggle = (cap: PeopleView["capabilities"][number], on: boolean): void => {
    const base = cap.decisions[role.from] ?? "none";
    const baseOn = !GRANTS_NOTHING.has(base);
    const rest = Object.fromEntries(Object.entries(role.capabilities ?? {}).filter(([k]) => k !== cap.id));
    // Back to the copied role's own word when it already matches; otherwise the change is recorded.
    const changes = on === baseOn ? rest : { ...rest, [cap.id]: on ? "yes" : "none" };
    const { capabilities: _old, ...plain } = role;
    void _old;
    onChange(Object.keys(changes).length > 0 ? { ...plain, capabilities: changes } : plain);
  };
  return (
    <fieldset class="settings__command" aria-label={`Custom role ${role.name || index + 1}`}>
      <label for={`${id}-name`}>Name</label>
      <input id={`${id}-name`} class="text-input" value={role.name} placeholder="Tech Lead" onInput={(e) => onChange({ ...role, name: (e.target as HTMLInputElement).value })} />
      <label for={`${id}-id`}>Id <span class="muted">(lower case and underscores, used in membership)</span></label>
      <input id={`${id}-id`} class="text-input mono" value={role.id} placeholder="tech_lead" onInput={(e) => onChange({ ...role, id: (e.target as HTMLInputElement).value })} />
      <label for={`${id}-from`}>Starts from</label>
      <select id={`${id}-from`} class="text-input" value={role.from} onChange={(e) => onChange({ id: role.id, name: role.name, from: (e.target as HTMLSelectElement).value as CustomRole["from"] })}>
        {builtIn.map((r) => <option key={r} value={r}>{ROLE_LABEL[r] ?? r}</option>)}
      </select>
      <div class="settings__roles" role="group" aria-label={`${role.name || "custom role"}'s capabilities`}>
        {view.capabilities.map((cap) => (
          <label key={cap.id} title={cap.description}><input type="checkbox" checked={!GRANTS_NOTHING.has(wordFor(cap))} onChange={(e) => toggle(cap, (e.target as HTMLInputElement).checked)} /><span class="mono">{cap.id}</span></label>
        ))}
      </div>
      <button type="button" class="link-button" onClick={onRemove}>{`Remove ${role.name || "this role"}`}</button>
    </fieldset>
  );
}

export function PeopleForm({ view, onSaved }: { view: PeopleView; onSaved: (note: string) => void }): JSX.Element {
  const [members, setMembers] = useState<MemberRow[]>([...view.members]);
  const [teams, setTeams] = useState<TeamMapping[]>([...view.teams]);
  const [groups, setGroups] = useState<GroupMapping[]>([...view.groups]);
  const [custom, setCustom] = useState<CustomRole[]>([...view.custom_roles]);
  const github = view.providers.includes("github");
  const oidc = view.providers.includes("oidc");
  const groupKind = view.oidc_preset ?? "oidc";
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    const r = await savePeople(members, { ...(github ? { teams } : {}), ...(oidc ? { groups } : {}), custom_roles: custom });
    setBusy(false);
    if (!r.ok) return setProblem(r.detail);
    onSaved(r.body.changed.length === 0 ? "Nothing changed." : `Saved: ${r.body.changed.join("; ")}.${publicationText(r.body.published)}`);
  };
  return (
    <form class="connection__form" aria-label="Members" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <p class="muted">{oidc
        ? `People sign in through your identity provider${github ? " or GitHub, the same person by their verified email" : ""}. Map its groups to roles, so joining or leaving a group there changes what a person may do; list people here only for roles no group gives. Changes there take effect within a minute.`
        : github
          ? "Members of your GitHub organization sign in with GitHub. Map GitHub teams to roles, so joining or leaving a team on GitHub changes what a person may do; list people here only for roles no team gives. Changes on GitHub take effect within a minute."
          : "Local sign-in, for development: each person here is a button on the sign-in page. Roles take effect on their next request."}</p>
      <h2>Custom roles</h2>
      <p class="muted">Name a role your company uses, starting from a built-in one and changing what it may do. Built-in roles are never edited, only copied.</p>
      {custom.map((c, i) => (
        <CustomRoleFields key={i} role={c} index={i} view={view} onChange={(next) => setCustom(custom.map((x, j) => (j === i ? next : x)))} onRemove={() => setCustom(custom.filter((_, j) => j !== i))} />
      ))}
      <button type="button" class="link-button" onClick={() => setCustom([...custom, { id: "", name: "", from: "engineer" }])}>Add a custom role</button>
      {github && (
        <>
          <h2>GitHub teams</h2>
          {teams.length === 0 && members.length === 0 && <p class="muted">Nothing is mapped yet, so your organization's owners sign in as Admin and Engineering Lead. Map a team to the Admin role before you add others.</p>}
          {teams.map((t, i) => (
            <MappingFields key={i} value={t} keyName="team" kind="team" index={i} view={view} onChange={(next) => setTeams(teams.map((x, j) => (j === i ? next : x)))} onRemove={() => setTeams(teams.filter((_, j) => j !== i))} />
          ))}
          <button type="button" class="link-button" onClick={() => setTeams([...teams, { team: "", roles: [] }])}>Map a GitHub team</button>
        </>
      )}
      {oidc && (
        <>
          <h2>{`${MAPPING[groupKind].label}s`}</h2>
          {groups.map((g, i) => (
            <MappingFields key={i} value={g} keyName="group" kind={groupKind} index={i} view={view} onChange={(next) => setGroups(groups.map((x, j) => (j === i ? next : x)))} onRemove={() => setGroups(groups.filter((_, j) => j !== i))} />
          ))}
          <button type="button" class="link-button" onClick={() => setGroups([...groups, { group: "", roles: [] }])}>{`Map a ${MAPPING[groupKind].label.toLowerCase()}`}</button>
        </>
      )}
      {(github || oidc) && <h2>{oidc ? "People listed by email" : "People listed by login"}</h2>}
      {!github && members.length === 0 && <p class="muted">Nobody is listed yet, so the floor signs in one local Admin and Engineering Lead. Add people to choose who signs in.</p>}
      {members.map((m, i) => (
        <MemberFields key={i} member={m} index={i} view={view} onChange={(next) => setMembers(members.map((x, j) => (j === i ? next : x)))} onRemove={() => setMembers(members.filter((_, j) => j !== i))} />
      ))}
      <button type="button" class="link-button" onClick={() => setMembers([...members, { id: "", roles: [] }])}>Add a person</button>
      <p class="muted">At least one Admin must remain{github || oidc ? `, from a ${github && oidc ? "team, a group" : github ? "team" : "group"} or listed here` : ""}: only an Admin can change who signs in.</p>
      {problem && <p class="notice connection__status--bad" role="alert">{problem}</p>}
      <div class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={busy || !view.can_commit}>{busy ? "Saving…" : github || oidc ? `Save ${[github ? "teams" : "", oidc ? "groups" : ""].filter(Boolean).join(", ")} and people` : "Save people"}</button></div>
    </form>
  );
}

/**
 * The Access & roles page: who may use the floor and in which roles, apart from the factory's policy.
 * On the hosted platform the organization keeps its people, teams and each project's access, so the page points there.
 */
export function PeoplePage({ initial = null, org = ORG_BASE }: { initial?: PeopleView | null; org?: string }): JSX.Element {
  if (org !== "") {
    return (
      <section class="connections" aria-labelledby="people-title">
        <h1 id="people-title">Access &amp; roles</h1>
        <p class="muted">Your organization keeps its people, their roles, its teams and which projects each team works on, for every project at once.</p>
        <p><a class="btn" href={`${org}/people`}>Open the organization's People</a></p>
      </section>
    );
  }
  return <ProjectPeople initial={initial} />;
}

function ProjectPeople({ initial }: { initial: PeopleView | null }): JSX.Element {
  const [view, setView] = useState<PeopleView | null>(initial);
  const [version, setVersion] = useState(0);
  const [saved, setSaved] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (initial && version === 0) return;
    void fetchPeople().then((r) => (r.ok ? setView(r.body) : setProblem(r.detail)));
  }, [version]);
  if (problem) return <p class="notice">{`People could not load: ${problem}.`}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading people"></div>;
  return (
    <section class="connections" aria-labelledby="people-title">
      <h1 id="people-title">Access &amp; roles</h1>
      {saved && <p class="notice connection__status--ok" role="status" aria-live="polite">{saved}</p>}
      <PeopleForm key={version} view={view} onSaved={(note) => { setSaved(note); setVersion((x) => x + 1); }} />
    </section>
  );
}
