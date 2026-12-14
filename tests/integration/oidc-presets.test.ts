// AC4 against test tenants of Google Workspace, Microsoft Entra ID
// and Okta. Each preset's issuer answers discovery as itself; a test
// person's refresh token (from one sign-in to the floor's app) is refreshed
// as the floor's re-check does, their groups are read where that provider
// keeps them, a mapped group gives its role, an unmapped one refuses, and a
// revoked refresh token is refused by the provider. Gated by
// TERA_INTEGRATION=1 and, for each preset (P = GOOGLE, ENTRA or OKTA):
//   TERA_IT_<P>_CLIENT_ID, TERA_IT_<P>_CLIENT_SECRET, TERA_IT_<P>_REFRESH_TOKEN,
//   TERA_IT_<P>_GROUP (a group the person is in, as the provider names it),
//   TERA_IT_<P>_REVOKED_REFRESH_TOKEN (optional: one revoked at the provider);
//   and TERA_IT_GOOGLE_DOMAIN, TERA_IT_ENTRA_TENANT, TERA_IT_OKTA_DOMAIN
//   (with TERA_IT_OKTA_AUTH_SERVER when a custom authorization server issues groups).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import * as oidc from "openid-client";
import { oidcMember, presetIssuer, readOidcPerson, type OidcPreset } from "../../cli/src/floor/oidc-person.ts";
import { discoverIssuer } from "../../cli/src/server/first-run.ts";
import type { IdentityConfig } from "../../cli/src/floor/auth.ts";

const PRESETS: readonly { readonly preset: OidcPreset; readonly key: string; readonly where: readonly string[] }[] = [
  { preset: "google", key: "GOOGLE", where: ["TERA_IT_GOOGLE_DOMAIN"] },
  { preset: "entra", key: "ENTRA", where: ["TERA_IT_ENTRA_TENANT"] },
  { preset: "okta", key: "OKTA", where: ["TERA_IT_OKTA_DOMAIN"] },
];

for (const { preset, key, where } of PRESETS) {
  const env = (name: string): string | undefined => process.env[`TERA_IT_${key}_${name}`];
  const needed = [...["CLIENT_ID", "CLIENT_SECRET", "REFRESH_TOKEN", "GROUP"].map((n) => `TERA_IT_${key}_${n}`), ...where];
  const missing = needed.filter((v) => !process.env[v]);
  const skip = process.env["TERA_INTEGRATION"] !== "1" ? "set TERA_INTEGRATION=1" : missing.length > 0 ? `set ${missing.join(", ")}` : false;

  describe(`sign in with ${preset} against a test tenant (KT-322)`, { skip }, () => {
    const issuer = (): string => presetIssuer(preset, {
      ...(env("TENANT") ? { tenant: env("TENANT")! } : {}), ...(env("DOMAIN") ? { domain: env("DOMAIN")! } : {}), ...(env("AUTH_SERVER") ? { auth_server: env("AUTH_SERVER")! } : {}),
    });
    const cfg = (): NonNullable<IdentityConfig["oidc"]> => ({
      issuer: issuer(), client_id: env("CLIENT_ID")!, client_secret_env: "UNUSED", preset,
      ...(preset === "google" ? { email_domains: [env("DOMAIN")!.toLowerCase()] } : {}),
    });

    it("answers discovery as the issuer the preset makes", async () => {
      await discoverIssuer(issuer());
    });

    it("refreshes as the re-check does, reads the person's groups, maps a group to its role and refuses an unmapped one", async () => {
      const config = await oidc.discovery(new URL(issuer()), env("CLIENT_ID")!, env("CLIENT_SECRET")!);
      const tokens = await oidc.refreshTokenGrant(config, env("REFRESH_TOKEN")!);
      const claims = tokens.claims();
      assert.ok(claims, "the refresh returned an ID token");
      const person = await readOidcPerson(cfg(), claims as unknown as Record<string, unknown>, tokens.access_token, fetch as never);
      assert.ok(person.email, "the provider vouches for a verified email");
      const group = env("GROUP")!.toLowerCase();
      assert.ok(person.groups.includes(group), `${person.email} is in ${group}: ${person.groups.join(", ")}`);
      const identity = (groups: NonNullable<NonNullable<IdentityConfig["membership"]>["groups"]>): IdentityConfig => ({ provider: "oidc", oidc: cfg(), membership: { source: "idp_groups", groups } });
      const mapped = oidcMember(person, identity([{ group, roles: ["reviewer"] }]));
      assert.deepEqual("roles" in mapped ? mapped.roles : mapped, ["reviewer"]);
      assert.ok("refused" in oidcMember(person, identity([{ group: "no-such-group-for-terafactory", roles: ["admin"] }])), "a person in no mapped group is refused");
    });

    it("refuses a revoked refresh token, which signs the person out", { skip: env("REVOKED_REFRESH_TOKEN") ? false : `set TERA_IT_${key}_REVOKED_REFRESH_TOKEN` }, async () => {
      const config = await oidc.discovery(new URL(issuer()), env("CLIENT_ID")!, env("CLIENT_SECRET")!);
      await assert.rejects(oidc.refreshTokenGrant(config, env("REVOKED_REFRESH_TOKEN")!), oidc.ResponseBodyError);
    });
  });
}
