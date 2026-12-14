/* eslint-disable */
/**
 * Generated from factory/schema/contracts/identity.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

/**
 * A built-in role (vocabulary persona), or a custom role's id defined in custom_roles.
 *
 * This interface was referenced by `IdentityProviderConfiguration`'s JSON-Schema
 * via the `definition` "role_id".
 */
export type RoleId = string;

export interface IdentityProviderConfiguration {
  provider: "local" | "oidc" | "github";
  /**
   * A second way to sign in beside `provider` (GitHub and one OIDC provider); its block (oidc or github) must be set. With both, a person's id is their verified email, so either sign-in is the same person.
   */
  additional_provider?: "oidc" | "github";
  /**
   * The most a floor session lasts from sign-in, however it is used, before the person signs in again; 720 (a month) when absent.
   */
  session_hours?: number;
  /**
   * How long a floor session may go unused before it ends; each request within this renews it. 168 (a week) when absent, and never more than session_hours.
   */
  idle_hours?: number;
  /**
   * How recently a person must have signed in to change policy, people, secrets or connections, sign a control, grant an exception or stop the line; 1440 (a day) when absent. Older, the action is refused with floor.step_up_required until they sign in again.
   */
  step_up_minutes?: number;
  /**
   * Sign in with GitHub (an OAuth app), restricted to members of these organizations.
   */
  github?: {
    client_id: string;
    /**
     * Env var name only, per principle B — never the secret value.
     */
    client_secret_env: string;
    /**
     * @minItems 1
     */
    organizations: [string, ...string[]];
    /**
     * GitHub Enterprise's API; https://api.github.com when absent
     */
    api_url?: string;
    /**
     * GitHub Enterprise's web address; https://github.com when absent
     */
    web_url?: string;
  };
  oidc?: {
    issuer: string;
    client_id: string;
    /**
     * Env var name only, per principle B — never the secret value.
     */
    client_secret_env: string;
    scopes?: string[];
    /**
     * The identity provider this is, for its sign-in button, where its groups come from, and the setup guide; any other OIDC provider when absent.
     */
    preset?: "google" | "entra" | "okta";
    /**
     * The ID token claim listing the person's groups; groups when absent. Google's come from its Cloud Identity API instead.
     */
    groups_claim?: string;
    /**
     * Only people whose verified email is in one of these domains sign in through this provider; any when absent.
     */
    email_domains?: string[];
  };
  membership?: {
    /**
     * static lists each person; git_host_teams and idp_groups map GitHub teams (`teams`) and identity-provider groups (`groups`) to roles, each list applying to sign-ins through its provider.
     */
    source: "static" | "git_host_teams" | "idp_groups";
    /**
     * Roles a company names itself (a Tech Lead, a Release Manager), each a copy of a built-in role's capabilities with some changed; built-in roles are never edited.
     */
    custom_roles?: {
      id: string;
      name: string;
      /**
       * The floor's roles, the job titles companies use (ADR-078, PRD §8.4/§9.5).
       */
      from:
        | "admin"
        | "engineering_lead"
        | "delivery_lead"
        | "product_owner"
        | "engineer"
        | "qa"
        | "reviewer"
        | "auditor"
        | "executive"
        | "stakeholder";
      /**
       * Capability id to decision word, overriding the role it copies.
       */
      capabilities?: {
        [k: string]:
          | "yes"
          | "no"
          | "read"
          | "assigned"
          | "relevant"
          | "aggregate"
          | "historical"
          | "summary"
          | "full"
          | "own"
          | "revision"
          | "none"
          | "except_change_policy";
      };
    }[];
    /**
     * With source git_host_teams, the roles (and the floor teams whose projects they see) each GitHub team grants; a person gets the union of their teams' rows.
     */
    teams?: {
      /**
       * org/team-slug
       */
      team: string;
      /**
       * @minItems 1
       */
      roles: [RoleId, ...RoleId[]];
      /**
       * The one Team Server project these roles apply on; every project when absent.
       */
      project?: string;
      /**
       * Floor teams (floor.projects[].team) whose projects this team's members see.
       */
      projects?: string[];
      owns_checks?: string[];
      signs_for?: string[];
    }[];
    /**
     * Identity-provider groups and the roles they grant; a person signed in through OIDC gets the union of their groups' rows, recomputed at each sign-in and each re-check.
     */
    groups?: {
      /**
       * As the provider names it: a group's email (Google), object id (Entra ID) or name (Okta).
       */
      group: string;
      /**
       * @minItems 1
       */
      roles: [RoleId, ...RoleId[]];
      /**
       * The one Team Server project these roles apply on; every project when absent.
       */
      project?: string;
      projects?: string[];
      owns_checks?: string[];
      signs_for?: string[];
    }[];
    static?: {
      id: string;
      /**
       * Roles on every project; may be empty when project_roles gives the person roles on some projects only.
       */
      roles: RoleId[];
      /**
       * Roles on one Team Server project each, beside the roles above.
       */
      project_roles?: {
        [k: string]: RoleId[];
      };
      /**
       * The names trackers record for this person (email, login, account id); a requester or assignee matching one is this identity.
       */
      aliases?: string[];
      /**
       * The teams this person belongs to; team and portfolio scopes show only these teams' projects.
       */
      teams?: string[];
      /**
       * Gate ids this QA or validation lead owns, making units with those gates relevant to them; "*" makes every unit relevant.
       */
      owns_checks?: string[];
      /**
       * The sign-off roles a pack control may name that this person holds (e.g. compliance_officer); only they may attest its rules (ADR-040).
       */
      signs_for?: string[];
    }[];
  };
}
