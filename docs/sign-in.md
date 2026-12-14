# Sign-in for your team

The floor signs people in with GitHub, Google Workspace, Microsoft Entra
ID or Okta. GitHub and one of the others can be on together; people
choose either, and the floor treats them as one person by their verified
email. An Admin sets it up on the organization's **Sign-on** tab: first
prove the organization owns its email domain with a DNS TXT record, then
choose the provider; only addresses at a verified domain sign in through
it. The provider redirects back to `https://<terafactory's
address>/auth/sso/callback`.

Roles come from the organization's teams people are in, and from people
listed on **People** by email. A team can name a provider group or GitHub
team as its source; its members then follow the provider. They are recomputed at
every request and re-read from the provider once a minute. Someone
removed from a mapped group, or disabled at the provider, loses access at
their first request after that.

## How long you stay signed in

A session lasts as long as you use it: it ends after a week unused, or a
month from sign-in, whichever comes first. Overnight runs and weekends
do not sign you out. You are signed out sooner if your provider stops
vouching for you, or if you are removed from the floor's people.

Actions that change how the factory runs or who can sign in ask for a
recent sign-in: changing settings, people, secrets or connections, signing
a control, granting an exception, and stopping or restarting the line.
When your last sign-in is more than a day old the floor takes you to sign
in again, and brings you back to where you were. Your provider completes it
without a prompt while you are still signed in there. You stay in the same
session. Reading is never asked for it.

**Your profile** lists where you are signed in and ends any of those
sessions. On the engine's own floor the numbers are set in
`floor.identity`:

```yaml
floor:
  identity:
    session_hours: 720      # the most a session lasts from sign-in (1-2160)
    idle_hours: 168         # unused this long, it ends (1-2160)
    step_up_minutes: 1440   # how recent a sign-in guarded actions need (1-1440)
```

On the hosted platform terafactory's operators set the same three
(`TERA_PLATFORM_SESSION_HOURS`, `TERA_PLATFORM_SESSION_IDLE_HOURS` and
`TERA_PLATFORM_STEP_UP_MINUTES`).

## GitHub

1. In your organization's settings, open **Developer settings → OAuth
   Apps → New OAuth App**.
2. Set the authorization callback URL to
   `https://<terafactory's address>/auth/sso/callback`.
3. Generate a client secret. Enter the client ID, the secret and your
   organization.
4. A team whose source is `github:<organization>/<team-slug>` takes that
   GitHub team's members, with the team's roles.

## Google Workspace

1. In Google Cloud console, choose or create a project in your
   organization and turn on the **Cloud Identity API**. The floor reads
   each person's groups through it, with their own sign-in.
2. Under **APIs & Services → OAuth consent screen**, make the app
   **Internal** and add the scope
   `https://www.googleapis.com/auth/cloud-identity.groups.readonly`.
3. Under **Credentials → Create credentials → OAuth client ID → Web
   application**, add the redirect URI
   `https://<terafactory's address>/auth/sso/callback`.
4. Enter the client ID, the secret and your Workspace domain.
5. A team whose source is `idp:<group email>` takes that group's members,
   with the team's roles.

## Microsoft Entra ID

1. In the Microsoft Entra admin center, open **App registrations → New
   registration**, for accounts in this organizational directory only.
2. Add a **Web** redirect URI: `https://<terafactory's address>/auth/sso/callback`.
3. Under **Token configuration → Add groups claim**, choose **Security
   groups**.
4. On the matching **Enterprise application**, set **Assignment required**
   and assign the groups that use the floor. Then the token carries only
   those groups. Someone in more groups than fit in a token is refused
   until this is done.
5. Under **Certificates & secrets**, add a client secret.
6. Enter the **Directory (tenant) ID** (a GUID from the app's Overview,
   not a domain), the **Application (client) ID** and the secret.
7. A team whose source is `idp:<group object ID>` takes that group's
   members, with the team's roles.

## Okta

1. In the Okta admin console, open **Applications → Create App
   Integration → OIDC → Web Application**.
2. Set the sign-in redirect URI to `https://<terafactory's address>/auth/sso/callback`.
   Allow the **Authorization Code** and **Refresh Token** grant types.
3. Under **Sign On → OpenID Connect ID Token**, set the **groups claim**
   to `groups`, with a filter that matches the groups that use the floor.
   Assign those groups to the app.
4. Enter your Okta domain (`acme.okta.com`), the authorization server if
   you use a custom one (`default`, or empty for the org server), the
   client ID and the secret.
5. A team whose source is `idp:<group name>` takes that group's members,
   with the team's roles.

## Any other OIDC provider

The platform's Sign-on tab takes GitHub or one of the three providers
above. The engine's own floor, which terafactory's team runs for
development, also takes any OIDC provider: set
`floor.identity.provider: oidc` with its `issuer`, `client_id` and
`client_secret_env`. Name the ID token claim that lists groups in
`groups_claim` (`groups` by default). Ask for a refresh token in `scopes`
(usually `offline_access`), so the floor can re-read groups.
