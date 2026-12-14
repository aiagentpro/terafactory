// (ADR-078, NFR-COMPAT-01): membership naming the roles before
// ADR-078 reads as the company roles, an operator as Admin and Engineering
// Lead so nothing it could do is lost; a config already on the company
// roles is untouched; events recorded under the earlier names stay valid.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import { migrate, needsMigration } from "../../cli/src/migrations/agentic-config/roles-v1-to-v2.ts";
import { parseIdentityConfig } from "../../cli/src/floor/auth.ts";
import { anyRoleGrants, authzMatrix } from "../../cli/src/floor/authz.ts";
import { currentRoles, LEGACY_ROLES } from "../../cli/src/floor/roles.ts";
import { contractValidator } from "../../cli/src/schema/contracts.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures", "migrations", "agentic-config");
const read = (file: string): unknown => parseYaml(readFileSync(join(FIXTURES, file), "utf8"));

describe("agentic.config.yaml: the roles before ADR-078 to the company roles", () => {
  it("reads a config naming the earlier roles as its company-role form", () => {
    const old = read("roles-v1.yaml");
    assert.equal(needsMigration(old), true);
    assert.deepEqual(migrate(old), read("roles-v2.yaml"));
  });

  it("does not modify its input, and leaves a company-role config as it is", () => {
    const old = read("roles-v1.yaml");
    const before = JSON.stringify(old);
    migrate(old);
    assert.equal(JSON.stringify(old), before);
    const current = read("roles-v2.yaml");
    assert.equal(needsMigration(current), false);
    assert.equal(migrate(current), current);
  });

  it("parses an identity block that still names the earlier roles", () => {
    const identity = parseIdentityConfig((read("roles-v1.yaml") as { floor: { identity: unknown } }).floor.identity);
    assert.deepEqual(identity.membership?.static?.[0]?.roles, ["admin", "engineering_lead", "executive"]);
  });

  it("loses nothing an operator could do: every capability v1 granted the operator, Admin and Engineering Lead grant together", () => {
    const v1Operator = ["own_ticket_status", "all_active_units", "redacted_transcript", "diff_and_files", "gate_evidence", "policy", "stop_own_unit", "stop_factory", "typed_recovery", "evidence_export", "enter_work", "configure_connections", "configure_policy", "grant_exception", "sign_control", "routing_telemetry", "signed_history", "team_view"] as const;
    const migrated = LEGACY_ROLES["operator"] as readonly Persona[];
    for (const cap of v1Operator) assert.ok(anyRoleGrants(cap, migrated, { own: true, assigned: true, runSettled: true }), cap);
    assert.equal(authzMatrix().schema_version, 2);
  });

  it("keeps unknown names for the schema to refuse, and repeats none", () => {
    assert.deepEqual(currentRoles(["operator", "admin", "requester", "root"]), ["admin", "engineering_lead", "stakeholder", "root"]);
  });

  it("still accepts events recorded under the earlier names, never rewriting them", () => {
    const action = { action: "stop_unit", target: "U1", outcome: "stopped", roles: ["operator", "qa_validation"] };
    assert.equal(contractValidator().check("events/operator-action.schema.yaml", action).ok, true);
    assert.equal(contractValidator().check("events/operator-action.schema.yaml", { ...action, roles: ["engineering_lead"] }).ok, true);
    assert.equal(contractValidator().check("events/operator-action.schema.yaml", { ...action, roles: ["root"] }).ok, false);
  });
});
