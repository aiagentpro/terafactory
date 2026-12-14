// Access & roles on a Team Server with several projects: people,
// roles and GitHub team and identity-provider group mappings are set once for the server, in
// server.yaml, and shared by every project. Each change is appended to the
// server's audit log, naming who made it and what changed, never a secret.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { IdentityConfig } from "../floor/auth.ts";
import { nextMembership, peopleView, type MembershipInput, type PeopleView } from "../services/people.ts";
import type { ConfigChangeActor } from "../services/config-commit.ts";
import { readServerConfig, writeServerConfig } from "./server-config.ts";

export const peopleAuditPath = (dataDir: string): string => join(dataDir, "audit", "people.jsonl");

/** Describes and saves the server's people; `checks` are the gates a QA lead may own, from the projects' policies. */
export function serverPeople(dataDir: string, checks: () => readonly string[], now: () => Date = () => new Date()): {
  readonly describe: () => Promise<PeopleView>;
  readonly save: (members: unknown, who: ConfigChangeActor, mappings?: MembershipInput) => Promise<{ readonly changed: readonly string[]; readonly committed: boolean }>;
} {
  return {
    describe: async () => peopleView(readServerConfig(dataDir).identity ?? { provider: "local" }, [...checks()], { can_commit: true, base: "this server" }),
    save: async (membersInput, who, mappings) => {
      const config = readServerConfig(dataDir);
      const identity: IdentityConfig = config.identity ?? { provider: "local" };
      const { membership, changed } = nextMembership(identity, membersInput, mappings);
      if (changed.length === 0) return { changed: [], committed: false };
      writeServerConfig(dataDir, { ...config, identity: { ...identity, membership } });
      mkdirSync(join(dataDir, "audit"), { recursive: true });
      appendFileSync(peopleAuditPath(dataDir), `${JSON.stringify({ schema_version: 1, at: now().toISOString(), by: who.id, roles: who.roles, changed })}\n`);
      return { changed, committed: false };
    },
  };
}
