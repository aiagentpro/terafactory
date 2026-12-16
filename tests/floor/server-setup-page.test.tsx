// on the page: a Team Server's first run shows what is left from the
// first sign-in to the first certified change, each step linking to the page
// that does it; the sign-in and GitHub App forms are an Admin's only; and the
// checklist on the floor's home goes away once every step is done.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";
import { OnboardingChecklist, ServerSetupPage, SignInForm } from "../../floor-client/src/components/ServerSetupPage.tsx";
import type { ServerSetupView } from "../../floor-client/src/api.ts";
import { routeOf, titleFor } from "../../floor-client/src/router.ts";

const VIEW: ServerSetupView = {
  steps: [
    { id: "sign_in", done: true, label: "Set up sign-in for your team", href: "/server-setup#sign-in" },
    { id: "git_host", done: false, label: "Connect the GitHub App the server works as", href: "/server-setup#github-app" },
    { id: "first_certified", done: false, label: "See the first change certified", href: "/history" },
  ],
  started_at: "2026-10-06T09:00:00Z", finished_at: null, sign_in: "github", can_configure: true,
};

describe("the server's first run on the page", () => {
  it("lists each step, done or linked to the page that does it", () => {
    const html = renderToString(<OnboardingChecklist initial={VIEW} />);
    assert.match(html, /1 of 3 done/);
    assert.match(html, /onboarding__step--done"><span aria-hidden="true">✓<\/span><span>Set up sign-in for your team<\/span>/);
    assert.match(html, /href="\/server-setup#github-app"[^>]*>Connect the GitHub App the server works as<\/a>/);
    assert.match(html, /min since the first sign-in/);
  });

  it("shows the first run's time once done, and nothing on the home once every step is", () => {
    const done = { ...VIEW, steps: VIEW.steps.map((s) => ({ ...s, done: true })), finished_at: "2026-10-06T09:27:00Z" };
    assert.match(renderToString(<OnboardingChecklist initial={done} />), /First certified change 27 min after the first sign-in/);
    assert.equal(renderToString(<OnboardingChecklist initial={done} hideWhenDone />), "");
  });

  it("offers sign-in and the GitHub App to an Admin only", () => {
    const admin = renderToString(<ServerSetupPage initial={VIEW} />);
    assert.match(admin, /Turn on sign in with GitHub/);
    assert.match(admin, /Test and connect/);
    assert.match(admin, /type="password"/, "the client secret is never shown");
    const lead = renderToString(<ServerSetupPage initial={{ ...VIEW, can_configure: false }} />);
    assert.doesNotMatch(lead, /Turn on sign in with GitHub|Test and connect/);
    assert.deepEqual(routeOf("/server-setup"), { kind: "server_setup" });
    assert.equal(titleFor({ kind: "server_setup" }), "Set up this server · Terafactory floor");
  });

  it("offers GitHub, Google Workspace, Microsoft Entra ID and Okta, each with its steps and the redirect URL to register (KT-322)", () => {
    const github = renderToString(<SignInForm current="local" onDone={() => undefined} />);
    for (const name of ["GitHub", "Google Workspace", "Microsoft Entra ID", "Okta"]) assert.match(github, new RegExp(`<option[^>]*>${name}</option>`));
    assert.match(github, /\/auth\/callback/, "the redirect URL to register");
    const entra = renderToString(<SignInForm current="local" onDone={() => undefined} initialChoice="entra" />);
    assert.match(entra, /Directory \(tenant\) ID/);
    assert.match(entra, /Add groups claim/);
    assert.match(entra, /you become the first Admin/);
    assert.doesNotMatch(entra, /Keep GitHub too/, "nothing to keep on a first sign-in");
    const google = renderToString(<SignInForm current="github" onDone={() => undefined} initialChoice="google" />);
    assert.match(google, /Cloud Identity API/);
    assert.match(google, /Keep GitHub too/);
    assert.match(renderToString(<SignInForm current="github" onDone={() => undefined} initialChoice="okta" />), /groups claim to groups/);
  });
});
